/** Original Admission primitives. This module never authorizes or dispatches execution. */
import { attestExecutionAdmission, executionAdmissionClaim, executionAdmissionFloorV2, executionAdmissionNonce,
  executionAdmissionReceiptDigest, type ExecutionAdmissionClaim, type ExecutionAdmissionFloor, type ExecutionAdmissionRoots } from './execution-admission.js';
import { executionDiagnosticSpan as span, executionDiagnosticSync as measure } from './execution-diagnostics.js';
import type { HybridPrivateKey } from './pq.js';
import type { openExecutionAdmissionV2 } from './execution-admission-v2.js';
import type { bindExecutionAdmissionRecoveryAnchor } from './execution-admission-recovery-anchor.js';

type Local = Pick<ReturnType<typeof openExecutionAdmissionV2>, 'commitFreshBatch'>;
type LiveLocal = Local & Pick<ReturnType<typeof openExecutionAdmissionV2>, 'decide' | 'recoveryHistory'>;
type Anchor = Pick<ReturnType<typeof bindExecutionAdmissionRecoveryAnchor>, 'advance' | 'batchLimit'>;

/**
 * Atomically persist ordered, previously authorized claims, then confirm exactly those
 * receipts via the pinned client's signed batch acknowledgement. Never retries and
 * never converts a historical acknowledgement to an original confirmation.
 * The return value deliberately grants no activation or execution authority.
 */
async function commitAndConfirmExactBatch(
  local: Local, anchor: Anchor, expected: ExecutionAdmissionFloor, claims: readonly ExecutionAdmissionClaim[],
) {
  if (!Number.isSafeInteger(anchor.batchLimit) || anchor.batchLimit < 1 || anchor.batchLimit > 8 ||
      !Array.isArray(claims) || claims.length < 1 || claims.length > anchor.batchLimit) {
    throw new Error('Admission batch cannot be confirmed within the pinned request bound');
  }
  const floor = structuredClone(expected);
  const receipts = measure('admission', 'original-durable-batch', () => local.commitFreshBatch(claims, floor));
  const last = receipts.at(-1)!;
  const exact = { sequence: last.payload.sequence, digest: executionAdmissionReceiptDigest(last) };
  const confirm = span('admission', 'original-anchor-confirm');
  try {
    const { payload } = await anchor.advance(floor, receipts);
    if (payload.kind === 'advance' && payload.disposition === 'advanced' &&
        payload.floor.sequence === exact.sequence && payload.floor.digest === exact.digest) {
      confirm?.('advanced');
      return { status: 'confirmed' as const, count: receipts.length, floor: exact, receipts };
    }
    confirm?.('not-exact');
  } catch {
    confirm?.('failed');
    // The local commit is durable; the Anchor may or may not have committed.
    // The original request gets no activation and must never be resubmitted as new.
  }
  return { status: 'locally-consumed-not-confirmed' as const, count: receipts.length };
}

export async function experimentConfirmAdmissionBatch(
  local: Local, anchor: Anchor, expected: ExecutionAdmissionFloor, claims: readonly ExecutionAdmissionClaim[],
) {
  const result = await commitAndConfirmExactBatch(local, anchor, expected, claims);
  if (result.status !== 'confirmed') return result;
  return { status: result.status, count: result.count, floor: result.floor };
}

type Original = Readonly<{
  claim: ExecutionAdmissionClaim;
  nonce: string;
  prior?: ExecutionAdmissionFloor;
  /** Monotonic deadline on this process clock, not a remote timestamp. */
  deadlineMs: number;
  signal: AbortSignal;
  /** Trusted adapter checks real-time eligibility. Never supplied by an HTTP client. */
  isEligible(): boolean;
}>;
type OriginalOutcome =
  | { status: 'not-committed' | 'consumed-without-activation' }
  | { status: 'activation-issued'; response: ReturnType<typeof attestExecutionAdmission> };

/**
 * This signs the original Admission responses, not execution permits. The opt-in
 * single-original service adapter may call this function. Authentication, scheduling
 * and final dispatch authorization remain the caller's separate responsibilities.
 */
export async function experimentActivateOriginalAdmissionBatch(
  local: LiveLocal, anchor: Anchor, expected: ExecutionAdmissionFloor,
  originals: readonly Original[],
  signer: { roots: ExecutionAdmissionRoots; key: HybridPrivateKey; migrationDigest: string },
  reserve?: ReturnType<typeof bindExecutionAdmissionRecoveryAnchor>['reserveOriginal'],
): Promise<OriginalOutcome[]> {
  if (!Array.isArray(originals) || originals.length < 1 || originals.length > 8) throw new Error('Invalid original batch size');
  const nonceSet = new Set<string>();
  const captured = Array.from(originals, original => {
    const nonce = executionAdmissionNonce.parse(original.nonce);
    if (nonceSet.has(nonce) || !Number.isFinite(original.deadlineMs)) throw new Error('Invalid original batch identity');
    nonceSet.add(nonce);
    return {
      claim: executionAdmissionClaim.parse(original.claim),
      nonce, deadlineMs: original.deadlineMs, signal: original.signal,
      prior: original.prior === undefined ? undefined : executionAdmissionFloorV2.parse(original.prior),
      isEligible: original.isEligible.bind(original),
    };
  });
  const eligible = (item: typeof captured[number]) => {
    if (item.signal.aborted || performance.now() >= item.deadlineMs) return false;
    try { return item.isEligible() === true && !item.signal.aborted && performance.now() < item.deadlineMs; }
    catch { return false; }
  };
  const outcomes = captured.map((): OriginalOutcome => ({ status: 'not-committed' }));
  const committed = captured.map((request, position) => ({ request, position })).filter(({ request }) => {
    if (!eligible(request)) return false;
    // The per-original prior floor is part of the signed response contract. It
    // must exist locally, not merely be a caller-supplied sequence below the tip.
    try { return local.decide(request.claim, request.prior, true, false).disposition === 'unknown'; }
    catch { return false; }
  });
  if (!committed.length) return outcomes;
  const claims = committed.map(x => x.request.claim);
  const lease = reserve && await reserve(expected, claims);
  if (lease && (!lease.valid() || committed.some(({ request }) => !eligible(request)))) {
    await lease.cancel().catch(() => undefined); // The independent deadline also releases abandoned slots.
    return outcomes;
  }
  let result;
  try {
    result = await commitAndConfirmExactBatch(local, lease ? { batchLimit: anchor.batchLimit, advance: lease.advance } : anchor, expected, claims);
  } catch (error) {
    if (lease) await lease.cancel().catch(() => undefined);
    throw error;
  }
  let exact = false;
  if (result.status === 'confirmed') {
    try {
      const current = local.recoveryHistory(result.floor, 1).head;
      exact = current.sequence === result.floor.sequence && current.digest === result.floor.digest;
    } catch { /* No output activation when continuity cannot be proven. */ }
  }
  for (const [i, { request, position }] of committed.entries()) {
    // Committed operations are permanently consumed, including when a response is
    // lost or eligibility changes. There is deliberately no resume/retry entry point.
    outcomes[position] = { status: 'consumed-without-activation' };
    if (result.status !== 'confirmed' || !exact || !eligible(request)) continue;
    try {
      const response = measure('admission', 'activation-attestation', () => attestExecutionAdmission(signer.roots, signer.key,
        { receipt: result.receipts[i]!, disposition: 'new' }, request.nonce, 'claim',
        request.claim, request.prior, 2, signer.migrationDigest));
      if (eligible(request)) outcomes[position] = { status: 'activation-issued', response };
    } catch { /* No activation is returned for this original; other slots remain independent. */ }
  }
  return outcomes;
}

type ReadingAnchor = Anchor & Pick<ReturnType<typeof bindExecutionAdmissionRecoveryAnchor>, 'head'>;
type QueueSigner = Parameters<typeof experimentActivateOriginalAdmissionBatch>[4];

/**
 * Opt-in single-process FIFO candidate. Only trusted, already authenticated
 * originals may be enqueued. No Gateway, HTTP handler, or execution route uses it.
 */
export function experimentQueueOriginalAdmissions(
  local: LiveLocal, anchor: ReadingAnchor, retained: ExecutionAdmissionFloor, signer: QueueSigner, capacity = 8,
) {
  const { batchLimit } = anchor;
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 8 ||
      !Number.isSafeInteger(batchLimit) || batchLimit < 1 || batchLimit > 8) {
    throw new Error('Invalid original queue bound');
  }
  type Slot = {
    original: Original; resolve(outcome: OriginalOutcome): void; reject(error: Error): void; removeAbort(): void;
  };
  const pending: Slot[] = [], nonces = new Set<string>(), operations = new Set<string>();
  let floor = executionAdmissionFloorV2.parse(retained);
  let running = false, stopped = false;
  const release = (slot: Slot) => {
    slot.removeAbort();
    nonces.delete(slot.original.nonce);
    operations.delete(slot.original.claim.operationKey);
  };
  function close() {
    stopped = true;
    for (const slot of pending.splice(0)) {
      release(slot);
      slot.resolve({ status: 'not-committed' });
    }
  }
  function schedule() {
    if (stopped || running || !pending.length) return;
    running = true;
    queueMicrotask(() => { void drain(); });
  }
  async function drain() {
    try {
      while (!stopped && pending.length) {
        const batch = pending.splice(0, batchLimit);
        try {
          const fresh = await anchor.head(floor);
          const expected = executionAdmissionFloorV2.parse(fresh.payload.floor);
          const observed = local.recoveryHistory(expected, 1).head;
          if (expected.sequence !== observed.sequence || expected.digest !== observed.digest) {
            throw new Error('Admission queue histories do not match');
          }
          floor = expected;
          const results = stopped ? batch.map((): OriginalOutcome => ({ status: 'not-committed' })) :
            await experimentActivateOriginalAdmissionBatch(local, anchor, expected, batch.map(s => s.original), signer);
          // Keep close/cancellation authoritative even across the asynchronous handoff.
          for (const [i, slot] of batch.entries()) {
            const result = results[i]!;
            let current = false;
            if (result.status === 'activation-issued') {
              try {
                current = !stopped && !slot.original.signal.aborted && performance.now() < slot.original.deadlineMs &&
                  slot.original.isEligible() === true && !stopped && !slot.original.signal.aborted &&
                  performance.now() < slot.original.deadlineMs;
              } catch { /* The original is no longer independently eligible. */ }
            }
            slot.resolve(result.status === 'activation-issued' && !current ? { status: 'consumed-without-activation' } : result);
          }
        } catch {
          close();
          for (const slot of batch) slot.reject(new Error('Admission original queue stopped; no activation returned'));
        } finally { batch.forEach(release); }
      }
    } finally { running = false; schedule(); }
  }
  return {
    close,
    async enqueue(input: Original): Promise<OriginalOutcome> {
      if (stopped) return Promise.reject(new Error('Admission original queue is closed'));
      if (nonces.size >= capacity) return Promise.reject(new Error('Admission original queue is full'));
      const claim = executionAdmissionClaim.parse(input.claim), nonce = executionAdmissionNonce.parse(input.nonce);
      const { signal, deadlineMs } = input;
      if (!Number.isFinite(deadlineMs)) return Promise.reject(new Error('Invalid original deadline'));
      if (signal.aborted || performance.now() >= deadlineMs) return Promise.resolve({ status: 'not-committed' });
      if (nonces.has(nonce) || operations.has(claim.operationKey)) return Promise.reject(new Error('Admission original already queued'));
      const trustedEligibility = input.isEligible.bind(input);
      const original = {
        claim, nonce, signal, deadlineMs,
        prior: input.prior === undefined ? undefined : executionAdmissionFloorV2.parse(input.prior),
        isEligible: () => !stopped && trustedEligibility(),
      };
      return new Promise<OriginalOutcome>((resolve, reject) => {
        const abort = () => {
          const at = pending.indexOf(slot);
          if (at === -1) return; // In flight: the original check suppresses activation.
          pending.splice(at, 1);
          release(slot);
          resolve({ status: 'not-committed' });
        };
        const slot = { original, resolve, reject, removeAbort: () => signal.removeEventListener('abort', abort) };
        nonces.add(nonce);
        operations.add(claim.operationKey);
        pending.push(slot);
        signal.addEventListener('abort', abort, { once: true });
        schedule();
      });
    },
  };
}
