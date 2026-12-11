import { catalogRegister } from './catalog-register.js';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { catalogAuthority, generationApprovalPin, independentCatalogAuthority, pinnedCatalogPublication } from './admission-generation-approval.js';
import { canonical, signDocument, verifyDocument } from './pq-documents.js';
import type { HybridPrivateKey } from './pq.js';
import { freshnessNonce, freshnessLifetimeMs } from './trust-freshness.js';
import { protectedText, trustPath, trustRequest, type LocalEndpoint } from './trust-service-io.js';
import { trustTime } from './trust-store.js';
import { hash, type WitnessRoots } from './witness-v2.js';

const DOMAIN = 'sigilrail-pinned-catalog-observation:v1';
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
  roots: WitnessRoots, key: HybridPrivateKey) {
  const policy = { authority: config.authority, retained: config.retained, admissionKey: config.admissionKey };
  const now = Date.now();
  const input = 'registerConfig' in config ? catalogRegister(config.registerConfig, { kind: 'read' }).document :
    JSON.parse(protectedText(config.approvalFile, 32768, true));
  const document = publication(input, policy, roots, now);
  const proof = signDocument(observed(roots, policy, nonce, now), roots.keyId, key, DOMAIN, 'native');
  return { document, proof };
}

export function verifyCatalogObservation(input: unknown, policy: Selection, nonce: string, roots: WitnessRoots, now = Date.now()) {
  const reply = z.object({ document: z.unknown(), proof: z.object({ payload: z.looseObject({ observedAt: trustTime }) }).passthrough() }).strict().parse(input);
  const at = reply.proof.payload.observedAt;
  const expected = observed(roots, policy, nonce, at);
  if (at > trustTime.parse(now) || expected.expiresAt <= now || canonical(reply.proof.payload) !== canonical(expected) ||
      !verifyDocument(reply.proof, roots.publicKey, DOMAIN, { keyId: roots.keyId, backend: 'native' }).ok) {
    throw new Error('Untrusted catalog observation');
  }
  return publication(reply.document, policy, roots, at);
}

/** One challenge per TLS exchange. Consumers must select the exact pin independently. */
export async function fetchPinnedCatalog(endpoint: LocalEndpoint, policy: Selection, roots: WitnessRoots) {
  const nonce = randomBytes(32).toString('base64url');
  const reply = await trustRequest(endpoint, '/v2/catalog/observe', 49152, { nonce });
  return verifyCatalogObservation(reply, policy, nonce, roots);
}
