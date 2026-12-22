import { createHash, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ErrorCode, ListPromptsRequestSchema, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema,
  McpError, PromptListChangedNotificationSchema, ResourceListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { expect, it } from 'vitest';
import { validateConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { startStreamableHttpServer } from './fixtures/remote-servers.js';

it('keeps a completed prompt directory across interrupted upstream pages and restarts a changed list only once', async () => {
  type Phase = 'initial' | 'interrupted' | 'continually-changing' | 'recovered' | 'cleared';
  let phase: Phase = 'initial';
  let recoveredRestarts = 0;
  const requests: string[] = [];
  const upstream = await startStreamableHttpServer({
    buildServer: () => {
      const fixture = new McpServer({ name: 'paged-editor-fixture', version: '1' }, {
        capabilities: { prompts: { listChanged: true }, resources: { listChanged: true } },
      });
      fixture.server.setRequestHandler(ListResourcesRequestSchema, async () => ({
        resources: [{ uri: 'fixture://scene/' + phase, name: phase }],
      }));
      // Resources are supported but this normal optional method is not.
      fixture.server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => {
        throw new McpError(ErrorCode.MethodNotFound, 'No templates in this fixture');
      });
      fixture.server.setRequestHandler(ListPromptsRequestSchema, async ({ params }) => {
        const cursor = params?.cursor;
        requests.push(phase + '/' + (cursor ?? 'first'));
        if (phase === 'cleared') return { prompts: [] };
        if (phase === 'interrupted') {
          if (!cursor) return { prompts: [{ name: 'unfinished-preview' }], nextCursor: 'late' };
          throw new McpError(ErrorCode.InternalError, 'Fixture page temporarily unavailable');
        }
        if (phase === 'continually-changing' || (phase === 'recovered' && recoveredRestarts === 0)) {
          if (!cursor) return { prompts: [{ name: 'superseded-preview' }], nextCursor: 'expired' };
          if (phase === 'recovered') recoveredRestarts++;
          throw new McpError(ErrorCode.InvalidParams, 'Fixture catalog changed', { reason: 'prompt-catalog-changed' });
        }
        if (!cursor) return { prompts: [{ name: phase + '-a' }], nextCursor: 'tail' };
        expect(cursor).toBe('tail');
        return { prompts: [{ name: phase + '-b' }] };
      });
      return fixture;
    },
  });
  const key = randomBytes(32).toString('base64url');
  const hash = 'sha256:' + createHash('sha256').update(key).digest('hex');
  let gateway: Gateway | undefined;
  const client = new Client({ name: 'paged-editor-client', version: '1' });
  let resourceChanges = 0, promptChanges = 0;
  client.setNotificationHandler(ResourceListChangedNotificationSchema, async () => { resourceChanges++; });
  client.setNotificationHandler(PromptListChangedNotificationSchema, async () => { promptChanges++; });
  const visible = async () => (await client.listPrompts()).prompts.map(p => p.name);

  try {
    gateway = new Gateway({ ...validateConfig({
      version: 13,
      host: '127.0.0.1',
      auth: { strategy: 'api-key', apiKeys: [{ name: 'editor-client', key: hash, scope: { servers: ['editor'] } }] },
      mcp: { allowedOrigins: [] },
      servers: [{ id: 'editor', name: 'Editor fixture', transport: 'streamable-http', url: upstream.url, timeoutMs: 5000 }],
    }), port: 0, logLevel: 'error' });
    await gateway.start();
    await client.connect(new StreamableHTTPClientTransport(
      new URL('http://127.0.0.1:' + gateway.address()!.port + '/mcp'),
      { requestInit: { headers: { authorization: 'Bearer ' + key } } },
    ));
    const initial = ['initial-a', 'initial-b'];
    expect(await visible()).toEqual(initial);
    expect((await client.listResources()).resources.map(r => r.uri)).toEqual(['fixture://scene/initial']);
    expect((await client.listResourceTemplates()).resourceTemplates).toEqual([]);
    expect(requests).toEqual(['initial/first', 'initial/tail']);
    await expect.poll(() => gateway!.getMcpEndpoint()!.getSessions()[0]?.streams).toBe(1);
    expect(upstream.servers).toHaveLength(1);
    const peer = upstream.servers[0]!.server;
    async function refresh(next: Phase, notice: number, expected: string[]) {
      const previous = requests.length;
      phase = next;
      await peer.sendPromptListChanged();
      // The independent resource list advancing confirms the aggregate
      // refresh finished before reading the prompt view again.
      await expect.poll(() => resourceChanges).toBe(notice);
      expect(requests.slice(previous)).toEqual(expected.map(suffix => next + '/' + suffix));
      expect((await client.listResources()).resources.map(r => r.uri)).toEqual(['fixture://scene/' + next]);
    }

    await refresh('interrupted', 1, ['first', 'late']);
    expect(await visible()).toEqual(initial);
    expect(promptChanges).toBe(0);
    await refresh('continually-changing', 2, ['first', 'expired', 'first', 'expired']);
    expect(await visible()).toEqual(initial);
    expect(promptChanges).toBe(0);

    await refresh('recovered', 3, ['first', 'expired', 'first', 'tail']);
    await expect.poll(() => promptChanges).toBe(1);
    expect(await visible()).toEqual(['recovered-a', 'recovered-b']);
    await refresh('cleared', 4, ['first']);
    await expect.poll(() => promptChanges).toBe(2);
    expect(await visible()).toEqual([]);
  } finally {
    await client.close();
    await gateway?.stop();
    await upstream.close();
  }
}, 15_000);
