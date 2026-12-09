/** Historical floor proof only. The returned floor cannot arm an execution. */
import { z } from 'zod';
import { executionAdmissionClientRoots } from './execution-admission-service.js';
import { bindGatewayRecoveryAnchor } from './execution-admission-recovery-anchor.js';
import { executionAdmissionReceiptDigest, verifyExecutionAdmissionReceipt, type ExecutionAdmissionFloor } from './execution-admission.js';
import { ADMISSION_SEGMENT_CAPACITY } from './execution-admission-v2.js';
import { bindTrustRequest } from './trust-service-io.js';
import { hash } from './witness-v2.js';

type Endpoint = ReturnType<typeof executionAdmissionClientRoots>;
const MAX_HISTORY = 8;
const floorEquals = (a: ExecutionAdmissionFloor, b: ExecutionAdmissionFloor) => a.sequence === b.sequence && a.digest === b.digest;
const historyEnvelope = z.object({ receipts: z.array(z.unknown()).max(MAX_HISTORY) }).strict();

export function bindGatewayAdmissionRecovery(settings: { historyFile: string; anchorReaderFile: string }, writer: Endpoint,
  reader: Endpoint, excludedPorts: readonly number[]) {
  const history = executionAdmissionClientRoots(settings.historyFile);
  if (!history.migrationDigest || history.migrationDigest !== reader.migrationDigest || hash(history.roots) !== hash(reader.roots)) {
    throw new Error('Gateway recovery history pin differs from Admission');
  }
  const wire = bindTrustRequest(history.endpoint);
  const credentials = [wire, bindTrustRequest(writer.endpoint), bindTrustRequest(reader.endpoint)];
  if (credentials.some(c => c.port !== wire.port || c.certificateFingerprint !== wire.certificateFingerprint) ||
      new Set(credentials.map(c => c.credentialDigest)).size !== credentials.length) throw new Error('Gateway recovery credentials are not independent');
  const anchor = bindGatewayRecoveryAnchor(settings.anchorReaderFile, history.roots, history.migrationDigest, wire.port, excludedPorts);
  return async (prior: ExecutionAdmissionFloor | undefined, signal: AbortSignal) => {
    const start = prior ?? anchor.genesis;
    const target = (await anchor.head(start, signal)).payload.floor;
    const count = target.sequence - start.sequence;
    if (count < 0 || count > MAX_HISTORY || target.sequence >= anchor.start + ADMISSION_SEGMENT_CAPACITY) {
      throw new Error('Gateway recovery exceeds the supported unsealed history window');
    }
    if (!count) {
      if (!floorEquals(start, target)) throw new Error('Gateway recovery floor mismatch');
      return { floor: start, verifiedReceipts: 0 };
    }
    const { receipts } = historyEnvelope.parse(await wire.call('/v2/recovery-history', 64 * 1024, { prior: start, limit: count }, 200, signal));
    if (receipts.length !== count) throw new Error('Incomplete Gateway recovery history');
    let floor = start, observedAt = 0;
    for (const raw of receipts) {
      const receipt = verifyExecutionAdmissionReceipt(raw, history.roots, 2), p = receipt.payload;
      if (p.format !== 2 || p.migrationDigest !== history.migrationDigest || p.sealedSegmentDigest !== null ||
          p.sequence !== floor.sequence + 1 || p.previousReceiptDigest !== floor.digest ||
          p.observedAt < observedAt || p.observedAt > Date.now() || !anchor.scoped(receipt)) throw new Error('Invalid Gateway recovery history');
      floor = { sequence: p.sequence, digest: executionAdmissionReceiptDigest(receipt) };
      observedAt = p.observedAt;
    }
    if (!floorEquals(target, floor) || !floorEquals((await anchor.head(start, signal)).payload.floor, floor) || signal.aborted) {
      throw new Error('Independent Gateway recovery floor changed');
    }
    return { floor, verifiedReceipts: count };
  };
}
