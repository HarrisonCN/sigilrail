import { setTimeout as delay } from 'node:timers/promises';
import { executionDiagnosticId, executionDiagnosticSpan } from './execution-diagnostics.js';
import type { bindExecutionAdmissionClients } from './execution-admission-service.js';
import { executionAdmissionReceiptDigest, type ExecutionAdmissionClaim, type ExecutionAdmissionFloor } from './execution-admission.js';
import type { WorkloadExecutionJournal } from './workload-execution-journal.js';
import type { OrderedAdmissionCoordinator } from '../runtime/ordered-admission.js';

type Submit = NonNullable<ReturnType<typeof bindExecutionAdmissionClients>['claimGroup']>;
type Decision = Awaited<ReturnType<Submit>>[number];
type Gate = { signal: AbortSignal; deadlineMs: number; isEligible(): boolean };
type GroupDecision = Decision & { batchDiagnosticId?: string };
type Slot = { claim: ExecutionAdmissionClaim; prior?: ExecutionAdmissionFloor; gate: Gate;
  wait: ReturnType<typeof executionDiagnosticSpan>; resolve(value: GroupDecision): void; reject(error: Error): void };
const sameFloor = (a?: ExecutionAdmissionFloor, b?: ExecutionAdmissionFloor) =>
  a?.digest === b?.digest && a?.sequence === b?.sequence;

/** A single Gateway's transient originals. An uncertain RPC requires explicit operator recovery. */
export function bindGatewayOriginalGroup(submit: Submit, journal: Pick<WorkloadExecutionJournal, 'admissionFloor' | 'installAdmissionFloor'>, owner: OrderedAdmissionCoordinator) {
  const keys = new Set<string>();
  const pending: Slot[] = [];
  type Waiter = { key: string; tenant: string; until: number; signal: AbortSignal; finish(granted: boolean): void };
  const waiting: Waiter[] = [];
  let previousTenant: string | undefined;
  function grant(key: string, tenant: string) {
    previousTenant = tenant;
    keys.add(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      keys.delete(key);
      drainWaiters();
    };
  }
  function drainWaiters() {
    if (faulted) {
      for (const waiter of waiting.splice(0)) waiter.finish(false);
      return;
    }
    // Every member shares one transport cancellation boundary. Rotate tenants
    // only between groups, after both owners have released their prior floor.
    if (running || keys.size) return;
    while (keys.size < 2 && waiting.length) {
      const other = waiting.findIndex(item => item.tenant !== previousTenant);
      const index = keys.size === 0 ? Math.max(other, 0) : waiting.findIndex(item => item.tenant === previousTenant);
      if (index < 0) break;
      const waiter = waiting.splice(index, 1)[0]!;
      const current = !waiter.signal.aborted && performance.now() < waiter.until;
      waiter.finish(current);
    }
  }
  let running = false, faulted = false, timer: NodeJS.Timeout | undefined;
  // Local conservative pacing only; Admission and Anchor retain their independent limits.
  // Timestamp at acknowledgement so time spent inside the peer is included.
  const confirmedGroups: { observedAt: number; originals: number }[] = [];
  let previousArrival: number | undefined, previousInterval: number | undefined;
  async function flush() {
    clearTimeout(timer);
    timer = undefined;
    const batch = pending.splice(0);
    running = true;
    let release: (() => void) | undefined;
    let sent = false;
    try {
      const until = Math.min(...batch.map(s => s.gate.deadlineMs));
      const remaining = Math.min(4500, Math.floor(until - performance.now()));
      if (!Number.isFinite(remaining) || remaining < 1) throw Error('Expired original group');
      const signal = AbortSignal.any([...batch.map(s => s.gate.signal), AbortSignal.timeout(remaining)]);
      const current = () => !signal.aborted && performance.now() < until && batch.every(s => s.gate.isEligible());
      const turn = await owner.enter('internal-original-group', until, signal);
      if (turn.status !== 'owned') throw Error('Admission floor owner unavailable');
      release = turn.release;
      const prior = journal.admissionFloor();
      const activeAfter = performance.now() - 1000;
      while (confirmedGroups.length && confirmedGroups[0]!.observedAt <= activeAfter) confirmedGroups.shift();
      let count = confirmedGroups.length, cost = confirmedGroups.reduce((sum, item) => sum + item.originals, 0);
      let resumeAt = 0;
      for (const observed of confirmedGroups) {
        if (count < 4 && cost + batch.length <= 8) break;
        resumeAt = observed.observedAt + 1001;
        count--;
        cost -= observed.originals;
      }
      if (resumeAt >= until) throw Error('Insufficient time remaining for paced group');
      if (resumeAt > performance.now()) await delay(Math.ceil(resumeAt - performance.now()), undefined, { signal });
      if (!current() || !batch.every(s => sameFloor(s.prior, prior))) throw Error('Original group or floor changed');
      for (const slot of batch) slot.wait?.('acquired');
      const batchDiagnosticId = executionDiagnosticId();
      sent = true;
      const decisions = await submit(batch.map(s => s.claim), prior, signal);
      confirmedGroups.push({ observedAt: performance.now(), originals: batch.length });
      if (!current() || decisions.length !== batch.length) throw Error('Unconfirmed or expired original group');
      const last = decisions.at(-1)!.receipt;
      journal.installAdmissionFloor({ sequence: last.payload.sequence, digest: executionAdmissionReceiptDigest(last) }, prior);
      for (const [i, slot] of batch.entries()) slot.resolve({ ...decisions[i]!, batchDiagnosticId });
    } catch {
      if (sent) faulted = true;
      for (const slot of batch) {
        slot.wait?.('refused');
        slot.reject(new Error('Original group unavailable'));
      }
    } finally { running = false; release?.(); drainWaiters(); }
  }
  return {
    faulted: () => faulted,
    reserve(key: string, tenant: string) {
      if (running || faulted || waiting.length || keys.has(key) || keys.size >= 2 || (keys.size && tenant !== previousTenant)) return;
      return grant(key, tenant);
    },
    reserveWhenReady(key: string, tenant: string, until: number, signal: AbortSignal) {
      if (faulted || signal.aborted || !Number.isFinite(until) || performance.now() >= until ||
          keys.has(key) || waiting.some(w => w.key === key)) return;
      if (!running && keys.size < 2 && !waiting.length && (!keys.size || tenant === previousTenant)) {
        return grant(key, tenant);
      }
      // A singleton commit owns only one of the four original slots. Count actual
      // owners so a spare slot can absorb a waiter without enlarging the batch.
      if (keys.size + waiting.length >= 4) return;
      return new Promise<(() => void) | undefined>(resolve => {
        const remove = () => {
          const index = waiting.indexOf(slot);
          if (index >= 0) { waiting.splice(index, 1); slot.finish(false); }
        };
        const timer = setTimeout(remove, Math.max(1, Math.ceil(until - performance.now())));
        timer.unref();
        const slot = { key, tenant, until, signal, finish(granted: boolean) {
          clearTimeout(timer);
          signal.removeEventListener('abort', remove);
          resolve(granted ? grant(key, tenant) : undefined);
        } };
        waiting.push(slot);
        signal.addEventListener('abort', remove, { once: true });
      });
    },
    claim(claim: ExecutionAdmissionClaim, prior: ExecutionAdmissionFloor | undefined, gate: Gate) {
      return new Promise<GroupDecision>((resolve, reject) => {
        if (faulted || running || claim.tenant !== previousTenant || !keys.has(claim.operationKey) || gate.signal.aborted ||
            performance.now() >= gate.deadlineMs || !gate.isEligible()) return reject(new Error('Original unavailable'));
        const now = performance.now(), interval = previousArrival === undefined ? undefined : now - previousArrival;
        // An arrival estimate only selects how long to collect a partner. It cannot
        // reserve remote capacity or alter an authorization, deadline or rate limit.
        let windowMs = 16;
        if (interval !== undefined && interval >= 40 && interval <= 200) {
          windowMs = Math.min(220, Math.ceil(interval * 1.25) + 10);
        } else if (interval !== undefined && interval > 350 && previousInterval !== undefined && previousInterval > 350) {
          windowMs = 0;
        }
        previousArrival = now;
        previousInterval = interval;
        pending.push({ claim, prior, gate, resolve, reject, wait: executionDiagnosticSpan('gateway', 'group-wait') });
        if (!prior || pending.length === 2 || windowMs === 0) void flush();
        else timer = setTimeout(() => { void flush(); }, Math.min(windowMs, Math.max(1, gate.deadlineMs - now)));
      });
    },
  };
}
