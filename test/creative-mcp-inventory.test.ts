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
