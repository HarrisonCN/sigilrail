import { createHash, randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ListPromptsRequestSchema, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema,
  LoggingMessageNotificationSchema, PromptListChangedNotificationSchema, ResourceListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { expect, it } from 'vitest';
import { validateConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';
import { startStreamableHttpServer } from './fixtures/remote-servers.js';

it('coalesces ordinary upstream directory edits and never publishes the superseded intermediate read', async () => {
  let scene = 'initial';
  const reads: string[] = [];
  let active = 0, peak = 0;
  const intermediate = Promise.withResolvers<void>(), final = Promise.withResolvers<void>();
  const upstream = await startStreamableHttpServer({
    buildServer: () => {
      const fixture = new McpServer({ name: 'scene-catalog-fixture', version: '1' }, {
        capabilities: { prompts: { listChanged: true }, resources: { listChanged: true }, logging: {} },
      });
      fixture.server.setRequestHandler(ListResourcesRequestSchema, async () => ({
        resources: [{ uri: 'fixture://scene/' + scene, name: scene }],
      }));
      fixture.server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({ resourceTemplates: [] }));
      fixture.server.setRequestHandler(ListPromptsRequestSchema, async () => {
        const captured = scene;
        reads.push(captured);
        active++;
        peak = Math.max(peak, active);
        try {
          if (captured === 'intermediate') await intermediate.promise;
          if (captured === 'final') await final.promise;
          return { prompts: [{ name: captured, description: 'Read-only fixture scene metadata' }] };
        } finally { active--; }
      });
      return fixture;
    },
  });
  const key = randomBytes(32).toString('base64url');
  const hash = 'sha256:' + createHash('sha256').update(key).digest('hex');
  let gateway: Gateway | undefined;
  const client = new Client({ name: 'scene-catalog-client', version: '1' });
  const events: string[] = [], markers: unknown[] = [];
  client.setNotificationHandler(PromptListChangedNotificationSchema, async () => { events.push('prompts'); });
  client.setNotificationHandler(ResourceListChangedNotificationSchema, async () => { events.push('resources'); });
  client.setNotificationHandler(LoggingMessageNotificationSchema, async notice => { markers.push(notice.params.data); });
  const prompts = async () => (await client.listPrompts()).prompts.map(p => p.name);
  const resources = async () => (await client.listResources()).resources.map(r => r.uri);

  try {
    gateway = new Gateway({ ...validateConfig({
      version: 13,
      host: '127.0.0.1',
      auth: { strategy: 'api-key', apiKeys: [{ name: 'scene-client', key: hash, scope: { servers: ['editor'] } }] },
      mcp: { allowedOrigins: [] },
      servers: [{ id: 'editor', name: 'Scene fixture', transport: 'streamable-http', url: upstream.url, timeoutMs: 5000 }],
    }), port: 0, logLevel: 'error' });
    await gateway.start();
    const url = new URL('http://127.0.0.1:' + gateway.address()!.port + '/mcp');
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: 'Bearer ' + key } },
    }));
    expect(await prompts()).toEqual(['initial']);
    expect(await resources()).toEqual(['fixture://scene/initial']);
    await client.setLoggingLevel('info');
    await expect.poll(() => gateway!.getMcpEndpoint()!.getSessions()[0]?.streams).toBe(1);
    expect(upstream.servers).toHaveLength(1);
    const peer = upstream.servers[0]!.server;

    scene = 'intermediate';
    await peer.sendPromptListChanged();
    await expect.poll(() => reads).toEqual(['initial', 'intermediate']);

    // The marker follows these normal notifications on the same upstream
    // stream. Receiving it downstream proves the gateway has processed them.
    scene = 'second-edit';
    await peer.sendResourceListChanged();
    scene = 'third-edit';
    await peer.sendPromptListChanged();
    scene = 'final';
    await peer.sendResourceListChanged();
    await peer.sendLoggingMessage({ level: 'info', data: 'edits-delivered' });
    await expect.poll(() => markers).toContain('edits-delivered');
    expect(reads).toEqual(['initial', 'intermediate']);
    expect(active).toBe(1);

    intermediate.resolve();
    await expect.poll(() => reads).toEqual(['initial', 'intermediate', 'final']);
    expect(await prompts()).toEqual(['initial']);
    expect(await resources()).toEqual(['fixture://scene/initial']);
    expect(events).toEqual([]);

    final.resolve();
    // Observe the pushed events before another list updates the client's
    // observed version. The gateway need not notify a client that read it already.
    await expect.poll(() => [...events].sort()).toEqual(['prompts', 'resources']);
    expect(await prompts()).toEqual(['final']);
    expect(await resources()).toEqual(['fixture://scene/final']);
    expect(reads).toEqual(['initial', 'intermediate', 'final']);
    expect(peak).toBe(1);
  } finally {
    intermediate.resolve();
    final.resolve();
    await client.close();
    await gateway?.stop();
    await upstream.close();
  }
}, 15_000);

it('keeps concrete resource and template list observations separate during ordinary catalog refreshes', async () => {
  let resourceName = 'scene', templateName = 'object', promptName = 'initial';
  const upstream = await startStreamableHttpServer({
    buildServer: () => {
      const fixture = new McpServer({ name: 'editor-directory-fixture', version: '1' }, {
        capabilities: { resources: { listChanged: true }, prompts: { listChanged: true } },
      });
      fixture.server.setRequestHandler(ListResourcesRequestSchema, async () => ({
        resources: [{ uri: 'fixture://editor/' + resourceName, name: resourceName }],
      }));
      fixture.server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
        resourceTemplates: [{ uriTemplate: 'fixture://editor/' + templateName + '/{id}', name: templateName }],
      }));
      fixture.server.setRequestHandler(ListPromptsRequestSchema, async () => ({
        prompts: [{ name: promptName }],
      }));
      return fixture;
    },
  });
  const key = randomBytes(32).toString('base64url');
  const hash = 'sha256:' + createHash('sha256').update(key).digest('hex');
  let gateway: Gateway | undefined;
  const client = new Client({ name: 'editor-directory-client', version: '1' });
  const events: string[] = [];
  client.setNotificationHandler(ResourceListChangedNotificationSchema, async () => { events.push('resources'); });
  client.setNotificationHandler(PromptListChangedNotificationSchema, async () => { events.push('prompts'); });
  const resourceNames = async () => (await client.listResources()).resources.map(r => r.name);
  const templateNames = async () => (await client.listResourceTemplates()).resourceTemplates.map(t => t.name);

  try {
    gateway = new Gateway({ ...validateConfig({
      version: 13,
      host: '127.0.0.1',
      auth: { strategy: 'api-key', apiKeys: [{ name: 'directory-client', key: hash, scope: { servers: ['editor'] } }] },
      mcp: { allowedOrigins: [] },
      servers: [{ id: 'editor', name: 'Editor directory fixture', transport: 'streamable-http', url: upstream.url }],
    }), port: 0, logLevel: 'error' });
    await gateway.start();
    await client.connect(new StreamableHTTPClientTransport(
      new URL('http://127.0.0.1:' + gateway.address()!.port + '/mcp'),
      { requestInit: { headers: { authorization: 'Bearer ' + key } } },
    ));
    expect(await resourceNames()).toEqual(['scene']);
    expect(await templateNames()).toEqual(['object']);
    expect((await client.listPrompts()).prompts.map(p => p.name)).toEqual(['initial']);
    await expect.poll(() => gateway!.getMcpEndpoint()!.getSessions()[0]?.streams).toBe(1);
    expect(upstream.servers).toHaveLength(1);
    const peer = upstream.servers[0]!.server;
    // Prompt notifications follow any resource notification in the same
    // refresh. They provide a positive synchronization marker, rather than
    // assuming no event occurred because a short sleep elapsed.
    async function refresh(nextPrompt: string, changeResources: boolean, expected: string[]) {
      const start = events.length;
      promptName = nextPrompt;
      if (changeResources) await peer.sendResourceListChanged();
      else await peer.sendPromptListChanged();
      await expect.poll(() => events.slice(start)).toContain('prompts');
      expect(events.slice(start)).toEqual(expected);
      expect((await client.listPrompts()).prompts.map(p => p.name)).toEqual([nextPrompt]);
    }

    await refresh('prompt-only', false, ['prompts']);
    templateName = 'asset';
    // Reading a concrete resource directory does not observe a template.
    expect(await resourceNames()).toEqual(['scene']);
    await refresh('template-edited', true, ['resources', 'prompts']);
    expect(await templateNames()).toEqual(['asset']);
    await refresh('prompt-again', false, ['prompts']);

    resourceName = 'overview';
    expect(await templateNames()).toEqual(['asset']);
    await refresh('resource-edited', true, ['resources', 'prompts']);
    expect(await resourceNames()).toEqual(['overview']);
    await refresh('final-prompt-only', false, ['prompts']);
  } finally {
    await client.close();
    await gateway?.stop();
    await upstream.close();
  }
}, 15_000);
