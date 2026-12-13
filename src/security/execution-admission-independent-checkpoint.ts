/** Offline independent custody. This module cannot authorize a writer, grant activation, or assert online currentness. */
import { z } from 'zod';
import { catalogAuthority, generationCatalogDigest, independentCatalogAuthority } from './admission-generation-approval.js';
import { executionAdmissionFloorV2, type ExecutionAdmissionFloor, type ExecutionAdmissionRoots } from './execution-admission.js';
import { persistentAdmissionRoot, persistentAdmissionRootPin, rebuildAdmissionCheckpointIndex, stageAdmissionCheckpointIndex } from './execution-admission-persistent-index.js';
import { readExecutionAdmissionV2CheckpointTail, type ExecutionAdmissionV2Store } from './execution-admission-v2.js';
import { canonical, signDocument, verifyDocument } from './pq-documents.js';
import type { HybridPrivateKey } from './pq.js';
import { trustId, trustTime, trustVersion } from './trust-store.js';
import { digestHex, hash } from './witness-v2.js';

const DOMAIN = 'sigilrail-admission-independent-checkpoint:v1';
const suite = 'ed25519+ml-dsa-65' as const;
const archives = z.array(z.object({ contentDigest: digestHex, manifestDigest: digestHex }).strict()).max(4);
const generation = z.object({
  ordinal: z.number().int().min(0).max(4), rotation: digestHex.nullable(), previousRotation: digestHex.nullable(),
  catalogDigest: digestHex.nullable(), archives,
}).strict().refine(g => g.ordinal === 0
  ? g.rotation === null && g.previousRotation === null && g.catalogDigest === null && g.archives.length === 0
  : g.rotation !== null && g.catalogDigest !== null && g.archives.length > 0 && (g.ordinal === 1 ? g.previousRotation === null : g.previousRotation !== null));
const payload = z.object({
  format: z.literal(1), authorityId: trustId, keyId: trustId, keyEpoch: trustVersion,
  signatureAlgorithm: z.literal(suite), trustPolicyVersion: trustVersion, signedAt: trustTime,
  stream: z.uuidv4(), witnessId: trustId, previousCheckpointDigest: digestHex.nullable(),
  state: persistentAdmissionRoot, physical: generation,
}).strict();
const documentSchema = z.object({
  keyId: trustId, payload, signature: z.object({ alg: z.literal(suite),
    ed25519: z.string().length(88), mldsa: z.string().length(4412),
  }).strict(),
}).strict();
export const admissionCheckpointPin = z.object({ sequence: executionAdmissionFloorV2.shape.sequence, digest: digestHex }).strict();
type Document = z.infer<typeof documentSchema>;
type Authority = z.infer<typeof catalogAuthority>;
type Generation = z.infer<typeof generation>;
type Retained = { document: unknown; pin: unknown };
type Context = { authority: Authority; admission: ExecutionAdmissionRoots; trustPolicyVersion: number; now: number };
const pinFor = (document: Document) => ({
  sequence: document.payload.state.head.sequence,
  digest: hash({ domain: DOMAIN + ':document', document }),
});
const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);

function verifyRetained({ document, pin }: Retained, ctx: Context) {
  const trust = independentCatalogAuthority(ctx.authority, ctx.admission.publicKey);
  const parsed = documentSchema.parse(document), p = parsed.payload;
  if (!equal(pinFor(parsed), admissionCheckpointPin.parse(pin)) ||
      p.authorityId !== trust.authorityId || p.keyEpoch !== trust.keyVersion ||
      p.trustPolicyVersion !== trustVersion.parse(ctx.trustPolicyVersion) ||
      p.stream !== ctx.admission.stream || p.witnessId !== ctx.admission.witnessId || p.signedAt > trustTime.parse(ctx.now) ||
      !verifyDocument(parsed, trust.publicKey, DOMAIN, { keyId: trust.keyId, backend: 'native' }).ok) {
    throw new Error('Invalid independent checkpoint signature, identity or retained pin');
  }
  return parsed;
}

function advances(old: Generation, next: Generation) {
  return equal(old, next) || (next.ordinal === old.ordinal + 1 &&
    next.previousRotation === old.rotation && next.rotation !== old.rotation &&
    next.archives.length > old.archives.length && equal(next.archives.slice(0, old.archives.length), old.archives));
}

/** Independently rebuild from a quiescent signed source snapshot plus exact pins in separate custody.
 * The caller supplies and retains the current pin outside the writer. This operation never signs a supplied root.
 * The destination is a fresh authority-owned SQLite file; leave an unpinned orphan inert after interruption.
 */
export function issueIndependentAdmissionCheckpoint(
  source: ExecutionAdmissionV2Store, exactHead: ExecutionAdmissionFloor, freshIndex: string,
  authority: Authority, key: HybridPrivateKey, trustPolicyVersion: number,
  expectedCatalogDigest: string | null, previous?: Retained, now = Date.now(),
) {
  const ctx = { authority, admission: source.roots, trustPolicyVersion, now };
  const trust = independentCatalogAuthority(authority, source.roots.publicKey);
  const signedAt = trustTime.parse(now);
  trustVersion.parse(trustPolicyVersion);
  if (key.mldsa.alg !== 'ml-dsa-65') throw new Error('Independent checkpoint requires Ed25519 plus ML-DSA-65');
  const prior = previous ? verifyRetained(previous, ctx) : undefined;
  const head = executionAdmissionFloorV2.parse(exactHead);
  if (prior && (head.sequence <= prior.payload.state.head.sequence || signedAt < prior.payload.signedAt)) {
    throw new Error('Independent checkpoint must advance the retained history');
  }
  const { root: state, physicalCatalog: catalog, pin: indexPin } = rebuildAdmissionCheckpointIndex(
    freshIndex, source, head, prior?.payload.state.head,
  );
  const catalogDigest = catalog ? generationCatalogDigest(catalog) : null;
  if (catalogDigest !== z.nullable(digestHex).parse(expectedCatalogDigest)) {
    throw new Error('Independent checkpoint requires the independently retained catalog digest');
  }
  const physical = generation.parse(catalog ? {
    ordinal: catalog.generation, rotation: catalog.rotation, previousRotation: catalog.predecessorRotation, catalogDigest, archives: catalog.archives,
  } : { ordinal: 0, rotation: null, previousRotation: null, catalogDigest: null, archives: [] });
  if (prior && (prior.payload.state.admissionRoot !== state.admissionRoot ||
      prior.payload.state.migrationDigest !== state.migrationDigest || !advances(prior.payload.physical, physical))) {
    throw new Error('Independent checkpoint does not extend the retained physical history');
  }
  const document = documentSchema.parse(signDocument({
    format: 1, authorityId: trust.authorityId, keyEpoch: trust.keyVersion, trustPolicyVersion, signedAt,
    stream: source.roots.stream, witnessId: source.roots.witnessId, state, physical,
    previousCheckpointDigest: prior ? pinFor(prior).digest : null,
  }, trust.keyId, key, DOMAIN, 'native'));
  const pin = pinFor(document);
  verifyRetained({ document, pin }, ctx);
  return { document, pin, indexPin, status: 'IndependentlyReplayedAndSigned' as const };
}

/** An exact offline historical checkpoint, not a live lease. No caller may learn its trusted pin from this document. */
export function verifyIndependentAdmissionCheckpoint(retained: Retained, ctx: Context,
  expected: { head: ExecutionAdmissionFloor; migrationDigest: string; catalogDigest: string | null; maxAgeMs: number;
    physical?: Generation },
) {
  const d = verifyRetained(retained, ctx), p = d.payload;
  const head = executionAdmissionFloorV2.parse(expected.head);
  const maxAgeMs = z.number().int().min(1).max(86_400_000).parse(expected.maxAgeMs);
  if (!equal(head, p.state.head) || digestHex.parse(expected.migrationDigest) !== p.state.migrationDigest ||
      (expected.physical !== undefined && !equal(p.physical, generation.parse(expected.physical))) ||
      z.nullable(digestHex).parse(expected.catalogDigest) !== p.physical.catalogDigest || ctx.now - p.signedAt >= maxAgeMs) {
    throw new Error('Independent checkpoint is stale or does not bind the selected state');
  }
  return { status: 'VerifiedOfflineCheckpoint' as const, indexPin: persistentAdmissionRootPin(p.state), state: p.state };
}

/**
 * Stage an independently signed candidate from a bounded verified continuation.
 * No retained file or external pin is written. Independently retain the returned
 * pair only after qualification; a lost response leaves the candidate inert.
 */
export function stageIndependentAdmissionCheckpointTail(
  source: ExecutionAdmissionV2Store, exactHead: ExecutionAdmissionFloor, previousIndex: string, candidateIndex: string,
  previous: Retained, ctx: Context, key: HybridPrivateKey, maxAgeMsInput: number,
  transition: 'unsealed' | 'first-seal' | 'after-first-seal' = 'unsealed',
) {
  const prior = verifyRetained(previous, ctx), p = prior.payload;
  const trust = independentCatalogAuthority(ctx.authority, ctx.admission.publicKey);
  const maxAgeMs = z.number().int().min(1).max(86_400_000).parse(maxAgeMsInput);
  const now = trustTime.parse(ctx.now);
  if (!equal(ctx.admission, source.roots) || key.mldsa.alg !== 'ml-dsa-65' || now - p.signedAt >= maxAgeMs) {
    throw new Error('Checkpoint tail authority, state identity or freshness does not match');
  }
  if (p.physical.ordinal !== 0 || p.physical.catalogDigest !== null) {
    throw new Error('Checkpoint tail requires the unrotated generation; use full replay');
  }
  const history = readExecutionAdmissionV2CheckpointTail(source, p.state.head, exactHead, now, transition);
  if (history.admissionRoot !== p.state.admissionRoot || history.migrationDigest !== p.state.migrationDigest) {
    throw new Error('Checkpoint tail did not preserve the independently retained Admission roots');
  }
  const { root: state, pin: indexPin, inserted } = stageAdmissionCheckpointIndex(
    candidateIndex, previousIndex, source.db, p.state, history,
  );
  const document = documentSchema.parse(signDocument({
    ...p, state, signedAt: now, previousCheckpointDigest: pinFor(prior).digest,
  }, trust.keyId, key, DOMAIN, 'native'));
  const pin = pinFor(document);
  verifyRetained({ document, pin }, ctx);
  return { document, pin, indexPin, inserted, status: 'IndependentlyVerifiedTailCandidate' as const };
}
