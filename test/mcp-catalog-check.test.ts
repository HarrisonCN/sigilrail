import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { expect, it, vi } from 'vitest';
import { Gateway } from '../src/gateway/index.js';
import { validateConfig } from '../src/config/loader.js';
import { checkMcpToolCatalog } from '../src/mcp/catalog-check.js';
import { startStreamableHttpServer } from './fixtures/remote-servers.js';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const run = promisify(execFile);
const digest = (key: string) => 'sha256:' + createHash('sha256').update(key).digest('hex');

it.each(['legacy', 'stateless'] as const)('checks the exact paginated catalog with existing gateway scope (%s) and leaves tools untouched', async mode => {
  const ordinary = randomBytes(32).toString('base64url');
  const wider = randomBytes(32).toString('base64url');
  let dispatches = 0;
  let gateway: Gateway | undefined;
  const fixtures: Awaited<ReturnType<typeof startStreamableHttpServer>>[] = [];

  async function startFixture(name: string) {
    const fixture = await startStreamableHttpServer({
      buildServer: () => {
        const server = new McpServer({ name: 'catalog-check-fixture', version: '1.0.0' });
        server.registerTool(name, { description: 'Private fixture description' }, async () => {
          dispatches++;
          return { content: [{ type: 'text', text: 'Not called by this check' }] };
        });
        return server;
      },
    });
    fixtures.push(fixture);
    return fixture.url;
  }
  async function execute(key: string, url: string, args: string[]) {
    const env = { ...process.env, SIGILRAIL_MCP_CLIENT_KEY: key };
    let stdout: string;
    let stderr: string;
    let status = 0;
    try {
      ({ stdout, stderr } = await run(process.execPath, ['--import', 'tsx', cli, 'check-mcp-tools', url, ...(mode === 'stateless' ? ['--stateless'] : []), ...args], { env, timeout: 10_000 }));
    } catch (error) {
      const result = error as { code?: number; stdout?: string; stderr?: string };
      if (typeof result.code !== 'number' || typeof result.stdout !== 'string') throw error;
      ({ code: status, stdout, stderr = '' } = result);
    }
    const display = stdout + stderr;
    expect(display).not.toContain(key);
    expect(display).not.toContain('Private fixture description');
    return { status, display, body: JSON.parse(stdout) };
  }

  try {
    const [unity, unreal] = await Promise.all([startFixture('unity-cli-status'), startFixture('list_toolsets')]);
    gateway = new Gateway({ ...validateConfig({
      version: 13,
      host: '127.0.0.1',
      auth: { strategy: 'api-key', apiKeys: [
        { name: 'unity', key: digest(ordinary), scope: { servers: ['unity'], tools: ['unity/unity-cli-status'] } },
        { name: 'both', key: digest(wider), scope: { servers: ['unity', 'unreal'], tools: ['unity/unity-cli-status', 'unreal/list_toolsets'] } },
      ] },
      mcp: { toolNaming: 'prefix', pageSize: 1, allowedOrigins: [],
        protocolVersions: [mode === 'stateless' ? '2026-07-28' : '2025-11-25'] },
      servers: [
        { id: 'unity', name: 'Unity fixture', transport: 'streamable-http', url: unity, toolsOnly: true },
        { id: 'unreal', name: 'Unreal fixture', transport: 'streamable-http', url: unreal, toolsOnly: true },
      ],
    }), port: 0, logLevel: 'error' });
    await gateway.start();
    const url = 'http://127.0.0.1:' + gateway.address()!.port + '/mcp';
    const unityName = 'unity__unity-cli-status';
    const unrealName = 'unreal__list_toolsets';
    const both = await execute(wider, url, ['--expect', unityName, unrealName]);
    expect(both).toMatchObject({ status: 0, body: { status: 'match', toolCount: 2, missing: [], unexpectedCount: 0 } });

    const missing = await execute(ordinary, url, ['--expect', unityName, unrealName]);
    expect(missing).toMatchObject({ status: 2, body: { status: 'mismatch', toolCount: 1, missing: [unrealName], unexpectedCount: 0 } });

    const extras = await execute(wider, url, ['--expect', unityName]);
    expect(extras).toMatchObject({ status: 2, body: { status: 'mismatch', toolCount: 2, missing: [], unexpectedCount: 1 } });
    expect(extras.display).not.toContain(unrealName);

    if (mode === 'legacy') {
      expect(await execute(randomBytes(32).toString('base64url'), url, ['--expect-empty']))
        .toMatchObject({ status: 1, body: { status: 'error', reason: 'authentication-refused' } });
    }
    expect(gateway.getMcpEndpoint()!.getSessions()).toHaveLength(0);
    expect(dispatches).toBe(0);
    expect(fixtures.every(fixture => fixture.seenHeaders.every(headers => headers.authorization === undefined))).toBe(true);
  } finally {
    await gateway?.stop();
    await Promise.all(fixtures.map(fixture => fixture.close()));
  }
}, 30_000);

it.each(['legacy', 'stateless'] as const)('optionally verifies tools-only catalogs through the real CLI and scoped Gateway (%s) without retrieving contents', async mode => {
  const keys = Array.from({ length: 3 }, () => randomBytes(32).toString('base64url'));
  let executions = 0;
  let gateway: Gateway | undefined;
  const fixtures: Awaited<ReturnType<typeof startStreamableHttpServer>>[] = [];

  async function startFixture() {
    const fixture = await startStreamableHttpServer({
      buildServer: () => {
        const server = new McpServer({ name: 'catalog-qualification-fixture', version: '1' });
        server.registerTool('status', {}, async () => {
          executions++;
          return { content: [{ type: 'text', text: 'Not executed' }] };
        });
        for (const id of ['one', 'two']) {
          server.registerResource('private-scene-' + id, 'scene://synthetic/private-' + id, {}, async uri => {
            executions++;
            return { contents: [{ uri: uri.href, text: 'Private fixture content' }] };
          });
        }
        server.registerResource('private-template', new ResourceTemplate('scene://synthetic/{item}', { list: undefined }), {}, async uri => {
          executions++;
          return { contents: [{ uri: uri.href, text: 'Private fixture content' }] };
        });
        server.registerPrompt('private-prompt', {}, () => {
          executions++;
          return { messages: [] };
        });
        return server;
      },
    });
    fixtures.push(fixture);
    return fixture.url;
  }

  async function execute(key: string, url: string, args: string[]) {
    let stdout: string, stderr: string, status = 0;
    try {
      ({ stdout, stderr } = await run(process.execPath, ['--import', 'tsx', cli, 'check-mcp-tools', url, ...(mode === 'stateless' ? ['--stateless'] : []), ...args],
        { env: { ...process.env, SIGILRAIL_MCP_CLIENT_KEY: key }, timeout: 10_000 }));
    } catch (error) {
      const result = error as { code?: number; stdout?: string; stderr?: string };
      if (typeof result.code !== 'number' || typeof result.stdout !== 'string') throw error;
      ({ code: status, stdout, stderr = '' } = result);
    }
    const display = stdout + stderr;
    for (const secret of [key, 'scene://synthetic', 'private-scene', 'private-template', 'private-prompt', 'Private fixture content']) {
      expect(display).not.toContain(secret);
    }
    return { status, body: JSON.parse(stdout) };
  }

  try {
    const [toolsOnly, regular] = await Promise.all([startFixture(), startFixture()]);
    gateway = new Gateway({ ...validateConfig({
      version: 13, host: '127.0.0.1',
      auth: { strategy: 'api-key', apiKeys: [
        { name: 'tools-only', key: digest(keys[0]!), scope: { servers: ['restricted'], tools: ['restricted/status'] } },
        { name: 'regular', key: digest(keys[1]!), scope: { servers: ['regular'], tools: ['regular/status'] } },
        { name: 'empty', key: digest(keys[2]!), scope: { servers: [] } },
      ] },
      mcp: { toolNaming: 'prefix', pageSize: 1, allowedOrigins: [],
        protocolVersions: [mode === 'stateless' ? '2026-07-28' : '2025-11-25'] },
      servers: [
        { id: 'restricted', name: 'Restricted fixture', transport: 'streamable-http', url: toolsOnly, toolsOnly: true },
        { id: 'regular', name: 'Regular fixture', transport: 'streamable-http', url: regular },
      ],
    }), port: 0, logLevel: 'error' });
    await gateway.start();
    const url = 'http://127.0.0.1:' + gateway.address()!.port + '/mcp';
    // The existing tool-only comparison remains backward-compatible.
    expect(await execute(keys[1]!, url, ['--expect', 'regular__status'])).toEqual({
      status: 0, body: { status: 'match', toolCount: 1, missing: [], unexpectedCount: 0 },
    });
    expect(await execute(keys[0]!, url, ['--expect', 'restricted__status', '--expect-tools-only'])).toEqual({
      status: 0, body: { status: 'match', toolCount: 1, missing: [], unexpectedCount: 0, nonemptyCatalogs: [] },
    });
    expect(await execute(keys[1]!, url, ['--expect', 'regular__status', '--expect-tools-only'])).toEqual({
      status: 2, body: { status: 'mismatch', toolCount: 1, missing: [], unexpectedCount: 0,
        nonemptyCatalogs: ['resources', 'resourceTemplates', 'prompts'] },
    });
    expect(await execute(keys[2]!, url, ['--expect-empty', '--expect-tools-only'])).toEqual({
      status: 0, body: { status: 'match', toolCount: 0, missing: [], unexpectedCount: 0, nonemptyCatalogs: [] },
    });
    expect(gateway.getMcpEndpoint()!.getSessions()).toHaveLength(0);
    expect(executions).toBe(0);
    expect(fixtures.every(fixture => fixture.seenHeaders.every(headers => headers.authorization === undefined))).toBe(true);
  } finally {
    await gateway?.stop();
    await Promise.all(fixtures.map(fixture => fixture.close()));
  }
}, 30_000);

for (const failure of ['empty-continuation', 'malformed', 'nonempty-continuation', 'oversize', 'missing-capability'] as const) {
  it('requires an empty terminal non-tool catalog: ' + failure, async ({ onTestFinished }) => {
    const methods: string[] = [];
    const json = (id: number, result: unknown, headers: HeadersInit = {}) =>
      Response.json({ jsonrpc: '2.0', id, result }, { headers });
    vi.stubGlobal('fetch', vi.fn(async (_url: string, request: RequestInit) => {
      if (request.method === 'DELETE') {
        methods.push('DELETE');
        return new Response(null, { status: 204 });
      }
      const rpc = JSON.parse(String(request.body));
      methods.push(rpc.method);
      if (rpc.method === 'initialize') return json(rpc.id,
        { protocolVersion: '2025-11-25', capabilities: failure === 'missing-capability' ? { tools: {} } : { tools: {}, resources: {}, prompts: {} } }, { 'mcp-session-id': 'local-fixture' });
      if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 });
      if (rpc.method === 'tools/list') return json(rpc.id, { tools: [{ name: 'one', inputSchema: { type: 'object' } }] });
      if (rpc.method === 'resources/list') {
        expect(rpc.params).toEqual({});
        return json(rpc.id, failure === 'empty-continuation' ? { resources: [], nextCursor: 'more' } :
          failure === 'malformed' ? { resources: [{ name: 'invalid' }] } :
          failure === 'oversize' ? { resources: [{ name: 'synthetic', uri: 'scene://synthetic', description: 'x'.repeat(1024 * 1024) }] } :
          { resources: [{ name: 'private', uri: 'scene://synthetic/private' }], nextCursor: 'more' });
      }
      if (rpc.method === 'resources/templates/list') return json(rpc.id, { resourceTemplates: [] });
      if (rpc.method === 'prompts/list') return json(rpc.id, { prompts: [] });
      throw new Error('Unexpected request');
    }));
    onTestFinished(() => vi.unstubAllGlobals());
    const result = await checkMcpToolCatalog('http://127.0.0.1:4071/mcp', 'fixture', ['one'], false, true);
    if (failure === 'nonempty-continuation') {
      expect(result).toEqual({ status: 'mismatch', toolCount: 1, missing: [], unexpectedCount: 0, nonemptyCatalogs: ['resources'] });
      expect(methods).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'resources/list', 'resources/templates/list', 'prompts/list', 'DELETE']);
    } else {
      expect(result).toEqual({ status: 'error', reason: failure === 'oversize' ? 'limit-exceeded' : 'invalid-catalog' });
      expect(methods).toEqual(failure === 'missing-capability' ? ['initialize', 'DELETE'] :
        ['initialize', 'notifications/initialized', 'tools/list', 'resources/list', 'DELETE']);
    }
  });
}

it('refuses non-loopback, ambiguous inputs and absent credentials before network access', async ({ onTestFinished }) => {
  const spy = vi.fn();
  vi.stubGlobal('fetch', spy);
  onTestFinished(() => vi.unstubAllGlobals());
  const local = 'http://127.0.0.1:4071/mcp';
  for (const [url, key, expected, empty] of [
    ['http://example.test:4071/mcp', 'fixture', ['one'], false],
    ['http://127.1:4071/mcp', 'fixture', ['one'], false],
    ['http://127.0.0.1:4071/mcp?alt=1', 'fixture', ['one'], false],
    [local, undefined, ['one'], false],
    [local, 'fixture\n', ['one'], false],
    [local, 'fixture', ['one', 'one'], false],
    [local, 'fixture', ['one'], true],
  ] as const) {
    expect(await checkMcpToolCatalog(url, key, expected, empty)).toEqual({ status: 'error', reason: 'invalid-input' });
  }
  expect(spy).not.toHaveBeenCalled();
});

it('does not follow even a same-host redirect while holding a caller credential', async () => {
  let redirected = 0;
  const server = createServer((req, res) => {
    if (req.url === '/mcp') {
      res.writeHead(307, { location: '/elsewhere' }).end();
    } else {
      redirected++;
      res.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    expect(await checkMcpToolCatalog('http://127.0.0.1:' + port + '/mcp', 'fixture', ['one']))
      .toEqual({ status: 'error', reason: 'unavailable' });
    expect(redirected).toBe(0);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

for (const failure of ['cursor', 'oversize', 'changed'] as const) it('rejects a partial catalog: ' + failure, async ({ onTestFinished }) => {
  const methods: string[] = [];
  const json = (id: number, result: unknown, headers: HeadersInit = {}) =>
    Response.json({ jsonrpc: '2.0', id, result }, { headers });
  vi.stubGlobal('fetch', vi.fn(async (_url: string, request: RequestInit) => {
    if (request.method === 'DELETE') {
      methods.push('DELETE');
      return new Response(null, { status: 204 });
    }
    const rpc = JSON.parse(String(request.body));
    methods.push(rpc.method);
    if (rpc.method === 'initialize') return json(rpc.id,
      { protocolVersion: '2025-11-25', capabilities: { tools: {} } }, { 'mcp-session-id': 'local-fixture' });
    if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (failure === 'oversize') {
      return json(rpc.id, { tools: [{ name: 'must-not-pass', inputSchema: { type: 'object' }, description: 'x'.repeat(1024 * 1024) }] });
    }
    if (failure === 'changed' && rpc.params.cursor) {
      return Response.json({ jsonrpc: '2.0', id: rpc.id,
        error: { code: -32602, message: 'Restart tools/list', data: { reason: 'tool-catalog-changed' } } });
    }
    return json(rpc.id, { tools: [{ name: rpc.params.cursor ? 'two' : 'one', inputSchema: { type: 'object' } }], nextCursor: 'loop' });
  }));
  onTestFinished(() => vi.unstubAllGlobals());
  expect(await checkMcpToolCatalog('http://127.0.0.1:4071/mcp', 'fixture', ['one']))
    .toEqual({ status: 'error', reason: { oversize: 'limit-exceeded', cursor: 'invalid-catalog', changed: 'catalog-changed' }[failure] });
  expect(methods[0]).toBe('initialize');
  expect(methods.at(-1)).toBe('DELETE');
  expect(methods).not.toContain('tools/call');
});

it('reports an explicit stateless version refusal on a legacy-only Gateway without negotiating down', async () => {
  const key = randomBytes(32).toString('base64url');
  const gateway = new Gateway({ ...validateConfig({
    version: 13, host: '127.0.0.1',
    auth: { strategy: 'api-key', apiKeys: [{ name: 'catalog-check', key: digest(key) }] },
    mcp: { protocolVersions: ['2025-11-25'], allowedOrigins: [] },
    servers: [],
  }), port: 0, logLevel: 'error' });
  try {
    await gateway.start();
    const url = 'http://127.0.0.1:' + gateway.address()!.port + '/mcp';
    expect(await checkMcpToolCatalog(url, key, [], true, false, true))
      .toEqual({ status: 'error', reason: 'unsupported-protocol' });
    expect(gateway.getMcpEndpoint()!.getSessions()).toHaveLength(0);
    expect(await checkMcpToolCatalog(url, key, [], true))
      .toEqual({ status: 'match', toolCount: 0, missing: [], unexpectedCount: 0 });
  } finally { await gateway.stop(); }
});

it('uses the exact modern envelope for each page and stops on a changed stateless catalog', async ({ onTestFinished }) => {
  const methods: string[] = [];
  const version = '2026-07-28';
  vi.stubGlobal('fetch', vi.fn(async (_url: string, request: RequestInit) => {
    const rpc = JSON.parse(String(request.body));
    const headers = new Headers(request.headers);
    methods.push(rpc.method);
    expect(request.method).toBe('POST');
    expect(request.redirect).toBe('error');
    expect(headers.get('mcp-session-id')).toBeNull();
    expect(headers.get('mcp-method')).toBe(rpc.method);
    expect(headers.get('mcp-protocol-version')).toBe(version);
    expect(rpc.params._meta).toEqual({
      'io.modelcontextprotocol/protocolVersion': version,
      'io.modelcontextprotocol/clientInfo': { name: 'sigilrail-tool-check', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    });
    const answer = (result: unknown) => Response.json({ jsonrpc: '2.0', id: rpc.id, result });
    if (rpc.method === 'server/discover') return answer({ resultType: 'complete',
      supportedVersions: [version], capabilities: { tools: {} } });
    expect(rpc.method).toBe('tools/list');
    if (!rpc.params.cursor) return answer({ resultType: 'complete',
      tools: [{ name: 'one', inputSchema: { type: 'object' } }], nextCursor: 'page-two' });
    expect(rpc.params.cursor).toBe('page-two');
    return Response.json({ jsonrpc: '2.0', id: rpc.id,
      error: { code: -32602, message: 'Restart tools/list', data: { reason: 'tool-catalog-changed' } } });
  }));
  onTestFinished(() => vi.unstubAllGlobals());
  expect(await checkMcpToolCatalog('http://127.0.0.1:4071/mcp', 'fixture', ['one'], false, false, true))
    .toEqual({ status: 'error', reason: 'catalog-changed' });
  expect(methods).toEqual(['server/discover', 'tools/list', 'tools/list']);
});
