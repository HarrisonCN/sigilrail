import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { cpus, availableParallelism, release } from 'node:os';

export type StrictTiming = {
  protocol: 'connect' | 'graphql';
  diagnosticId?: string;
  diagnosticError?: string;
  challengeMs: number;
  clientProofMs?: number;
  callMs?: number;
  endToEndMs: number;
  phase: 'challenge' | 'proof' | 'call';
  status?: number;
  succeeded: boolean;
  refusal?: 'workload-independent-admission-busy' | 'workload-queue-full';
};

export function strictChild(args: string[], trace: boolean) {
  return trace
    ? spawn(process.execPath, ['--import', './test/helpers/strict-trace-child.mjs', ...args], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    : spawn(process.execPath, args);
}

type TraceEvent = { id: string; role: string; phase: string; durationMs: number; outcome: string; status?: number; cpuUs?: number };
export async function collectStrictTrace(child: ChildProcess) {
  return new Promise<{ events: TraceEvent[]; dropped: number; lag: unknown }>((resolve, reject) => {
    const received = (m: { events: TraceEvent[]; dropped: number; lag: unknown }) => { clearTimeout(timer); resolve(m); };
    const timer = setTimeout(() => {
      child.off('message', received);
      reject(new Error('Strict trace child did not respond'));
    }, 3500);
    child.once('message', received);
    child.send('sigilrail-read-strict-trace', error => {
      if (error) { clearTimeout(timer); child.off('message', received); reject(error); }
    });
  });
}

type Arrival = {
  protocol: StrictTiming['protocol'];
  scheduledMs: number | null;
  offeredMs: number;
  startedMs: number | null;
  completedMs: number | null;
  result: 'dispatched' | 'client-saturated' | 'driver-late';
};

export async function scheduleStrictRequests(
  mode: 'open' | 'closed', rate: number | null, width: number, total: number,
  invoke: (protocol: StrictTiming['protocol']) => Promise<StrictTiming>, samples: StrictTiming[],
) {
  if (!Number.isSafeInteger(width) || width < 1 || width > 32 || !Number.isSafeInteger(total) || total < 2 || total > 80 ||
      (mode === 'open' ? rate === null || !Number.isSafeInteger(rate) || rate < 1 || (rate > 8 && ![16, 32, 64].includes(rate)) : rate !== null)) {
    throw new Error('Invalid bounded strict benchmark schedule');
  }
  const period = rate === null ? null : 1000 / rate;
  const windowMs = period === null ? null : total * period;
  const epoch = performance.now();
  const elapsed = () => performance.now() - epoch;
  const sleepUntil = async (target: number) => {
    while (elapsed() < target) await new Promise(resolve => setTimeout(resolve, Math.ceil(target - elapsed())));
  };
  const schedule: Arrival[] = [];
  let completionsInWindow = 0, successesInWindow = 0;
  let next = 0;
  const pending = new Set<Promise<void>>();
  const faults: unknown[] = [];
  async function send(a: Arrival) {
    a.startedMs = elapsed();
    try {
      const result = await invoke(a.protocol);
      a.completedMs = elapsed();
      samples.push(result);
      if (windowMs !== null && a.completedMs <= windowMs) {
        completionsInWindow++;
        if (result.succeeded) successesInWindow++;
      }
    } catch (error) { faults.push(error); }
  }
  function offer(i: number, target: number | null) {
    const a: Arrival = { protocol: i % 2 === 0 ? 'connect' : 'graphql', scheduledMs: target, offeredMs: elapsed(),
      startedMs: null, completedMs: null, result: 'dispatched' };
    schedule.push(a);
    return a;
  }
  if (period !== null && windowMs !== null) {
    for (let i = 0; i < total; i++) {
      const target = i * period;
      await sleepUntil(target);
      const a = offer(i, target);
      if (a.offeredMs - target >= period) { a.result = 'driver-late'; continue; }
      if (pending.size >= width) { a.result = 'client-saturated'; continue; }
      const task = send(a);
      pending.add(task);
      void task.then(() => pending.delete(task));
    }
    await sleepUntil(windowMs);
    await Promise.all(pending);
  } else {
    await Promise.all(Array.from({ length: width }, async () => {
      while (next < total) await send(offer(next++, null));
    }));
  }
  if (faults.length) throw new AggregateError(faults, 'Benchmark driver failed to record all dispatched requests');
  return {
    mode, configuredRate: rate, plannedOffers: total, observedOffers: schedule.length, requestedWindowMs: windowMs,
    completionsInWindow: windowMs === null ? null : completionsInWindow,
    successesInWindow: windowMs === null ? null : successesInWindow,
    successThroughputInWindow: windowMs === null ? null : successesInWindow * 1000 / windowMs,
    drainMs: windowMs === null ? null : Math.max(0, elapsed() - windowMs),
    dispatched: schedule.filter(a => a.result === 'dispatched').length,
    clientDroppedSaturated: schedule.filter(a => a.result === 'client-saturated').length,
    clientDroppedLate: schedule.filter(a => a.result === 'driver-late').length, schedule,
  };
}

const readMaybe = (file: string) => {
  try { return readFileSync(file, 'utf8').trim(); } catch { return undefined; }
};
function processIo(pid: number) {
  const values = readMaybe('/proc/' + pid + '/io');
  if (values === undefined) return;
  const read = /^read_bytes:\s*(\d+)$/m.exec(values), written = /^write_bytes:\s*(\d+)$/m.exec(values);
  if (!read || !written) return;
  const r = Number(read[1]), w = Number(written[1]);
  if (Number.isSafeInteger(r) && Number.isSafeInteger(w)) return { read: r, written: w };
}
function sample(pid: number) {
  const stat = readMaybe('/proc/' + pid + '/stat');
  const status = readMaybe('/proc/' + pid + '/status');
  if (!stat || !status) return undefined;
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ticks = Number(fields[11]) + Number(fields[12]);
  const rss = Number(/^VmRSS:\s+(\d+)\s+kB$/m.exec(status)?.[1]) * 1024;
  return Number.isFinite(ticks) && Number.isFinite(rss) ? { ticks, rss } : undefined;
}

function timing(values: number[]) {
  values.sort((a, b) => a - b);
  const at = (p: number) => values.length ? Number(values[Math.ceil(values.length * p) - 1]!.toFixed(3)) : null;
  return { n: values.length, p50Ms: at(.5), p95Ms: at(.95), p99Ms: at(.99) };
}

export function startStrictMeasurement(pid: number, attribution = 'Gateway CLI child only; excludes benchmark driver and separate authority/witness/upstream processes') {
  let ticksPerSecond: number | undefined;
  if (process.platform === 'linux') {
    try {
      const clk = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim());
      if (Number.isSafeInteger(clk) && clk > 0) ticksPerSecond = clk;
    } catch { /* /proc CPU time is optional when not attributable. */ }
  }
  const initialIo = processIo(pid);
  const first = sample(pid), started = performance.now();
  let peak = first?.rss ?? 0, sampled = first ? 1 : 0;
  const timer = setInterval(() => {
    const current = sample(pid);
    if (current) { peak = Math.max(peak, current.rss); sampled++; }
  }, 100);
  timer.unref();
  return {
    stop: () => {
      clearInterval(timer);
      const elapsedMs = performance.now() - started;
      const last = sample(pid), finalIo = processIo(pid);
      if (last) { peak = Math.max(peak, last.rss); sampled++; }
      return {
        elapsedMs,
        gatewayProcess: first && last ? {
          attribution,
          processStorageIoBytes: initialIo && finalIo && finalIo.read >= initialIo.read && finalIo.written >= initialIo.written
            ? { read: finalIo.read - initialIo.read, written: finalIo.written - initialIo.written } : null,
          cpuMs: ticksPerSecond && last.ticks >= first.ticks ? (last.ticks - first.ticks) * 1000 / ticksPerSecond : null,
          cpuTickHz: ticksPerSecond ?? null, rssBeforeBytes: first.rss, rssAfterBytes: last.rss,
          sampledPeakRssBytes: peak, rssSamples: sampled, targetRssIntervalMs: 100,
        } : null,
      };
    },
  };
}

export function reportStrictMeasurement(samples: StrictTiming[], scope: {
  elapsedMs: number; gatewayProcess: unknown; runOrder: 'alternating' | 'alternating waves'; measuredPerProtocol: number;
  warmupPerProtocol: number; startCadenceMs: number | null; admissionSequenceBefore: number; admissionSequenceAfter: number;
  anchoredThroughBefore: number; anchoredThroughAfter: number | null; auditCaughtUp: boolean; sourceCommit: string | null;
  scheduler?: Awaited<ReturnType<typeof scheduleStrictRequests>>;
  concurrency?: number; peakClientInFlight?: number; recoveryAnchorProcess?: unknown; recoveryAnchorConfirmedExactFloor?: boolean;
  admissionProcess?: unknown; executionWitnessProcess?: unknown;
  admissionRoute?: 'legacy' | 'original' | 'ordered' | 'tenant-rotation' | 'group'; observedEffects?: { connect: number; graphql: number };
  trace?: Record<string, Awaited<ReturnType<typeof collectStrictTrace>>>;
}) {
  const protocols = Object.fromEntries((['connect', 'graphql'] as const).map(protocol => {
    const observations = samples.filter(s => s.protocol === protocol);
    const ok = observations.filter(s => s.succeeded);
    return [protocol, {
      attempted: observations.length, succeeded: ok.length, nonSuccess: observations.length - ok.length,
      errors: observations.filter(s => !s.succeeded && !s.refusal).length,
      knownRefusals: observations.filter(s => s.refusal).length,
      unexpectedErrors: observations.filter(s => !s.succeeded && !s.refusal).length,
      challenge: timing(ok.map(s => s.challengeMs)),
      clientProof: timing(ok.flatMap(s => s.clientProofMs === undefined ? [] : [s.clientProofMs])),
      call: timing(ok.flatMap(s => s.callMs === undefined ? [] : [s.callMs])),
      endToEnd: timing(ok.map(s => s.endToEndMs)),
      allTerminalEndToEnd: timing(observations.map(s => s.endToEndMs)),
    }];
  }));
  const r = {
    qualification: 'opt-in dependency-local small sample; not a capacity, load, or stability qualification',
    resourceIsolation: scope.concurrency
      ? 'all fixture processes colocated; Gateway and Recovery Anchor PID resources attributed separately'
      : 'all fixture processes colocated; only Gateway PID CPU/RSS attributed',
    monotonicClock: 'performance.now; nearest-rank terminal summaries include every dispatched outcome; stage and successful summaries use successful operations',
    security: ['native Ed25519+ML-DSA-65 client proof', 'live independent authority and trust witness',
      'V2 admission over pinned TLS with retained floor', 'real Connect and GraphQL upstream fixtures',
      'local execution journal and continuous independently witnessed checkpoint policy',
      ...(scope.concurrency ? ['independent Recovery Anchor must confirm the exact V2 admission receipt before new activation'] : [])],
    runtime: { node: process.version, openssl: process.versions.openssl, sqlite: process.versions.sqlite ?? null,
      platform: process.platform, arch: process.arch, kernel: release(),
      cpuModel: cpus()[0]?.model, availableParallelism: availableParallelism(),
      cgroupCpuLimit: readMaybe('/sys/fs/cgroup/cpu.max') ?? null, cgroupMemoryLimit: readMaybe('/sys/fs/cgroup/memory.max') ?? null },
    ...scope,
    attempted: samples.length,
    succeeded: samples.filter(s => s.succeeded).length,
    nonSuccess: samples.filter(s => !s.succeeded).length,
    errors: samples.filter(s => !s.succeeded && !s.refusal).length,
    knownRefusals: samples.filter(s => s.refusal).length,
    unexpectedErrors: samples.filter(s => !s.succeeded && !s.refusal).length,
    refusalBreakdown: {
      independentAdmissionBusy: samples.filter(s => s.refusal === 'workload-independent-admission-busy').length,
      schedulerQueueFull: samples.filter(s => s.refusal === 'workload-queue-full').length,
    },
    attemptedOperationsPerSecond: samples.length * 1000 / scope.elapsedMs,
    successfulOperationsPerSecond: samples.filter(s => s.succeeded).length * 1000 / scope.elapsedMs,
    terminalLatencyMs: timing(samples.map(s => s.endToEndMs)),
    successfulLatencyMs: timing(samples.filter(s => s.succeeded).map(s => s.endToEndMs)),
    // The local fixture is bounded to 80 offers; P99.9 is unqualified at this sample size.
    p999Ms: null,
    protocols,
    samples,
  };
  if (process.env.SIGILRAIL_STRICT_BENCH_JSON) {
    writeFileSync(process.env.SIGILRAIL_STRICT_BENCH_JSON, JSON.stringify(r, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  }
  console.log('SIGILRAIL_STRICT_BENCHMARK ' + JSON.stringify({
    ...r, samples: undefined, trace: undefined, scheduler: r.scheduler ? { ...r.scheduler, schedule: undefined } : undefined,
  }));
}
