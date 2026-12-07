/** Experiment only. This module is not a service, authorization check, or dispatch path. */
import { executionAdmissionReceiptDigest, type ExecutionAdmissionClaim, type ExecutionAdmissionFloor } from './execution-admission.js';
import type { openExecutionAdmissionV2 } from './execution-admission-v2.js';
import type { bindExecutionAdmissionRecoveryAnchor } from './execution-admission-recovery-anchor.js';

type Local = Pick<ReturnType<typeof openExecutionAdmissionV2>, 'commitFreshBatch'>;
type Anchor = Pick<ReturnType<typeof bindExecutionAdmissionRecoveryAnchor>, 'advance' | 'batchLimit'>;

/**
 * Atomically persist ordered, previously authorized claims, then confirm exactly those
 * receipts via the pinned client's signed batch acknowledgement. Never retries and
 * never converts a historical acknowledgement to an original confirmation.
 * The return value deliberately grants no activation or execution authority.
 */
export async function experimentConfirmAdmissionBatch(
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
      return { status: 'confirmed' as const, count: receipts.length, floor: exact };
    }
  } catch {
    // The local commit is durable; the Anchor may or may not have committed.
    // The original request gets no activation and must never be resubmitted as new.
  }
  return { status: 'locally-consumed-not-confirmed' as const, count: receipts.length };
}
