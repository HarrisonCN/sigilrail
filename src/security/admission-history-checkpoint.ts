/** Offline-only first checkpoint. No caller-supplied state root, publication or live permission. */
import { z } from 'zod';
import { catalogAuthority, independentCatalogAuthority } from './admission-generation-approval.js';
import { bindDetachedHistory, detachedHistoryProfile } from './admission-history-catalog.js';
import { replayUnrotatedAdmissionHistoryV3 } from './admission-history-v3.js';
import { admissionCheckpointPin, verifyIndependentAdmissionCheckpoint } from './execution-admission-independent-checkpoint.js';
import { observeExactAdmissionPrefix } from './execution-admission-recovery-anchor.js';
import { readExecutionAdmissionInspectionInputs, readRetainedExecutionAdmissionFloor } from './execution-admission-service.js';
import { canonical, parseHybridPrivateKey, signDocument, verifyDocument } from './pq-documents.js';
import { protectedText, trustPath } from './trust-service-io.js';
import { trustId, trustTime, trustVersion } from './trust-store.js';
import { digestHex, hash } from './witness-v2.js';

const purpose = 'offline-admission-history-v3';
const domain = (format: 1 | 2) => 'sigilrail-offline-admission-history-v3-checkpoint:v' + format;
const suite = 'ed25519+ml-dsa-65';
const profileSchema = z.object({
  format: z.literal(1), database: trustPath, history: trustPath, historyPin: trustPath,
  readerProfile: trustPath, scopesFile: trustPath, migrationReceipt: trustPath, terminalReceipt: trustPath,
  anchorReader: trustPath, v2Checkpoint: trustPath, v2CheckpointPin: trustPath, v2Authority: trustPath,
  authority: trustPath, policyVersion: trustVersion, maxAgeMs: z.number().int().min(1).max(86_400_000),
}).strict();
const profiles = z.discriminatedUnion('format', [profileSchema,
  profileSchema.extend({ format: z.literal(2), detached: detachedHistoryProfile })]);
const custody = catalogAuthority.extend({ purpose: z.literal(purpose) });
const pinSchema = z.object({ format: z.union([z.literal(1), z.literal(2)]), sequence: trustVersion, digest: digestHex }).strict();
const signature = z.object({
  alg: z.literal(suite), ed25519: z.string().length(88), mldsa: z.string().length(4412),
}).strict();
const read = (file: string): unknown => JSON.parse(protectedText(file, 32768, true));
const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);

async function inspect(file: string) {
  const started = Date.now();
  const cfg = profiles.parse(read(file));
  const { roots, scopes, migrationDigest } = readExecutionAdmissionInspectionInputs(cfg.readerProfile, cfg.scopesFile);
  if (!migrationDigest) throw new Error('Missing V2 migration pin');
  const migrationFloor = readRetainedExecutionAdmissionFloor(cfg.migrationReceipt, roots);
  const terminal = readRetainedExecutionAdmissionFloor(cfg.terminalReceipt, roots, 2);
  const previous = { document: read(cfg.v2Checkpoint), pin: admissionCheckpointPin.parse(read(cfg.v2CheckpointPin)) };
  const predecessor = independentCatalogAuthority(catalogAuthority.parse(read(cfg.v2Authority)), roots.publicKey);
  const { purpose: _, ...selected } = custody.parse(read(cfg.authority));
  const authority = independentCatalogAuthority(selected, roots.publicKey);
  independentCatalogAuthority(authority, predecessor.publicKey);
  const detached = cfg.format === 2 ? bindDetachedHistory(cfg.detached, roots.publicKey, started, cfg.maxAgeMs) : undefined;
  detached?.separate(predecessor.publicKey);
  detached?.separate(authority.publicKey);
  const expected = { head: terminal, migrationDigest, catalogDigest: detached?.physical.catalogDigest ?? null,
    physical: detached?.physical, maxAgeMs: cfg.maxAgeMs };
  const checkPrefix = (now: number) => verifyIndependentAdmissionCheckpoint(previous, {
    authority: predecessor, admission: roots, now, trustPolicyVersion: cfg.policyVersion,
  }, expected);
  const { state } = checkPrefix(started);
  const store = { db: cfg.database, roots, scopes, migrationFloor, expectedMigrationDigest: migrationDigest };
  const replay = detached?.replay ?? replayUnrotatedAdmissionHistoryV3;
  const evidence = replay(cfg.history, { store, terminal }, read(cfg.historyPin));
  if (state.admissionRoot !== evidence.prefix.admissionRoot) throw new Error('Mismatched V2 checkpoint stream');

  // Do the expensive replay before obtaining a nonce-bound, exact observation.
  const anchor = await observeExactAdmissionPrefix(cfg.anchorReader, evidence.prefix, migrationFloor, evidence.genesis,
    detached?.register.identity);
  independentCatalogAuthority(predecessor, anchor.publicKey);
  independentCatalogAuthority(authority, anchor.publicKey);
  detached?.separate(anchor.publicKey);
  await detached?.register.refresh();
  const facts = {
    format: cfg.format, purpose, authorityId: authority.authorityId, keyEpoch: authority.keyVersion,
    ...(detached ? { detached: detached.commitment } : {}),
    authorityDigest: hash(authority), trustPolicyVersion: cfg.policyVersion, witnessId: roots.witnessId,
    previousCheckpoint: previous.pin, priorAuthorityDigest: hash(predecessor), migrationFloor,
    anchorId: anchor.anchorId, anchorRoot: anchor.rootDigest, evidence,
  };
  function current(signedAt: number) {
    const now = trustTime.parse(Date.now());
    if (now < started || signedAt > now || now - signedAt >= cfg.maxAgeMs) throw new Error('Stale V3 checkpoint');
    checkPrefix(now);
    if (signedAt < now) checkPrefix(signedAt);
    detached?.requireFresh(now, signedAt);
    anchor.requireFresh();
  }
  return { authority, facts, current };
}

type Inspected = Awaited<ReturnType<typeof inspect>>;
const pinFor = (document: unknown, facts: Inspected['facts']) =>
  pinSchema.parse({ format: facts.format, sequence: facts.evidence.endpoint.sequence,
    digest: hash({ domain: domain(facts.format) + ':document', document }) });

function check({ authority, facts, current }: Inspected, input: unknown, retained: unknown) {
  // Reconstruct every payload field except signing time; allow no extra signed or unsigned fields.
  const envelope = z.object({ keyId: trustId, payload: z.object({ signedAt: trustTime }), signature }).strict().parse(input);
  const signedAt = envelope.payload.signedAt;
  const document = { ...envelope, payload: { ...facts, signedAt, keyId: authority.keyId, signatureAlgorithm: suite } };
  const pin = pinFor(document, facts);
  if (!equal(input, document) || !equal(pin, pinSchema.parse(retained)) ||
      !verifyDocument(document, authority.publicKey, domain(facts.format), { keyId: authority.keyId, backend: 'native' }).ok) {
    throw new Error('Untrusted V3 history checkpoint');
  }
  current(signedAt);
  return pin;
}

export async function issueHistoryCheckpoint(profile: string, signingKey: string) {
  const observation = await inspect(profile);
  const { authority, facts, current } = observation;
  const key = parseHybridPrivateKey(JSON.parse(protectedText(signingKey, 16384, true)), 'native');
  if (!equal(key.publicKey, authority.publicKey)) throw new Error('Incorrect V3 custody signing key');
  const signedAt = Date.now();
  current(signedAt);
  const document = signDocument({ ...facts, signedAt }, authority.keyId, key.privateKey, domain(facts.format), 'native');
  const pin = pinFor(document, facts);
  check(observation, document, pin);
  return { status: 'SignedOfflineHistoryCandidate', document, pin };
}

export async function verifyHistoryCheckpoint(profile: string, checkpoint: string, checkpointPin: string) {
  const document = read(checkpoint), retained = pinSchema.parse(read(checkpointPin));
  const observation = await inspect(profile);
  const pin = check(observation, document, retained);
  return { status: 'VerifiedOfflineHistory', pin, endpoint: observation.facts.evidence.endpoint };
}
