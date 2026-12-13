// Run after npm run build: node --test scripts/module-costs.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CONFIG_SCHEMA_VERSION } from '../dist/features/kernel.js';

const root = fileURLToPath(new URL('../', import.meta.url));
function runWith(directory, ...args) {
  const result = spawnSync(process.execPath, ['scripts/module-costs.mjs', ...args], {
    cwd: root, env: { ...process.env, MGW_ROOT: directory }, encoding: 'utf8', timeout: 90_000, killSignal: 'SIGKILL',
  });
  assert.ifError(result.error);
  return result;
}
const run = (...args) => runWith(root, ...args);

test('the built Gateway traverses the expected default hook on an isolated loopback echo path', () => {
  for (const [id, section, hook] of [['genai-otel', 'genaiOtel', 'genai-otel'], ['policy-sim', 'policySim', 'policy-shadow']]) {
    const { status, stdout, stderr } = run('--module', id, '--calls', '4', '--rounds', '2');
    assert.equal(status, 0, stderr);
    const report = JSON.parse(stdout);
    assert.equal(report.method.schemaVersion, CONFIG_SCHEMA_VERSION);
    assert.equal(report.modules.length, 1);
    assert.equal(report.modules[0].id, id);
    const { call } = report.modules[0];
    assert.equal(call.status, 'measured');
    assert.equal(call.section, section);
    assert.equal(call.pairs.length, 2);
    for (const pair of call.pairs) {
      assert.equal(pair.baseline.hook, null);
      assert.equal(pair.module.hook, hook);
      for (const leg of [pair.baseline, pair.module]) {
        assert.equal(leg.errors, 0);
        assert.equal(leg.upstreamCalls, 4);
        assert.ok(leg.p50 > 0 && leg.p99 >= leg.p50 && Number.isFinite(leg.allocKb));
      }
    }
    assert.ok([report.baseline.p50Ms, report.baseline.p99Ms, report.baseline.allocKbPerCall,
      call.addedP50Ms, call.addedP99Ms, call.addedAllocKbPerCall].every(Number.isFinite));
  }
});

test('no hook, required settings or an external probe never produce a zero-cost comparison', () => {
  for (const [id, state] of [['conformance', 'not-on-call-path'], ['regions', 'not-activated'], ['offline', 'not-activated']]) {
    const { status, stdout, stderr } = run('--module', id, '--calls', '1', '--rounds', '1');
    assert.equal(status, 1);
    assert.match(stderr, /baseline unavailable/);
    const report = JSON.parse(stdout);
    assert.equal(report.baseline, null);
    assert.equal(report.modules[0].call.status, state);
    assert.equal(report.modules[0].call.addedP50Ms, undefined);
    if (id === 'offline') assert.match(report.modules[0].call.note, /external network/);
  }
});

test('refuse empty or unbounded samples before measuring', () => {
  for (const [flag, value] of [['--calls', '0'], ['--rounds', '1.5'], ['--rounds', '6'], ['--calls', '1001']]) {
    const { status, stdout, stderr } = run(flag, value);
    assert.equal(status, 1);
    assert.match(stderr, /must be an integer/);
    assert.equal(stdout, '');
  }
});

test('a live upstream refusing echo fails the baseline rather than reporting error-path latency', t => {
  const temp = mkdtempSync(join(tmpdir(), 'module-cost-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  symlinkSync(join(root, 'dist'), join(temp, 'dist'), 'junction');
  mkdirSync(join(temp, 'bench/lib'), { recursive: true });
  const upstream = new URL('../bench/lib/upstreams.mjs', import.meta.url);
  writeFileSync(join(temp, 'bench/lib/upstreams.mjs'), `
    import { startHttpUpstream as start } from ${JSON.stringify(upstream.href)};
    export async function startHttpUpstream(opts) {
      const fixture = await start(opts);
      fixture.setMode('error');
      return fixture;
    }
  `);
  const { status, stderr, stdout } = runWith(temp, '--module', 'dlp', '--rounds', '1', '--calls', '1');
  assert.equal(status, 1);
  assert.match(stderr, /baseline unavailable \(echo warm-up/);
  assert.equal(stdout, '');
});
