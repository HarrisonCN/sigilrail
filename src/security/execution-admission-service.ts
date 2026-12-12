import { issueBudgetLease, verifyBudgetLease } from './original-budget-lease.js';
import { experimentActivateOriginalAdmissionBatch } from './execution-admission-batch-experiment.js';
import { catalogAuthority, generationApprovalPin, verifiedGenerationApprovalTime } from './admission-generation-approval.js';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:https';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { parseHybridPrivateKey } from './pq-documents.js';
import { ed25519PublicKey, parseMlDsaKey } from './pq.js';
import { trustId } from './trust-store.js';
import { bearerMatches, bindTrustRequest, boundedBody, listenLocal, localEndpoint, protectedText, serverLimits, servicePort, serviceTls, tlsOptions,
  TrustHttpError, trustPath, trustRequest, trustResponse } from './trust-service-io.js';
import { digestHex, hash } from './witness-v2.js';
import {
  admissionScopeAllowed, attestExecutionAdmission, executionAdmissionClaim, ExecutionAdmissionConflict, executionAdmissionFloor, executionAdmissionLookup,
  executionAdmissionNonce, executionAdmissionOwner, executionAdmissionScope, executionAdmissionFloorV2, executionAdmissionTransaction, initializeExecutionAdmission, inspectExecutionAdmission,
  executionAdmissionReceiptDigest, verifyExecutionAdmissionReceipt, verifyExecutionAdmissionResponse, type ExecutionAdmissionClaim, type ExecutionAdmissionFloor, type ExecutionAdmissionLookup,
  type ExecutionAdmissionDecision, type ExecutionAdmissionReceipt, type ExecutionAdmissionResult, type ExecutionAdmissionRoots,
} from './execution-admission.js';
import type { bindExecutionAdmissionRecoveryAnchor } from './execution-admission-recovery-anchor.js';
import { MAX_ADMISSION_V2_SEGMENTS, migrateExecutionAdmissionV2, openExecutionAdmissionV2, retainExecutionAdmissionV2Floor } from './execution-admission-v2.js';
import { openDetachedAdmissionV2History } from './execution-admission-v2-archive.js';
import { executionDiagnosticRequest as diagnosticRequest, executionDiagnosticMark as mark, executionDiagnosticSpan as span, executionDiagnosticSync as measure, outsideExecutionDiagnostics } from './execution-diagnostics.js';

const config = z.object({
  port: servicePort, tls: serviceTls, db: trustPath, signingKeyFile: trustPath,
  witnessId: trustId, stream: z.uuidv4(), witnessKeyDigest: digestHex,
  v2: z.object({ migrationReceiptFile: trustPath, migrationDigest: digestHex.optional(),
    archivePins: z.array(z.object({ file: trustPath, digest: digestHex }).strict()).min(1).max(MAX_ADMISSION_V2_SEGMENTS).optional(),
    generationApproval: z.object({ authorityFile: trustPath, documentFile: trustPath, retainedPinFile: trustPath,
      maxAgeMs: z.number().int().min(1000).max(86_400_000).optional(),
      continuousPin: z.literal(true).optional(), registerReaderFile: trustPath.optional(),
    }).strict().refine(g => !g.registerReaderFile || g.continuousPin).optional(),
    originalAdmission: z.literal(true).optional(),
    groupOriginalAdmission: z.literal(true).optional(),
    reserveOriginalBudget: z.literal(true).optional(),
    recoveryHistoryTokenSha256: digestHex.optional(),
    recoveryAnchor: z.object({ readerProfile: trustPath, submitProfile: trustPath,
      continuousCatchup: z.literal(true).optional(),
    }).strict().optional(),
  }).strict().refine(v => !(v.archivePins || v.recoveryAnchor) || !!v.migrationDigest)
    .refine(v => !v.reserveOriginalBudget || v.groupOriginalAdmission)
    .refine(v => !v.groupOriginalAdmission || v.originalAdmission)
    .refine(v => !v.originalAdmission || !!v.recoveryAnchor)
    .refine(v => !v.recoveryHistoryTokenSha256 || (v.originalAdmission && !v.archivePins && !v.generationApproval))
    .refine(v => !v.generationApproval || !!v.archivePins).optional(),
  scopes: z.array(executionAdmissionScope).min(1).max(64), retainedReceiptFile: trustPath.optional(), claimTokenSha256: digestHex, readTokenSha256: digestHex,
}).strict();
function requests(format: 1 | 2) {
  const shape = { nonce: executionAdmissionNonce, floor: (format === 2 ? executionAdmissionFloorV2 : executionAdmissionFloor).optional() };
  return { claim: z.object({ ...shape, input: executionAdmissionClaim }).strict(),
    lookup: z.object({ ...shape, input: executionAdmissionLookup }).strict() };
}

const originalGroup = z.object({
  floor: executionAdmissionFloorV2.optional(),
  originals: z.array(z.object({ nonce: executionAdmissionNonce, input: executionAdmissionClaim }).strict()).min(1).max(2),
}).strict();

function setup(file: string) {
  const c = config.parse(JSON.parse(protectedText(file, 64 * 1024, true)));
  const { privateKey, publicKey } = parseHybridPrivateKey(JSON.parse(protectedText(c.signingKeyFile, 16384, true)), 'native');
  const recoveryToken = c.v2?.recoveryHistoryTokenSha256;
  if ((recoveryToken && (recoveryToken === c.claimTokenSha256 || recoveryToken === c.readTokenSha256)) ||
      c.claimTokenSha256 === c.readTokenSha256 || hash(publicKey) !== c.witnessKeyDigest || publicKey.mldsa.alg !== 'ml-dsa-65') {
    throw new Error('Invalid admission service provisioning');
  }
  const roots = { stream: c.stream, witnessId: c.witnessId, publicKey };
  const retainedFloor = c.retainedReceiptFile ? readRetainedExecutionAdmissionFloor(c.retainedReceiptFile, roots, c.v2 ? 2 : 1) : undefined;
  const store = { db: c.db, scopes: c.scopes, roots, retainedFloor };
  const v2 = c.v2 ? { ...store, expectedMigrationDigest: c.v2.migrationDigest, archivePins: c.v2.archivePins,
    migrationFloor: readRetainedExecutionAdmissionFloor(c.v2.migrationReceiptFile, roots) } : undefined;
  return { c, privateKey, store, v2 };
}

export function initExecutionAdmissionService(file: string) {
  const { store, v2 } = setup(file);
  if (v2) throw new Error('V2 requires explicit migration');
  initializeExecutionAdmission(store);
}

export function migrateExecutionAdmissionService(file: string, v1: string) {
  const { c, v2, privateKey } = setup(file);
  if (!v2 || v2.expectedMigrationDigest || c.v2?.recoveryAnchor || c.v2?.generationApproval) throw new Error('V2 migration requires a staging configuration');
  return migrateExecutionAdmissionV2(v2, v1, privateKey);
}

export async function startExecutionAdmissionService(file: string) {
  const { c, privateKey, store, v2 } = setup(file);
  const format = v2 ? 2 : 1, schemas = requests(format), serverTls = tlsOptions(c.tls);
  const archive = v2?.expectedMigrationDigest && c.v2?.archivePins
    ? openDetachedAdmissionV2History({ ...v2, expectedMigrationDigest: v2.expectedMigrationDigest }, c.v2.archivePins)
    : undefined;
  const signedCatalog = c.v2?.generationApproval;
  const readApprovalFile = (file: string) => JSON.parse(protectedText(file, 32768, false));
  const approval = signedCatalog && {
    authority: catalogAuthority.parse(readApprovalFile(signedCatalog.authorityFile)),
    document: readApprovalFile(signedCatalog.documentFile),
    retained: generationApprovalPin.parse(readApprovalFile(signedCatalog.retainedPinFile)),
  };
  const register = signedCatalog?.registerReaderFile && approval
    ? (await import('./catalog-observation.js')).bindCatalogWriterFence(signedCatalog.registerReaderFile,
      { authority: approval.authority, admissionKey: store.roots.publicKey, retained: approval.retained }, c.port)
    : undefined;
  const segmentStore = v2 ? openExecutionAdmissionV2(v2, privateKey, approval) : undefined;
  try {
    if (!segmentStore) inspectExecutionAdmission(store);
    if (archive && segmentStore) segmentStore.requireDetachedPrefix(archive.range.segments,
      { sequence: archive.range.last, digest: archive.range.receiptDigest }, archive.range.manifestDigest);
  } catch (error) { segmentStore?.close(); throw error; }
  // The writer opened only after verifying the exact signed catalog, authority and retained pin.
  // Expiry is a local activation requirement, not evidence that the offline authority is current.
  const maxApprovalAgeMs = signedCatalog?.maxAgeMs;
  const approvalStart = performance.now();
  const approvalWallStart = Date.now();
  const approvalAgeAtStart = approval && maxApprovalAgeMs !== undefined
    ? approvalWallStart - verifiedGenerationApprovalTime(approval.document)
    : undefined;
  let approvalExpired = false;
  function approvalFresh() {
    if (maxApprovalAgeMs === undefined) return true;
    if (approvalExpired || approvalAgeAtStart === undefined || approvalAgeAtStart < 0 ||
        approvalAgeAtStart + performance.now() - approvalStart >= maxApprovalAgeMs ||
        approvalAgeAtStart + Date.now() - approvalWallStart >= maxApprovalAgeMs) {
      approvalExpired = true;
      return false;
    }
    return true;
  }
  let approvalPinLost = false;
  function approvalProblem() {
    if (!approvalFresh()) return 'AdmissionGenerationApprovalExpired';
    if (!signedCatalog?.continuousPin) return;
    if (!approvalPinLost) {
      try {
        // This is the independently retained pin, not the writer's approval document.
        // Changes to the pin are never installed as authorization by a running writer.
        const observed = generationApprovalPin.parse(JSON.parse(protectedText(signedCatalog.retainedPinFile, 1024, false)));
        approvalPinLost = !approval || observed.sequence !== approval.retained.sequence ||
          observed.digest !== approval.retained.digest;
      } catch {
        approvalPinLost = true;
      }
    }
    if (approvalPinLost) return 'AdmissionGenerationPinUnavailable';
    if (register && !register.fresh()) return 'AdmissionGenerationWitnessUnavailable';
  }
  function requireFreshApproval() {
    const problem = approvalProblem();
    if (problem) throw new TrustHttpError(503, problem);
  }
  const anchorPolicy = c.v2?.recoveryAnchor;
  let anchor: ReturnType<typeof bindExecutionAdmissionRecoveryAnchor> | undefined;
  let retainedAnchor: ExecutionAdmissionFloor | undefined;
  const continuous = anchorPolicy?.continuousCatchup === true;
  let anchoring = false, anchorReady = !anchorPolicy, stopped = false;
  let catchupTimer: NodeJS.Timeout | undefined;
  let backoffMs = 1000;
  function floorMatches(a: ExecutionAdmissionFloor, b: ExecutionAdmissionFloor) {
    return a.sequence === b.sequence && a.digest === b.digest;
  }
  async function synchronizeAnchor(maxBatches: number) {
    if (!anchor || !segmentStore || stopped) throw new Error('Admission recovery anchor unavailable');
    let witnessed: ExecutionAdmissionFloor = (await anchor.head(retainedAnchor)).payload.floor;
    if (stopped) throw new Error('Admission recovery anchor stopped');
    let local = segmentStore.recoveryHistory(witnessed, anchor.batchLimit);
    retainedAnchor = witnessed;
    for (let i = 0; local.receipts.length && i < maxBatches; i++) {
      const confirmed: ExecutionAdmissionFloor = (await anchor.advance(witnessed, local.receipts)).payload.floor;
      if (stopped) throw new Error('Admission recovery anchor stopped');
      local = segmentStore.recoveryHistory(confirmed, anchor.batchLimit);
      retainedAnchor = witnessed = confirmed;
    }
    return { floor: witnessed, complete: floorMatches(local.head, witnessed) };
  }
  function scheduleCatchup() {
    if (!continuous || stopped || anchorReady || catchupTimer) return;
    // Background reconciliation must not inherit the request that first triggered it.
    catchupTimer = outsideExecutionDiagnostics(() => setTimeout(async () => {
      catchupTimer = undefined;
      if (stopped || anchorReady) return;
      if (anchoring) { scheduleCatchup(); return; }
      anchoring = true;
      try {
        // Only a signed floor returned by the independent service advances between passes/restarts.
        // Partial results may be durable but do not grant any activation or ready state.
        anchorReady = (await synchronizeAnchor(2)).complete;
        backoffMs = 1000;
      } catch {
        anchorReady = false;
        backoffMs = Math.min(8000, backoffMs * 2);
      } finally {
        anchoring = false;
        scheduleCatchup();
      }
    }, backoffMs));
    catchupTimer.unref();
  }
  if (anchorPolicy) {
    try {
      if (!segmentStore || !v2?.expectedMigrationDigest) throw new Error('Recovery anchor requires a pinned V2 migration');
      const { bindExecutionAdmissionRecoveryAnchor } = await import('./execution-admission-recovery-anchor.js');
      anchor = bindExecutionAdmissionRecoveryAnchor(anchorPolicy.readerProfile, anchorPolicy.submitProfile,
        { ...v2, expectedMigrationDigest: v2.expectedMigrationDigest }, c.port);
      segmentStore.recoveryHistory(anchor.genesis, 1); // require the exact independently provisioned V2 genesis
      const initial = await synchronizeAnchor(2); // stale or mismatching local history never starts
      anchorReady = initial.complete;
      if (!anchorReady && !continuous) throw new Error('Bounded admission catch-up incomplete');
    } catch (error) { segmentStore?.close(); throw error; }
  }
  function crossCheckHistorical(input: ExecutionAdmissionClaim | ExecutionAdmissionLookup, decision: ExecutionAdmissionDecision): ExecutionAdmissionDecision {
    if (archive && decision.disposition === 'historical' && decision.receipt &&
        decision.receipt.payload.sequence >= archive.range.first && decision.receipt.payload.sequence <= archive.range.last) {
      // Hot store authenticates request scope, floor and any claim binding; the separately pinned
      // physical archive must agree before the recorded historical result can be returned.
      const historical = archive.lookup(executionAdmissionOwner(input));
      if (historical.status !== 'VerifiedHistorical' ||
          executionAdmissionReceiptDigest(historical.receipt) !== executionAdmissionReceiptDigest(decision.receipt)) {
        throw new Error('Detached admission history disagrees with local history');
      }
      return { disposition: 'historical', receipt: historical.receipt };
    }
    return decision;
  }
  let window = performance.now(), reads = 0, claims = 0, reservations = 0;
  let held: { id: string; request: string; until: number; expiresAt: number } | undefined;
  const reservationRoot = hash({ roots: store.roots, migrationDigest: v2?.expectedMigrationDigest ?? null });
  function refreshBudget() {
    const now = performance.now();
    if (now - window >= 1000) { window = now; reads = 0; claims = 0; reservations = 0; }
    if (held && (performance.now() >= held.until || Date.now() >= held.expiresAt)) held = undefined;
  }
  const server = createServer({ ...serverLimits, ...serverTls }, (req, res) => diagnosticRequest('admission', req, res, async () => {
    let boundary = 'request';
    try {
      if (req.method === 'GET' && req.url === '/healthz') {
        const problem = approvalProblem();
        if (problem) return trustResponse(res, 503, { ok: false, problem });
        return anchorReady ? trustResponse(res, 200, { ok: true })
          : trustResponse(res, 503, { ok: false, problem: 'AdmissionAnchorNotReady' });
      }
      const recoveryToken = c.v2?.recoveryHistoryTokenSha256;
      if (req.method === 'POST' && req.url === '/v2/recovery-history' && recoveryToken && segmentStore) {
        if (!bearerMatches(req.headers.authorization, recoveryToken)) throw new TrustHttpError(401, 'Unauthorized');
        refreshBudget();
        if (++reads > 12) throw new TrustHttpError(429, 'Busy');
        const body = z.object({ prior: executionAdmissionFloorV2, limit: z.number().int().min(1).max(8) }).strict()
          .safeParse(await boundedBody(req, 2048));
        if (!body.success) throw new TrustHttpError(400, 'InvalidInput');
        if (res.destroyed || req.socket.destroyed) return;
        if (stopped || segmentStore.status().sealedSegments !== 0) throw new TrustHttpError(503, 'HistoryGenerationUnsupported');
        const { receipts } = segmentStore.recoveryHistory(body.data.prior, body.data.limit);
        return trustResponse(res, 200, { receipts });
      }
      const orderedOriginal = req.method === 'POST' && req.url === '/v2/ordered-original-claim' && c.v2?.originalAdmission === true;
      const original = orderedOriginal || (req.method === 'POST' && req.url === '/v2/original-claim' && c.v2?.originalAdmission === true);
      const group = req.method === 'POST' && req.url === '/v2/original-group' && c.v2?.groupOriginalAdmission === true;
      const reserve = c.v2?.reserveOriginalBudget && req.method === 'POST' && req.url === '/v2/reserve-original-group';
      const cancel = c.v2?.reserveOriginalBudget && req.method === 'POST' && req.url === '/v2/cancel-original-group';
      const claim = reserve || cancel || group || original || (req.method === 'POST' && req.url === '/v' + format + '/claim');
      if (!claim && !(req.method === 'POST' && req.url === '/v' + format + '/status')) throw new TrustHttpError(404, 'NotFound');
      boundary = 'authentication';
      if (!measure('admission', boundary, () => bearerMatches(req.headers.authorization, claim ? c.claimTokenSha256 : c.readTokenSha256))) throw new TrustHttpError(401, 'Unauthorized');
      const now = performance.now();
      refreshBudget();
      boundary = 'role-rate-limit';
      if (cancel) {
        if (!held) throw new TrustHttpError(409, 'ReservationConflict');
        const id = z.object({ id: executionAdmissionNonce }).strict().safeParse(await boundedBody(req, 256));
        if (!id.success || !held || id.data.id !== held.id) throw new TrustHttpError(409, 'ReservationConflict');
        held = undefined;
        return trustResponse(res, 200, { cancelled: true });
      }
      if (reserve) {
        if (++reservations > 8 || held) throw new TrustHttpError(429, 'Busy');
        const parsed = originalGroup.safeParse(await boundedBody(req, 8192));
        if (!parsed.success) throw new TrustHttpError(400, 'InvalidInput');
        refreshBudget();
        const body = parsed.data;
        if (res.destroyed || req.socket.destroyed) return;
        if (held || claims + body.originals.length > 8) throw new TrustHttpError(429, 'Busy');
        if (stopped || anchoring || !anchorReady || !anchor || !retainedAnchor ||
            !floorMatches(retainedAnchor, body.floor ?? anchor.genesis)) throw new TrustHttpError(503, 'AdmissionAnchorNotReady');
        requireFreshApproval();
        if (body.originals.some(o => !admissionScopeAllowed(store, o.input))) throw new TrustHttpError(403, 'Unauthorized');
        const request = hash(body);
        const lease = issueBudgetLease('admission', { caller: c.claimTokenSha256, root: reservationRoot, request }, privateKey);
        held = { request, id: lease.payload.id, until: performance.now() + 1000, expiresAt: lease.payload.expiresAt };
        return trustResponse(res, 200, lease);
      }
      const reservedGroup = group && c.v2?.reserveOriginalBudget;
      if (reservedGroup && !held) throw new TrustHttpError(409, 'ReservationConflict');
      if (!reservedGroup && (claim ? held || ++claims > 8 : ++reads > 12)) throw new TrustHttpError(429, 'Busy');
      boundary = 'body';
      if (group && segmentStore && anchor && v2?.expectedMigrationDigest) {
        const input = await boundedBody(req, 8192);
        let body;
        if (reservedGroup) {
          const parsed = originalGroup.extend({ reservation: executionAdmissionNonce }).safeParse(input);
          if (!parsed.success) throw new TrustHttpError(400, 'InvalidInput');
          const { reservation, ...originals } = parsed.data;
          refreshBudget();
          if (!held || reservation !== held.id || hash(originals) !== held.request) throw new TrustHttpError(409, 'ReservationConflict');
          held = undefined;
          claims += originals.originals.length;
          body = originals;
        } else {
          const parsed = originalGroup.safeParse(input);
          if (!parsed.success) throw new TrustHttpError(400, 'InvalidInput');
          body = parsed.data;
          if (body.originals.length === 2 && ++claims > 8) throw new TrustHttpError(429, 'Busy');
        }
        const { originals, floor } = body;
        if (anchoring || !anchorReady || stopped) throw new TrustHttpError(503, 'AdmissionAnchorNotReady');
        requireFreshApproval();
        anchoring = true;
        const lifetime = new AbortController();
        const closed = () => lifetime.abort();
        res.once('close', closed);
        try {
          const before = await synchronizeAnchor(1);
          if (!before.complete || !floorMatches(before.floor, floor ?? anchor.genesis)) throw new Error('Group floor mismatch');
          const eligible = () => !stopped && !res.destroyed && !req.socket.destroyed && approvalProblem() === undefined &&
            performance.now() < now + 4500;
          if (!eligible()) throw new Error('Group expired before commit');
          if (new Set(originals.map(o => o.input.operationKey)).size !== originals.length ||
              originals.some(o => segmentStore.decide(o.input, floor, true, false).disposition !== 'unknown')) {
            throw new TrustHttpError(409, 'AdmissionConflict');
          }
          const decisions = await experimentActivateOriginalAdmissionBatch(segmentStore, anchor, before.floor,
            originals.map(({ input, nonce }) => ({ claim: input, nonce, prior: floor, deadlineMs: now + 4500,
              signal: lifetime.signal, isEligible: eligible })),
            { roots: store.roots, key: privateKey, migrationDigest: v2.expectedMigrationDigest },
            c.v2?.reserveOriginalBudget ? anchor.reserveOriginal : undefined);
          const responses = decisions.map(d => {
            if (d.status !== 'activation-issued') throw new Error('Incomplete original group');
            return d.response;
          });
          if (!eligible()) throw new Error('Group expired after confirmation');
          const last = responses.at(-1)!.receipt!;
          retainedAnchor = { sequence: last.payload.sequence, digest: executionAdmissionReceiptDigest(last) };
          return trustResponse(res, 200, { responses });
        } catch (error) {
          if (continuous && !(error instanceof TrustHttpError && error.status === 429)) { anchorReady = false; scheduleCatchup(); }
          throw error;
        } finally { res.off('close', closed); anchoring = false; }
      }
      const parsed = (claim ? schemas.claim : schemas.lookup).safeParse(await boundedBody(req, 4096));
      if (!parsed.success) throw new TrustHttpError(400, 'InvalidInput');
      if (res.destroyed || req.socket.destroyed) return;
      const { nonce, floor, input } = parsed.data;
      if (claim && anchor && segmentStore) {
        // Do not queue waiting claims while performing network/SQLite operations. Anchor progress may catch
        // up durable historical claims, but can never convert them into a new authorization.
        boundary = 'writer-ownership';
        if (anchoring && !continuous) throw new TrustHttpError(429, 'Busy');
        boundary = 'historical-deduplication';
        const historical = measure('admission', boundary, () => segmentStore.decide(input, floor, true, false));
        if (historical.disposition === 'historical') {
          return trustResponse(res, 200, attestExecutionAdmission(store.roots, privateKey, crossCheckHistorical(input, historical), nonce, 'claim',
            input, floor, format, v2?.expectedMigrationDigest));
        }
        if (c.v2?.groupOriginalAdmission) throw new TrustHttpError(503, 'AdmissionGroupRequired');
        if (!original && c.v2?.originalAdmission) throw new TrustHttpError(503, 'AdmissionOriginalRequired');
        boundary = 'generation-approval-freshness';
        requireFreshApproval();
        if (!anchorReady) {
          boundary = 'anchor-readiness';
          throw new TrustHttpError(503, 'AdmissionAnchorNotReady');
        }
        boundary = 'writer-ownership';
        if (anchoring) throw new TrustHttpError(429, 'Busy');
        anchoring = true;
        try {
          boundary = 'anchor-reconciliation';
          const reconcile = span('admission', boundary);
          let before;
          try { before = await synchronizeAnchor(1); reconcile?.(); }
          catch (error) { reconcile?.('failed'); throw error; }
          if (!before.complete) throw new Error('Bounded admission catch-up incomplete');
          const priorAnchor = before.floor;
          if (res.destroyed || req.socket.destroyed) return;
          if (orderedOriginal && !floorMatches(priorAnchor, floor ?? anchor.genesis)) {
            throw new TrustHttpError(503, 'AdmissionOrderedFloorBehind');
          }
          if (original) {
            boundary = 'original-activation';
            const lifetime = new AbortController();
            const closed = () => lifetime.abort();
            const eligible = () => !stopped && !res.destroyed && !req.socket.destroyed && approvalProblem() === undefined;
            res.once('close', closed);
            try {
              const [result] = await experimentActivateOriginalAdmissionBatch(segmentStore, anchor, priorAnchor,
                [{ claim: executionAdmissionClaim.parse(input), prior: floor, nonce, deadlineMs: now + 4500,
                  signal: lifetime.signal, isEligible: eligible }],
                { roots: store.roots, key: privateKey, migrationDigest: v2!.expectedMigrationDigest! });
              if (result?.status !== 'activation-issued' || !eligible() || performance.now() >= now + 4500) {
                throw new Error('No current original Admission activation');
              }
              const receipt = result.response.receipt!;
              retainedAnchor = { sequence: receipt.payload.sequence, digest: executionAdmissionReceiptDigest(receipt) };
              return trustResponse(res, 200, result.response);
            } finally { res.off('close', closed); }
          }

          boundary = 'generation-approval-freshness';
          requireFreshApproval();
          boundary = 'durable-admission';
          const decision = measure('admission', boundary, () => segmentStore.decide(input, floor, true));
          if (decision.disposition !== 'new' || !decision.receipt) throw new Error('Serialized admission did not create an exact receipt');
          const expected = { sequence: decision.receipt.payload.sequence, digest: executionAdmissionReceiptDigest(decision.receipt) };
          // The local commit already consumed the opportunity to authorize. Any error or ambiguous response
          // below permanently denies activation for this operation. Retrying returns historical only.
          boundary = 'anchor-confirmation';
          const confirmation = (await anchor.advance(priorAnchor, [decision.receipt])).payload;
          if (confirmation.disposition !== 'advanced' || !floorMatches(confirmation.floor, expected)) {
            throw new Error('Independent anchor did not acknowledge the exact new receipt');
          }
          const local = segmentStore.recoveryHistory(expected, 1);
          if (!floorMatches(local.head, expected)) throw new Error('Local admission head changed during anchoring');
          retainedAnchor = confirmation.floor;
          if (res.destroyed || req.socket.destroyed) return;
          boundary = 'activation-attestation';
          const activation = measure('admission', boundary, () => attestExecutionAdmission(store.roots, privateKey,
            decision, nonce, 'claim', input, floor, format, v2?.expectedMigrationDigest));
          boundary = 'generation-approval-freshness';
          requireFreshApproval();
          return trustResponse(res, 200, activation);
        } catch (error) {
          if (continuous) {
            anchorReady = false;
            scheduleCatchup();
          }
          throw error;
        } finally { anchoring = false; }
      }
      boundary = 'admission-lookup';
      const unavailableApproval = claim ? approvalProblem() : undefined;
      const decision = crossCheckHistorical(input, segmentStore
        ? segmentStore.decide(input, floor, claim, !unavailableApproval)
        : executionAdmissionTransaction(store, input, floor, claim ? privateKey : undefined));
      if (unavailableApproval && decision.disposition !== 'historical') {
        boundary = 'generation-approval-freshness';
        throw new TrustHttpError(503, unavailableApproval);
      }
      // Ephemeral activation is emitted only after the required durable boundaries.
      const activation = attestExecutionAdmission(store.roots, privateKey, decision, nonce, claim ? 'claim' : 'lookup',
        input, floor, format, v2?.expectedMigrationDigest);
      if (decision.disposition === 'new') {
        boundary = 'generation-approval-freshness';
        requireFreshApproval();
      }
      return trustResponse(res, 200, activation);
    } catch (error) {
      const status = error instanceof TrustHttpError ? error.status : error instanceof ExecutionAdmissionConflict ? 409 : 503;
      mark('admission', boundary, 'refused', status);
      if (!res.headersSent && !res.destroyed) trustResponse(res, status,
        { problem: error instanceof TrustHttpError ? error.code : error instanceof ExecutionAdmissionConflict ? 'AdmissionConflict' : 'AdmissionUnavailable' });
    }
  }));
  try {
    await register?.refresh();
    await listenLocal(server, c.port);
    if (register) {
      register.monitor();
      server.once('close', register.close);
    }
    if (segmentStore) server.once('close', () => {
      stopped = true;
      if (catchupTimer) clearTimeout(catchupTimer);
      segmentStore.close();
    });
    scheduleCatchup();
    return server;
  } catch (error) { segmentStore?.close(); throw error; }
}

const clientConfig = z.object({
  reserveOriginalBudget: z.literal(true).optional(), endpoint: localEndpoint, witnessId: trustId, stream: z.uuidv4(), migrationDigest: digestHex.optional(),
  publicKey: z.object({ ed25519: z.string().max(256), mldsa: z.object({
    kty: z.literal('ML-DSA'), alg: z.literal('ml-dsa-65'), pub: z.string().max(3500),
  }).strict() }).strict(),
}).strict();

export function executionAdmissionClientRoots(file: string) {
  const { endpoint, publicKey: p, migrationDigest, reserveOriginalBudget, ...expected } = clientConfig.parse(JSON.parse(protectedText(file, 16384, true)));
  const publicKey = { ed25519: ed25519PublicKey(p.ed25519).export({ type: 'spki', format: 'pem' }).toString(),
    mldsa: parseMlDsaKey(p.mldsa, false, 'native') };
  return { endpoint, migrationDigest, ...(reserveOriginalBudget ? { reserveOriginalBudget } : {}), roots: { ...expected, publicKey } };
}

export function readRetainedExecutionAdmissionFloor(file: string, roots: ExecutionAdmissionRoots, format: 1 | 2 = 1): ExecutionAdmissionFloor {
  const receipt = verifyExecutionAdmissionReceipt(JSON.parse(protectedText(file, 8192, false)), roots, format);
  return Object.freeze({ sequence: receipt.payload.sequence, digest: executionAdmissionReceiptDigest(receipt) });
}

export function readExecutionAdmissionInspectionInputs(readerProfile: string, scopesFile: string) {
  const { roots, migrationDigest } = executionAdmissionClientRoots(readerProfile);
  const scopes = z.array(executionAdmissionScope).min(1).max(64).parse(JSON.parse(protectedText(scopesFile, 64 * 1024, false)));
  return { roots, scopes, migrationDigest };
}

/** Offline inspection: no service network calls, daemon signing key, or repair. */
export function inspectExecutionAdmissionFiles(db: string, readerProfile: string, scopesFile: string, retainedReceiptFile?: string) {
  const { roots, scopes } = readExecutionAdmissionInspectionInputs(readerProfile, scopesFile);
  const retainedFloor = retainedReceiptFile ? readRetainedExecutionAdmissionFloor(retainedReceiptFile, roots) : undefined;
  const verified = inspectExecutionAdmission({ db, roots, scopes, retainedFloor });
  return { ...verified, history: 'verified-v1-local-prefix', independentFloor: retainedFloor ? 'matched' : 'not-provided' };
}

export function retainExecutionAdmissionV2FloorFiles(db: string, readerProfile: string, scopesFile: string,
  migrationReceiptFile: string, currentReceiptFile: string, candidateReceiptFile: string, output: string) {
  const { roots, migrationDigest } = executionAdmissionClientRoots(readerProfile);
  const scopes = z.array(executionAdmissionScope).min(1).max(64).parse(JSON.parse(protectedText(scopesFile, 64 * 1024, false)));
  const migrationFloor = readRetainedExecutionAdmissionFloor(migrationReceiptFile, roots);
  const retainedFloor = readRetainedExecutionAdmissionFloor(currentReceiptFile, roots, 2);
  const candidate = verifyExecutionAdmissionReceipt(JSON.parse(protectedText(candidateReceiptFile, 8192, false)), roots, 2);
  return retainExecutionAdmissionV2Floor({ db, roots, scopes, migrationFloor, retainedFloor,
    expectedMigrationDigest: migrationDigest }, candidate, output);
}

type AdmissionEndpoint = ReturnType<typeof executionAdmissionClientRoots>;
async function claimAt({ endpoint, roots, migrationDigest }: AdmissionEndpoint, q: ExecutionAdmissionClaim,
  prior?: ExecutionAdmissionFloor): Promise<ExecutionAdmissionResult> {
  const input = executionAdmissionClaim.parse(q);
  if (input.stream !== roots.stream) throw new Error('Admission claim stream mismatch');
  const nonce = randomBytes(32).toString('base64url');
  const format = migrationDigest === undefined ? 1 : 2;
  const floor = prior === undefined ? undefined : (format === 2 ? executionAdmissionFloorV2 : executionAdmissionFloor).parse(prior);
  const result = verifyExecutionAdmissionResponse(await trustRequest(endpoint, '/v' + format + '/claim', 16384, { nonce, input, floor }),
    roots, nonce, 'claim', input, floor, format, migrationDigest);
  if (!result.receipt || result.disposition === 'unknown') throw new Error('Invalid admission claim response');
  return { receipt: result.receipt, disposition: result.disposition };
}

async function lookupAt({ endpoint, roots, migrationDigest }: AdmissionEndpoint, q: ExecutionAdmissionLookup,
  prior?: ExecutionAdmissionFloor): Promise<ExecutionAdmissionReceipt | undefined> {
  const input = executionAdmissionLookup.parse(q);
  if (input.stream !== roots.stream) throw new Error('Admission lookup stream mismatch');
  const nonce = randomBytes(32).toString('base64url');
  const format = migrationDigest === undefined ? 1 : 2;
  const floor = prior === undefined ? undefined : (format === 2 ? executionAdmissionFloorV2 : executionAdmissionFloor).parse(prior);
  const result = verifyExecutionAdmissionResponse(await trustRequest(endpoint, '/v' + format + '/status', 16384, { nonce, input, floor }),
    roots, nonce, 'lookup', input, floor, format, migrationDigest);
  return result.receipt ?? undefined;
}


type OriginalEligibility = Readonly<{ signal: AbortSignal; deadlineMs: number; isEligible(): boolean }>;

function bindOriginalClaim(writer: AdmissionEndpoint, ordered: boolean) {
  const { endpoint, roots, migrationDigest } = writer;
  if (!migrationDigest) throw new Error('Original Admission requires a pinned V2 migration');
  const wire = bindTrustRequest(endpoint);
  return async (query: ExecutionAdmissionClaim, prior: ExecutionAdmissionFloor | undefined, gate: OriginalEligibility) => {
    const input = executionAdmissionClaim.parse(query);
    if (input.stream !== roots.stream) throw new Error('Admission claim stream mismatch');
    const floor = prior === undefined ? undefined : executionAdmissionFloorV2.parse(prior);
    const remaining = Math.min(4500, Math.ceil(gate.deadlineMs - performance.now()));
    const eligible = () => !gate.signal.aborted && performance.now() < gate.deadlineMs && gate.isEligible() === true;
    if (!Number.isFinite(remaining) || remaining < 1 || !eligible()) throw new Error('Original Admission eligibility expired');
    const nonce = randomBytes(32).toString('base64url');
    const cancellation = AbortSignal.any([gate.signal, AbortSignal.timeout(remaining)]);
    const response = await wire.call(ordered ? '/v2/ordered-original-claim' : '/v2/original-claim', 16384, { nonce, input, floor }, 200, cancellation);
    if (cancellation.aborted || !eligible()) throw new Error('Original Admission eligibility expired after confirmation');
    const result = verifyExecutionAdmissionResponse(response, roots, nonce, 'claim', input, floor, 2, migrationDigest);
    if (!result.receipt || result.disposition === 'unknown' || cancellation.aborted || !eligible()) {
      throw new Error('Invalid original Admission response');
    }
    if (ordered && floor && result.disposition === 'new' &&
        (result.receipt.payload.sequence !== floor.sequence + 1 || result.receipt.payload.previousReceiptDigest !== floor.digest)) {
      throw new Error('Original Admission response does not extend the exact ordered floor');
    }
    return { receipt: result.receipt, disposition: result.disposition };
  };
}

function bindOriginalGroup(writer: AdmissionEndpoint) {
  const { endpoint, roots, migrationDigest } = writer;
  if (!migrationDigest) throw new Error('Original group requires a pinned V2 migration');
  const wire = bindTrustRequest(endpoint);
  return async (claims: ExecutionAdmissionClaim[], floor: ExecutionAdmissionFloor | undefined, signal: AbortSignal) => {
    const originals = claims.map(input => ({ input, nonce: randomBytes(32).toString('base64url') }));
    const body = originalGroup.parse({ floor, originals });
    if (originals.some(o => o.input.stream !== roots.stream) || (!floor && originals.length > 1)) throw new Error('Invalid original group');
    let reservation: string | undefined;
    if (writer.reserveOriginalBudget) {
      const started = performance.now();
      const reply = await wire.call('/v2/reserve-original-group', 8192, body, 200, signal);
      const lease = verifyBudgetLease('admission', reply, { root: hash({ roots, migrationDigest }),
        caller: wire.credentialDigest, request: hash(body) }, roots.publicKey, started);
      if (signal.aborted || !lease.valid()) {
        await wire.call('/v2/cancel-original-group', 256, { id: lease.id }).catch(() => undefined);
        throw new Error('Original group expired before submission');
      }
      reservation = lease.id;
    }
    const remote = await wire.call('/v2/original-group', 32768, { ...body, reservation }, 200, signal);
    const { responses } = z.object({ responses: z.array(z.unknown()).length(originals.length) }).strict().parse(remote);
    let previous = floor;
    return originals.map(({ input, nonce }, i) => {
      const { receipt, disposition } = verifyExecutionAdmissionResponse(responses[i], roots, nonce, 'claim', input, floor, 2, migrationDigest);
      if (disposition !== 'new' || !receipt || (previous && (receipt.payload.sequence !== previous.sequence + 1 ||
          receipt.payload.previousReceiptDigest !== previous.digest))) throw new Error('Incomplete or discontinuous original group');
      previous = { sequence: receipt.payload.sequence, digest: executionAdmissionReceiptDigest(receipt) };
      return { disposition, receipt };
    });
  };
}

/** Pin the trusted signing roots and remote configuration for the whole Gateway process generation. */
export function bindExecutionAdmissionClients(writer: AdmissionEndpoint, reader: AdmissionEndpoint, original = false, ordered = false, group = false) {
  if (writer.migrationDigest !== reader.migrationDigest) throw new Error('Admission reader and writer migration pins differ');
  if (ordered && !original) throw new Error('Ordered admission requires original V2 admission');
  if (writer.reserveOriginalBudget && !group) throw new Error('Budget reservation requires group admission');
  if (group && !ordered) throw new Error('Group admission requires ordered original admission');
  const claimed = structuredClone(writer), queried = structuredClone(reader);
  return Object.freeze({
    reservedOriginalGroups: writer.reserveOriginalBudget === true,
    claimGroup: group ? bindOriginalGroup(claimed) : undefined,
    claimOriginal: original ? bindOriginalClaim(claimed, ordered) : undefined,
    claim: (q: ExecutionAdmissionClaim, prior?: ExecutionAdmissionFloor) => claimAt(claimed, q, prior),
    lookup: (q: ExecutionAdmissionLookup, prior?: ExecutionAdmissionFloor) => lookupAt(queried, q, prior),
  });
}

export const claimExecutionAdmission = (file: string, q: ExecutionAdmissionClaim, prior?: ExecutionAdmissionFloor) =>
  claimAt(executionAdmissionClientRoots(file), q, prior);
export const lookupExecutionAdmission = (file: string, q: ExecutionAdmissionLookup, prior?: ExecutionAdmissionFloor) =>
  lookupAt(executionAdmissionClientRoots(file), q, prior);
