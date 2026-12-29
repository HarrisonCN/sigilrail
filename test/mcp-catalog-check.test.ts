import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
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
  // Synthetic, explicitly declared contracts; these are not claimed to be
  // the real editor adapters' upstream schemas.
  const unityInput = { type: 'object', properties: {
    layer: { type: 'string', enum: ['scene', 'project'], description: 'Private fixture schema note' },
    verbose: { type: 'boolean' },
  }, required: ['layer', 'verbose'], additionalProperties: false };
  const unityOutput = { type: 'object', properties: { ready: { type: 'boolean' } }, required: ['ready'] };
  const unrealInput = { type: 'object', additionalProperties: false };
  const revisedUnityInput = { ...unityInput, required: ['layer'] };
  let unitySchemaRestated = false;

  async function startFixture(name: string) {
    const fixture = await startStreamableHttpServer({
      buildServer: () => {
        const server = new McpServer({ name: 'catalog-check-fixture', version: '1.0.0' });
        server.registerTool(name, { description: 'Private fixture description' }, async () => {
          dispatches++;
          return { content: [{ type: 'text', text: 'Not called by this check' }] };
        });
        server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
          { name, description: 'Private fixture description', ...(name === 'unity-cli-status'
            ? { inputSchema: unitySchemaRestated ? revisedUnityInput : unityInput, outputSchema: unityOutput }
            : { inputSchema: unrealInput }) },
        ] }));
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
    expect(display).not.toContain('Private fixture schema note');
    expect(display).not.toContain('"properties"');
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
    // An object-key reorder is equivalent but array order is deliberately
    // literal. The two schemas are checked across actual one-item pages.
    const expected = {
      [unityName]: { inputSchema: { additionalProperties: false, required: ['layer', 'verbose'],
        properties: { verbose: { type: 'boolean' }, layer: unityInput.properties.layer }, type: 'object' },
        outputSchema: unityOutput },
      [unrealName]: { inputSchema: unrealInput, outputSchema: null },
    };
    const exact = await execute(wider, url, ['--expect', unityName, unrealName, '--expect-tools-only',
      '--expect-tool-schemas', JSON.stringify(expected)]);
    expect(exact).toMatchObject({ status: 0, body: { status: 'match', toolCount: 2, missing: [], unexpectedCount: 0,
      nonemptyCatalogs: [], schemaMismatches: [] } });
    const moved = await execute(wider, url, ['--expect', unityName, unrealName, '--expect-tool-schemas', JSON.stringify({
      [unityName]: { inputSchema: { ...unityInput, required: ['verbose', 'layer'] }, outputSchema: null },
      [unrealName]: { outputSchema: unityOutput },
    })]);
    expect(moved).toMatchObject({ status: 2, body: { status: 'mismatch', toolCount: 2, missing: [], unexpectedCount: 0,
      schemaMismatches: [{ name: unityName, fields: ['inputSchema', 'outputSchema'] }, { name: unrealName, fields: ['outputSchema'] }]
        .sort((a, b) => a.name < b.name ? -1 : 1) } });
    const narrow = await execute(ordinary, url, ['--expect', unityName, unrealName, '--expect-tool-schemas', JSON.stringify(expected)]);
    expect(narrow).toMatchObject({ status: 2, body: { status: 'mismatch', toolCount: 1, missing: [unrealName],
      unexpectedCount: 0, schemaMismatches: [] } });
    const subset = await execute(wider, url, ['--expect', unityName, unrealName, '--expect-tool-schemas', JSON.stringify({
      [unityName]: { inputSchema: unityInput },
    })]);
    expect(subset).toMatchObject({ status: 0, body: { status: 'match', schemaMismatches: [] } });

    // A routine, same-name metadata update from the real SDK upstream.
    // Wait for the gateway's normal list_changed refresh before checking
    // through the CLI; neither discovery nor a mismatch invokes the tool.
    unitySchemaRestated = true;
    expect(fixtures[0]!.servers.length).toBeGreaterThan(0);
    for(const server of fixtures[0]!.servers) server.sendToolListChanged();
    const oldContracts = JSON.stringify(expected);
    await expect.poll(async()=>checkMcpToolCatalog(url, wider, [unityName,unrealName], false, false,
      mode === 'stateless', undefined, oldContracts),{timeout:5000}).toMatchObject({
        status:'mismatch',toolCount:2,missing:[],unexpectedCount:0,
        schemaMismatches:[{name:unityName,fields:['inputSchema']}],
      });
    const afterUpdate=await execute(wider,url,['--expect',unityName,unrealName,'--expect-tool-schemas',oldContracts]);
    expect(afterUpdate).toMatchObject({status:2,body:{status:'mismatch',toolCount:2,missing:[],
      unexpectedCount:0,schemaMismatches:[{name:unityName,fields:['inputSchema']}]}});
    const reviewed=await execute(wider,url,['--expect',unityName,unrealName,'--expect-tool-schemas',JSON.stringify({
      ...expected,[unityName]:{inputSchema:revisedUnityInput,outputSchema:unityOutput},
    })]);
    expect(reviewed).toMatchObject({status:0,body:{status:'match',schemaMismatches:[]}});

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
        for (const id of ['one', 'two']) {
          server.registerResource('private-template-' + id, new ResourceTemplate('scene://synthetic/' + id + '/{item}', { list: undefined }), {}, async uri => {
            executions++;
            return { contents: [{ uri: uri.href, text: 'Private fixture content' }] };
          });
          server.registerPrompt('private-prompt-' + id, {}, () => {
            executions++;
            return { messages: [] };
          });
        }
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
    // Exact expectations compare the full paginated mixed catalog, not just
    // its size. The synthetic resources remain unread, even on a mismatch.
    const expected = {
      resources: ['scene://synthetic/private-one', 'scene://synthetic/private-two'],
      resourceTemplates: ['scene://synthetic/one/{item}', 'scene://synthetic/two/{item}'],
      prompts: ['regular__private-prompt-one', 'regular__private-prompt-two'],
    };
    const exact = { count: 2, missingCount: 0, unexpectedCount: 0 };
    expect(await execute(keys[1]!, url, ['--expect', 'regular__status', '--expect-catalog', JSON.stringify(expected)])).toEqual({
      status: 0, body: { status: 'match', toolCount: 1, missing: [], unexpectedCount: 0,
        catalogs: { resources: exact, resourceTemplates: exact, prompts: exact } },
    });
    expect(await execute(keys[1]!, url, ['--expect', 'regular__status', '--expect-catalog', JSON.stringify({
      resources: [expected.resources[0], 'scene://synthetic/different'], resourceTemplates: [],
    })])).toEqual({ status: 2, body: { status: 'mismatch', toolCount: 1, missing: [], unexpectedCount: 0,
      catalogs: { resources: { count: 2, missingCount: 1, unexpectedCount: 1 },
        resourceTemplates: { count: 2, missingCount: 0, unexpectedCount: 2 } } },
    });
    expect(await execute(keys[0]!, url, ['--expect', 'restricted__status', '--expect-catalog', JSON.stringify(expected)])).toEqual({
      status: 2, body: { status: 'mismatch', toolCount: 1, missing: [], unexpectedCount: 0,
        catalogs: Object.fromEntries(Object.keys(expected).map(field => [field, { count: 0, missingCount: 2, unexpectedCount: 0 }])) },
    });
    expect(await execute(keys[2]!, url, ['--expect-empty', '--expect-catalog', '{"prompts":[]}'])).toEqual({
      status: 0, body: { status: 'match', toolCount: 0, missing: [], unexpectedCount: 0,
        catalogs: { prompts: { count: 0, missingCount: 0, unexpectedCount: 0 } } },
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

it('requires a bounded explicit directory selection before contacting the local Gateway', async ({ onTestFinished }) => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  onTestFinished(() => vi.unstubAllGlobals());
  const address = 'http://127.0.0.1:4071/mcp';
  for (const json of ['{', '{}', '[]', '{"other":[]}', '{"resources":"scene://fixture"}',
    '{"prompts":["overview","overview"]}', '{"resourceTemplates":[""]}',
    JSON.stringify({ resources: Array.from({ length: 65 }, (_, i) => `scene://fixture/${i}`) }),
    JSON.stringify({ prompts: ['x'.repeat(513)] })]) {
    expect(await checkMcpToolCatalog(address, 'fixture', [], true, false, false, json))
      .toEqual({ status: 'error', reason: 'invalid-input' });
  }
  expect(await checkMcpToolCatalog(address, 'fixture', [], true, true, false, '{"prompts":[]}'))
    .toEqual({ status: 'error', reason: 'invalid-input' });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['resources/list', 'resources', 'uri', 'resource-catalog-changed'],
  ['resources/templates/list', 'resourceTemplates', 'uriTemplate', 'resource-template-catalog-changed'],
  ['prompts/list', 'prompts', 'name', 'prompt-catalog-changed'],
])('reports a normal changed %s continuation without retry or partial counts', async (method, field, identity, reason) => {
  const methods: string[] = [];
  try {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, request: RequestInit) => {
      const rpc = JSON.parse(String(request.body));
      methods.push(rpc.method);
      const answer = (result: unknown) => Response.json({ jsonrpc: '2.0', id: rpc.id, result: { resultType: 'complete', ...(result as object) } });
      if (rpc.method === 'server/discover') return answer({ supportedVersions: ['2026-07-28'], capabilities: { tools: {}, resources: {}, prompts: {} } });
      if (rpc.method === 'tools/list') return answer({ tools: [] });
      expect(rpc.method).toBe(method);
      if (!rpc.params.cursor) return answer({ [field]: [{ name: 'first', [identity]: 'first' }], nextCursor: 'next-page' });
      expect(rpc.params.cursor).toBe('next-page');
      return Response.json({ jsonrpc: '2.0', id: rpc.id,
        error: { code: -32602, message: 'Restart listing', data: { reason } } });
    }));
    expect(await checkMcpToolCatalog('http://127.0.0.1:4071/mcp', 'fixture', [], true, false, true,
      JSON.stringify({ [field]: ['first', 'second'] }))).toEqual({ status: 'error', reason: 'catalog-changed' });
    expect(methods).toEqual(['server/discover', 'tools/list', method, method]);
  } finally { vi.unstubAllGlobals(); }
});


it.each([20, 21])('bounds a normal paginated directory to twenty pages (%i available)', async total => {
  const expected = Array.from({ length: total }, (_, i) => `prompt-${i}`);
  let requests = 0;
  try {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, request: RequestInit) => {
      const rpc = JSON.parse(String(request.body));
      const answer = (result: Record<string, unknown>) => Response.json({ jsonrpc: '2.0', id: rpc.id, result: { resultType: 'complete', ...result } });
      if (rpc.method === 'server/discover') return answer({ supportedVersions: ['2026-07-28'], capabilities: { tools: {}, prompts: {} } });
      if (rpc.method === 'tools/list') return answer({ tools: [] });
      expect(rpc.method).toBe('prompts/list');
      expect(rpc.params.cursor).toBe(requests === 0 ? undefined : `page-${requests}`);
      const name = expected[requests++]!;
      return answer({ prompts: [{ name }], ...(requests < total ? { nextCursor: `page-${requests}` } : {}) });
    }));
    const result = await checkMcpToolCatalog('http://127.0.0.1:4071/mcp', 'fixture', [], true, false, true,
      JSON.stringify({ prompts: expected }));
    expect(result).toEqual(total === 20 ? { status: 'match', toolCount: 0, missing: [], unexpectedCount: 0,
      catalogs: { prompts: { count: 20, missingCount: 0, unexpectedCount: 0 } } } : { status: 'error', reason: 'limit-exceeded' });
    expect(requests).toBe(20);
  } finally { vi.unstubAllGlobals(); }
});


it('validates explicit schema expectations before any catalog request',async ({onTestFinished}) => {
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  onTestFinished(() => vi.unstubAllGlobals());
  const addr = 'http://127.0.0.1:4071/mcp';
  for (const json of ['{', '[]', '{}', '{"other":{"inputSchema":{"type":"object"}}}',
    '{"one":{}}', '{"one":{"inputSchema":null}}', '{"one":{"inputSchema":{"type":"array"}}}',
    '{"one":{"outputSchema":false}}', '{"one":{"other":{}}}',
    JSON.stringify({ one: { inputSchema: { type: 'object', description: '长'.repeat(22000) } } })]) {
    expect(await checkMcpToolCatalog(addr, 'fixture', ['one'], false, false, false, undefined, json))
      .toEqual({ status: 'error', reason: 'invalid-input' });
  }
  expect(await checkMcpToolCatalog(addr, 'fixture', [], true, false, false, undefined, '{"one":{"outputSchema":null}}'))
    .toEqual({ status: 'error', reason: 'invalid-input' });
  expect(request).not.toHaveBeenCalled();
});

it('does not report schema matches on an incomplete or invalid list', async ({onTestFinished}) => {
  let page = 0;
  const methods: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, request: RequestInit) => {
    if(request.method === 'DELETE') {
      methods.push('DELETE');
      return new Response(null, {status:204});
    }
    const rpc = JSON.parse(String(request.body));
    methods.push(rpc.method);
    const json = (result: unknown, headers: HeadersInit = {}) => Response.json({jsonrpc:'2.0', id:rpc.id, result},{headers});
    if(rpc.method === 'initialize') return json({protocolVersion:'2025-11-25',capabilities:{tools:{}}},{'mcp-session-id':'schema-fixture'});
    if(rpc.method === 'notifications/initialized') return new Response(null,{status:202});
    if(rpc.method === 'tools/list' && page++ === 0) return json({
      tools:[{name:'one',inputSchema:{type:'object',properties:{x:{type:'string'}}}}], nextCursor:'page-2',
    });
    if(rpc.method === 'tools/list') return json({tools:[{name:'two',inputSchema:{type:'object'},outputSchema:'not an object'}]});
    throw new Error('Unexpected request');
  }));
  onTestFinished(() => vi.unstubAllGlobals());
  const schemas = JSON.stringify({one:{inputSchema:{type:'object'}},two:{outputSchema:null}});
  expect(await checkMcpToolCatalog('http://127.0.0.1:4071/mcp','fixture',['one','two'],false,false,false,undefined,schemas))
    .toEqual({status:'error',reason:'invalid-catalog'});
  expect(methods).toEqual(['initialize','notifications/initialized','tools/list','tools/list','DELETE']);
});
