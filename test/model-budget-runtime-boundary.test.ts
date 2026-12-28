import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateConfig } from '../src/config/loader.js';
import { diffAgainst } from '../src/gateway/admin.js';
import { Gateway } from '../src/gateway/index.js';
import { UniversalModelKeys } from '../src/secrets/universal-model-keys.js';

// ModelBudgetStore is not in the live path. These are refusal and evidence contracts,
// not a test of provider billing or an assertion that any adapter bounds all charges.
const local = globalThis.fetch;
const owner = 'gateway-budget-boundary-fixture';
const target = 'fixture-text';
const alias = 'openai/' + target;
const provider = { apiKeyEnv: 'SIGILRAIL_PROVIDER_BUDGET_FIXTURE', models: [target], clientIds: ['key:owner'], maxOutputTokens: 32 };
const grant = { models: [alias], rpm: 2, concurrency: 1, ttlSeconds: 300 };
const responses = { model: alias, input: 'fixture' };
const chat = { model: alias, messages: [{ role: 'user', content: 'fixture' }] };
const native = { provider: 'openai', model: target, input: 'fixture' };
const amount = { currency: 'USD', maximum: '1.00', mode: 'hard' };

it('preserves ordinary cost diffs outside Model Hub and ignores equivalent price-map order', () => {
  const ordinary = { host: '127.0.0.1', port: 4000, servers: [] };
  const costs = { models: { a: { input: 1, output: 1 }, b: { input: 2, output: 2 } } };
  expect(diffAgainst(ordinary, { ...ordinary, costs })[0]).not.toHaveProperty('restart');
  const hub = { ...ordinary, modelHub: { openai: provider } };
  const reordered = { models: { b: costs.models.b, a: costs.models.a } };
  expect(diffAgainst({ ...hub, costs }, { ...hub, costs: reordered })).toEqual([]);
});

it('previews restart and rejects a mixed admin edit without applying its other changes', async () => {
  const gateway = new Gateway({ host: '127.0.0.1', port: 0, logLevel: 'error', servers: [],
    controlPlane: { configApi: true }, modelHub: { openai: provider },
    auth: { strategy: 'api-key', apiKeys: [{ name: 'owner', key: owner }] } });
  try {
    await gateway.start();
    const url = 'http://127.0.0.1:' + gateway.address()!.port + '/api/v1/admin/config';
    const headers = { authorization: 'Bearer ' + owner };
    const current = await local(url, { headers });
    expect(current.status).toBe(200);
    const tag = current.headers.get('etag')!;
    const snapshot = await current.json() as { config: Record<string, unknown> };
    const edit = { method: 'PUT', headers: { ...headers, 'if-match': tag, 'content-type': 'application/json' },
      body: JSON.stringify({ ...snapshot.config, logLevel: 'warn', costs: { currency: 'USD' } }) };
    const preview = await local(url + '?dryRun=true', edit);
    expect(await preview.json()).toMatchObject({ applied: false, changes: [
      { path: 'costs', restart: true }, { path: 'logLevel' },
    ] });
    const commit = await local(url, edit);
    expect(commit.status).toBe(409);
    expect(await commit.json()).toMatchObject({ error: { code: 'MODEL_HUB_COST_RESTART_REQUIRED' } });
    const after = await local(url, { headers });
    expect(after.headers.get('etag')).toBe(tag);
    expect(await after.json()).toEqual(snapshot);
  } finally { await gateway.stop(); }
});

describe.skipIf(process.platform === 'win32')('Model Hub monetary policy boundary with a persisted SI key', () => {
  let gateway: Gateway;
  let dir: string;
  let base: string;
  let fixture: Server;
  let providerCalls: number;
  let requestedOutputLimits: number[];
  let storeId: string;

  function config(extra: Record<string, unknown> = {}) {
    const validated = validateConfig({
      version: 13, host: '127.0.0.1', logLevel: 'error', servers: [],
      auth: { strategy: 'api-key', apiKeys: [{ name: 'owner', key: owner }] },
      tokenIntelligence: { enabled: true },
      modelHub: {
        openaiCompatibleCatalog: true, openaiCompatibleInference: true, openai: provider,
        universalKeys: { storeId, file: join(dir, 'keys.sqlite'), issuerClientIds: ['key:owner'],
          integrityKeyEnv: 'SIGILRAIL_UNIVERSAL_KEYS_BUDGET_FIXTURE' },
      },
      ...extra,
    });
    return { ...validated, port: 0 }; // OS-assigned test listener, not a configurable port.
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(realpathSync(tmpdir()), 'model-budget-boundary-'));
    storeId = randomUUID();
    const settings = config();
    vi.stubEnv(settings.modelHub!.universalKeys!.integrityKeyEnv, randomBytes(32).toString('base64url'));
    vi.stubEnv(provider.apiKeyEnv, 'provider-local-fixture');
    UniversalModelKeys.open(settings.modelHub!.universalKeys!, true).clear();
    providerCalls = 0;
    requestedOutputLimits = [];
    fixture = createServer((req, res) => {
      providerCalls++;
      let body = '';
      req.setEncoding('utf8');
      req.on('data', chunk => { body += chunk; });
      req.once('end', () => {
        requestedOutputLimits.push(JSON.parse(body).max_output_tokens);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          object: 'response', status: 'completed', model: 'unconfigured-revision',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'fixture' }] }],
          usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
        }));
      });
    });
    await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
    const endpoint = 'http://127.0.0.1:' + (fixture.address() as AddressInfo).port;
    vi.spyOn(globalThis, 'fetch').mockImplementation((target, init) => {
      if (String(target) !== 'https://api.openai.com/v1/responses') throw new Error('Unexpected provider destination');
      return local(endpoint, init);
    });
    gateway = new Gateway(settings);
    await gateway.start();
    base = 'http://127.0.0.1:' + gateway.address()!.port;
  });

  afterEach(async () => {
    await gateway?.stop();
    if (fixture?.listening) {
      fixture.closeAllConnections();
      await new Promise<void>(resolve => fixture.close(() => resolve()));
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const call = (path: string, key: string, body?: unknown, method?: string) => local(base + path, {
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    ...(method ? { method } : {}),
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  });
  async function mint() {
    const created = await call('/api/v1/ai/keys', owner, grant);
    expect(created.status).toBe(201);
    return await created.json() as { apiKey: string };
  }

  it('does not silently ignore unimplemented hard limits at issuance or inference', async () => {
    const refused = await call('/api/v1/ai/keys', owner, { ...grant, budget: amount });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: 'invalid-model-key-grant' });
    expect(await (await call('/api/v1/ai/keys', owner)).json()).toEqual({ keys: [] });
    const { apiKey } = await mint();
    expect((await call('/api/v1/ai/inference', owner, { ...native, budget: amount })).status).toBe(400);
    expect((await call('/v1/responses', apiKey, { ...responses, budget: amount })).status).toBe(400);
    expect((await call('/v1/chat/completions', apiKey, { ...chat, budget: amount })).status).toBe(400);
    expect(await (await call('/api/v1/ai/keys', owner)).json()).toMatchObject({ keys: [{ localAttempts: 0 }] });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(providerCalls).toBe(0);
  });

  it('applies only the lower output request ceiling and preserves the grant across rotation and restart', async () => {
    for (const maxOutputTokens of [15, 4097, 24.5]) {
      expect((await call('/api/v1/ai/keys', owner, { ...grant, maxOutputTokens })).status).toBe(400);
    }
    const issue = async (maxOutputTokens: number) => {
      const response = await call('/api/v1/ai/keys', owner, { ...grant, maxOutputTokens });
      expect(response.status).toBe(201);
      const issued = await response.json() as { key: { id: string; maxOutputTokens: number }; apiKey: string };
      expect(issued.key.maxOutputTokens).toBe(maxOutputTokens);
      return issued;
    };
    const quote = await call('/api/v1/ai/keys/quote-policy', owner);
    expect(quote.status).toBe(200);
    expect(await quote.json()).toEqual({version:1,mode:'off'});
    const deploymentOnly = await mint();
    const higher = await issue(64), capped = await issue(16);
    const inspectOutput = async (id: string, effectiveMaximum: number) => {
      const report = await local(base + '/api/v1/ai/keys', { headers: {
        authorization: 'Bearer ' + owner, 'X-Sigilrail-Scope-Preview': '1',
      } });
      expect(report.status).toBe(200);
      expect(report.headers.get('cache-control')).toBe('no-store');
      expect(await report.json()).toMatchObject({ scopePreview: expect.arrayContaining([
        expect.objectContaining({id, outputTokenLimits: [{alias, deploymentMaximum: 32, effectiveMaximum}]}),
      ]) });
    };
    await inspectOutput(higher.key.id, 32);
    await inspectOutput(capped.key.id, 16);
    expect(providerCalls).toBe(0);
    expect((await call('/v1/responses', deploymentOnly.apiKey, responses)).status).toBe(200);
    expect((await call('/v1/chat/completions', higher.apiKey, chat)).status).toBe(200);
    expect((await call('/v1/responses', capped.apiKey, responses)).status).toBe(200);
    expect(requestedOutputLimits).toEqual([32, 32, 16]);

    const rotation = await call('/api/v1/ai/keys/' + capped.key.id + '/rotate', owner, undefined, 'POST');
    expect(rotation.status).toBe(201);
    const rotated = await rotation.json();
    expect(rotated.key.maxOutputTokens).toBe(16);
    expect((await call('/v1/responses', capped.apiKey, responses)).status).toBe(401);
    await gateway.stop();
    gateway = new Gateway(config());
    await gateway.start();
    base = 'http://127.0.0.1:' + gateway.address()!.port;
    expect(await (await call('/api/v1/ai/keys', owner)).json()).toMatchObject({
      keys: expect.arrayContaining([expect.objectContaining({ id: rotated.key.id, maxOutputTokens: 16 })]),
    });
    await inspectOutput(rotated.key.id, 16);
    expect(requestedOutputLimits).toEqual([32, 32, 16]);
    expect((await call('/v1/chat/completions', rotated.apiKey, chat)).status).toBe(200);
    expect((await call('/api/v1/ai/inference', owner, native)).status).toBe(200);
    expect(requestedOutputLimits).toEqual([32, 32, 16, 16, 32]);
  });

  it('honors explicit smaller Responses limits without consuming admission for an out-of-policy limit',async()=>{
    const created=await call('/api/v1/ai/keys',owner,{...grant,maxOutputTokens:24});
    expect(created.status).toBe(201);
    const {apiKey}=await created.json();
    const request=(credential:string,limit:number)=>call('/v1/responses',credential,{...responses,max_output_tokens:limit});
    const tooHigh=await request(apiKey,25);
    expect(tooHigh.status).toBe(400);
    expect(await tooHigh.json()).toMatchObject({error:{code:'model_output_limit_exceeds_policy'}});
    expect((await request(owner,33)).status).toBe(400);
    expect((await call('/api/v1/ai/inference',owner,{...native,requestedOutputTokens:16})).status).toBe(400);
    expect(providerCalls).toBe(0);
    const report=await call('/api/v1/ai/keys',owner);
    expect(await report.json()).toMatchObject({keys:[{localAttempts:0}]});
    for(const limit of [16,24]) {
      const answer=await request(apiKey,limit);
      expect(answer.status).toBe(200);
      expect(await answer.json()).toMatchObject({max_output_tokens:limit,usage:{total_tokens:7}});
    }
    expect((await request(owner,16)).status).toBe(200);
    expect(requestedOutputLimits).toEqual([16,24,16]);
    await gateway.stop();
    const next=config();
    gateway=new Gateway({...next,modelHub:{...next.modelHub!,openai:{...provider,maxOutputTokens:20}}});
    await gateway.start();base='http://127.0.0.1:'+gateway.address()!.port;
    // The stored key has not changed; the newly current deployment cap is lower.
    expect((await request(apiKey,21)).status).toBe(400);
    expect((await request(apiKey,20)).status).toBe(200);
    expect(requestedOutputLimits).toEqual([16,24,16,20]);
  });

  it('honors explicit Chat limits for the current persisted SI Key and deployment ceilings',async()=>{
    const created=await call('/api/v1/ai/keys',owner,{...grant,maxOutputTokens:24});
    expect(created.status).toBe(201);
    const {apiKey,key}=await created.json();
    const requested=(credential:string,option:Record<string,number>)=>call('/v1/chat/completions',credential,{...chat,...option});
    for(const field of ['max_tokens','max_completion_tokens']){
      const tooHigh=await requested(apiKey,{[field]:25});
      expect(tooHigh.status).toBe(400);
      expect(await tooHigh.json()).toMatchObject({error:{code:'model_output_limit_exceeds_policy'}});
      expect((await requested(owner,{[field]:33})).status).toBe(400);
    }
    expect((await requested(apiKey,{max_tokens:16,max_completion_tokens:16})).status).toBe(400);
    expect(providerCalls).toBe(0);
    expect(await (await call('/api/v1/ai/keys',owner)).json()).toMatchObject({keys:[{localAttempts:0}]});
    expect((await requested(apiKey,{max_tokens:16})).status).toBe(200);
    expect((await requested(apiKey,{max_completion_tokens:24})).status).toBe(200);
    expect((await requested(owner,{max_completion_tokens:16})).status).toBe(200);
    expect(requestedOutputLimits).toEqual([16,24,16]);
    await gateway.stop();
    const next=config();
    gateway=new Gateway({...next,modelHub:{...next.modelHub!,openai:{...provider,maxOutputTokens:20}}});
    await gateway.start();base='http://127.0.0.1:'+gateway.address()!.port;
    expect((await requested(apiKey,{max_tokens:21})).status).toBe(400);
    expect((await requested(apiKey,{max_completion_tokens:20})).status).toBe(200);
    expect(requestedOutputLimits).toEqual([16,24,16,20]);
    expect((await call('/api/v1/ai/keys/'+key.id,owner,undefined,'DELETE')).status).toBe(204);
    expect((await requested(apiKey,{max_tokens:16})).status).toBe(401);
    expect(requestedOutputLimits).toEqual([16,24,16,20]);
  });

  it('requires restart for cost policy changes and leaves the previous generation intact', async () => {
    const { apiKey } = await mint();
    const before = config();
    const next = config({ costs: { budgets: [{ name: 'monthly', period: 'month', limit: 1, action: 'block' }] } });
    expect(diffAgainst(before, next)).toMatchObject([{ path: 'costs', change: 'added', restart: true }]);
    const generation = gateway.generation.id;
    await expect(gateway.reload(next)).rejects.toThrow('Model Hub cost policy changes require restart');
    expect(gateway.generation.id).toBe(generation);
    expect((await call('/v1/models', apiKey)).status).toBe(200);

    await gateway.stop();
    gateway = new Gateway(next);
    await gateway.start();
    base = 'http://127.0.0.1:' + gateway.address()!.port;
    await gateway.reload({ ...next, logLevel: 'warn' });
    expect(diffAgainst(next, before)).toMatchObject([{ path: 'costs', change: 'removed', restart: true }]);
    await expect(gateway.reload(before)).rejects.toThrow('Model Hub cost policy changes require restart');
    await expect(gateway.reload(config({ costs: { currency: 'USD' } }))).rejects.toThrow('require restart');
    expect((await call('/v1/models', apiKey)).status).toBe(404);
    expect((await call('/v1/responses', apiKey, responses)).status).toBe(404);
    expect((await call('/api/v1/ai/inference', owner, native)).status).toBe(404);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(providerCalls).toBe(0);
  });

  it('rechecks reloadable tool controls for an already issued key and its owner', async () => {
    const { apiKey } = await mint();
    const controls = {
      quotas: { quotas: { rules: [{ name: 'daily', period: 'day', limit: 1 }] } },
      realtimeBudgets: { features: { realtimeBudgets: { budgets: [{ name: 'hourly', metric: 'cost', limit: 1 }] } } },
      billing: { features: { billing: { currency: 'USD' } } },
    };
    for (const [name, control] of Object.entries(controls)) {
      expect((await call('/v1/models', apiKey)).status).toBe(200);
      const next = config(control);
      expect(next).toHaveProperty(name);
      await gateway.reload(next);
      for (const r of [
        await call('/api/v1/ai/keys', owner, grant),
        await call('/api/v1/ai/inference', owner, native),
        await call('/v1/responses', owner, responses),
        await call('/v1/responses', apiKey, responses),
        await call('/v1/chat/completions', apiKey, chat),
      ]) {
        expect(r.status, name).toBe(404);
        if (new URL(r.url).pathname.startsWith('/v1/')) {
          expect(r.headers.get('x-should-retry')).toBe('false');
          expect(await r.json(), name).toMatchObject({ error: { code: 'not_found' } });
        } else {
          expect(await r.json(), name).toMatchObject({ error: 'model-hub-unavailable', status: 'not-dispatched' });
        }
      }
      await gateway.reload(config());
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(providerCalls).toBe(0);
    expect(await (await call('/api/v1/ai/keys', owner)).json()).toMatchObject({ keys: [{ localAttempts: 0 }] });
    // Positive control: same key, same endpoint, same body. A returned SDK alias and
    // complete token total are not evidence of the provider's actual billable model.
    const response = await call('/v1/responses', apiKey, responses);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ model: alias, usage: { total_tokens: 7 } });
    expect(providerCalls).toBe(1);
    await new Promise<void>(resolve => setImmediate(resolve)); // drain deferred observations
    const { events } = await (await call('/api/v1/token-usage', owner)).json() as { events: unknown[] };
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      attemptId: response.headers.get('x-request-id'), source: 'model-hub', invocationSurface: 'si-key',
      requestedModel: target, actualModel: null, status: 'success', totalTokens: 7, cost: null, currency: null,
    });
  });
});
