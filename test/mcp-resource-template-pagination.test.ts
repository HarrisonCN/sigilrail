import { createHash, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpError, type CompleteResult, type ListResourceTemplatesResult, type ReadResourceResult } from '@modelcontextprotocol/sdk/types.js';
import { expect, it } from 'vitest';
import { validateConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { startStreamableHttpServer, type RemoteServer } from './fixtures/remote-servers.js';

const digest = (key: string) => 'sha256:' + createHash('sha256').update(key).digest('hex');
const uri = (server: string, name: string) => 'fixture://' + server + '/catalog/' + name + '/{id}';

for (const mode of ['session SDK', 'stateless wire'] as const) {
  it(mode + ' restarts a changed template listing and preserves scoped completion and reading', async () => {
    const wide = randomBytes(32).toString('base64url'), narrow = randomBytes(32).toString('base64url');
    const clients: Client[] = [], upstreams: RemoteServer[] = [];
    const removeOverview: Array<() => void> = [];
    const completions: string[] = [], reads: string[] = [];
    let gateway: Gateway | undefined;
    const upstream = async (id: string, names: string[]) => {
      const fixture = await startStreamableHttpServer({
        buildServer: () => {
          const s = new McpServer({ name: 'resource-template-fixture-' + id, version: '1' });
          for (const name of names) {
            const template = new ResourceTemplate(uri(id, name), {
              list: undefined,
              complete: { id: (value, context) => {
                completions.push(id + '/' + name);
                return value === 'dem' && context?.arguments?.project === 'fixture' ? ['demo'] : [];
              } },
            });
            const resource = s.registerResource(name, template, { title: 'Fixture ' + name, mimeType: 'text/plain' },
              async (location, arguments_) => {
                reads.push(id + '/' + name);
                return { contents: [{ uri: location.href, text: id + '/' + name + '/' + arguments_.id }] };
              });
            if (id === 'a' && name === 'overview') removeOverview.push(() => resource.remove());
          }
          return s;
        },
      });
      upstreams.push(fixture);
      return fixture;
    };

    try {
      const a = await upstream('a', ['overview', 'object']);
      const b = await upstream('b', ['asset', 'scene']);
      gateway = new Gateway({ ...validateConfig({
        version: 13,
        host: '127.0.0.1',
        auth: { strategy: 'api-key', apiKeys: [
          { name: 'all-visible-templates', key: digest(wide), scope: { servers: ['a', 'b'] } },
          { name: 'stable-templates', key: digest(narrow), scope: { servers: ['b'] } },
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
        const completion = (template: string) => ({
          ref: { type: 'ref/resource' as const, uri: template },
          argument: { name: 'id', value: 'dem' },
          context: { arguments: { project: 'fixture' } },
        });
        if (mode === 'session SDK') {
          const client = new Client({ name: 'template-catalog-qualification', version: '1' });
          clients.push(client);
          await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization } } }));
          return {
            list: (cursor?: string) => client.listResourceTemplates(cursor === undefined ? undefined : { cursor }),
            complete: (template: string) => client.complete(completion(template)),
            read: (uri: string) => client.readResource({ uri }),
          };
        }
        let id = 0;
        const call = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
          const version = '2026-07-28';
          const response = await fetch(url, { method: 'POST', headers: {
            authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
            'mcp-method': method, 'mcp-protocol-version': version,
            ...(method === 'resources/read' && typeof params.uri === 'string' ? { 'mcp-name': params.uri } : {}),
          }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params: {
            ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': version },
          } }) });
          const body = await response.json() as { result: T; error?: { code: number; message: string; data?: unknown } };
          if (body.error) throw new McpError(body.error.code, body.error.message, body.error.data);
          return body.result;
        };
        return {
          list: (cursor?: string) => call<ListResourceTemplatesResult>('resources/templates/list', { cursor }),
          complete: (template: string) => call<CompleteResult>('completion/complete', completion(template)),
          read: (uri: string) => call<ReadResourceResult>('resources/read', { uri }),
        };
      }

      const all = await forKey(wide), subset = await forKey(narrow);
      const old = await all.list(), stable = await subset.list();
      expect(old.resourceTemplates.map(r => r.uriTemplate)).toEqual([uri('a', 'overview')]);
      expect(stable.resourceTemplates.map(r => r.uriTemplate)).toEqual([uri('b', 'asset')]);
      expect(old.nextCursor).toBeTruthy();
      expect(stable.nextCursor).toBeTruthy();

      expect(removeOverview.length).toBeGreaterThan(0);
      for (const remove of removeOverview) remove();
      await expect.poll(async () => (await all.list()).resourceTemplates[0]?.uriTemplate).toBe(uri('a', 'object'));
      await expect(all.list(old.nextCursor)).rejects.toMatchObject({
        code: -32602, data: { reason: 'resource-template-catalog-changed' },
      });
      const stableEnd = await subset.list(stable.nextCursor);
      expect(stableEnd.resourceTemplates.map(r => r.uriTemplate)).toEqual([uri('b', 'scene')]);
      expect(stableEnd.nextCursor).toBeUndefined();

      const visible: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 3; i++) {
        const page = await all.list(cursor);
        visible.push(...page.resourceTemplates.map(r => r.uriTemplate));
        cursor = page.nextCursor;
      }
      expect(visible).toEqual([uri('a', 'object'), uri('b', 'asset'), uri('b', 'scene')]);
      expect(cursor).toBeUndefined();
      expect(completions).toEqual([]);
      expect(reads).toEqual([]);

      await expect(subset.complete(visible[0]!)).rejects.toThrow(/Resource not found/);
      expect(completions).toEqual([]);
      const value = (await all.complete(visible[0]!)).completion.values;
      expect(value).toEqual(['demo']);
      const object = visible[0]!.replace('{id}', value[0]!);
      const scene = stableEnd.resourceTemplates[0]!.uriTemplate.replace('{id}', 'demo');
      expect((await all.read(object)).contents).toEqual([{ uri: object, text: 'a/object/demo' }]);
      expect((await subset.read(scene)).contents).toEqual([{ uri: scene, text: 'b/scene/demo' }]);
      expect(completions).toEqual(['a/object']);
      expect(reads).toEqual(['a/object', 'b/scene']);
    } finally {
      await Promise.all(clients.map(c => c.close()));
      await gateway?.stop();
      await Promise.all(upstreams.map(f => f.close()));
    }
  });
}
