import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { hashApiKey } from '../src/auth/middleware.js';
import { generateSigningKey } from '../src/config/gitops.js';
import { validateConfig } from '../src/config/loader.js';
import { Gateway } from '../src/gateway/index.js';

let gateway: Gateway | undefined;
let dir: string | undefined;
afterEach(async () => {
  await gateway?.stop();
  gateway = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

async function setup(configApi = true, profile: 'default' | 'hub' | 'hub-with-gitops' = 'default') {
  const operator = randomBytes(32).toString('hex');
  const scoped = randomBytes(32).toString('hex');
  const gitops = profile === 'hub-with-gitops' ? {
    environment: 'local', enforce: true,
    trustedKeys: [{ id: 'author', name: 'fixture', publicKey: generateSigningKey().publicKey }],
  } : undefined;
  const base = {
    version: 13, host: '127.0.0.1', servers: [], logLevel: 'error', controlPlane: { configApi, gitops },
    auth: { strategy: 'api-key', apiKeys: [
      { name: 'operator', key: hashApiKey(operator) },
      { name: 'limited', key: hashApiKey(scoped), scope: { tools: ['echo'] } },
    ] },
    features: { genaiOtel: {} },
    ...(profile !== 'default' ? { modelHub: { openai: {
      apiKeyEnv: 'SIGILRAIL_PROVIDER_ADMIN_CLI_FIXTURE', models: ['fixture-text'], clientIds: ['key:operator'],
    } } } : {}),
  };
  const gw = new Gateway({ ...validateConfig(base), port: 0 });
  gateway = gw;
  await gw.start();
  const url = 'http://127.0.0.1:' + gw.address()!.port;
  const root = mkdtempSync(join(tmpdir(), 'admin-cli-v13-'));
  dir = root;
  const save = (name: string, value: unknown) => {
    const file = join(root, name + '.json');
    writeFileSync(file, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    return file;
  };
  const run = (key: string, ...args: string[]) => {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith('MCP_GATEWAY_')) delete env[k];
    env.MCP_GATEWAY_URL = url;
    env.MCP_GATEWAY_ADMIN_KEY = key;
    return new Promise<{ code: number; out: string; err: string }>((resolve, reject) => {
      execFile(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args, '--json'],
        { env, timeout: 30_000, encoding: 'utf8' }, (error, out, err) => {
          if (error && typeof error.code !== 'number') return reject(error);
          resolve({ code: error ? Number(error.code) : 0, out, err });
        });
    });
  };
  return { gw, operator, scoped, base, run, save };
}

it('round trips explicit v13 through the CLI and live admin API with scoped keys and locally merged policy', async () => {
  const { gw, operator, scoped, base, run, save } = await setup();
  const generation = gw.generation.id;
  save('rules', { rules: [{ name: 'example', tools: ['echo'], effect: 'deny' }] });
  const file = save('desired', { ...base, policy: { files: ['rules.json'] } });
  const diff = await run(operator, 'diff', '-c', file);
  expect(diff.code).toBe(3);
  const changes = [{ path: 'policy', change: 'added', after: { rules: [{ name: 'example', effect: 'deny' }] } }];
  expect(JSON.parse(diff.out).changes).toMatchObject(changes);
  const dry = await run(operator, 'apply', '-c', file, '--dry-run');
  expect(dry.code).toBe(0);
  expect(JSON.parse(dry.out)).toMatchObject({ applied: false, dryRun: true, changes });
  expect(gw.generation.id).toBe(generation);
  const applied = await run(operator, 'apply', '-c', file);
  expect(applied.code).toBe(0);
  expect(JSON.parse(applied.out)).toMatchObject({ applied: true, changes });
  expect(gw.generation.id).toBeGreaterThan(generation);
  const same = await run(operator, 'diff', '-c', file);
  expect(same.code).toBe(0);
  expect(JSON.parse(same.out)).toEqual({ changes: [] });
  const denied = await run(scoped, 'apply', '-c', save('other', base));
  expect(denied.code).toBe(1);
  expect(denied.err).toContain('403');
}, 90_000);

it('keeps refused schema versions and disabled admin writes fail-closed', async () => {
  const { gw, operator, base, run, save } = await setup(false);
  const generation = gw.generation.id;
  const legacy = await run(operator, 'diff', '-c', save('legacy', { ...base, version: 12 }));
  expect(legacy.code).toBe(1);
  expect(legacy.err).toContain('schema v12 is no longer read');
  const blocked = await run(operator, 'apply', '-c', save('edit', { ...base, logLevel: 'warn' }));
  expect(blocked.code).toBe(1);
  expect(blocked.err).toContain('403');
  expect(blocked.err).toContain('Gateway answered 403: Config changes over the API are disabled');
  expect(gw.generation.id).toBe(generation);
}, 60_000);

it('masks budget reports without replacing or rebinding values on apply', async () => {
  const { gw, operator, base, run, save } = await setup();
  const generation = gw.generation.id;
  const calendar = { name: 'calendar', period: 'day', limit: 1, webhook: 'https://hooks.invalid/fixture-only-calendar' };
  const preview = await run(operator, 'apply', '-c', save('calendar', { ...base, costs: { budgets: [calendar] } }), '--dry-run');
  expect(preview.code).toBe(0);
  expect(preview.out + preview.err).not.toContain('fixture-only-');
  expect(JSON.parse(preview.out)).toMatchObject({
    applied: false, dryRun: true, changes: [{ path: 'costs', after: { budgets: [{ webhook: '<redacted>' }] } }],
  });
  expect(gw.generation.id).toBe(generation);

  const budget = (name: string) => ({ name, metric: 'cost', limit: 2, webhook: 'https://hooks.invalid/fixture-only-' + name });
  const a = budget('first'), b = budget('second');
  for (const budgets of [[a, b], [b, a]]) {
    const file = save('limits-' + budgets[0]!.name, {
      ...base, features: { ...base.features, realtimeBudgets: { budgets } },
    });
    const result = await run(operator, 'apply', '-c', file);
    expect(result.code).toBe(0);
    expect(result.out + result.err).not.toContain('fixture-only-');
    expect(JSON.parse(result.out)).toMatchObject({
      applied: true, changes: [{ path: 'features', after: { realtimeBudgets: {
        budgets: budgets.map(({ name }) => ({ name, webhook: '<redacted>' })),
      } } }],
    });
    expect(gw.generation.config.realtimeBudgets?.budgets).toMatchObject(budgets);
  }
}, 105_000);

it('explains a refused Model Hub cost apply without reporting a partial change', async () => {
  const { gw, operator, scoped, base, run, save } = await setup(true, 'hub');
  const generation = gw.generation.id;
  const file = save('cost-policy', { ...base, costs: { currency: 'USD' }, logLevel: 'warn' });
  const preview = await run(operator, 'apply', '-c', file, '--dry-run');
  expect(preview.code).toBe(0);
  expect(JSON.parse(preview.out)).toMatchObject({
    applied: false, dryRun: true, changes: [{ path: 'costs', restart: true }, { path: 'logLevel' }],
  });
  const blocked = await run(operator, 'apply', '-c', file);
  expect(blocked.code).toBe(1);
  expect(blocked.err).toContain('Gateway answered 409: No changes applied. To change Model Hub costs, update the deployment configuration and restart the Gateway.');
  expect(blocked.out + blocked.err).not.toContain('[object Object]');
  expect(blocked.out + blocked.err).not.toContain(operator);
  const denied = await run(scoped, 'apply', '-c', file);
  expect(denied.code).toBe(1);
  expect(denied.err).toContain('Gateway answered 403: The admin API is for operators');
  expect(denied.err).not.toContain('Model Hub costs');
  expect(gw.generation.id).toBe(generation);
  expect(gw.generation.config.logLevel).toBe('error');
  expect(gw.generation.config.costs).toBeUndefined();
}, 60_000);

it('keeps the existing GitOps 409 diagnostic for a cost edit refused before reload', async () => {
  const { gw, operator, base, run, save } = await setup(true, 'hub-with-gitops');
  const generation = gw.generation.id;
  const file = save('enforced', { ...base, costs: { currency: 'USD' } });
  const denied = await run(operator, 'apply', '-c', file);
  expect(denied.code).toBe(1);
  expect(denied.err).toContain('Gateway answered 409: GitOps enforcement is on');
  expect(denied.err).not.toContain('Model Hub costs');
  expect(gw.generation.id).toBe(generation);
}, 60_000);

it('does not echo unexpected peer errors or infer a restart reason from a mismatched status or code', async () => {
  const { base, run, save } = await setup();
  const file = save('plain', { ...base, logLevel: 'warn' });
  // Isolate response formatting, including unknown and mismatched peer responses.
  const known = 'MODEL_HUB_COST_RESTART_REQUIRED';
  let response: { status: number; error: unknown } = { status: 500, error: 'Unexpected request' };
  const peer = createServer((req, res) => {
    req.resume();
    res.writeHead(response.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: response.error, message: 'opaque reply' }));
  });
  await new Promise<void>(resolve => peer.listen(0, '127.0.0.1', resolve));
  try {
    const address = peer.address();
    if (!address || typeof address === 'string') throw Error('Expected local HTTP fixture');
    const endpoint = 'http://127.0.0.1:' + address.port;
    const dummy = randomBytes(32).toString('hex');
    const unknown = 'Could not confirm the result.';
    for (const [status, error, dryRun, expected] of [
      [409, { code: 'OTHER', message: 'opaque reply' }, false, unknown],
      [409, 'Conflict', false, unknown],
      [500, { code: known }, false, unknown],
      [409, { code: known }, true, unknown],
      [401, 'Unauthorized', false, 'Check the operator credentials.'],
    ] as const) {
      response = { status, error };
      const failed = await run(dummy, 'apply', '-c', file, '--url', endpoint, ...(dryRun ? ['--dry-run'] : []));
      expect(failed.code).toBe(1);
      expect(failed.err).toContain(`Gateway answered ${status}: ${expected}`);
      expect(failed.out + failed.err).not.toMatch(/opaque reply|Model Hub costs|\[object Object\]/);
    }
  } finally { await new Promise<void>(resolve => peer.close(() => resolve())); }
}, 60_000);
