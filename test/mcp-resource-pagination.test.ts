import { createHash, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { expect, it } from 'vitest';
import { validateConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { startStreamableHttpServer, type RemoteServer } from './fixtures/remote-servers.js';

const digest = (key: string) => 'sha256:' + createHash('sha256').update(key).digest('hex');
type Page = { resources: { uri: string }[]; nextCursor?: string };

for (const mode of ['session SDK', 'stateless wire'] as const) {
  it(mode + ' restarts a changed resource listing without interrupting an unaffected scope', async () => {
    const wide = randomBytes(32).toString('base64url'), narrow = randomBytes(32).toString('base64url');
    const clients: Client[] = [], upstreams: RemoteServer[] = [];
    let gateway: Gateway | undefined;
    let reads = 0;
    const add = (server: McpServer, name: string) => server.registerResource(name, 'fixture://catalog/' + name,
      { mimeType: 'text/plain' }, async uri => {
        reads++;
        return { contents: [{ uri: uri.href, text: name }] };
      });
    const upstream = async (names: string[]) => {
      const fixture = await startStreamableHttpServer({
        buildServer: () => {
          const s = new McpServer({ name: 'resource-catalog-fixture', version: '1' });
          for (const name of names) add(s, name);
          return s;
        },
      });
      upstreams.push(fixture);
      return fixture;
    };

    try {
      const a = await upstream(['overview']);
      const b = await upstream(['asset', 'scene']);
      gateway = new Gateway({ ...validateConfig({
        version: 13,
        host: '127.0.0.1',
        auth: { strategy: 'api-key', apiKeys: [
          { name: 'all-visible-resources', key: digest(wide), scope: { servers: ['a', 'b'] } },
          { name: 'stable-resources', key: digest(narrow), scope: { servers: ['b'] } },
        ] },
        mcp: { pageSize: 1, allowedOrigins: [] },
        servers: [
          { id: 'a', name: 'Updating fixture', transport: 'streamable-http', url: a.url },
          { id: 'b', name: 'Stable fixture', transport: 'streamable-http', url: b.url },
        ],
      }), port: 0, logLevel: 'error' });
      await gateway.start();
      const url = new URL('http://127.0.0.1:' + gateway.address()!.port + '/mcp');

      async function forKey(key: string): Promise<(cursor?: string) => Promise<Page>> {
        const authorization = 'Bearer ' + key;
        if (mode === 'session SDK') {
          const client = new Client({ name: 'resource-catalog-qualification', version: '1' });
          clients.push(client);
          await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization } } }));
          return cursor => client.listResources(cursor === undefined ? undefined : { cursor });
        }
        let id = 0;
        return async cursor => {
          const version = '2026-07-28';
          const response = await fetch(url, { method: 'POST', headers: {
            authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
            'mcp-method': 'resources/list', 'mcp-protocol-version': version,
          }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'resources/list', params: {
            cursor, _meta: { 'io.modelcontextprotocol/protocolVersion': version },
          } }) });
          const body = await response.json() as { result: Page; error?: { code: number; message: string; data?: unknown } };
          if (body.error) throw new McpError(body.error.code, body.error.message, body.error.data);
          return body.result;
        };
      }

      const all = await forKey(wide), subset = await forKey(narrow);
      const old = await all(), stable = await subset();
      expect(old.resources.map(r => r.uri)).toEqual(['fixture://catalog/overview']);
      expect(stable.resources.map(r => r.uri)).toEqual(['fixture://catalog/asset']);
      expect(old.nextCursor).toBeTruthy();
      expect(stable.nextCursor).toBeTruthy();

      expect(a.servers.length).toBeGreaterThan(0);
      for (const server of a.servers) add(server, 'activity');
      await expect.poll(async () => (await all()).resources[0]?.uri).toBe('fixture://catalog/activity');
      await expect(all(old.nextCursor)).rejects.toMatchObject({
        code: -32602, data: { reason: 'resource-catalog-changed' },
      });
      expect(await subset(stable.nextCursor)).toMatchObject({ resources: [{ uri: 'fixture://catalog/scene' }] });

      const names: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 4; i++) {
        const page = await all(cursor);
        names.push(...page.resources.map(r => r.uri));
        cursor = page.nextCursor;
      }
      expect(names).toEqual(['activity', 'overview', 'asset', 'scene'].map(name => 'fixture://catalog/' + name));
      expect(cursor).toBeUndefined();
      expect(reads).toBe(0);
    } finally {
      await Promise.all(clients.map(c => c.close()));
      await gateway?.stop();
      await Promise.all(upstreams.map(f => f.close()));
    }
  });
}
