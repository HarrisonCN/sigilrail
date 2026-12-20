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
import { checkMcpToolCatalog } from '../src/mcp/catalog-check.js';
import { startStreamableHttpServer } from './fixtures/remote-servers.js';

const example = (name: string) => fileURLToPath(new URL('../examples/' + name + '/mcp-gateway.yml', import.meta.url));
const file = example('creative-mcp-with-local-engines');
const baseProfile = example('creative-mcp-inventory');
const unityFixture = fileURLToPath(new URL('./fixtures/creative-unity-cli.mjs', import.meta.url));
const createScene = fileURLToPath(new URL('./fixtures/blender-inventory-create.py', import.meta.url));
const baseDigest = 'SIGILRAIL_CREATIVE_INVENTORY_KEY_DIGEST';
const combinedDigest = 'SIGILRAIL_CREATIVE_LOCAL_ENGINES_KEY_DIGEST';
const digest = (data: string | Buffer) => 'sha256:' + createHash('sha256').update(data).digest('hex');
const engineTools = ['blender__get_scene_inventory', 'godot__get_godot_version'] as const;
const editorTools = ['unity__unity-cli-status', 'unreal__list_toolsets'] as const;
const allTools = [...engineTools, ...editorTools];

it('requires a new combined credential instead of expanding the prior key', async ({ onTestFinished }) => {
  vi.stubEnv('MCP_GATEWAY_API_KEYS', undefined);
  vi.stubEnv(baseDigest, digest(randomBytes(32)));
  vi.stubEnv(combinedDigest, undefined);
  onTestFinished(() => vi.unstubAllEnvs());
  expect((await loadConfig(baseProfile)).servers.map(s => s.id)).toEqual(['unity', 'unreal']);
  await expect(loadConfig(file)).rejects.toThrow(combinedDigest);
});

async function qualification(native?: { blender: string; godot: string }) {
  const temp = await mkdtemp(join(tmpdir(), 'sigilrail-auth-creative-engines-'));
  const scene = join(temp, 'fixture.blend');
  const priorKey = randomBytes(32).toString('base64url');
  const combinedKey = randomBytes(32).toString('base64url');
  vi.stubEnv(baseDigest, digest(priorKey));
  vi.stubEnv(combinedDigest, digest(combinedKey));
  vi.stubEnv('SIGILRAIL_BLENDER_EXECUTABLE', native?.blender ?? process.execPath);
  vi.stubEnv('SIGILRAIL_BLENDER_SCENE', scene);
  vi.stubEnv('SIGILRAIL_GODOT_EXECUTABLE', native?.godot ?? join(temp, 'not-installed-godot'));
  vi.stubEnv('MCP_GATEWAY_API_KEYS', undefined);

  const prior = new Client({ name: 'two-editor-client', version: '1' });
  const combined = new Client({ name: 'local-engines-client', version: '1' });
  const calls: string[] = [];
  let gateway: Gateway | undefined;
  let fixture: Awaited<ReturnType<typeof startStreamableHttpServer>> | undefined;
  try {
    let sourceDigest: string | undefined;
    let version: string | undefined;
    if (native) {
      const run = promisify(execFile);
      const opts = {
        cwd: temp,
        env: { HOME: temp, TMPDIR: temp, XDG_CACHE_HOME: temp, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
        timeout: 8000, killSignal: 'SIGKILL' as const, maxBuffer: 64 * 1024,
      };
      await run(native.blender, [
        '--background', '--factory-startup', '--disable-autoexec', '--offline-mode',
        '--threads', '1', '--python-exit-code', '2', '--python', createScene,
      ], opts);
      sourceDigest = digest(await readFile(scene));
      version = (await run(native.godot, ['--version'], opts)).stdout.trim();
      expect(version).toMatch(/^4\./);
    }
    const config = await loadConfig(file);
    const original = await loadConfig(baseProfile);
    expect(config.host).toBe('127.0.0.1');
    expect(config.port).toBe(original.port);
    expect(config.auth?.apiKeys?.[0]).toEqual(original.auth?.apiKeys?.[0]);
    expect(config.servers.slice(0, 2)).toEqual(original.servers);
    expect(config.servers.map(server => server.id)).toEqual(['unity', 'unreal', 'blender', 'godot']);
    expect(config.policy?.default).toBe('deny');
    const names = ['unity-cli-status', 'list_toolsets', 'get_scene_inventory', 'get_godot_version'];
    for (const [i, server] of config.servers.entries()) {
      expect(server).toMatchObject({ toolsOnly: true, maxConcurrency: 1, maxQueue: 0, tools: { allow: [names[i]] } });
    }
    fixture = await startStreamableHttpServer({
      buildServer: () => {
        const server = new McpServer({ name: 'unreal-inventory-fixture', version: '1' });
        for (const name of ['list_toolsets', 'fixture-extra']) {
          server.registerTool(name, { description: 'Inert test fixture' }, async () => {
            calls.push(name);
            return { content: [{ type: 'text', text: 'Fixture Unreal inventory' }] };
          });
        }
        return server;
      },
    });
    const [unity, unreal, blender, godot] = config.servers;
    // Keep the shipped identities, policies, and local adapters; replace only
    // Unity/Unreal with separately bound fixtures and use an ephemeral port.
    gateway = new Gateway({
      ...config, port: 0, logLevel: 'error',
      servers: [
        { ...unity!, command: process.execPath, args: [unityFixture, ...unity!.args!] },
        { ...unreal!, url: fixture.url }, blender!, godot!,
      ],
    });
    await gateway.start();
    const address = 'http://127.0.0.1:' + gateway.address()!.port + '/mcp';
    const transport = (key: string) => new StreamableHTTPClientTransport(new URL(address), {
      requestInit: { headers: { authorization: 'Bearer ' + key } },
    });
    const oldTransport = transport(priorKey);
    const combinedTransport = transport(combinedKey);
    await prior.connect(oldTransport);
    await combined.connect(combinedTransport);
    expect(combinedTransport.sessionId).toBeTruthy();
    expect(combinedTransport.sessionId).not.toBe(oldTransport.sessionId);
    expect((await prior.listTools()).tools.map(t => t.name)).toEqual([...editorTools]);
    expect((await combined.listTools()).tools.map(t => t.name)).toEqual(allTools);
    expect(await checkMcpToolCatalog(address, combinedKey, allTools)).toEqual({
      status: 'match', toolCount: 4, missing: [], unexpectedCount: 0,
    });
    expect(calls).toEqual([]);

    for (const name of engineTools) await expect(prior.callTool({ name, arguments: {} })).rejects.toThrow();
    for (const name of ['unity__fixture-extra', 'unreal__fixture-extra']) {
      await expect(combined.callTool({ name, arguments: {} })).rejects.toThrow();
    }
    expect((await combined.listResources()).resources).toEqual([]);
    expect((await combined.listPrompts()).prompts).toEqual([]);
    expect(await combined.callTool({ name: editorTools[0], arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: '{"connected":false,"extraToolCalls":0}' }],
    });
    expect(await combined.callTool({ name: editorTools[1], arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: 'Fixture Unreal inventory' }],
    });
    const inventory = () => combined.callTool({ name: engineTools[0], arguments: {} });
    const engineVersion = () => combined.callTool({ name: engineTools[1], arguments: {} });
    if (native) {
      const response = await inventory();
      expect(response.isError).not.toBe(true);
      const content = response.content as Array<{ type: string; text?: string }>;
      expect(content).toHaveLength(1);
      expect(content[0]?.type).toBe('text');
      const count = JSON.parse(content[0]!.text!);
      expect(Object.keys(count).sort()).toEqual(['blenderVersion', 'objectCount', 'objectTypes']);
      expect(count).toMatchObject({ objectCount: 4, objectTypes: { CAMERA: 1, EMPTY: 1, MESH: 2 } });
      expect(await engineVersion()).toMatchObject({ content: [{ type: 'text', text: version }] });
      expect(digest(await readFile(scene))).toBe(sourceDigest);
      await rename(scene, join(temp, 'preserved.blend'));
    } else {
      expect(await engineVersion()).toMatchObject({
        isError: true, content: [{ type: 'text', text: 'Godot version unavailable.' }],
      });
    }
    expect(await inventory()).toMatchObject({
      isError: true, content: [{ type: 'text', text: 'Blender inventory unavailable.' }],
    });
    expect(combinedTransport.sessionId).toBeTruthy();
    expect(calls).toEqual(['list_toolsets']);
    expect(fixture.seenHeaders.length).toBeGreaterThan(0);
    expect(fixture.seenHeaders.every(headers => headers.authorization === undefined)).toBe(true);
  } finally {
    await Promise.allSettled([prior.close(), combined.close()]);
    await gateway?.stop();
    await fixture?.close();
    await rm(temp, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}

it('opens one four-tool session without expanding the prior two-tool session', async () => qualification(), 20_000);
const nativeBlender = process.env.SIGILRAIL_TEST_BLENDER;
const nativeGodot = process.env.SIGILRAIL_TEST_GODOT;
it.skipIf(!nativeBlender || !nativeGodot)('calls both real local engines from the same authorized combined session',
  async () => qualification({ blender: nativeBlender!, godot: nativeGodot! }), 30_000);
