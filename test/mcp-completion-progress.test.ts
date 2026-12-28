import { createHash, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CompleteRequestSchema, type CompleteRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { expect, it } from 'vitest';
import { validateConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { startStreamableHttpServer } from './fixtures/remote-servers.js';

it('relays opt-in progress for prompt and resource-template completions and keeps cancellation request-local', async () => {
  const uriTemplate = 'fixture://editor/project/{asset}';
  const calls: Array<{ ref: CompleteRequest['params']['ref']; value: string; project?: string; token?: string | number }> = [];
  let resourceReads = 0, promptReads = 0;
  const cancelled = Promise.withResolvers<void>();
  const upstream = await startStreamableHttpServer({
    buildServer: () => {
      const fixture = new McpServer({ name: 'editor-completion-fixture', version: '1' }, {
        capabilities: { completions: {} },
      });
      fixture.registerPrompt('layout', { argsSchema: { asset: z.string() } }, ({ asset }) => {
        promptReads++;
        return { messages: [{ role: 'user', content: { type: 'text', text: asset } }] };
      });
      fixture.registerResource('project', new ResourceTemplate(uriTemplate, { list: undefined }), {}, async uri => {
        resourceReads++;
        return { contents: [{ uri: uri.href, text: 'synthetic project asset' }] };
      });
      fixture.server.setRequestHandler(CompleteRequestSchema, async ({ params }, extra) => {
        const { ref, argument, context } = params;
        const token = extra._meta?.progressToken;
        const label = ref.type === 'ref/prompt' ? 'layout' : 'asset';
        calls.push({ ref, value: argument.value, project: context?.arguments?.project, token });
        const end = Promise.withResolvers<void>();
        if (argument.value === 'slow') {
          extra.signal.addEventListener('abort', () => { cancelled.resolve(); end.resolve(); }, { once: true });
        }
        if (token !== undefined) {
          await extra.sendNotification({ method: 'notifications/progress', params: {
            progressToken: token, progress: 1, total: 2, message: label,
          } });
        }
        if (argument.value === 'slow') await end.promise;
        return { completion: { values: [label + '-preview'], total: 1, hasMore: false } };
      });
      return fixture;
    },
  });
  const key = randomBytes(32).toString('base64url');
  const hash = 'sha256:' + createHash('sha256').update(key).digest('hex');
  let gateway: Gateway | undefined;
  const client = new Client({ name: 'editor-completion-client', version: '1' });
  const prompt = {
    ref: { type: 'ref/prompt', name: 'editor__layout' },
    argument: { name: 'asset', value: 'pre' },
    context: { arguments: { project: 'synthetic' } },
  } satisfies CompleteRequest['params'];
  const resource = {
    ...prompt, ref: { type: 'ref/resource', uri: uriTemplate },
  } satisfies CompleteRequest['params'];
  const updates: Array<{ progress: number; total?: number; message?: string }> = [];
  try {
    gateway = new Gateway({ ...validateConfig({
      version: 13, host: '127.0.0.1',
      auth: { strategy: 'api-key', apiKeys: [{ name: 'completion-client', key: hash, scope: { servers: ['editor'] } }] },
      mcp: { toolNaming: 'prefix', allowedOrigins: [] },
      servers: [{ id: 'editor', name: 'Editor completion fixture', transport: 'streamable-http', url: upstream.url, timeoutMs: 5000 }],
    }), port: 0, logLevel: 'error' });
    await gateway.start();
    const url = new URL('http://127.0.0.1:' + gateway.address()!.port + '/mcp');
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: 'Bearer ' + key } } }));
    expect((await client.listPrompts()).prompts.map(p => p.name)).toEqual(['editor__layout']);
    expect((await client.listResourceTemplates()).resourceTemplates.map(t => t.uriTemplate)).toEqual([uriTemplate]);

    await expect(client.complete(prompt, { onprogress: p => { updates.push(p); } }))
      .resolves.toMatchObject({ completion: { values: ['layout-preview'], total: 1, hasMore: false } });
    expect(updates).toEqual([{ progress: 1, total: 2, message: 'layout' }]);
    expect(calls[0]).toEqual({
      ref: { type: 'ref/prompt', name: 'layout' }, value: 'pre', project: 'synthetic', token: expect.stringMatching(/^mcp-gateway-/),
    });
    updates.length = 0;
    await expect(client.complete(resource, { onprogress: p => { updates.push(p); } }))
      .resolves.toMatchObject({ completion: { values: ['asset-preview'], total: 1, hasMore: false } });
    expect(updates).toEqual([{ progress: 1, total: 2, message: 'asset' }]);
    expect(calls[1]).toEqual({
      ref: resource.ref, value: 'pre', project: 'synthetic', token: expect.stringMatching(/^mcp-gateway-/),
    });
    expect(calls[1]?.token).not.toBe(calls[0]?.token);
    await expect(client.complete(prompt)).resolves.toMatchObject({ completion: { values: ['layout-preview'] } });
    expect(calls[2]?.token).toBeUndefined();

    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const pending = client.complete({ ...resource, argument: { name: 'asset', value: 'slow' } }, {
      signal: controller.signal, onprogress: () => { started.resolve(); },
    });
    try {
      await Promise.race([started.promise, pending]);
      expect(calls[3]?.token).toMatch(/^mcp-gateway-/);
      controller.abort();
      await expect(pending).rejects.toThrow();
      const observed = await Promise.race([
        cancelled.promise.then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1500).unref()),
      ]);
      expect(observed).toBe(true);
      await client.ping();
      expect(calls).toHaveLength(4);
    } finally { controller.abort(); }

    // The modern stateless envelope keeps the caller's progress token.
    const version = '2026-07-28';
    const modern = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        'mcp-protocol-version': version, 'mcp-method': 'completion/complete',
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'completion/complete', id: 33, params: { ...prompt, _meta: {
        'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientInfo': { name: 'completion-progress-check', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
        progressToken: 'layout-completion',
      } } }),
    });
    expect(modern.status).toBe(200);
    expect(modern.headers.get('content-type')).toContain('text/event-stream');
    expect(modern.headers.get('mcp-session-id')).toBeNull();
    const packets = (await modern.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    expect(packets).toEqual([
      { jsonrpc: '2.0', method: 'notifications/progress', params: {
        progressToken: 'layout-completion', progress: 1, total: 2, message: 'layout',
      } },
      expect.objectContaining({ id: 33, result: expect.objectContaining({
        resultType: 'complete', completion: { values: ['layout-preview'], total: 1, hasMore: false },
      }) }),
    ]);
    expect(calls).toHaveLength(5);
    expect(calls[4]?.token).toMatch(/^mcp-gateway-/);
    expect(calls[4]?.token).not.toBe('layout-completion');
    expect(resourceReads).toBe(0);
    expect(promptReads).toBe(0);
  } finally {
    await client.close();
    await gateway?.stop();
    await upstream.close();
  }
}, 15_000);
