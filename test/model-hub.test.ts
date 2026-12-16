import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { beginLocalBootstrap } from '../src/setup/local-bootstrap.js';
import { EnvProvider } from '../src/secrets/index.js';
import { hashApiKey } from '../src/auth/middleware.js';
import { loadConfig, validateConfig } from '../src/config/loader.js';
import type { GatewayConfig } from '../src/utils/types.js';

const env = 'SIGILRAIL_PROVIDER_OPENAI_TEST';
const providerKey = 'fixture-provider-credential';
const auth: GatewayConfig['auth'] = {
  strategy: 'api-key',
  apiKeys: [
    { name: 'model', key: 'allowed-gateway-key' },
    { name: 'other', key: 'other-gateway-key' },
    { name: 'scoped', key: 'scoped-gateway-key', tools: ['read-only'] },
  ],
};
const hub = { openai: { apiKeyEnv: env, models: ['configured-test-model'], clientIds: ['key:model'], timeoutMs: 1000 } };
const cfg: GatewayConfig = { host: '127.0.0.1', port: 0, auth, servers: [], modelHub: hub, logLevel: 'error' };
const claudeEnv = 'SIGILRAIL_PROVIDER_ANTHROPIC_TEST';
const geminiEnv = 'SIGILRAIL_PROVIDER_GEMINI_TEST';
const claudeKey = 'fixture-anthropic-credential';
const geminiKey = 'fixture-gemini-credential';
const multiple = {
  ...hub,
  anthropic: { ...hub.openai, apiKeyEnv: claudeEnv, clientIds: ['key:other'] },
  gemini: { ...hub.openai, apiKeyEnv: geminiEnv },
};
const managerKey = 'credential-fixture-manager-key';
const managerAuth: GatewayConfig['auth'] = {
  ...auth,
  apiKeys: [...(auth?.apiKeys ?? []), { name: 'manager', key: managerKey }],
};
const managed: GatewayConfig['modelHub'] = {
  openai: { credentialSource: 'managed-memory', models: hub.openai.models, clientIds: ['key:model'] },
  credentialManagement: { mode: 'memory', managerClientIds: ['key:manager'] },
};
const input = { provider: 'openai', model: 'configured-test-model', input: 'isolated text fixture' };
const originalFetch = fetch;

describe('Model Hub experimental OpenAI text runtime', () => {
  let gateway: Gateway | undefined;
  let provider: Server | undefined;
  let seen: Array<{ path: string; auth: string | undefined; body: Record<string, unknown> }>;
  let headersSeen: import('node:http').IncomingHttpHeaders[];
  let responseStatus = 200;
  let responseBody: unknown;
  let responseDelay = 0;
  let responseHeaders: Record<string, string> = {};
  async function start(config: GatewayConfig = cfg): Promise<string> {
    seen = []; headersSeen = [];
    vi.stubEnv(env, providerKey); vi.stubEnv(claudeEnv, claudeKey); vi.stubEnv(geminiEnv, geminiKey);
    responseStatus = 200; responseDelay = 0; responseHeaders = {};
    responseBody = {
      object: 'response', status: 'completed', model: 'resolved-test-model-01',
      output: [
        { type: 'reasoning', summary: [{ text: 'not-part-of-the-response' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'response text' }] },
      ],
      usage: { input_tokens: 10, output_tokens: 6, total_tokens: 16, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 2 } },
    };
    provider = createServer((req, res) => {
      const body: Buffer[] = [];
      req.on('data', chunk => body.push(chunk));
      req.on('end', () => {
        headersSeen.push(req.headers);
        seen.push({ path: req.url!, auth: req.headers.authorization, body: body.length ? JSON.parse(Buffer.concat(body).toString('utf8')) : {} });
        const send = () => res.writeHead(responseStatus, { 'content-type': 'application/json', ...responseHeaders }).end(JSON.stringify(responseBody));
        if (responseDelay) {
          const t = setTimeout(send, responseDelay);
          res.on('close', () => clearTimeout(t));
        } else send();
      });
    });
    await new Promise<void>(resolve => provider!.listen(0, '127.0.0.1', resolve));
    const fixture = 'http://127.0.0.1:' + (provider.address() as AddressInfo).port;
    vi.spyOn(globalThis, 'fetch').mockImplementation((target, options) => {
      const url = String(target);
      if (['https://api.openai.com/v1/responses', 'https://api.openai.com/v1/models', 'https://api.anthropic.com/v1/messages',
        'https://generativelanguage.googleapis.com/v1beta/models/configured-test-model:generateContent'].includes(url)) {
        // Only the test's fixed official endpoint is routed to this real HTTP fixture.
        return originalFetch(fixture + new URL(url).pathname, options);
      }
      throw new Error('Unapproved provider destination');
    });
    gateway = new Gateway(config);
    await gateway.start();
    return 'http://127.0.0.1:' + gateway.address()!.port + '/api/v1/ai';
  }
  const headers = (key = 'allowed-gateway-key') => ({ authorization: 'Bearer ' + key, 'content-type': 'application/json' });
  const call = (url: string, value: unknown = input, key?: string, init?: RequestInit) =>
    originalFetch(url + '/inference', { method: 'POST', headers: headers(key), body: JSON.stringify(value), ...init });
  afterEach(async () => {
    await gateway?.stop(); gateway = undefined;
    if (provider) {
      provider.closeAllConnections();
      await new Promise<void>((resolve, reject) => provider!.close(err => err ? reject(err) : resolve()));
      provider = undefined;
    }
    vi.restoreAllMocks(); vi.unstubAllEnvs();
  });

  it('accepts only version-13 schema-bound config, unique exact IDs and named environment secret references', () => {
    const common = { servers: [], host: cfg.host, port: 3000,
      auth: { strategy: 'api-key', apiKeys: [{ name: 'model', key: 'allowed-gateway-key' }] } };
    expect(validateConfig({ version: 13, ...common, modelHub: hub }).modelHub).toEqual(hub);
    const invalid = [
      { openai: { ...hub.openai, apiKeyEnv: 'plaintext-provider-key' } },
      { openai: { ...hub.openai, models: ['gpt-*'] } },
      { openai: { ...hub.openai, models: ['a', 'a'] } },
      { openai: { ...hub.openai, url: 'https://example.test' } },
    ];
    invalid.push({} as typeof hub,
      { ...multiple, gemini: { ...multiple.gemini, apiKeyEnv: claudeEnv } },
      { ...multiple, gemini: { ...multiple.gemini, models: ['configured-test-model:other-method'] } });
    for (const modelHub of invalid) expect(() => validateConfig({ version: 13, ...common, modelHub })).toThrow();
    expect(() => validateConfig({ version: 12, ...common, modelHub: hub })).toThrow();
  });

  it('lists only operator-configured models and invokes the real HTTP fixture without forwarding gateway credentials', async () => {
    const url = await start();
    const listed = await originalFetch(url + '/models', { headers: headers() });
    expect(listed.headers.get('cache-control')).toBe('no-store');
    expect(await listed.json()).toEqual({ models: [{ provider: 'openai', id: input.model, modalities: ['text'], verification: 'operator-configured' }] });
    const answer = await call(url);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({
      provider: 'openai', status: 'completed', requestedModel: input.model, actualModel: 'resolved-test-model-01', text: 'response text',
      usage: { inputTokens: 10, outputTokens: 6, totalTokens: 16, reasoningTokens: 2, cachedInputTokens: 4, cacheWriteTokens: null },
    });
    expect(seen).toEqual([{ path: '/v1/responses', auth: 'Bearer ' + providerKey,
      body: { model: input.model, input: input.input, max_output_tokens: 1024, store: false } }]);
  });

  it.skipIf(process.platform==='win32')('honors only the browser-accepted local profile and requires its deployment credential', async () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'model-setup-'));
    const setup = await beginLocalBootstrap(dir, 'openai/' + input.model);
    try {
      const key = 'sr-local-' + randomBytes(32).toString('base64url');
      const installed = await originalFetch(setup.url + '/setup', {
        method: 'POST', headers: { origin: setup.url, 'content-type': 'application/json' },
        body: JSON.stringify({ code: setup.code, verifier: hashApiKey(key), modelHubPreview: 'enable' }),
      });
      expect(installed.status).toBe(201);
      const slot = 'SIGILRAIL_PROVIDER_OPENAI_API_KEY';
      vi.stubEnv(slot, undefined);
      const url = await start({ ...await loadConfig(await setup.result), port: 0, logLevel: 'error' });
      expect((await originalFetch(url + '/models')).status).toBe(401);
      const list = await originalFetch(url + '/models', { headers: headers(key) });
      expect(await list.json()).toEqual({ models: [{ provider: input.provider, id: input.model, modalities: ['text'], verification: 'operator-configured' }] });
      for (const endpoint of [url + '/credentials', url + '/keys', new URL('/v1/models', url).href]) {
        expect((await originalFetch(endpoint, { headers: headers(key) })).status).toBe(404);
      }
      const missing = await call(url, input, key);
      expect(missing.status).toBe(503);
      expect(await missing.json()).toMatchObject({ error: 'provider-credential-unavailable', status: 'not-dispatched' });
      vi.stubEnv(slot, providerKey);
      expect((await call(url, { ...input, model: 'not-selected' }, key)).status).toBe(403);
      expect(seen).toHaveLength(0);
      expect((await call(url, input, key)).status).toBe(200);
      expect(seen).toEqual([{ path: '/v1/responses', auth: 'Bearer ' + providerKey,
        body: { model: input.model, input: input.input, max_output_tokens: 1024, store: false } }]);
    } finally {
      void setup.result.catch(() => undefined);
      setup.cancel();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('offers catalog modes on request only for the current caller’s configured text models', async () => {
    const url = await start({...cfg,auth:managerAuth,modelHub:{
      ...managed, openaiCompatibleCatalog:true, qwen:{ ...hub.openai, apiKeyEnv:claudeEnv, clientIds:['key:other'] },
      gemini:{ ...hub.openai, apiKeyEnv:geminiEnv },
    }});
    const get = (key?:string) => originalFetch(url+'/models',{headers:{...headers(key),'X-Sigilrail-Onboarding':'1'}});
    const model = {id:input.model,modalities:['text'],verification:'operator-configured'};
    const caller = await get();
    expect(caller.headers.get('cache-control')).toBe('no-store');
    expect(caller.headers.get('vary')).toMatch(/X-Sigilrail-Onboarding/i);
    expect(await caller.json()).toEqual({models:[
      {...model,provider:'openai',catalog:'provider'}, {...model,provider:'gemini',catalog:'provider'},
    ]});
    expect(await (await get('other-gateway-key')).json()).toEqual({models:[{...model,provider:'qwen',catalog:'manual'}]});
    for (const key of [managerKey,'scoped-gateway-key']) {
      const denied = await get(key);
      expect(denied.status).toBe(403);
      expect(await denied.json()).not.toHaveProperty('models');
    }
    const plain = await originalFetch(url+'/models',{headers:headers()});
    expect(await plain.json()).toEqual({models:[{...model,provider:'openai'},{...model,provider:'gemini'}]});
    const sdk = new URL('/v1/models',url);
    const ordinary = await originalFetch(sdk,{headers:headers()});
    const hinted = await originalFetch(sdk,{headers:{...headers(),'X-Sigilrail-Onboarding':'1'}});
    expect(hinted.status).toBe(200);
    expect(await hinted.json()).toEqual(await ordinary.json());
    expect(seen).toHaveLength(0);
  });

  it('refreshes OpenAI model observations through the official GET contract without granting access', async () => {
    const url = await start();
    const discovery = url + '/models/discovery/openai';
    const refresh = (key?: string) => originalFetch(discovery, { method: 'POST', headers: headers(key) });
    expect(await (await originalFetch(discovery, { headers: headers() })).json())
      .toEqual({ provider: 'openai', status: 'unchecked', checkedAt: null, models: [] });
    expect((await refresh('other-gateway-key')).status).toBe(403);
    expect((await originalFetch(discovery + '?url=https://another.invalid/', { method: 'POST', headers: headers() })).status).toBe(400);
    expect(seen).toHaveLength(0);

    responseBody = { object: 'list', data: [
      { object: 'model', id: 'configured-test-model' },
      { object: 'model', id: 'private-unconfigured-model', owned_by: 'private-project' },
      { object: 'model', id: 'configured-test-model' },
      { object: 'model', id: providerKey },
    ] };
    const response = await refresh();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const snapshot = await response.json();
    expect(snapshot).toEqual({ provider: 'openai', status: 'listed', checkedAt: expect.any(String),
      models: [{ id: 'configured-test-model', verification: 'listed-by-provider', entitlement: 'unknown' }] });
    expect(seen[0]).toMatchObject({ path: '/v1/models', auth: 'Bearer ' + providerKey });
    expect(vi.mocked(fetch)).toHaveBeenCalledWith('https://api.openai.com/v1/models', expect.objectContaining({
      method: 'GET', redirect: 'manual',
    }));
    expect(vi.mocked(fetch).mock.calls[0]?.[1]).not.toHaveProperty('body');
    expect(await (await originalFetch(discovery, { headers: headers() })).json()).toEqual(snapshot);
    expect((await call(url, { ...input, model: 'private-unconfigured-model' })).status).toBe(403);
    expect(seen).toHaveLength(1);
    expect(await (await originalFetch(url + '/models', { headers: headers() })).json()).toEqual({
      models: [{ provider: 'openai', id: 'configured-test-model', modalities: ['text'], verification: 'operator-configured' }],
    });

    vi.stubEnv(env, 'replacement-fixture-secret');
    expect(await (await originalFetch(discovery, { headers: headers() })).json())
      .toMatchObject({ status: 'unchecked', models: [] });
  });

  it('bounds discovery response and dispatch, rejects redirects, and does not retain failed refreshes', async () => {
    const url = await start();
    const discovery = url + '/models/discovery/openai';
    const refresh = () => originalFetch(discovery, { method: 'POST', headers: headers() });
    responseBody = { object: 'list', data: [{ object: 'model', id: 'configured-test-model' }] };
    expect((await refresh()).status).toBe(200);
    responseStatus = 302;
    responseHeaders = { location: 'https://ignored.invalid/' };
    expect(await (await refresh()).json()).toEqual({ error: 'provider-discovery-unavailable' });
    expect(await (await originalFetch(discovery, { headers: headers() })).json()).toMatchObject({ status: 'unchecked' });
    responseStatus = 200;
    responseHeaders = {};
    responseBody = { object: 'list', data: [ { object: 'model', id: 'a', ignored: 'x'.repeat(260 * 1024) } ] };
    expect((await refresh()).status).toBe(502);
    responseBody = { object: 'list', data: Array.from({ length: 2049 }, () => ({ object: 'model', id: 'a' })) };
    expect((await refresh()).status).toBe(502);
    responseBody = { object: 'list', data: [] };
    expect((await refresh()).status).toBe(200);
    expect((await refresh()).status).toBe(200);
    expect((await refresh()).status).toBe(429);
    expect((await call(url)).status).toBe(429);
    expect(seen).toHaveLength(6);
  });

  it.each([200, 401])('does not publish an in-flight discovery result (HTTP %i) after the credential changes', async status => {
    const url = await start();
    const discovery = url + '/models/discovery/openai';
    responseStatus = status;
    responseBody = status === 200 ? { object: 'list', data: [{ object: 'model', id: 'configured-test-model' }] }
      : { error: 'rejection of the superseded provider credential' };
    responseDelay = 300;
    const pending = originalFetch(discovery, { method: 'POST', headers: headers() });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect((await originalFetch(discovery, { method: 'POST', headers: headers() })).status).toBe(429);
    vi.stubEnv(env, 'replacement-fixture-secret');
    const obsolete = await pending;
    expect(obsolete.status).toBe(409);
    expect(await obsolete.json()).toEqual({ error: 'discovery-context-changed' });
    expect(await (await originalFetch(discovery, { headers: headers() })).json())
      .toMatchObject({ status: 'unchecked', models: [] });
  });

  it('dispatches Anthropic and Gemini with distinct scoped credentials and native usage', async () => {
    const url = await start({ ...cfg, modelHub: multiple });
    const catalog = async (key?: string) => (await originalFetch(url + '/models', { headers: headers(key) })).json();
    expect((await catalog()).models.map((m: { provider: string }) => m.provider)).toEqual(['openai', 'gemini']);
    expect((await catalog('other-gateway-key')).models.map((m: { provider: string }) => m.provider)).toEqual(['anthropic']);
    const claude = { ...input, provider: 'anthropic' };
    const gemini = { ...input, provider: 'gemini' };
    expect((await call(url, claude)).status).toBe(403);
    expect((await call(url, gemini, 'other-gateway-key')).status).toBe(403);
    expect(seen).toHaveLength(0);

    responseBody = { type: 'message', role: 'assistant', model: 'actual-claude-test', stop_reason: 'end_turn',
      content: [{ type: 'thinking', thinking: 'not public' }, { type: 'text', text: 'Claude text' }],
      usage: { input_tokens: 10, output_tokens: 6, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 } };
    expect(await (await call(url, claude, 'other-gateway-key')).json()).toMatchObject({
      provider: 'anthropic', actualModel: 'actual-claude-test', status: 'completed', text: 'Claude text',
      usage: { inputTokens: 16, outputTokens: 6, totalTokens: 22, cacheReadTokens: 4, cacheWriteTokens: 2 },
    });
    expect(seen[0]).toEqual({ path: '/v1/messages', auth: undefined,
      body: { model: input.model, max_tokens: 1024, messages: [{ role: 'user', content: input.input }] } });
    expect(headersSeen[0]).toMatchObject({ 'x-api-key': claudeKey, 'anthropic-version': '2023-06-01' });
    expect(headersSeen[0]?.['x-goog-api-key']).toBeUndefined();

    responseBody = { modelVersion: 'actual-gemini-test', candidates: [{ finishReason: 'STOP', content: { role: 'model',
      parts: [{ text: 'not public', thought: true }, { text: 'Gemini text ' + geminiKey }] } }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 4, thoughtsTokenCount: 3, totalTokenCount: 27 } };
    expect(await (await call(url, gemini)).json()).toMatchObject({
      provider: 'gemini', actualModel: 'actual-gemini-test', status: 'completed', text: 'Gemini text [REDACTED]',
      usage: { inputTokens: 20, outputTokens: 7, reasoningTokens: 3, totalTokens: 27 },
    });
    expect(seen[1]).toEqual({ path: '/v1beta/models/configured-test-model:generateContent', auth: undefined,
      body: { contents: [{ role: 'user', parts: [{ text: input.input }] }], generationConfig: { maxOutputTokens: 1024, candidateCount: 1 } } });
    expect(headersSeen[1]?.['x-goog-api-key']).toBe(geminiKey);
    expect(headersSeen[1]?.['x-api-key']).toBeUndefined();
    responseBody = { promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 12, totalTokenCount: 12 } };
    expect(await (await call(url, gemini)).json()).toMatchObject({ status: 'failed', usage: { totalTokens: 12 } });
    expect(seen).toHaveLength(3);
  });

  it.each(['native', 'sdk'])('requires the current environment credential at %s dispatch', async surface => {
    const url = await start({...cfg, modelHub: {...hub, openaiCompatibleCatalog:true, openaiCompatibleInference:true}});
    const fresh = 'rotated-fixture-provider-key';
    const submit = () => surface === 'native' ? call(url)
      : originalFetch(new URL('/v1/responses', url), { method:'POST', headers:headers(),
          body:JSON.stringify({model:'openai/'+input.model,input:input.input}) });
    const read = EnvProvider.prototype.read;
    // Keep the real lookup; schedule a normal provider key rotation before it returns.
    vi.spyOn(EnvProvider.prototype, 'read').mockImplementationOnce(async function(this: EnvProvider, ref) {
      const current = await read.call(this, ref);
      vi.stubEnv(env, fresh);
      return current;
    });
    const changed = await submit();
    expect(changed.status).toBe(503);
    expect(await changed.json()).toEqual({error:'provider-credential-unavailable',status:'not-dispatched'});
    expect(seen).toHaveLength(0);
    expect((await submit()).status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.auth).toBe('Bearer '+fresh);
  });

  it('allows a single configured non-OpenAI adapter and rejects exposing its secret to MCP', async () => {
    const googleOnly = { ...cfg, modelHub: { gemini: multiple.gemini } };
    gateway = new Gateway({ ...googleOnly, security: { stdioEnvPassthrough: [geminiEnv] } });
    await expect(gateway.start()).rejects.toThrow('must not be shared');
    await gateway.stop();
    const url = await start(googleOnly);
    expect((await call(url)).status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it('requires explicit memory mode, exactly one source, and nonoverlapping identities', () => {
    const common = { version: 13, servers: [], port: 3000, host: cfg.host, auth: { strategy: 'api-key', apiKeys: [{name: 'model', key: 'allowed-gateway-key'}, {name: 'manager', key: managerKey}] } };
    expect(validateConfig({ ...common, modelHub: managed }).modelHub).toEqual(managed);
    for (const modelHub of [
      { openai: managed.openai },
      { ...managed, openai: { ...managed.openai, apiKeyEnv: env } },
      { ...managed, openai: { ...managed.openai, clientIds: ['key:manager'] } },
      { ...managed, openai: hub.openai },
    ]) expect(() => validateConfig({ ...common, modelHub })).toThrow();
  });

  it('provisions, rotates and removes a memory credential through separate manager authorization', async () => {
    const url = await start({ ...cfg, auth: managerAuth, modelHub: managed });
    const path = url + '/credentials';
    const list = (key = managerKey) => originalFetch(path, { headers: headers(key) });
    const edit = (value: unknown, key = managerKey, method = 'PUT') =>
      originalFetch(path + '/openai', { method, headers: headers(key), body: JSON.stringify(value) });
    const e1 = 'fixture-managed-credential-one';
    const e2 = 'fixture-managed-credential-two';
    expect((await list('allowed-gateway-key')).status).toBe(403);
    expect((await call(url, input, managerKey)).status).toBe(403);
    expect(await (await call(url)).json()).toMatchObject({ error: 'provider-credential-unavailable' });
    expect(seen).toHaveLength(0);
    const listed = await list();
    expect(listed.headers.get('cache-control')).toBe('no-store');
    const before = (await listed.json()).credentials[0];
    expect(before).toEqual({ provider: 'openai', configured: false, revision: expect.any(String) });
    expect((await edit({ expectedRevision: before.revision, secret: e1 }, 'allowed-gateway-key')).status).toBe(403);
    expect((await edit({ expectedRevision: before.revision, secret: managerKey })).status).toBe(400);
    const first = await (await edit({ expectedRevision: before.revision, secret: e1 })).json();
    expect(first).toEqual({ provider: 'openai', configured: true, revision: expect.any(String) });
    expect(first.revision).not.toBe(before.revision);
    expect((await edit({ expectedRevision: before.revision, secret: e2 })).status).toBe(409);
    expect((await call(url)).status).toBe(200);
    expect(seen[0]?.auth).toBe('Bearer ' + e1);

    // Competing updates based on one revision may not both succeed.
    const writes = await Promise.all([edit({ expectedRevision: first.revision, secret: e2 }),
      edit({ expectedRevision: first.revision, secret: e2 })]);
    expect(writes.map(r => r.status).sort()).toEqual([200, 409]);
    const second = await writes.find(r => r.ok)!.json();
    expect((await call(url)).status).toBe(200);
    expect(seen[1]?.auth).toBe('Bearer ' + e2);
    expect(await (await edit({ expectedRevision: second.revision }, managerKey, 'DELETE')).json())
      .toEqual({ provider: 'openai', configured: false, revision: expect.any(String) });
    expect(await (await call(url)).json()).toMatchObject({ error: 'provider-credential-unavailable' });
    expect(seen).toHaveLength(2);
  });

  it('does not expose or retain temporary keys across new Gateway instances', async () => {
    const config = { ...cfg, auth: managerAuth, modelHub: managed };
    const url = await start(config);
    const manage = { headers: headers(managerKey) };
    const path = url + '/credentials';
    const first = (await (await originalFetch(path, manage)).json()).credentials[0];
    const inserted = await originalFetch(path + '/openai', { ...manage, method: 'PUT',
      body: JSON.stringify({ expectedRevision: first.revision, secret: providerKey }) });
    const installed = await inserted.json();
    expect(installed.configured).toBe(true);
    await gateway!.stop();
    gateway = new Gateway(config);
    await gateway.start();
    const restarted = 'http://127.0.0.1:' + gateway.address()!.port + '/api/v1/ai';
    const newStatus = (await (await originalFetch(restarted + '/credentials', manage)).json()).credentials[0];
    expect(newStatus.configured).toBe(false);
    expect(newStatus.revision).not.toBe(installed.revision);
    expect((await originalFetch(restarted + '/credentials/openai', { ...manage, method: 'PUT',
      body: JSON.stringify({ expectedRevision: installed.revision, secret: providerKey }) })).status).toBe(409);
    expect((await call(restarted)).status).toBe(503);
    expect(seen).toHaveLength(0);
  });

  it('does not manage environment slots or accept cross-origin requests', async () => {
    const url = await start({ ...cfg, auth: managerAuth, modelHub: { ...managed, anthropic: multiple.anthropic },
      cors: { origins: ['https://fixture.example'] } });
    const path = url + '/credentials';
    expect((await originalFetch(path, { headers: { ...headers(managerKey), origin: 'https://fixture.example' } })).status).toBe(403);
    const listed = (await (await originalFetch(path, { headers: headers(managerKey) })).json()).credentials;
    expect(listed.map((entry: { provider: string }) => entry.provider)).toEqual(['openai']);
    expect((await originalFetch(path + '/anthropic', { method: 'PUT', headers: headers(managerKey),
      body: JSON.stringify({ expectedRevision: listed[0].revision, secret: providerKey }) })).status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it('refuses unauthenticated, disallowed, and restricted identities; caller headers and fields cannot grant access', async () => {
    const useScoped = { ...hub, openai: { ...hub.openai, clientIds: ['key:model', 'key:scoped'] } };
    const url = await start({ ...cfg, modelHub: useScoped });
    expect((await call(url, input, 'invalid')).status).toBe(401);
    expect((await call(url, input, 'other-gateway-key', { headers: { ...headers('other-gateway-key'), 'x-client-id': 'key:model' } })).status).toBe(403);
    expect((await call(url, input, 'scoped-gateway-key')).status).toBe(403);
    expect((await call(url, { ...input, clientId: 'key:model' })).status).toBe(400);
    expect((await call(url, { ...input, model: 'unconfigured-model' })).status).toBe(403);
    expect((await call(url, { ...input, input: '中'.repeat(3000) })).status).toBe(400);
    expect((await call(url, { ...input, input: 'a'.repeat(20 * 1024) })).status).toBe(413);
    expect((await call(url, input, undefined, { headers: { ...headers(), 'content-type': 'text/plain' } })).status).toBe(415);
    expect(seen).toHaveLength(0);
  });

  it('enforces its own same-origin loopback boundary and a stricter gateway body bound', async () => {
    const url = await start({ ...cfg, cors: { origins: ['https://fixture.example'] }, security: { maxBodyBytes: 128 } });
    expect((await call(url, input, undefined, { headers: { ...headers(), origin: 'https://fixture.example' } })).status).toBe(403);
    expect((await call(url, input, undefined, { headers: { ...headers(), 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect((await call(url, { ...input, input: 'a'.repeat(100) })).status).toBe(413);
    expect((await call(url, input, undefined, { headers: { ...headers(), origin: new URL(url).origin, 'sec-fetch-site': 'same-origin' } })).status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it('refuses provider environment passthrough before starting or reloading MCP peers', async () => {
    gateway = new Gateway({ ...cfg, security: { stdioEnvPassthrough: ['SIGILRAIL_PROVIDER_*'] } });
    await expect(gateway.start()).rejects.toThrow('must not be shared');
    await gateway.stop();
    const url = await start();
    await expect(gateway!.reload({ ...cfg, security: { stdioEnvPassthrough: [env] } })).rejects.toThrow('must not be shared');
    await expect(gateway!.reload({ ...cfg, servers: [{ id: 'm', name: 'fixture', transport: 'stdio', command: 'node',
      env: { KEY: '\${SIGILRAIL_PROVIDER_OPENAI_TEST}' } }] })).rejects.toThrow('must not be shared');
    expect((await call(url)).status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it('refuses tenant configurations and missing provider credentials without dispatch', async () => {
    const url = await start();
    vi.stubEnv(env, undefined);
    expect(await (await call(url)).json()).toMatchObject({ error: 'provider-credential-unavailable', status: 'not-dispatched' });
    await gateway!.reload({ ...cfg, tenants: [{ id: 'alpha', servers: [], members: [{ client: 'key:model', role: 'owner' }] }] });
    expect((await call(url)).status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it('is disabled by default and cannot hot-enable the optional route', async () => {
    const url = await start({ ...cfg, modelHub: undefined });
    expect((await call(url)).status).toBe(404);
    await expect(gateway!.reload(cfg)).rejects.toThrow('Model Hub settings require restart');
    expect(seen).toHaveLength(0);
  });

  it('reverifies the live gateway key after reload and refuses stale credentials', async () => {
    const url = await start();
    await gateway!.reload({ ...cfg, auth: { strategy: 'api-key', apiKeys: [{ name: 'model', key: 'rotated-gateway-key' }] } });
    expect((await call(url)).status).toBe(401);
    expect((await call(url, input, 'rotated-gateway-key')).status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it('does not follow redirects, forward diagnostics, or retry ambiguous outcomes', async () => {
    const url = await start();
    responseStatus = 302;
    responseHeaders = { location: 'https://example.test/never-contact' };
    responseBody = { error: 'raw provider trace ' + providerKey };
    const result = await call(url);
    expect(result.status).toBe(502);
    const data = await result.text();
    expect(JSON.parse(data)).toMatchObject({ status: 'unknown', error: 'provider-outcome-unknown' });
    expect(data).not.toContain(providerKey);
    expect(data).not.toContain('never-contact');
    expect(seen).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);

    responseHeaders = {};
    responseStatus = 500;
    expect(await (await call(url)).json()).toMatchObject({ status: 'unknown' });
    responseStatus = 429;
    expect(await (await call(url)).json()).toMatchObject({ status: 'failed', error: 'provider-rejected' });
    expect(seen).toHaveLength(3);
  });

  it('caps response size, drops hidden content and keeps reported usage on known provider failure', async () => {
    const url = await start();
    responseBody = { text: 'a'.repeat(300 * 1024) };
    expect(await (await call(url)).json()).toMatchObject({ status: 'unknown' });
    responseBody = { object: 'response', status: 'failed', usage: { input_tokens: 14, output_tokens: 0 }, error: providerKey };
    const failed = await (await call(url)).text();
    expect(JSON.parse(failed)).toMatchObject({ status: 'failed', usage: { totalTokens: 14 } });
    expect(failed).not.toContain(providerKey);
    responseBody = { object: 'response', status: 'incomplete', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: providerKey }] }] };
    expect(await (await call(url)).json()).toMatchObject({ status: 'incomplete', text: '[REDACTED]', actualModel: null, usage: { totalTokens: null } });
  });

  it('treats a timeout after request receipt as unknown and never replays automatically', async () => {
    const url = await start();
    responseDelay = 2000;
    const result = await call(url);
    expect(result.status).toBe(504);
    expect(await result.json()).toMatchObject({ status: 'unknown', error: 'provider-outcome-unknown' });
    expect(seen).toHaveLength(1);
  });

  it('fails closed at the per-process model dispatch rate cap', async () => {
    const url = await start();
    for (let i = 0; i < 6; i++) expect((await call(url)).status).toBe(200);
    const limited = await call(url);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ error: 'model-hub-capacity', status: 'not-dispatched' });
    expect(seen).toHaveLength(6);
  });
});
