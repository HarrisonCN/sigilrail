import { catalogRegister } from './catalog-register.js';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { catalogAuthority, generationApprovalPin, independentCatalogAuthority, pinnedCatalogPublication } from './admission-generation-approval.js';
import { canonical, signDocument, verifyDocument } from './pq-documents.js';
import type { HybridPrivateKey } from './pq.js';
import { freshnessNonce, freshnessLifetimeMs } from './trust-freshness.js';
import { bindTrustRequest, localEndpoint, protectedText, trustPath, trustRequest, type LocalEndpoint } from './trust-service-io.js';
import { trustTime } from './trust-store.js';
import { hash, witnessRoots, type WitnessRoots } from './witness-v2.js';

const DOMAIN = 'sigilrail-pinned-catalog-observation:v1';
const REGISTER_DOMAIN = 'sigilrail-current-catalog-register:v1';
export const catalogSelection = z.object({ authority: catalogAuthority, admissionKey: catalogAuthority.shape.publicKey,
  retained: generationApprovalPin }).strict();
export const catalogObservationConfig = z.union([catalogSelection.extend({ approvalFile: trustPath }).strict(),
  catalogSelection.extend({ registerConfig: trustPath }).strict()]);
type Selection = z.infer<typeof catalogSelection>;

function publication(document: unknown, policy: Selection, roots: WitnessRoots, now: number) {
  independentCatalogAuthority(policy.authority, roots.publicKey);
  independentCatalogAuthority({ authorityId: roots.witnessId, keyId: roots.keyId, keyVersion: roots.keyVersion,
    publicKey: roots.publicKey }, policy.admissionKey);
  return pinnedCatalogPublication(document, policy.authority, policy.admissionKey, policy.retained, now);
}

function observed(roots: WitnessRoots, policy: Selection, nonce: string, now: number) {
  return { format: 1, witnessRootsDigest: hash(roots), selectionDigest: hash(catalogSelection.parse(policy)),
    nonce: freshnessNonce.parse(nonce), observedAt: trustTime.parse(now), expiresAt: trustTime.parse(now + freshnessLifetimeMs),
    keyId: roots.keyId, signatureAlgorithm: 'ed25519+ml-dsa-65' };
}

export function observePinnedCatalog(config: z.infer<typeof catalogObservationConfig>, nonce: string,
  roots: WitnessRoots, key: HybridPrivateKey, currentHead = false) {
  if (currentHead && !('registerConfig' in config)) throw new Error('Durable register required');
  const policy = { authority: config.authority, retained: config.retained, admissionKey: config.admissionKey };
  const now = Date.now();
  const input = 'registerConfig' in config ? catalogRegister(config.registerConfig, { kind: 'read' }).document :
    JSON.parse(protectedText(config.approvalFile, 32768, true));
  const document = publication(input, policy, roots, now);
  const proof = signDocument(observed(roots, policy, nonce, now), roots.keyId, key, currentHead ? REGISTER_DOMAIN : DOMAIN, 'native');
  return { document, proof };
}

function checkedObservation(input: unknown, policy: Selection, nonce: string, roots: WitnessRoots, now: number, currentHead: boolean) {
  const reply = z.object({ document: z.unknown(), proof: z.object({ payload: z.looseObject({ observedAt: trustTime }) }).passthrough() }).strict().parse(input);
  const at = reply.proof.payload.observedAt;
  const expected = observed(roots, policy, nonce, at);
  if (at > trustTime.parse(now) || expected.expiresAt <= now || canonical(reply.proof.payload) !== canonical(expected) ||
      !verifyDocument(reply.proof, roots.publicKey, currentHead ? REGISTER_DOMAIN : DOMAIN, { keyId: roots.keyId, backend: 'native' }).ok) {
    throw new Error('Untrusted catalog observation');
  }
  return { document: publication(reply.document, policy, roots, at), at };
}

export function verifyCatalogObservation(input: unknown, policy: Selection, nonce: string, roots: WitnessRoots, now = Date.now()) {
  return checkedObservation(input, policy, nonce, roots, now, false).document;
}

/** One challenge per TLS exchange. Consumers must select the exact pin independently. */
export async function fetchPinnedCatalog(endpoint: LocalEndpoint, policy: Selection, roots: WitnessRoots) {
  const nonce = randomBytes(32).toString('base64url');
  const reply = await trustRequest(endpoint, '/v2/catalog/observe', 49152, { nonce });
  return verifyCatalogObservation(reply, policy, nonce, roots);
}

/** Admission caches one exact local writer selection. Only a fresh register-domain
 * response can start a new eligibility interval. No state survives process exit. */
export function bindCatalogWriterFence(file: string, selection: unknown, servicePort: number) {
  const { fresh, refresh, monitor, close } = bindRegisterReader(file, selection, servicePort);
  return { fresh, refresh, monitor, close };
}

/** A single register-domain observation for an offline custodian. Same challenge,
 * transport and one-second interval as the writer; no monitor or activation. */
export function bindCatalogCustodyReader(file: string, selection: unknown) {
  const { roots, wire, fresh, refresh } = bindRegisterReader(file, selection);
  const { port, certificateFingerprint, credentialDigest } = wire;
  return { roots, identity: { port, certificateFingerprint, credentialDigest }, fresh, refresh };
}

function bindRegisterReader(file: string, selection: unknown, servicePort?: number) {
  const policy = catalogSelection.parse(selection);
  const { endpoint, roots } = z.object({ endpoint: localEndpoint, roots: witnessRoots }).strict()
    .parse(JSON.parse(protectedText(file, 16384, true)));
  if (endpoint.port === servicePort) throw new Error('Independent witness endpoint required');
  const wire = bindTrustRequest(endpoint);
  let deadline = 0, observed = 0, wallDeadline = 0;
  const lifetime = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  function fresh() {
    const wall = Date.now();
    if (wall < observed || wall >= wallDeadline || performance.now() >= deadline) deadline = 0;
    return deadline !== 0;
  }
  async function observe() {
    const start = performance.now(), wall = Date.now();
    const nonce = randomBytes(32).toString('base64url');
    const reply = await wire.call('/v2/catalog/current', 49152, { nonce }, 200, lifetime.signal);
    const { at } = checkedObservation(reply, policy, nonce, roots, Date.now(), true);
    deadline = start + 1000;
    observed = Math.max(wall, at);
    wallDeadline = Math.min(wall, at) + 1000;
    if (!fresh()) throw new Error('Register observation expired');
  }
  function monitor() {
    if (lifetime.signal.aborted) return;
    timer = setTimeout(async () => {
      try { await observe(); } catch { deadline = 0; }
      monitor();
    }, 500);
    timer.unref();
  }
  return { roots, wire, fresh, refresh: observe, monitor, close() { lifetime.abort(); clearTimeout(timer); deadline = 0; } };
}
