import { createHash, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpError, type GetPromptResult, type ListPromptsResult } from '@modelcontextprotocol/sdk/types.js';
import { expect, it } from 'vitest';
import { validateConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { startStreamableHttpServer, type RemoteServer } from './fixtures/remote-servers.js';

const digest = (key: string) => 'sha256:' + createHash('sha256').update(key).digest('hex');

for (const mode of ['session SDK', 'stateless wire'] as const) {
  it(mode + ' restarts a changed prompt listing and preserves the unchanged scope', async () => {
    const wide = randomBytes(32).toString('base64url'), narrow = randomBytes(32).toString('base64url');
    const clients: Client[] = [], upstreams: RemoteServer[] = [];
    const retrieved: string[] = [];
    const updateDescription: Array<() => void> = [];
    let gateway: Gateway | undefined;
    const add = (s: McpServer, id: string, name: string) => s.registerPrompt(name, { description: 'Fixture ' + name }, () => {
      retrieved.push(id + '/' + name);
      return { messages: [{ role: 'user', content: { type: 'text', text: id + '/' + name } }] };
    });
    const upstream = async (id: string, names: string[]) => {
      const fixture = await startStreamableHttpServer({
        buildServer: () => {
          const s = new McpServer({ name: 'prompt-catalog-fixture-' + id, version: '1' });
          for (const name of names) {
            const prompt = add(s, id, name);
            if (id === 'a' && name === 'overview')
              updateDescription.push(() => prompt.update({ description: 'Revised fixture overview' }));
          }
          return s;
        },
      });
      upstreams.push(fixture);
      return fixture;
    };

    try {
      const a = await upstream('a', ['overview', 'render']);
      const b = await upstream('b', ['asset', 'render']);
      gateway = new Gateway({ ...validateConfig({
        version: 13,
        host: '127.0.0.1',
        auth: { strategy: 'api-key', apiKeys: [
          { name: 'all-visible-prompts', key: digest(wide), scope: { servers: ['a', 'b'] } },
          { name: 'stable-prompts', key: digest(narrow), scope: { servers: ['b'] } },
        ] },
        mcp: { pageSize: 1, allowedOrigins: [] },
        servers: [
          { id: 'a', name: 'Updating fixture', transport: 'streamable-http', url: a.url },
          { id: 'b', name: 'Stable fixture', transport: 'streamable-http', url: b.url },
        ],
      }), port: 0, logLevel: 'error' });
      await gateway.start();
      const url = new URL('http://127.0.0.1:' + gateway.address()!.port + '/mcp');

      async function forKey(key: string) {
        const authorization = 'Bearer ' + key;
        if (mode === 'session SDK') {
          const client = new Client({ name: 'prompt-catalog-qualification', version: '1' });
          clients.push(client);
          await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization } } }));
          return {
            list: (cursor?: string) => client.listPrompts(cursor === undefined ? undefined : { cursor }),
            get: (name: string) => client.getPrompt({ name }),
          };
        }
        let id = 0;
        const call = async <T>(method: 'prompts/list' | 'prompts/get', params: { cursor?: string; name?: string }): Promise<T> => {
          const version = '2026-07-28';
          const response = await fetch(url, { method: 'POST', headers: {
            authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
            'mcp-method': method, 'mcp-protocol-version': version,
            ...(params.name === undefined ? {} : { 'mcp-name': params.name }),
          }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params: {
            ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': version },
          } }) });
          const body = await response.json() as { result: T; error?: { code: number; message: string; data?: unknown } };
          if (body.error) throw new McpError(body.error.code, body.error.message, body.error.data);
          expect(response.status).toBe(200);
          return body.result;
        };
        return {
          list: (cursor?: string) => call<ListPromptsResult>('prompts/list', { cursor }),
          get: (name: string) => call<GetPromptResult>('prompts/get', { name }),
        };
      }

      const all = await forKey(wide), subset = await forKey(narrow);
      const old = await all.list(), stable = await subset.list();
      expect(old.prompts).toEqual([{ name: 'overview', description: 'Fixture overview' }]);
      expect(stable.prompts.map(p => p.name)).toEqual(['asset']);
      expect(old.nextCursor).toBeTruthy();
      expect(stable.nextCursor).toBeTruthy();

      // The reference upstream notifies the gateway about ordinary catalog edits.
      expect(updateDescription.length).toBeGreaterThan(0);
      for (const update of updateDescription) update();
      await expect.poll(async () => (await all.list()).prompts[0]?.description).toBe('Revised fixture overview');
      await expect(all.list(old.nextCursor)).rejects.toMatchObject({
        code: -32602, data: { reason: 'prompt-catalog-changed' },
      });
      const beforeInsertion = await all.list();
      expect(beforeInsertion.nextCursor).toBeTruthy();
      for (const s of a.servers) add(s, 'a', 'activity');
      await expect.poll(async () => (await all.list()).prompts[0]?.name).toBe('activity');
      await expect(all.list(beforeInsertion.nextCursor)).rejects.toMatchObject({
        code: -32602, data: { reason: 'prompt-catalog-changed' },
      });
      const stableEnd = await subset.list(stable.nextCursor);
      expect(stableEnd.prompts.map(p => p.name)).toEqual(['render']);
      expect(stableEnd.nextCursor).toBeUndefined();

      const visible: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 5; i++) {
        const page = await all.list(cursor);
        visible.push(...page.prompts.map(p => p.name));
        cursor = page.nextCursor;
      }
      expect(visible).toEqual(['activity', 'overview', 'a__render', 'asset', 'b__render']);
      expect(cursor).toBeUndefined();
      expect(retrieved).toEqual([]);

      expect((await all.get('a__render')).messages).toEqual([{ role: 'user', content: { type: 'text', text: 'a/render' } }]);
      expect((await subset.get('render')).messages).toEqual([{ role: 'user', content: { type: 'text', text: 'b/render' } }]);
      expect(retrieved).toEqual(['a/render', 'b/render']);
    } finally {
      await Promise.all(clients.map(c => c.close()));
      await gateway?.stop();
      await Promise.all(upstreams.map(f => f.close()));
    }
  });
}
