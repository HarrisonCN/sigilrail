import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, symlink, unlink } from 'node:fs/promises';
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

const file = fileURLToPath(new URL('../examples/creative-mcp-with-godot/mcp-gateway.yml', import.meta.url));
const baseProfile = fileURLToPath(new URL('../examples/creative-mcp-inventory/mcp-gateway.yml', import.meta.url));
const unityFixture = fileURLToPath(new URL('./fixtures/creative-unity-cli.mjs', import.meta.url));
const baseDigest = 'SIGILRAIL_CREATIVE_INVENTORY_KEY_DIGEST';
const godotDigest = 'SIGILRAIL_CREATIVE_GODOT_KEY_DIGEST';
const realGodot = process.env.SIGILRAIL_TEST_GODOT;
const digest = (key: string) => 'sha256:' + createHash('sha256').update(key).digest('hex');
const tool = 'godot__get_godot_version';

it('requires a separate Godot credential without changing the existing profile', async ({ onTestFinished }) => {
  vi.stubEnv(baseDigest, 'sha256:' + randomBytes(32).toString('hex'));
  vi.stubEnv(godotDigest, undefined);
  vi.stubEnv('MCP_GATEWAY_API_KEYS', undefined);
  onTestFinished(() => vi.unstubAllEnvs());
  expect((await loadConfig(baseProfile)).servers.map(server => server.id)).toEqual(['unity', 'unreal']);
  await expect(loadConfig(file)).rejects.toThrow(godotDigest);
});

async function qualification(executable: string | undefined) {
  const temp = await mkdtemp(join(tmpdir(), 'sigilrail-auth-godot-'));
  const selectedBinary = join(temp, 'approved-godot');
  const ordinaryKey = randomBytes(32).toString('base64url');
  const godotKey = randomBytes(32).toString('base64url');
  vi.stubEnv(baseDigest, digest(ordinaryKey));
  vi.stubEnv(godotDigest, digest(godotKey));
  vi.stubEnv('SIGILRAIL_GODOT_EXECUTABLE', selectedBinary);
  vi.stubEnv('MCP_GATEWAY_API_KEYS', undefined);
  const oldClient = new Client({ name: 'editor-only-acceptance', version: '1.0.0' });
  const godotClient = new Client({ name: 'godot-version-acceptance', version: '1.0.0' });
  let gateway: Gateway | undefined;
  let fixture: Awaited<ReturnType<typeof startStreamableHttpServer>> | undefined;
  try {
    let nativeVersion: string | undefined;
    if (executable) {
      const probe = await promisify(execFile)(executable, ['--version'], {
        cwd: temp,
        env: { HOME: temp, TMPDIR: temp, XDG_CACHE_HOME: temp, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' },
        timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 4096,
      });
      nativeVersion = probe.stdout.trim();
      expect(nativeVersion).toMatch(/^4\./);
      await symlink(executable, selectedBinary);
    }
    const config = await loadConfig(file);
    const original = await loadConfig(baseProfile);
    expect(config.port).toBe(original.port);
    expect(config.host).toBe('127.0.0.1');
    expect(config.auth?.apiKeys?.[0]).toEqual(original.auth?.apiKeys?.[0]);
    expect(config.servers.slice(0, 2)).toEqual(original.servers);
    const [unity, unreal, godot] = config.servers;
    expect(godot).toMatchObject({
      transport: 'stdio', command: 'node', toolsOnly: true, maxConcurrency: 1, maxQueue: 0,
      tools: { allow: ['get_godot_version'] },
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
        godot!,
      ],
    });
    await gateway.start();

    const base = 'http://127.0.0.1:' + gateway.address()!.port;
    const transport = (key: string) => new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { authorization: 'Bearer ' + key } },
    });
    await oldClient.connect(transport(ordinaryKey));
    await godotClient.connect(transport(godotKey));
    expect((await oldClient.listTools()).tools.map(t => t.name)).toEqual([
      'unity__unity-cli-status', 'unreal__list_toolsets',
    ]);
    expect((await godotClient.listTools()).tools.map(t => t.name)).toEqual([
      tool, 'unity__unity-cli-status', 'unreal__list_toolsets',
    ]);
    await expect(oldClient.callTool({ name: tool, arguments: {} })).rejects.toThrow();
    await expect(godotClient.callTool({ name: 'godot__get_project_info', arguments: {} })).rejects.toThrow();
    expect(await godotClient.callTool({ name: 'unreal__list_toolsets', arguments: {} })).toMatchObject({
      content: [{ type: 'text', text: 'Fixture Unreal inventory' }],
    });
    if (executable) {
      const version = await godotClient.callTool({ name: tool, arguments: {} });
      expect(version.isError).not.toBe(true);
      expect(version.content).toEqual([{ type: 'text', text: nativeVersion }]);
      expect(await godotClient.callTool({ name: tool, arguments: { project: 'sample.godot' } })).toMatchObject({ isError: true });
      // Only remove the test-local link. The installed binary is never modified.
      await unlink(selectedBinary);
    }
    expect(await godotClient.callTool({ name: tool, arguments: {} })).toMatchObject({
      isError: true, content: [{ type: 'text', text: 'Godot version unavailable.' }],
    });
  } finally {
    await Promise.allSettled([oldClient.close(), godotClient.close()]);
    await gateway?.stop();
    await fixture?.close();
    await rm(temp, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}

it('keeps the existing key isolated and reports unavailable without Godot', async () => qualification(undefined));
it.skipIf(!realGodot)('returns the exact native Godot version and never returns a stale result', async () => qualification(realGodot), 15_000);
