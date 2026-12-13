import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { discoverProviderModels } from '../src/providers/provider-model-discovery.js';

const realFetch = fetch;
const credential = 'provider-test-value-not-a-user-key';
const info = {
  '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
  domain: 'googleapis.com', reason: 'API_KEY_INVALID',
  metadata: { service: 'generativelanguage.googleapis.com' },
};
const invalidKey = {
  code: 400, status: 'INVALID_ARGUMENT', message: credential,
  details: [info, { '@type': 'type.googleapis.com/google.rpc.LocalizedMessage', message: credential }],
};

afterEach(() => vi.restoreAllMocks());

describe('Gemini catalog verification evidence', () => {
  it('distinguishes an explicit empty page from a malformed success envelope', async () => {
    const reply = vi.spyOn(globalThis, 'fetch');
    const discover = () => discoverProviderModels('gemini', credential, new AbortController().signal, () => false);
    for (const body of [{}, { models: null }, { data: [] }, { error: { code: 400 }, models: [] }]) {
      reply.mockResolvedValueOnce(Response.json(body));
      expect(await discover()).toEqual({ status: 'unavailable', reason: 'invalid-response' });
    }
    reply.mockResolvedValueOnce(Response.json({ models: [] }));
    expect(await discover()).toEqual({ status: 'listed', models: [], complete: true });
  });

  it('does not infer rejected credentials from prose, ambiguous details, malformed errors or other providers', async () => {
    const reply = vi.spyOn(globalThis, 'fetch');
    const fallback = { status: 'unavailable', reason: 'provider-unavailable' };
    const discover = () => discoverProviderModels('gemini', credential, new AbortController().signal, () => false);
    for (const error of [
      { message: 'API_KEY_INVALID' },
      { ...invalidKey, code: 401 },
      { ...invalidKey, status: 'FAILED_PRECONDITION' },
      ...[
        [{ ...info, reason: 'API_KEY_SERVICE_BLOCKED' }], [{ ...info, domain: 'unknown' }],
        [{ ...info, metadata: { service: 'other.googleapis.com' } }], [{ ...info, metadata: null }],
        [{ ...info, '@type': 'unknown' }], [info, info],
      ].map(details => ({ ...invalidKey, details })),
    ]) {
      reply.mockResolvedValueOnce(Response.json({ error }, { status: 400 }));
      expect(await discover()).toEqual(fallback);
    }
    reply.mockResolvedValueOnce(Response.json({ error: invalidKey }, { status: 400 }));
    expect(await discoverProviderModels('openai', credential, new AbortController().signal, () => false)).toEqual(fallback);
    reply.mockResolvedValueOnce(Response.json({ error: invalidKey, padding: 'x'.repeat(256 * 1024) }, { status: 400 }));
    expect(await discover()).toEqual(fallback);
    reply.mockResolvedValueOnce(new Response('not json', { status: 400 }));
    expect(await discover()).toEqual(fallback);
  });

  it('refreshes through the authenticated Gateway and discards a cached catalog on a second-page key rejection', async () => {
    const seen: Array<[string | undefined, string | undefined, boolean]> = [];
    const fixture = createServer((req, res) => {
      seen.push([req.method, req.url, req.headers['x-goog-api-key'] === credential]);
      const replies = [
        [200, { models: [{ name: 'models/gemini-fixture' }] }],
        [200, { models: [{ name: 'models/partial' }], nextPageToken: 'next' }],
        [400, { error: invalidKey }],
      ] as const;
      const [code, body] = replies[seen.length - 1] ?? [500, {}];
      res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
    const gateway = new Gateway({
      host: '127.0.0.1', port: 0, servers: [], logLevel: 'error',
      auth: { strategy: 'api-key', apiKeys: [
        { name: 'manager', key: 'manager-key-fixture' }, { name: 'caller', key: 'caller-key-fixture' },
      ] },
      modelHub: {
        credentialManagement: { mode: 'memory', managerClientIds: ['key:manager'] },
        gemini: { credentialSource: 'managed-memory', clientIds: ['key:caller'], models: ['gemini-fixture'] },
      },
    });
    try {
      await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
      vi.spyOn(globalThis, 'fetch').mockImplementation((target, options) => {
        const url = new URL(String(target));
        if (url.origin !== 'https://generativelanguage.googleapis.com' || url.pathname !== '/v1beta/models') {
          throw Error('Unexpected request');
        }
        return realFetch('http://127.0.0.1:' + (fixture.address() as AddressInfo).port + url.pathname + url.search, options);
      });
      await gateway.start();
      const base = 'http://127.0.0.1:' + gateway.address()!.port + '/api/v1/ai';
      const headers = { authorization: 'Bearer manager-key-fixture', 'content-type': 'application/json' };
      const { credentials: [slot] } = await (await realFetch(base + '/credentials', { headers })).json();
      const saved = await realFetch(base + '/credentials/gemini', {
        headers, method: 'PUT', body: JSON.stringify({ expectedRevision: slot.revision, secret: credential }),
      });
      expect(saved.status).toBe(200);
      const catalog = base + '/models/discovery/gemini';
      const refresh = () => realFetch(catalog, { headers, method: 'POST' });
      expect(await (await refresh()).json()).toMatchObject({
        status: 'listed', models: [{ id: 'gemini-fixture', verification: 'listed-by-provider', entitlement: 'unknown' }],
      });
      const rejected = await refresh();
      expect(rejected.status).toBe(502);
      expect(await rejected.json()).toEqual({ error: 'provider-discovery-unavailable', reason: 'authentication-rejected' });
      expect(await (await realFetch(catalog, { headers })).json()).toMatchObject({
        status: 'unchecked', checkedAt: null, models: [], complete: null,
      });
      expect(seen).toEqual([
        ['GET', '/v1beta/models?pageSize=100', true],
        ['GET', '/v1beta/models?pageSize=100', true],
        ['GET', '/v1beta/models?pageSize=100&pageToken=next', true],
      ]);
    } finally {
      await gateway.stop();
      fixture.closeAllConnections();
      await new Promise<void>(resolve => fixture.close(() => resolve()));
    }
  });
});
