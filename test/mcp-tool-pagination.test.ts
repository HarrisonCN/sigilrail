import { createHash, randomBytes } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { expect, it } from 'vitest';
import { validateConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { startStreamableHttpServer } from './fixtures/remote-servers.js';

const digest = (key: string) => 'sha256:' + createHash('sha256').update(key).digest('hex');
type Page = { tools: { name: string; description?: string }[]; nextCursor?: string };

for (const mode of ['session', 'stateless'] as const) {
  it(`${mode} traversal restarts on a visible catalog change and continues for an unaffected scope`, async () => {
    const wide = randomBytes(32).toString('base64url');
    const narrow = randomBytes(32).toString('base64url');
    let dispatched = 0;
    const inert = async () => {
      dispatched++;
      return { content: [{ type: 'text' as const, text: 'Not invoked during discovery' }] };
    };
    const register = (server: McpServer, name: string) => server.registerTool(name, { description: 'Catalog fixture ' + name }, inert);
    const fixture = await startStreamableHttpServer({
      buildServer: () => {
        const server = new McpServer({ name: 'editor-catalog-fixture', version: '1.0.0' });
        register(server, 'beta');
        register(server, 'gamma');
        return server;
      },
    });
    let gateway: Gateway | undefined;
    try {
      gateway = new Gateway({ ...validateConfig({
        version: 13,
        host: '127.0.0.1',
        auth: { strategy: 'api-key', apiKeys: [
          { name: 'all-editor-metadata', key: digest(wide), scope: { servers: ['editor'] } },
          { name: 'two-editor-metadata-tools', key: digest(narrow), scope: { servers: ['editor'], tools: ['editor/beta', 'editor/gamma'] } },
        ] },
        mcp: { toolNaming: 'prefix', pageSize: 1, allowedOrigins: [] },
        servers: [{ id: 'editor', name: 'Editor fixture', transport: 'streamable-http', url: fixture.url, toolsOnly: true }],
      }), port: 0, logLevel: 'error' });
      await gateway.start();
      const url = 'http://127.0.0.1:' + gateway.address()!.port + '/mcp';

      async function open(key: string) {
        const base = { authorization: 'Bearer ' + key, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
        let requestId = 0;
        const post = (body: Record<string, unknown>, extra: Record<string, string> = {}) => fetch(url, {
          method: 'POST', headers: { ...base, ...extra }, body: JSON.stringify({ jsonrpc: '2.0', ...body }),
        });
        if (mode === 'session') {
          const init = await post({ id: ++requestId, method: 'initialize', params: {
            protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'catalog-qualification', version: '1' },
          } });
          const sid = init.headers.get('mcp-session-id');
          expect(sid).toBeTruthy();
          expect((await init.json()).result.protocolVersion).toBe('2025-11-25');
          const headers = { 'mcp-session-id': sid!, 'mcp-protocol-version': '2025-11-25' };
          const ready = await post({ method: 'notifications/initialized' }, headers);
          expect(ready.status).toBe(202);
          return async (cursor?: string) => (await post({
            id: ++requestId, method: 'tools/list', params: cursor === undefined ? {} : { cursor },
          }, headers)).json();
        }
        const headers = { 'mcp-method': 'tools/list', 'mcp-protocol-version': '2026-07-28' };
        return async (cursor?: string) => (await post({
          id: ++requestId, method: 'tools/list', params: {
            ...(cursor === undefined ? {} : { cursor }),
            _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
          },
        }, headers)).json();
      }

      const all = await open(wide);
      const subset = await open(narrow);
      const originalAll = (await all()).result as Page;
      const originalSubset = (await subset()).result as Page;
      expect(originalAll.tools.map(t => t.name)).toEqual(['editor__beta']);
      expect(originalSubset.tools.map(t => t.name)).toEqual(['editor__beta']);
      expect(originalAll.nextCursor).toBeTruthy();
      expect(originalSubset.nextCursor).toBeTruthy();

      // This is a regular upstream catalog update, not an invocation by the
      // gateway. Only the broader credential can discover the newly added tool.
      expect(fixture.servers.length).toBeGreaterThan(0);
      for (const server of fixture.servers) register(server, 'alpha');
      await expect.poll(async () => ((await all()).result as Page).tools.map(t => t.name)).toEqual(['editor__alpha']);

      expect(await all(originalAll.nextCursor)).toMatchObject({
        error: { code: -32602, data: { reason: 'tool-catalog-changed' } },
      });
      const stable = (await subset(originalSubset.nextCursor)).result as Page;
      expect(stable.tools.map(t => t.name)).toEqual(['editor__gamma']);
      expect(stable.nextCursor).toBeUndefined();

      const freshNames: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 3; i++) {
        const page = (await all(cursor)).result as Page;
        freshNames.push(...page.tools.map(t => t.name));
        cursor = page.nextCursor;
      }
      expect(freshNames).toEqual(['editor__alpha', 'editor__beta', 'editor__gamma']);
      expect(cursor).toBeUndefined();
      expect(dispatched).toBe(0);
    } finally {
      await gateway?.stop();
      await fixture.close();
    }
  });
}
