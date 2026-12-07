/** Isolated experiments. This module is not a service, authorization check, or dispatch path. */
import { attestExecutionAdmission, executionAdmissionClaim, executionAdmissionFloorV2, executionAdmissionNonce,
  executionAdmissionReceiptDigest, type ExecutionAdmissionClaim, type ExecutionAdmissionFloor, type ExecutionAdmissionRoots } from './execution-admission.js';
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
  const receipts = local.commitFreshBatch(claims, floor);
  const last = receipts.at(-1)!;
  const exact = { sequence: last.payload.sequence, digest: executionAdmissionReceiptDigest(last) };
  try {
    const { payload } = await anchor.advance(floor, receipts);
    if (payload.kind === 'advance' && payload.disposition === 'advanced' &&
        payload.floor.sequence === exact.sequence && payload.floor.digest === exact.digest) {
      return { status: 'confirmed' as const, count: receipts.length, floor: exact, receipts };
    }
  } catch {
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
 * Isolated candidates only: this signs the original Admission responses, not execution
 * permits. No service route calls this function. Authentication, scheduling and final
 * dispatch authorization remain the caller's separate responsibilities.
 */
export async function experimentActivateOriginalAdmissionBatch(
  local: LiveLocal, anchor: Anchor, expected: ExecutionAdmissionFloor,
  originals: readonly Original[],
  signer: { roots: ExecutionAdmissionRoots; key: HybridPrivateKey; migrationDigest: string },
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
  const result = await commitAndConfirmExactBatch(local, anchor, expected, committed.map(x => x.request.claim));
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
      const response = attestExecutionAdmission(signer.roots, signer.key,
        { receipt: result.receipts[i]!, disposition: 'new' }, request.nonce, 'claim',
        request.claim, request.prior, 2, signer.migrationDigest);
      if (eligible(request)) outcomes[position] = { status: 'activation-issued', response };
    } catch { /* No activation is returned for this original; other slots remain independent. */ }
  }
  return outcomes;
}
