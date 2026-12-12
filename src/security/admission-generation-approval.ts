import { z } from 'zod';
import { executionAdmissionFloorV2 } from './execution-admission.js';
import { canonical, parseHybridPrivateKey, signDocument, verifyDocument } from './pq-documents.js';
import { ed25519PublicKey, parseMlDsaKey, type HybridPrivateKey, type HybridPublicKey } from './pq.js';
import { protectedText } from './trust-service-io.js';
import { trustId, trustTime, trustVersion } from './trust-store.js';
import { digestHex, hash } from './witness-v2.js';

const DOMAIN = 'sigilrail-admission-generation-approval:v1';
const suite = 'ed25519+ml-dsa-65' as const;
const archives = z.array(z.object({ contentDigest: digestHex, manifestDigest: digestHex }).strict()).min(1).max(4);
const catalog = z.object({
  format: z.literal(1), stream: z.uuidv4(), admissionRoot: digestHex, migrationDigest: digestHex,
  generation: trustVersion, predecessorRotation: digestHex.nullable(), predecessorArchiveDigests: z.array(digestHex).max(4),
  rotation: digestHex, destination: digestHex, cutoverEndpoint: executionAdmissionFloorV2, archives,
}).strict();
const publicKey = z.object({ ed25519: z.string().max(256), mldsa: z.object({
  kty: z.literal('ML-DSA'), alg: z.literal('ml-dsa-65'), pub: z.string().max(2800),
}).strict() }).strict();
export const catalogAuthority = z.object({ authorityId: trustId, keyId: trustId, keyVersion: trustVersion, publicKey }).strict();
type CatalogAuthority = z.infer<typeof catalogAuthority>;
const payload = z.object({ format: z.literal(1), authorityId: trustId, keyId: trustId, keyVersion: trustVersion,
  signatureAlgorithm: z.literal(suite), catalog, catalogDigest: digestHex, previousApprovalDigest: digestHex.nullable(),
  approvedAt: trustTime }).strict();
const approval = z.object({ keyId: trustId, payload, signature: z.object({
  alg: z.literal(suite), ed25519: z.string().length(88), mldsa: z.string().length(4412),
}).strict() }).strict();
export const generationApprovalPin = z.object({ sequence: trustVersion, digest: digestHex }).strict();
export type GenerationApprovalPin = z.infer<typeof generationApprovalPin>;
type Approval = z.infer<typeof approval>;
type Catalog = z.infer<typeof catalog>;

export function generationCatalogDigest(value: Catalog) {
  return hash({ domain: 'sigilrail-admission-generation-catalog:v1', catalog: value });
}

export function independentCatalogAuthority(input: CatalogAuthority, admissionKey: HybridPublicKey) {
  const trust = catalogAuthority.parse(input);
  const witness = ed25519PublicKey(trust.publicKey.ed25519);
  const ml = parseMlDsaKey(trust.publicKey.mldsa, false, 'native');
  if (witness.equals(ed25519PublicKey(admissionKey.ed25519)) ||
      (ml.alg === admissionKey.mldsa.alg && ml.pub === admissionKey.mldsa.pub)) {
    throw new Error('Catalog authority must have independent signing keys');
  }
  return trust;
}

function readApproval(input: unknown, authority: CatalogAuthority, now: number): Approval {
  const d = approval.parse(input), p = d.payload;
  if (p.authorityId !== authority.authorityId || p.keyVersion !== authority.keyVersion ||
      p.catalogDigest !== generationCatalogDigest(p.catalog) || p.approvedAt > now ||
      !verifyDocument(d, authority.publicKey, DOMAIN, { keyId: authority.keyId, backend: 'native' }).ok) {
    throw new Error('Invalid generation approval signature or binding');
  }
  return d;
}

function approvalPin(d: Approval): GenerationApprovalPin {
  return { sequence: d.payload.catalog.generation, digest: hash(d) };
}

function requirePin(d: Approval, input: unknown) {
  const pin = generationApprovalPin.parse(input);
  if (canonical(approvalPin(d)) !== canonical(pin)) throw new Error('Generation approval does not match the retained floor');
  return pin;
}

function checkSuccessor(value: Catalog, previous?: Approval) {
  if (!previous) {
    if (value.generation !== 1 || value.predecessorRotation !== null || value.predecessorArchiveDigests.length !== 0) {
      throw new Error('An independently retained predecessor is required');
    }
    return;
  }
  const old = previous.payload.catalog;
  const prefix = value.archives.slice(0, old.archives.length);
  if (value.generation !== old.generation + 1 || value.predecessorRotation !== old.rotation ||
      value.rotation === old.rotation || value.destination === old.destination || value.stream !== old.stream ||
      value.admissionRoot !== old.admissionRoot || value.migrationDigest !== old.migrationDigest ||
      value.cutoverEndpoint.sequence <= old.cutoverEndpoint.sequence || value.archives.length <= old.archives.length ||
      canonical(prefix) !== canonical(old.archives) ||
      canonical(value.predecessorArchiveDigests) !== canonical(old.archives.map(a => a.contentDigest))) {
    throw new Error('Generation approval would fork the retained catalog');
  }
}

/** An operator selects exact source evidence and the previous approval out of band. */
export function approveGenerationCatalog(candidate: unknown, expected: string, authority: CatalogAuthority,
  admissionKey: HybridPublicKey, key: HybridPrivateKey,
  predecessor?: { document: unknown; authority: CatalogAuthority; pin: GenerationApprovalPin }, now = Date.now()) {
  const value = catalog.parse(candidate);
  const trust = independentCatalogAuthority(authority, admissionKey);
  const catalogDigest = generationCatalogDigest(value);
  if (catalogDigest !== digestHex.parse(expected) || key.mldsa.alg !== 'ml-dsa-65') throw new Error('Unexpected catalog or signer');
  const approvedAt = trustTime.parse(now);
  let prior: Approval | undefined;
  if (predecessor) {
    const priorAuthority = independentCatalogAuthority(predecessor.authority, admissionKey);
    prior = readApproval(predecessor.document, priorAuthority, approvedAt);
    requirePin(prior, predecessor.pin);
    if (trust.authorityId !== priorAuthority.authorityId || trust.keyVersion < priorAuthority.keyVersion ||
        (trust.keyVersion === priorAuthority.keyVersion && canonical(trust) !== canonical(priorAuthority))) {
      throw new Error('Unapproved catalog authority key transition');
    }
  }
  checkSuccessor(value, prior);
  const document = readApproval(signDocument({
    format: 1, authorityId: trust.authorityId, keyVersion: trust.keyVersion, catalog: value, catalogDigest,
    previousApprovalDigest: prior ? approvalPin(prior).digest : null, approvedAt,
  }, trust.keyId, key, DOMAIN, 'native'), trust, approvedAt);
  return { document, pin: approvalPin(document) };
}

/** A matching pin identifies the externally selected generation. Only an external custodian can establish currentness. */
export function verifyGenerationApproval(candidate: unknown, document: unknown, authority: CatalogAuthority,
  admissionKey: HybridPublicKey, retained: GenerationApprovalPin, now = Date.now()) {
  const observed = catalog.parse(candidate);
  const approved = pinnedCatalogPublication(document, authority, admissionKey, retained, now);
  if (canonical(observed) !== canonical(approved.payload.catalog)) throw new Error('Approval does not match the verified generation catalog');
  const pin = approvalPin(approved);
  return { status: 'SignatureVerified' as const, matchedExternalPin: true, pin, catalogDigest: approved.payload.catalogDigest };
}

/** Authenticate the selected publication without treating it as permission for a new claim. */
export function pinnedCatalogPublication(document: unknown, authority: CatalogAuthority,
  admissionKey: HybridPublicKey, retained: GenerationApprovalPin, now = Date.now()) {
  const d = readApproval(document, independentCatalogAuthority(authority, admissionKey), trustTime.parse(now));
  requirePin(d, retained);
  return d;
}

/** Extract signed time only after the exact document passes generation approval verification. */
export function verifiedGenerationApprovalTime(document: unknown) {
  return approval.parse(document).payload.approvedAt;
}

export interface GenerationApprovalPolicy {
  authority: CatalogAuthority;
  document: unknown;
  retained: GenerationApprovalPin;
}
export function readCatalogPrivateKey(file: string) {
  return parseHybridPrivateKey(JSON.parse(protectedText(file, 16384, true)), 'native').privateKey;
}

/** Recheck both the signed predecessor link and the physical catalog transition. */
export function catalogRegisterSuccessor(input: unknown, authority: CatalogAuthority,
  admissionKey: HybridPublicKey, previous?: Approval) {
  const d = readApproval(input, independentCatalogAuthority(authority, admissionKey), Date.now());
  if (d.payload.keyId !== authority.keyId ||
      d.payload.previousApprovalDigest !== (previous ? approvalPin(previous).digest : null) ||
      (previous && d.payload.approvedAt < previous.payload.approvedAt)) {
    throw new Error('Catalog predecessor or signing key differs');
  }
  checkSuccessor(d.payload.catalog, previous);
  return d;
}
