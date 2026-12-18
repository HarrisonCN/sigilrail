import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ModelHubModelIdSchema, modelProviderIds } from '../providers/model-hub-config.js';
import { canonical, parseHybridPrivateKey, signDocument, verifyDocument } from './pq-documents.js';
import type { HybridPrivateKey } from './pq.js';
import { protectedText } from './trust-service-io.js';
import { trustId, trustTime, trustVersion } from './trust-store.js';

const DOMAIN = 'sigilrail:model-hub:deployment-policy-review:v1';
const suite = 'ed25519+ml-dsa-65' as const;
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const maxSigningAgeMs = 5 * 60_000;

export const modelPolicyProposalGroup = z.object({
  provider: z.enum(modelProviderIds),
  revision: z.uuidv4(),
  viewId: z.uuidv4(),
  observedAt: trustTime,
  policyDigest: digest,
  models: z.array(ModelHubModelIdSchema).min(1).max(16).refine(ids=>new Set(ids).size===ids.length),
}).strict();
const proposal = z.object({
  format: z.literal(1),
  intent: z.literal('review-model-allowlist-additions'),
  deploymentId: z.uuidv4(),
  proposalId: z.uuidv4(),
  manager: z.string().regex(/^key:[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
  configurationGeneration: z.number().int().nonnegative(),
  exportedAt: trustTime,
  groups: z.array(modelPolicyProposalGroup).min(1).max(modelProviderIds.length),
}).strict().refine(p=>new Set(p.groups.map(g=>g.provider)).size===p.groups.length &&
  p.groups.reduce((n,g)=>n+g.models.length,0)<=16 && p.groups.every(g=>g.observedAt<=p.exportedAt));
type Proposal = z.infer<typeof proposal>;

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
    signatureAlgorithm:z.literal(suite), proposal, proposalDigest:digest, signedAt:trustTime,
  }).strict(),
  signature:z.object({alg:z.literal(suite),ed25519:z.string().length(88),mldsa:z.string().length(4412)}).strict(),
}).strict();

function commitment(domain:string, data:unknown):string {
  return createHash('sha256').update(canonical({domain,data})).digest('hex');
}
function proposalDigest(value:Proposal):string {
  return commitment('sigilrail:model-hub:model-policy-proposal:v1',value);
}
export function modelPolicyBaseDigest(provider:z.infer<typeof modelPolicyProposalGroup>['provider'],
  connection:{models:readonly string[];clientIds:readonly string[];credentialSource?:string}):string {
  return commitment('sigilrail:model-hub:model-policy-base:v1',{
    provider, models:connection.models, clientIds:connection.clientIds, credentialSource:connection.credentialSource,
  });
}
export function exportModelPolicyProposal(input:Pick<Proposal,'deploymentId'|'manager'|'configurationGeneration'|'groups'>,
  now = Date.now()) {
  const value = proposal.parse({format:1,intent:'review-model-allowlist-additions',proposalId:randomUUID(),exportedAt:now,...input});
  return {proposal:value,proposalDigest:proposalDigest(value)};
}

function exactContext(input:unknown, expectedDigest:string, authorityInput:unknown) {
  const value=proposal.parse(input), signer=authority.parse(authorityInput);
  const exact=proposalDigest(value);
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
      p.proposalDigest!==exact || proposalDigest(p.proposal)!==exact ||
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
