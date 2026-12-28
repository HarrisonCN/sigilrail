import { describe, it, expect, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  ResourceListChangedNotificationSchema,
  PromptListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { Gateway } from '../src/gateway/index.js';
import { dedupeResources, matchesUriTemplate, routeResource } from '../src/mcp/catalog.js';
import type { GatewayConfig, ResourceInfo } from '../src/utils/types.js';
import { logger } from '../src/utils/logger.js';
import { startSseServer, startStreamableHttpServer, type RemoteServer } from './fixtures/remote-servers.js';

logger.setLevel('error');

describe('catalog helpers', () => {
  const r = (serverId: string, uri: string): ResourceInfo => ({ serverId, serverName: serverId, uri, name: uri });

  it('dedupes resources by URI, lowest server id first', () => {
    expect(dedupeResources([r('b', 'x://1'), r('a', 'x://1'), r('b', 'x://2')]).map((x) => `${x.serverId}:${x.uri}`)).toEqual([
      'a:x://1',
      'b:x://2',
    ]);
  });

  it('matches RFC 6570 templates', () => {
    expect(matchesUriTemplate('notes://{id}', 'notes://42')).toBe(true);
    expect(matchesUriTemplate('notes://{id}', 'notes://42/x')).toBe(false);
    expect(matchesUriTemplate('file:///{+path}', 'file:///a/b.txt')).toBe(true);
    expect(matchesUriTemplate('search://q{?term,page}', 'search://q?term=a&page=2')).toBe(true);
    expect(matchesUriTemplate('a.b://{x}', 'aXb://1')).toBe(false); // literal dots are escaped
    expect(matchesUriTemplate('x://{/seg}', 'x:///a/b')).toBe(true);
  });

  it('routes by exact URI, then template, then the only resource server', () => {
    const t = [{ serverId: 'b', serverName: 'b', uriTemplate: 'notes://{id}', name: 'n' }];
    expect(routeResource('x://1', [r('a', 'x://1')], t, ['a', 'b'])).toBe('a');
    expect(routeResource('notes://9', [], t, ['a', 'b'])).toBe('b');
    expect(routeResource('other://1', [], [], ['a'])).toBe('a');
    expect(routeResource('other://1', [], [], ['a', 'b'])).toBeUndefined();
  });
});

let gw: Gateway | undefined;
let remotes: RemoteServer[] = [];
let clients: Client[] = [];
afterEach(async () => {
  for (const c of clients) await c.close().catch(() => {});
  clients = [];
  await gw?.stop();
  gw = undefined;
  for (const x of remotes) await x.close();
  remotes = [];
});

async function setup(extra: Partial<GatewayConfig> = {}) {
  const h = await startStreamableHttpServer();
  const s = await startSseServer();
  remotes.push(h, s);
  gw = new Gateway({
    port: 0,
    host: '127.0.0.1',
    logLevel: 'error',
    monitor: { requestLog: false },
    servers: [
      { id: 'h', name: 'H', transport: 'streamable-http', url: h.url, timeout: 3000 },
      { id: 's', name: 'S', transport: 'sse', url: s.url, timeout: 3000 },
    ],
    ...extra,
  });
  await gw.start();
  return { url: `http://127.0.0.1:${gw.address()!.port}`, h, s };
}

const H = { 'content-type': 'application/json' };
const post = (url: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${url}/api/v1${path}`, { method: 'POST', headers: { ...H, ...headers }, body: JSON.stringify(body) });

describe('resources & prompts on the REST API', () => {
  it('lists, reads and gets', async () => {
    const { url } = await setup();
    const res: any = await (await fetch(`${url}/api/v1/resources`)).json();
    // both servers list docs://readme → one copy, from "h"
    expect(res.resources).toEqual([expect.objectContaining({ uri: 'docs://readme', serverId: 'h', title: 'Readme', mimeType: 'text/plain' })]);
    const tpl: any = await (await fetch(`${url}/api/v1/resources/templates?server=s`)).json();
    expect(tpl.resourceTemplates).toEqual([expect.objectContaining({ uriTemplate: 'notes://{id}', serverId: 's' })]);
    const prompts: any = await (await fetch(`${url}/api/v1/prompts`)).json();
    expect(prompts.prompts.map((p: any) => `${p.serverId}/${p.name}`).sort()).toEqual(['h/greet', 's/greet']);
    expect(prompts.prompts[0].arguments[0]).toMatchObject({ name: 'name', required: true });

    const read = await post(url, '/resources/read', { uri: 'docs://readme' });
    expect(read.status).toBe(200);
    const rb: any = await read.json();
    expect(rb).toMatchObject({ server: 'h', uri: 'docs://readme' });
    expect(rb.result.contents[0].text).toBe('hello from readme');
    const viaTpl: any = await (await post(url, '/resources/read', { uri: 'notes://7', server: 's' })).json();
    expect(viaTpl.result.contents[0].text).toBe('note 7');
    expect((await post(url, '/resources/read', { uri: 'nope://x' })).status).toBe(404);
    expect((await post(url, '/resources/read', {})).status).toBe(400);
    expect((await post(url, '/resources/read', { uri: 'docs://readme', server: 'zz' })).status).toBe(404);
    expect((await post(url, '/resources/read', { uri: 'docs://missing', server: 'h' })).status).toBe(502);

    expect((await post(url, '/prompts/get', { name: 'greet', arguments: { name: 'Ada' } })).status).toBe(409);
    const got: any = await (await post(url, '/prompts/get', { name: 'greet', server: 's', arguments: { name: 'Ada' } })).json();
    expect(got.result.messages[0].content.text).toBe('Hello, Ada!');
    expect((await post(url, '/prompts/get', { name: 'nope' })).status).toBe(404);
    expect((await post(url, '/prompts/get', { name: 'greet', arguments: [] })).status).toBe(400);

    const recent: any = await (await fetch(`${url}/api/v1/requests?kind=resource`)).json();
    expect(recent.requests.map((x: any) => x.toolName)).toContain('docs://readme');
  });

  it('respects scopes', async () => {
    const { url } = await setup({ auth: { strategy: 'api-key', apiKeys: [{ key: 'k', name: 'k', servers: ['s'] }] } });
    const A = { authorization: 'Bearer k' };
    const res: any = await (await fetch(`${url}/api/v1/resources`, { headers: A })).json();
    expect(res.resources.map((r: any) => r.serverId)).toEqual(['s']);
    const prompts: any = await (await fetch(`${url}/api/v1/prompts`, { headers: A })).json();
    expect(prompts.prompts.map((p: any) => p.serverId)).toEqual(['s']);
    // routed to the only allowed server
    const read: any = await (await post(url, '/resources/read', { uri: 'docs://readme' }, A)).json();
    expect(read.server).toBe('s');
    expect((await post(url, '/resources/read', { uri: 'docs://readme', server: 'h' }, A)).status).toBe(403);
    const got: any = await (await post(url, '/prompts/get', { name: 'greet', arguments: { name: 'x' } }, A)).json();
    expect(got.server).toBe('s');
  });
});

describe('resources & prompts on /mcp', () => {
  async function sdk(url: string, key?: string) {
    const c = new Client({ name: 't', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), key ? {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    } : {}));
    clients.push(c);
    return c;
  }

  it('aggregates and forwards with the SDK client', async () => {
    const { url } = await setup();
    const c = await sdk(url);
    const caps = c.getServerCapabilities();
    expect(caps?.resources?.listChanged).toBe(true);
    expect(caps?.prompts?.listChanged).toBe(true);
    expect((await c.listResources()).resources.map((r) => r.uri)).toEqual(['docs://readme']);
    expect((await c.listResourceTemplates()).resourceTemplates.map((t) => t.uriTemplate)).toEqual(['notes://{id}', 'notes://{id}']);
    const read = await c.readResource({ uri: 'notes://5' });
    expect((read.contents[0] as any).text).toBe('note 5');
    const prompts = (await c.listPrompts()).prompts.map((p) => p.name);
    expect(prompts).toEqual(['h__greet', 's__greet']);
    const got = await c.getPrompt({ name: 's__greet', arguments: { name: 'Bo' } });
    expect((got.messages[0]!.content as any).text).toBe('Hello, Bo!');
    await expect(c.getPrompt({ name: 'greet', arguments: { name: 'x' } })).rejects.toThrow(/Unknown prompt/);
    await expect(c.readResource({ uri: 'nope://1' })).rejects.toThrow(/Resource not found/);
  });

  it('reports per-read progress for an authorized resource link and cancels without another read', async () => {
    const preview = 'scene://synthetic/preview';
    const slow = 'scene://synthetic/slow';
    const contents = '合成场景 · Layout 🎨';
    const reads: Array<{ uri: string; token?: string | number }> = [];
    const cancelled = Promise.withResolvers<void>();
    const remote = await startStreamableHttpServer({
      buildServer: () => {
        const fixture = new McpServer({ name: 'scene-fixture', version: '1' });
        fixture.registerTool('reference', { description: 'Read-only synthetic scene link' }, async () => ({
          content: [{ type: 'resource_link', name: 'Preview', uri: preview, mimeType: 'text/plain' }],
        }));
        for (const [name, uri] of [['preview', preview], ['slow', slow]] as const) {
          fixture.registerResource(name, uri, { mimeType: 'text/plain' }, async (resource, extra) => {
            const progressToken = extra._meta?.progressToken;
            reads.push({ uri, token: progressToken });
            const end = Promise.withResolvers<void>();
            if (uri === slow) extra.signal.addEventListener('abort', () => {
              cancelled.resolve();
              end.resolve();
            }, { once: true });
            if (progressToken !== undefined) {
              await extra.sendNotification({ method: 'notifications/progress', params: {
                progressToken, progress: 0.25, total: 1, message: name,
              } });
            }
            if (uri === slow) await end.promise;
            return { contents: [{ uri: resource.href, text: contents, mimeType: 'text/plain' }] };
          });
        }
        return fixture;
      },
    });
    remotes.push(remote);
    gw = new Gateway({
      port: 0, host: '127.0.0.1', logLevel: 'error',
      monitor: { requestLog: false }, mcp: { toolNaming: 'prefix' },
      auth: { strategy: 'api-key', apiKeys: [
        { key: 'preview-reader', servers: ['editor'], tools: ['editor/reference'] },
        { key: 'other-reader', servers: [] },
      ] },
      servers: [{ id: 'editor', name: 'Editor fixture', transport: 'streamable-http', url: remote.url, timeout: 5000 }],
    });
    await gw.start();
    const url = `http://127.0.0.1:${gw.address()!.port}`;
    const reader = await sdk(url, 'preview-reader');
    const other = await sdk(url, 'other-reader');
    const found = await reader.callTool({ name: 'editor__reference', arguments: {} });
    const [link] = found.content as Array<{ type: string; uri: string }>;
    expect(link).toMatchObject({ type: 'resource_link', uri: preview });
    const updates: Array<{ progress: number; total?: number; message?: string }> = [];
    await expect(reader.readResource({ uri: link!.uri }, { onprogress: p => { updates.push(p); } }))
      .resolves.toMatchObject({ contents: [{ uri: preview, text: contents }] });
    expect(updates).toEqual([{ progress: 0.25, total: 1, message: 'preview' }]);
    expect(reads).toEqual([{ uri: preview, token: expect.stringMatching(/^mcp-gateway-/) }]);

    let deniedUpdates = 0;
    await expect(other.readResource({ uri: link!.uri }, { onprogress: () => { deniedUpdates++; } }))
      .rejects.toThrow(/Resource not found/);
    expect(deniedUpdates).toBe(0);
    expect(reads).toHaveLength(1);
    // Keep the existing opt-in: a client that does not request progress does not
    // cause a progress token to be allocated upstream.
    await reader.readResource({ uri: preview });
    expect(reads[1]).toEqual({ uri: preview, token: undefined });

    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const pending = reader.readResource({ uri: slow }, {
      signal: controller.signal, onprogress: () => { started.resolve(); },
    });
    try {
      await Promise.race([started.promise, pending]);
      expect(reads[2]).toMatchObject({ uri: slow, token: expect.stringMatching(/^mcp-gateway-/) });
      expect(reads[2]?.token).not.toBe(reads[0]?.token);
      controller.abort();
      await expect(pending).rejects.toThrow();
      const observed = await Promise.race([
        cancelled.promise.then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1500).unref()),
      ]);
      expect(observed).toBe(true);
      await reader.ping();
      expect(reads).toHaveLength(3);
    } finally { controller.abort(); }

    // The stateless revision uses the same scoped reader and keeps the
    // caller's string progress token on the downstream wire.
    const version = '2026-07-28';
    const modern = await fetch(url + '/mcp', {
      method: 'POST',
      headers: {
        ...H, authorization: 'Bearer preview-reader', accept: 'application/json, text/event-stream',
        'mcp-protocol-version': version, 'mcp-method': 'resources/read', 'mcp-name': preview,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'resources/read', id: 31, params: { uri: preview, _meta: {
        'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientInfo': { name: 'read-progress-check', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
        progressToken: 'layout-progress',
      } } }),
    });
    expect(modern.status).toBe(200);
    expect(modern.headers.get('content-type')).toContain('text/event-stream');
    expect(modern.headers.get('mcp-session-id')).toBeNull();
    const packets = (await modern.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    expect(packets).toEqual([
      { jsonrpc: '2.0', method: 'notifications/progress', params: {
        progressToken: 'layout-progress', progress: 0.25, total: 1, message: 'preview',
      } },
      expect.objectContaining({ id: 31, result: expect.objectContaining({
        resultType: 'complete', contents: [{ uri: preview, mimeType: 'text/plain', text: contents }],
      }) }),
    ]);
    expect(reads).toHaveLength(4);
    expect(reads[3]).toMatchObject({ uri: preview, token: expect.stringMatching(/^mcp-gateway-/) });
    expect(reads[3]?.token).not.toBe('layout-progress');
  });

  it('reports opt-in progress for authorized prompts and cancels without replay', async () => {
    const calls: Array<{ name: string; subject: string; token?: string | number }> = [];
    const cancelled = Promise.withResolvers<void>();
    const subject = '合成场景 · Layout 🎨';
    const messages = [{ role: 'user', content: { type: 'text', text: subject } }];
    const remote = await startStreamableHttpServer({
      buildServer: () => {
        const fixture = new McpServer({ name: 'prompt-fixture', version: '1' });
        for (const name of ['preview', 'slow'] as const) {
          fixture.registerPrompt(name, { description: 'Read-only synthetic layout prompt', argsSchema: { subject: z.string() } },
            async (args, extra) => {
              const progressToken = extra._meta?.progressToken;
              calls.push({ name, subject: args.subject, token: progressToken });
              const end = Promise.withResolvers<void>();
              if (name === 'slow') extra.signal.addEventListener('abort', () => {
                cancelled.resolve();
                end.resolve();
              }, { once: true });
              if (progressToken !== undefined) {
                await extra.sendNotification({ method: 'notifications/progress', params: {
                  progressToken, progress: 0.25, total: 1, message: name,
                } });
              }
              if (name === 'slow') await end.promise;
              return { messages: [{ role: 'user', content: { type: 'text', text: args.subject } }] };
            });
        }
        return fixture;
      },
    });
    remotes.push(remote);
    gw = new Gateway({
      port: 0, host: '127.0.0.1', logLevel: 'error',
      monitor: { requestLog: false }, mcp: { toolNaming: 'prefix' },
      auth: { strategy: 'api-key', apiKeys: [
        { key: 'prompt-reader', servers: ['editor'] },
        { key: 'other-prompt-reader', servers: [] },
      ] },
      servers: [{ id: 'editor', name: 'Editor fixture', transport: 'streamable-http', url: remote.url, timeout: 5000 }],
    });
    await gw.start();
    const url = `http://127.0.0.1:${gw.address()!.port}`;
    const reader = await sdk(url, 'prompt-reader');
    const other = await sdk(url, 'other-prompt-reader');
    expect((await reader.listPrompts()).prompts.map(p => p.name)).toEqual(['editor__preview', 'editor__slow']);
    expect((await other.listPrompts()).prompts).toEqual([]);

    const request = { name: 'editor__preview', arguments: { subject } };
    const updates: Array<{ progress: number; total?: number; message?: string }> = [];
    await expect(reader.getPrompt(request, { onprogress: p => { updates.push(p); } }))
      .resolves.toMatchObject({ messages });
    expect(updates).toEqual([{ progress: 0.25, total: 1, message: 'preview' }]);
    expect(calls).toEqual([{ name: 'preview', subject, token: expect.stringMatching(/^mcp-gateway-/) }]);

    let deniedUpdates = 0;
    await expect(other.getPrompt(request, { onprogress: () => { deniedUpdates++; } }))
      .rejects.toThrow(/Unknown prompt/);
    expect(deniedUpdates).toBe(0);
    expect(calls).toHaveLength(1);
    await expect(reader.getPrompt(request)).resolves.toMatchObject({ messages });
    expect(calls[1]).toEqual({ name: 'preview', subject, token: undefined });

    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const pending = reader.getPrompt({ name: 'editor__slow', arguments: { subject } }, {
      signal: controller.signal, onprogress: () => { started.resolve(); },
    });
    try {
      await Promise.race([started.promise, pending]);
      expect(calls[2]).toMatchObject({ name: 'slow', subject, token: expect.stringMatching(/^mcp-gateway-/) });
      expect(calls[2]?.token).not.toBe(calls[0]?.token);
      controller.abort();
      await expect(pending).rejects.toThrow();
      const observed = await Promise.race([
        cancelled.promise.then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1500).unref()),
      ]);
      expect(observed).toBe(true);
      await reader.ping();
      expect(calls).toHaveLength(3);
    } finally { controller.abort(); }

    // The modern stateless envelope keeps the caller's progress token, never
    // the proxy-internal upstream token; a progress request opens only its
    // own response stream.
    const version = '2026-07-28';
    const modern = await fetch(url + '/mcp', {
      method: 'POST',
      headers: {
        ...H, authorization: 'Bearer prompt-reader', accept: 'application/json, text/event-stream',
        'mcp-protocol-version': version, 'mcp-method': 'prompts/get', 'mcp-name': request.name,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'prompts/get', id: 32, params: { ...request, _meta: {
        'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientInfo': { name: 'prompt-progress-check', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
        progressToken: 42,
      } } }),
    });
    expect(modern.status).toBe(200);
    expect(modern.headers.get('content-type')).toContain('text/event-stream');
    expect(modern.headers.get('mcp-session-id')).toBeNull();
    const packets = (await modern.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    expect(packets).toEqual([
      { jsonrpc: '2.0', method: 'notifications/progress', params: {
        progressToken: 42, progress: 0.25, total: 1, message: 'preview',
      } },
      expect.objectContaining({ id: 32, result: expect.objectContaining({ resultType: 'complete', messages }) }),
    ]);
    expect(calls).toHaveLength(4);
    expect(calls[3]).toMatchObject({ name: 'preview', subject, token: expect.stringMatching(/^mcp-gateway-/) });
    expect(calls[3]?.token).not.toBe(42);
    expect(calls[3]?.token).not.toBe(calls[0]?.token);
  });

  it('sends resources / prompts list_changed when an upstream changes', async () => {
    const { url, s } = await setup();
    const c = await sdk(url);
    let resChanged = 0;
    let promptChanged = 0;
    c.setNotificationHandler(ResourceListChangedNotificationSchema, async () => void resChanged++);
    c.setNotificationHandler(PromptListChangedNotificationSchema, async () => void promptChanged++);
    await c.listResources();
    const ep = gw!.getMcpEndpoint()!;
    const waitFor = async (p: () => boolean) => {
      const end = Date.now() + 5000;
      while (!p()) {
        if (Date.now() > end) throw new Error('timeout');
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    await waitFor(() => (ep.getSessions()[0]?.streams ?? 0) > 0);
    // the SSE upstream announces list changes
    s.servers[0]!.registerResource('extra', 'docs://extra', {}, async (uri) => ({ contents: [{ uri: uri.href, text: 'x' }] }));
    await waitFor(() => resChanged > 0);
    expect((await c.listResources()).resources.map((r) => r.uri)).toContain('docs://extra');
    s.servers[0]!.registerPrompt('bye', { description: 'bye' }, () => ({ messages: [] }));
    await waitFor(() => promptChanged > 0);
    expect((await c.listPrompts()).prompts.map((p) => p.name)).toContain('bye');
  });
});
