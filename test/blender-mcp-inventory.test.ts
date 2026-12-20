import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { startStreamableHttpServer } from './fixtures/remote-servers.js';

const file = fileURLToPath(new URL('../examples/creative-mcp-with-blender/mcp-gateway.yml', import.meta.url));
const baseProfile = fileURLToPath(new URL('../examples/creative-mcp-inventory/mcp-gateway.yml', import.meta.url));
const createScene = fileURLToPath(new URL('./fixtures/blender-inventory-create.py', import.meta.url));
const unityFixture = fileURLToPath(new URL('./fixtures/creative-unity-cli.mjs', import.meta.url));
const baseDigest = 'SIGILRAIL_CREATIVE_INVENTORY_KEY_DIGEST';
const blenderDigest = 'SIGILRAIL_CREATIVE_BLENDER_KEY_DIGEST';
const realBlender = process.env.SIGILRAIL_TEST_BLENDER;
const digest = (key: string) => 'sha256:' + createHash('sha256').update(key).digest('hex');
const blendTool = 'blender__get_scene_inventory';

it('requires a separate Blender credential', async ({ onTestFinished }) => {
  vi.stubEnv(baseDigest, 'sha256:' + randomBytes(32).toString('hex'));
  vi.stubEnv(blenderDigest, undefined);
  vi.stubEnv('MCP_GATEWAY_API_KEYS', undefined);
  onTestFinished(() => vi.unstubAllEnvs());
  expect((await loadConfig(baseProfile)).servers.map(server => server.id)).toEqual(['unity', 'unreal']);
  await expect(loadConfig(file)).rejects.toThrow(blenderDigest);
});

async function qualification(executable: string | undefined) {
  const temp = await mkdtemp(join(tmpdir(), 'sigilrail-auth-blender-'));
  const source = join(temp, 'fixture.blend');
  const ordinaryKey = randomBytes(32).toString('base64url');
  const inventoryKey = randomBytes(32).toString('base64url');
  vi.stubEnv(baseDigest, digest(ordinaryKey));
  vi.stubEnv(blenderDigest, digest(inventoryKey));
  vi.stubEnv('SIGILRAIL_BLENDER_EXECUTABLE', executable ?? process.execPath);
  vi.stubEnv('SIGILRAIL_BLENDER_SCENE', source);
  vi.stubEnv('MCP_GATEWAY_API_KEYS', undefined);
  const oldClient = new Client({ name: 'editor-only-acceptance', version: '1.0.0' });
  const inventoryClient = new Client({ name: 'blender-inventory-acceptance', version: '1.0.0' });
  let gateway: Gateway | undefined;
  let fixture: Awaited<ReturnType<typeof startStreamableHttpServer>> | undefined;
  try {
    let sourceHash: string | undefined;
    if (executable) {
      await promisify(execFile)(executable, [
        '--background', '--factory-startup', '--disable-autoexec', '--offline-mode',
        '--threads', '1', '--python-exit-code', '2', '--python', createScene,
      ], {
        cwd: temp,
        env: { HOME: temp, TMPDIR: temp, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' },
        timeout: 8000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
      });
      sourceHash = digest((await readFile(source)).toString('base64'));
    }
    const config = await loadConfig(file);
    const original = await loadConfig(baseProfile);
    expect(config.port).toBe(original.port);
    expect(config.host).toBe('127.0.0.1');
    expect(config.auth?.apiKeys?.[0]).toEqual(original.auth?.apiKeys?.[0]);
    expect(config.servers.slice(0, 2)).toEqual(original.servers);
    const [unity, unreal, blender] = config.servers;
    expect(blender).toMatchObject({
      transport: 'stdio', command: 'node', toolsOnly: true, maxConcurrency: 1, maxQueue: 0,
      tools: { allow: ['get_scene_inventory'] },
    });
    fixture = await startStreamableHttpServer({
      buildServer: () => {
        const server = new McpServer({ name: 'unreal-inventory-fixture', version: '1.0.0' });
        server.registerTool('list_toolsets', { description: 'Inert test fixture' }, async () => ({
          content: [{ type: 'text', text: 'Fixture Unreal inventory' }],
        }));
        return server;
      },
    });
    gateway = new Gateway({
      ...config, port: 0, logLevel: 'error',
      servers: [
        { ...unity!, command: process.execPath, args: [unityFixture, ...unity!.args!] },
        { ...unreal!, url: fixture.url },
        blender!,
      ],
    });
    await gateway.start();

    const base = 'http://127.0.0.1:' + gateway.address()!.port;
    const transport = (key: string) => new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { authorization: 'Bearer ' + key } },
    });
    await oldClient.connect(transport(ordinaryKey));
    await inventoryClient.connect(transport(inventoryKey));
    expect((await oldClient.listTools()).tools.map(t => t.name)).toEqual([
      'unity__unity-cli-status', 'unreal__list_toolsets',
    ]);
    expect((await inventoryClient.listTools()).tools.map(t => t.name)).toEqual([
      blendTool, 'unity__unity-cli-status', 'unreal__list_toolsets',
    ]);
    await expect(oldClient.callTool({ name: blendTool, arguments: {} })).rejects.toThrow();
    expect(await inventoryClient.callTool({ name: 'unreal__list_toolsets', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: 'Fixture Unreal inventory' }],
    });
    if (executable) {
      const inventory = await inventoryClient.callTool({ name: blendTool, arguments: {} });
      expect(inventory.isError).not.toBe(true);
      const content = inventory.content as Array<{ type: string; text?: string }>;
      expect(content).toHaveLength(1);
      expect(content[0]?.type).toBe('text');
      const output = JSON.parse(content[0]!.text!);
      expect(Object.keys(output).sort()).toEqual(['blenderVersion', 'objectCount', 'objectTypes']);
      expect(output).toMatchObject({ blenderVersion: [4, 3, 2], objectCount: 4, objectTypes: { CAMERA: 1, EMPTY: 1, MESH: 2 } });
      expect(await inventoryClient.callTool({ name: blendTool, arguments: { file: 'another.blend' } })).toMatchObject({ isError: true });
      expect(digest((await readFile(source)).toString('base64'))).toBe(sourceHash);
      await rename(source, join(temp, 'preserved.blend'));
    }
    expect(await inventoryClient.callTool({ name: blendTool, arguments: {} })).toMatchObject({
      isError: true, content: [{ type: 'text', text: 'Blender inventory unavailable.' }],
    });
  } finally {
    await Promise.allSettled([oldClient.close(), inventoryClient.close()]);
    await gateway?.stop();
    await fixture?.close();
    await rm(temp, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}

it('keeps the existing key isolated and reports unavailable without a scene', async () => qualification(undefined));
it.skipIf(!realBlender)('reads a synthetic scene via Blender 4.3.2 and never returns stale inventory', async () => qualification(realBlender), 25_000);
