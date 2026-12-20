import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { startStreamableHttpServer } from './fixtures/remote-servers.js';

const configPath = fileURLToPath(new URL('../examples/creative-mcp-inventory/mcp-gateway.yml', import.meta.url));
const unityFixture = fileURLToPath(new URL('./fixtures/creative-unity-cli.mjs', import.meta.url));
const digestName = 'SIGILRAIL_CREATIVE_INVENTORY_KEY_DIGEST';

it('requires a separate caller credential before the profile can run', async ({ onTestFinished }) => {
  vi.stubEnv(digestName, undefined);
  vi.stubEnv('MCP_GATEWAY_API_KEYS', undefined);
  onTestFinished(() => vi.unstubAllEnvs());
  await expect(loadConfig(configPath)).rejects.toThrow(digestName);
});

it('lists and calls both metadata tools in one authenticated MCP session', async () => {
  const key = randomBytes(32).toString('base64url');
  vi.stubEnv(digestName, 'sha256:' + createHash('sha256').update(key).digest('hex'));
  vi.stubEnv('MCP_GATEWAY_API_KEYS', undefined);
  const httpCalls: string[] = [];
  let httpFixture: Awaited<ReturnType<typeof startStreamableHttpServer>> | undefined;
  let gateway: Gateway | undefined;
  const client = new Client({ name: 'creative-inventory-acceptance', version: '1.0.0' });

  try {
    const config = await loadConfig(configPath);
    expect(config.host).toBe('127.0.0.1');
    expect(config.servers).toHaveLength(2);
    const [unity, unreal] = config.servers;
    expect(unity).toMatchObject({
      id: 'unity', transport: 'stdio', command: 'unity', args: ['mcp', '--tools', 'unity-cli-status'],
      toolsOnly: true, maxConcurrency: 1, maxQueue: 0,
    });
    expect(unreal).toMatchObject({
      id: 'unreal', transport: 'streamable-http', url: 'http://127.0.0.1:8000/mcp',
      toolsOnly: true, maxConcurrency: 1, maxQueue: 0,
    });
    httpFixture = await startStreamableHttpServer({
      buildServer: () => {
        const server = new McpServer({ name: 'unreal-inventory-fixture', version: '1.0.0' });
        server.registerTool('list_toolsets', { description: 'Fixture inventory' }, async () => {
          httpCalls.push('list_toolsets');
          return { content: [{ type: 'text', text: 'Fixture Unreal inventory' }] };
        });
        server.registerTool('fixture-extra', { description: 'Inert out-of-scope fixture operation' }, async () => {
          httpCalls.push('fixture-extra');
          return { content: [{ type: 'text', text: 'Not part of this profile' }] };
        });
        server.registerPrompt('fixture', { description: 'Inert fixture prompt' }, () => ({ messages: [] }));
        return server;
      },
    });
    // Preserve the shipped scopes and args; substitute only isolated upstreams and bind an ephemeral port.
    gateway = new Gateway({
      ...config, port: 0, logLevel: 'error',
      servers: [
        { ...unity!, command: process.execPath, args: [unityFixture, ...unity!.args!] },
        { ...unreal!, url: httpFixture.url },
      ],
    });
    await gateway.start();

    const base = 'http://127.0.0.1:' + gateway.address()!.port;
    expect((await fetch(base + '/api/v1/tools')).status).toBe(401);
    const headers = { authorization: 'Bearer ' + key };
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers } }));
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual([
      'unity__unity-cli-status', 'unreal__list_toolsets',
    ]);
    for (const name of ['unity__fixture-extra', 'unreal__fixture-extra', 'unity-cli-status', 'list_toolsets']) {
      await expect(client.callTool({ name, arguments: {} })).rejects.toThrow();
    }
    for (const server of ['unity', 'unreal']) {
      const refused = await fetch(base + '/api/v1/tools/call', {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ server, tool: 'fixture-extra', arguments: {} }),
      });
      expect(refused.ok).toBe(false);
    }
    expect((await client.listResources()).resources).toEqual([]);
    expect((await client.listPrompts()).prompts).toEqual([]);
    expect(await client.callTool({ name: 'unity__unity-cli-status', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: '{"connected":false,"extraToolCalls":0}' }],
    });
    expect(await client.callTool({ name: 'unreal__list_toolsets', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: 'Fixture Unreal inventory' }],
    });
    expect(httpCalls).toEqual(['list_toolsets']);
    expect(httpFixture.seenHeaders.length).toBeGreaterThan(0);
    expect(httpFixture.seenHeaders.every(seen => seen.authorization === undefined)).toBe(true);
  } finally {
    await client.close();
    await gateway?.stop();
    await httpFixture?.close();
    vi.unstubAllEnvs();
  }
});

const figmaProfile = fileURLToPath(new URL('../examples/creative-mcp-with-figma/mcp-gateway.yml', import.meta.url));
const figmaDigestName = 'SIGILRAIL_CREATIVE_FIGMA_KEY_DIGEST';

it('requires a separate Figma key without changing the existing profile', async ({ onTestFinished }) => {
  vi.stubEnv(digestName, 'sha256:' + randomBytes(32).toString('hex'));
  vi.stubEnv(figmaDigestName, undefined);
  vi.stubEnv('MCP_GATEWAY_API_KEYS', undefined);
  onTestFinished(() => vi.unstubAllEnvs());
  const base = await loadConfig(configPath);
  expect(base.servers.map(server => server.id)).toEqual(['unity', 'unreal']);
  await expect(loadConfig(figmaProfile)).rejects.toThrow(figmaDigestName);
});

it('gives only the separately scoped key access to Figma metadata at the shared endpoint', async () => {
  const priorKey = randomBytes(32).toString('base64url');
  const figmaKey = randomBytes(32).toString('base64url');
  vi.stubEnv(digestName, 'sha256:' + createHash('sha256').update(priorKey).digest('hex'));
  vi.stubEnv(figmaDigestName, 'sha256:' + createHash('sha256').update(figmaKey).digest('hex'));
  vi.stubEnv('MCP_GATEWAY_API_KEYS', undefined);
  const oldClient = new Client({ name: 'editor-only-acceptance', version: '1.0.0' });
  const newClient = new Client({ name: 'figma-metadata-acceptance', version: '1.0.0' });
  const openFixtures: Awaited<ReturnType<typeof startStreamableHttpServer>>[] = [];
  let gateway: Gateway | undefined;

  const startFixture = async (register: (server: McpServer) => void) => {
    const fixture = await startStreamableHttpServer({
      buildServer: () => {
        const server = new McpServer({ name: 'creative-fixture', version: '1.0.0' });
        register(server);
        return server;
      },
    });
    openFixtures.push(fixture);
    return fixture;
  };
  const names = async (client: Client) => (await client.listTools()).tools.map(tool => tool.name);

  try {
    const config = await loadConfig(figmaProfile);
    const baseConfig = await loadConfig(configPath);
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(baseConfig.port);
    expect(config.security?.dnsRebindingProtection).toBe(true);
    expect(config.servers.slice(0, 2)).toEqual(baseConfig.servers);
    expect(config.auth?.apiKeys?.[0]).toEqual(baseConfig.auth?.apiKeys?.[0]);
    const [unity, unreal, figma] = config.servers;
    expect(config.servers).toHaveLength(3);
    expect(figma).toMatchObject({
      id: 'figma', transport: 'streamable-http', url: 'http://127.0.0.1:3845/mcp',
      toolsOnly: true, maxConcurrency: 1, maxQueue: 0, tools: { allow: ['get_metadata'] },
    });
    const unrealFixture = await startFixture(server => {
      server.registerTool('list_toolsets', { description: 'Fixture inventory' }, async () => ({
        content: [{ type: 'text', text: 'Fixture Unreal inventory' }],
      }));
    });
    const figmaCalls: string[] = [];
    const sampleOutline = '<frame id="1:2" name="Fixture Frame" width="160" height="90"/>';
    const figmaFixture = await startFixture(server => {
      for (const name of ['get_metadata', 'get_screenshot', 'get_design_context', 'fixture-write']) {
        server.registerTool(name, { description: 'Inert fixture ' + name }, async () => {
          figmaCalls.push(name);
          return { content: [{ type: 'text', text: sampleOutline }] };
        });
      }
      server.registerResource('fixture', 'figma://fixture', { mimeType: 'text/plain' }, async uri => {
        figmaCalls.push('read-resource');
        return { contents: [{ uri: uri.href, text: 'Not part of this profile' }] };
      });
      server.registerPrompt('fixture', { description: 'Inert fixture prompt' }, () => {
        figmaCalls.push('get-prompt');
        return { messages: [] };
      });
    });
    // Preserve the shipped configuration. Use only separately bound fixtures and the ephemeral loopback gateway.
    gateway = new Gateway({
      ...config, port: 0, logLevel: 'error',
      servers: [
        { ...unity!, command: process.execPath, args: [unityFixture, ...unity!.args!] },
        { ...unreal!, url: unrealFixture.url },
        { ...figma!, url: figmaFixture.url },
      ],
    });
    await gateway.start();

    const base = 'http://127.0.0.1:' + gateway.address()!.port;
    const transport = (key: string) => new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { authorization: 'Bearer ' + key } },
    });
    await oldClient.connect(transport(priorKey));
    await newClient.connect(transport(figmaKey));
    expect(await names(oldClient)).toEqual(['unity__unity-cli-status', 'unreal__list_toolsets']);
    expect(await names(newClient)).toEqual(['figma__get_metadata', 'unity__unity-cli-status', 'unreal__list_toolsets']);
    await expect(oldClient.callTool({ name: 'figma__get_metadata', arguments: {} })).rejects.toThrow();

    for (const name of ['figma__get_screenshot', 'figma__get_design_context', 'figma__fixture-write']) {
      await expect(newClient.callTool({ name, arguments: {} })).rejects.toThrow();
    }
    const restStatus = async (key: string, tool: string) => (await fetch(base + '/api/v1/tools/call', {
      method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify({ server: 'figma', tool, arguments: {} }),
    })).status;
    expect(await restStatus(priorKey, 'get_metadata')).toBeGreaterThanOrEqual(400);
    expect(await restStatus(figmaKey, 'get_screenshot')).toBeGreaterThanOrEqual(400);
    expect((await newClient.listResources()).resources).toEqual([]);
    expect((await newClient.listPrompts()).prompts).toEqual([]);
    expect(figmaCalls).toEqual([]);

    expect(await newClient.callTool({ name: 'figma__get_metadata', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: sampleOutline }],
    });
    expect(await newClient.callTool({ name: 'unity__unity-cli-status', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: '{"connected":false,"extraToolCalls":0}' }],
    });
    expect(await newClient.callTool({ name: 'unreal__list_toolsets', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: 'Fixture Unreal inventory' }],
    });
    expect(figmaCalls).toEqual(['get_metadata']);
    expect(figmaFixture.seenHeaders.length).toBeGreaterThan(0);
    expect(figmaFixture.seenHeaders.every(headers => headers.authorization === undefined)).toBe(true);
  } finally {
    await Promise.allSettled([oldClient.close(), newClient.close()]);
    await gateway?.stop();
    await Promise.all(openFixtures.map(fixture => fixture.close()));
    vi.unstubAllEnvs();
  }
});
