import { z } from 'zod';
import { modelPolicyProposal, modelPolicyProposalDigest } from './model-policy-proposal-format.js';
import { parseHybridPrivateKey, signDocument, verifyDocument } from './pq-documents.js';
import type { HybridPrivateKey } from './pq.js';
import { protectedText } from './trust-service-io.js';
import { trustId, trustTime, trustVersion } from './trust-store.js';

const DOMAIN = 'sigilrail:model-hub:deployment-policy-review:v1';
const suite = 'ed25519+ml-dsa-65' as const;
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const maxSigningAgeMs = 5 * 60_000;

const authority = z.object({
  deploymentId: z.uuidv4(),
  authorityId: trustId,
  keyId: trustId,
  keyVersion: trustVersion,
  publicKey: z.object({ed25519:z.string().max(256),mldsa:z.object({
    kty:z.literal('ML-DSA'),alg:z.literal('ml-dsa-65'),pub:z.string().max(2800),
  }).strict()}).strict(),
}).strict();
const approval = z.object({
  keyId: trustId,
  payload: z.object({
    format:z.literal(1), authorityId:trustId, keyId:trustId, keyVersion:trustVersion,
    signatureAlgorithm:z.literal(suite), proposal:modelPolicyProposal, proposalDigest:digest, signedAt:trustTime,
  }).strict(),
  signature:z.object({alg:z.literal(suite),ed25519:z.string().length(88),mldsa:z.string().length(4412)}).strict(),
}).strict();

function exactContext(input:unknown, expectedDigest:string, authorityInput:unknown) {
  const value=modelPolicyProposal.parse(input), signer=authority.parse(authorityInput);
  const exact=modelPolicyProposalDigest(value);
  if (value.deploymentId!==signer.deploymentId || exact!==digest.parse(expectedDigest)) {
    throw new Error('Model proposal does not match the independently selected digest and deployment');
  }
  return {value,signer,exact};
}

/** Verifies detached review evidence only. No authorization API consumes it. */
export function verifyModelPolicyApproval(input:unknown, expectedDigest:string, authorityInput:unknown, document:unknown, now=Date.now()) {
  const {value,signer,exact}=exactContext(input,expectedDigest,authorityInput);
  const signed=approval.parse(document), p=signed.payload;
  if (p.authorityId!==signer.authorityId || p.keyVersion!==signer.keyVersion ||
      p.proposalDigest!==exact || modelPolicyProposalDigest(p.proposal)!==exact ||
      p.signedAt<value.exportedAt || p.signedAt-value.exportedAt>maxSigningAgeMs || p.signedAt>trustTime.parse(now) ||
      !verifyDocument(signed,signer.publicKey,DOMAIN,{keyId:signer.keyId,backend:'native'}).ok) {
    throw new Error('Model policy proposal signature or binding is invalid');
  }
  return {status:'signature-verified-only' as const,authorizationChanged:false as const,proposalDigest:exact};
}

export function signModelPolicyProposal(input:unknown, expectedDigest:string, authorityInput:unknown, privateKey:HybridPrivateKey, now=Date.now()) {
  const {value,signer,exact}=exactContext(input,expectedDigest,authorityInput);
  const signedAt=trustTime.parse(now);
  if (signedAt<value.exportedAt || signedAt-value.exportedAt>maxSigningAgeMs || privateKey.mldsa.alg!=='ml-dsa-65') {
    throw new Error('Model proposal export age or signing suite is invalid');
  }
  const document=signDocument({
    format:1,authorityId:signer.authorityId,keyVersion:signer.keyVersion,proposal:value,proposalDigest:exact,signedAt,
  },signer.keyId,privateKey,DOMAIN,'native');
  verifyModelPolicyApproval(value,exact,signer,document,signedAt);
  return document;
}

export function readModelPolicyReviewFile(path:string):unknown {
  return JSON.parse(protectedText(path,32768,false));
}
export function readModelPolicySigningKey(path:string):HybridPrivateKey {
  return parseHybridPrivateKey(JSON.parse(protectedText(path,16384,true)),'native').privateKey;
}
