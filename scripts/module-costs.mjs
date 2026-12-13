#!/usr/bin/env node
/**
 * Per-module performance cost report (13.8.0) for the BUILT gateway (`npm run build` first).
 * Check after build: node --test scripts/module-costs.test.mjs
 *
 *   node scripts/module-costs.mjs [--calls 400] [--rounds 3] [--module genai-otel] [--json docs/perf/module-costs.json] [--md docs/perf/module-costs.md]
 *
 * For each of the feature modules in the manifest (src/features/manifest.ts):
 *  - import cost: a fresh Node process loads the gateway core and the module's dependencies, then evaluates the module
 *    and reports the time and heap that import added (median of `--rounds`);
 *  - call-path cost, for modules that register a call hook: an in-process gateway in front of one HTTP upstream, with
 *    nothing but that module activated (its config section with defaults, `{}`), sends `--calls` sequential REST tool
 *    calls; the module's added latency (p50 / p99) and heap allocation per call are the difference with a gateway
 *    without features, measured interleaved (baseline, module, baseline, ...) and taken as medians over `--rounds`.
 *    Each leg uses a fresh process. Heap growth per call includes the client and upstream, and is sensitive to GC.
 *    A module whose section does not validate with defaults, or that does not become active with them, is reported as
 *    `not-activated`; `offline` defaults are intentionally skipped (external probe). Invalid paths are unavailable.
 *  - modules with no declared call hook are `not-on-call-path`; their call cost is not measured.
 *
 * Numbers depend on the machine; the CI job "Module cost report" (non-required) runs this on matching PRs and uploads the
 * JSON; the committed docs/perf/module-costs.{md,json} are a reference run (see `machine` in the JSON).
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.env.MGW_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (n, d) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : d;
};

const built = name => import(pathToFileURL(join(root, 'dist', name)));
const { FEATURE_MANIFEST } = await built('features/manifest.js');

// ── child mode: import cost of one module ──
if (args.includes('--import-probe')) {
  const id = arg('--import-probe');
  const byId = new Map(FEATURE_MANIFEST.map((e) => [e.id, e]));
  const deps = [];
  const walk = (x) => {
    for (const d of byId.get(x)?.dependsOn ?? []) walk(d);
    if (x !== id && !deps.includes(x)) deps.push(x);
  };
  walk(id);
  // the gateway core (and everything modules share with it) is loaded first: the cost below is the module's own
  await built('gateway/public.js');
  for (const d of deps) await byId.get(d).load();
  globalThis.gc?.();
  const h0 = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  await byId.get(id).load();
  const ms = performance.now() - t0;
  globalThis.gc?.();
  process.stdout.write(JSON.stringify({ ms, heapKb: (process.memoryUsage().heapUsed - h0) / 1024 }));
  process.exit(0);
}

const bounded = (name, fallback, max) => {
  const value = Number(arg(name, fallback));
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`${name} must be an integer in [1, ${max}]`);
  return value;
};
const CALLS = bounded('--calls', 400, 1000);
const ROUNDS = bounded('--rounds', 3, 5);
const WARMUP = 60;
const jsonOut = arg('--json');
const mdOut = arg('--md');

const { Gateway, validateConfig, logger, registerCallHook, VERSION } = await built('gateway/public.js');
const { callHookPlan } = await built('gateway/hooks.js');
const { v12Section } = await built('config/v12.js');
logger.setLevel('error');

// Read the current file schema from the normal loader. Don't import the package root:
// that evaluates every feature and registers hooks even for an empty baseline.
const schemaVersion = validateConfig({}).schemaVersion;
if (!Number.isSafeInteger(schemaVersion)) throw new Error('module costs: baseline schema unavailable');
const sectionOf = (e) => {
  const internal = e.activation?.[0] ?? e.hookWhen;
  return internal && v12Section(internal);
};

const median = (xs) => {
  if (!xs.length || !xs.every(Number.isFinite)) throw new Error('module costs: missing or invalid samples');
  return [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)];
};
const pct = (s, p) => s[Math.ceil(p * s.length) - 1];
const r3 = (n) => Math.round(n * 1000) / 1000;

// One child at a time, never an inherited process-global hook (notably policy-shadow).
function probe(mode, id) {
  const child = spawnSync(process.execPath, [
    '--expose-gc', '--max-semi-space-size=64', fileURLToPath(import.meta.url), mode, id, '--calls', String(CALLS),
  ], {
    encoding: 'utf8', env: { ...process.env, MGW_ROOT: root },
    timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
  });
  if (child.status !== 0) throw new Error(`module costs: ${id} ${mode} unavailable (${child.error?.code ?? child.signal ?? child.status})`);
  try {
    return JSON.parse(child.stdout);
  } catch {
    throw new Error(`module costs: ${id} ${mode} produced no usable data`);
  }
}

function importCost(id) {
  const samples = Array.from({ length: ROUNDS }, () => probe('--import-probe', id));
  return { ms: r3(median(samples.map(s => s.ms))), heapKb: Math.round(median(samples.map(s => s.heapKb))) };
}

const KEY = 'module-cost-key-'.padEnd(40, 'x');
async function measure(entry, up) {
  const features = entry ? { [sectionOf(entry)]: {} } : undefined;
  const cfg = validateConfig({ version: schemaVersion, monitor: { requestLog: false }, servers: [{ id: 'h', name: 'h', transport: 'streamable-http', url: up.url, timeoutMs: 5000 }], features });
  const gw = new Gateway({ ...cfg, port: 0, host: '127.0.0.1', logLevel: 'error', auth: { strategy: 'api-key', apiKeys: [{ name: 'mc', key: KEY }] } });
  await gw.start();
  try {
    const router = gw.featureRouter;
    const expected = entry ? 1 : 0;
    const active = router.modules().filter(m => m.state === 'active' || m.state === 'failed');
    const { hooks, closed, degraded, open } = callHookPlan(cfg, router.failureOf);
    if (closed.length || degraded.length || open.length || active.length !== expected || hooks.length !== expected
        || (entry && (active[0].id !== entry.id || active[0].state !== 'active' || hooks[0].id !== entry.hook))) {
      return { unavailable: 'expected module or hook set not active' };
    }
    const url = `http://127.0.0.1:${gw.address().port}/api/v1/tools/call`;
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${KEY}` };
    const call = async (i) => {
      const t = performance.now();
      const r = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ server: 'h', tool: 'echo', arguments: { n: i } }) });
      await r.arrayBuffer();
      return { ms: performance.now() - t, status: r.status };
    };

    // Observe the first unmeasured echo only; restore the actual hook before timing.
    const [hook] = hooks;
    let entered = false;
    if (hook) {
      const phase = hook.before ? 'before' : 'after';
      if (!hook[phase]) return { unavailable: 'hook has no successful call path' };
      registerCallHook({ ...hook, [phase](...args) { entered = true; return hook[phase](...args); } });
    }
    try {
      if ((await call(0)).status !== 200 || (hook && !entered)) return { unavailable: 'echo warm-up did not traverse the expected path' };
    } finally {
      if (hook) registerCallHook(hook);
    }
    for (let i = 1; i < WARMUP; i++) {
      if ((await call(i)).status !== 200) return { unavailable: 'echo warm-up failed' };
    }
    const before = up.stats().calls;
    if (before !== WARMUP) return { unavailable: 'warm-up upstream count mismatch' };
    globalThis.gc();
    globalThis.gc();
    const h0 = process.memoryUsage().heapUsed;
    const lat = [];
    let errors = 0;
    for (let i = 0; i < CALLS; i++) {
      const r = await call(i);
      lat.push(r.ms);
      if (r.status !== 200) errors++;
    }
    const allocKb = (process.memoryUsage().heapUsed - h0) / 1024 / CALLS;
    const upstreamCalls = up.stats().calls - before;
    if (errors || upstreamCalls !== CALLS) return { unavailable: 'echo errors or upstream count mismatch', errors, upstreamCalls };
    lat.sort((a, b) => a - b);
    return { hook: hook?.id ?? null, upstreamCalls, p50: pct(lat, 0.5), p99: pct(lat, 0.99), allocKb, errors };
  } finally {
    await gw.stop();
  }
}

if (args.includes('--call-probe')) {
  const id = arg('--call-probe');
  const entry = FEATURE_MANIFEST.find(e => e.id === id);
  if (id !== 'baseline' && (!entry?.hook || !sectionOf(entry) || id === 'offline')) throw new Error('unsupported call probe');
  const { startHttpUpstream } = await import(pathToFileURL(join(root, 'bench/lib/upstreams.mjs')));
  const up = await startHttpUpstream({ tag: 'h' });
  try {
    process.stdout.write(JSON.stringify(await measure(entry, up)));
  } finally {
    await up.down();
  }
  process.exit(0);
}

function callCost(e) {
  if (!e.hook) return { status: 'not-on-call-path' };
  const section = sectionOf(e);
  if (!section) return { status: 'not-activated', note: 'no config section activates the hook' };
  if (e.id === 'offline') return { status: 'not-activated', section, note: 'not run: defaults probe an external network address' };
  try {
    validateConfig({ version: schemaVersion, features: { [section]: {} } });
  } catch {
    return { status: 'not-activated', section, note: `features.${section}: {} does not validate` };
  }
  const pairs = [];
  for (let i = 0; i < ROUNDS; i++) {
    const baseline = probe('--call-probe', 'baseline');
    if (baseline.unavailable || baseline.hook !== null || baseline.errors !== 0 || baseline.upstreamCalls !== CALLS) {
      throw new Error(`module costs: baseline unavailable (${baseline.unavailable ?? 'unexpected call path'})`);
    }
    const module = probe('--call-probe', e.id);
    if (module.unavailable) return { status: 'unavailable', section, note: module.unavailable };
    if (module.hook !== e.hook || module.errors !== 0 || module.upstreamCalls !== CALLS) throw new Error(`module costs: ${e.id} unexpected call path`);
    pairs.push({ baseline, module });
  }
  const value = (side, k) => median(pairs.map(p => p[side][k]));
  const delta = k => r3(value('module', k) - value('baseline', k));
  return {
    status: 'measured', section,
    addedP50Ms: delta('p50'), addedP99Ms: delta('p99'), addedAllocKbPerCall: delta('allocKb'),
    p50Ms: r3(value('module', 'p50')), p99Ms: r3(value('module', 'p99')),
    errors: pairs.reduce((n, p) => n + p.module.errors, 0), pairs,
  };
}

const selected = args.includes('--module') ? FEATURE_MANIFEST.filter(e => e.id === arg('--module')) : FEATURE_MANIFEST;
if (!selected.length) throw new Error('module costs: unknown module');
const t0 = Date.now();
const results = [];
for (const e of selected) {
  const imp = importCost(e.id);
  const callInfo = callCost(e);
  results.push({ id: e.id, since: e.since, hook: e.hook ?? null, failurePolicy: e.failurePolicy ?? null, import: imp, call: callInfo });
  process.stderr.write(`${e.id}: import ${imp.ms} ms · ${callInfo.status}${callInfo.status === 'measured' ? ` +p50 ${callInfo.addedP50Ms} ms +p99 ${callInfo.addedP99Ms} ms +${callInfo.addedAllocKbPerCall} KiB/call` : ''}\n`);
}
const bl = results.flatMap(m => m.call.pairs?.map(p => p.baseline) ?? []);
const report = {
  version: VERSION,
  generatedAt: new Date().toISOString(),
  machine: { node: process.version, platform: `${process.platform}-${process.arch}`, cpus: cpus().length, cpuModel: cpus()[0]?.model },
  method: { schemaVersion, isolation: 'fresh process per leg', warmupCalls: WARMUP, callsPerRun: CALLS, rounds: ROUNDS, concurrency: 1, tool: 'echo over Streamable HTTP (REST /api/v1/tools/call)', allocation: 'approximate heap growth / calls (including client and upstream, GC-sensitive), --expose-gc --max-semi-space-size=64' },
  baseline: bl.length ? { p50Ms: r3(median(bl.map((b) => b.p50))), p99Ms: r3(median(bl.map((b) => b.p99))), allocKbPerCall: r3(median(bl.map((b) => b.allocKb))) } : null,
  durationSeconds: Math.round((Date.now() - t0) / 1000),
  modules: results,
};

if (jsonOut) {
  mkdirSync(dirname(jsonOut), { recursive: true });
  writeFileSync(jsonOut, JSON.stringify(report, null, 2) + '\n');
}
if (!report.baseline) {
  console.error('module costs: baseline unavailable (no valid comparison pairs)');
  process.exitCode = 1;
}
const lines = [
  '# Feature module costs',
  '',
  `Generated by \`node scripts/module-costs.mjs\` (13.8.0) — gateway ${report.version}, Node ${report.machine.node}, ${report.machine.platform}, ${report.machine.cpus} CPU. Machine-dependent: compare rows with each other, and runs on the same machine with each other. The CI job \`Module cost report\` (non-required) regenerates it for matching PRs (artifact \`module-costs\`).`,
  '',
  `Method: per module, fresh Node processes for both legs, schema v${schemaVersion}. A gateway with just that section configured (\`features.<section>: {}\`) answers ${CALLS} sequential REST \`echo\` calls to one loopback Streamable HTTP upstream after ${WARMUP} warm-up calls. The first warm-up observes hook entry; timings use the original hook. Every sample requires HTTP 200 and matching upstream call counts; **added** = module run − gateway without features, medians over ${ROUNDS} interleaved rounds. Import = time / heap to evaluate the module in a fresh process (after its dependencies). Small negative values are noise.`,
  '',
  report.baseline ? `Baseline (no feature modules): p50 ${report.baseline.p50Ms} ms · p99 ${report.baseline.p99Ms} ms · ${report.baseline.allocKbPerCall} KiB heap growth per call (approximate, GC-sensitive).` : 'Baseline unavailable: no valid comparison pairs.',
  '',
  '| Module | Since | Call hook | Import ms | Import heap KiB | Call path | +p50 ms | +p99 ms | +KiB / call |',
  '|---|---|---|---:|---:|---|---:|---:|---:|',
  ...results.map((m) => `| \`${m.id}\` | ${m.since} | ${m.hook ? `\`${m.hook}\`` : '—'} | ${m.import.ms} | ${m.import.heapKb} | ${m.call.status}${m.call.note ? ` (${m.call.note})` : ''} | ${m.call.addedP50Ms ?? '—'} | ${m.call.addedP99Ms ?? '—'} | ${m.call.addedAllocKbPerCall ?? '—'} |`),
  '',
  '`not-on-call-path`: no declared call hook. `not-activated`: defaults are not usable in this local run. `unavailable`: no valid call comparison. Hook entry need not imply meaningful work with defaults. The differences are diagnostics, not isolated hook execution times.',
  '',
];
if (mdOut) {
  mkdirSync(dirname(mdOut), { recursive: true });
  writeFileSync(mdOut, lines.join('\n'));
}
if (!jsonOut && !mdOut) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
