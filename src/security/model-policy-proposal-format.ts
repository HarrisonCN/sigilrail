import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ModelHubModelIdSchema, modelProviderIds } from '../providers/model-hub-config.js';

const digest=z.string().regex(/^[0-9a-f]{64}$/);
const trustTime=z.number().int().nonnegative().max(8_640_000_000_000_000);

export const modelPolicyProposalGroup = z.object({
  provider: z.enum(modelProviderIds),
  revision: z.uuidv4(),
  viewId: z.uuidv4(),
  observedAt: trustTime,
  policyDigest: digest,
  models: z.array(ModelHubModelIdSchema).min(1).max(16).refine(ids=>new Set(ids).size===ids.length),
}).strict();
export const modelPolicyProposal = z.object({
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
export type ModelPolicyProposal = z.infer<typeof modelPolicyProposal>;

// Explicit, versioned tuple order makes proposal digests independent of
// property insertion order and keeps offline signing out of Gateway startup.
function commitment(fields: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
export function modelPolicyProposalDigest(value: ModelPolicyProposal): string {
  return commitment(['sigilrail:model-hub:model-policy-proposal:v1',value.format,value.intent,value.deploymentId,
    value.proposalId,value.manager,value.configurationGeneration,value.exportedAt,
    value.groups.map(g=>[g.provider,g.revision,g.viewId,g.observedAt,g.policyDigest,g.models])]);
}
export function modelPolicyBaseDigest(provider:z.infer<typeof modelPolicyProposalGroup>['provider'],
  connection:{models:readonly string[];clientIds:readonly string[];credentialSource?:string}):string {
  return commitment(['sigilrail:model-hub:model-policy-base:v1',provider,connection.models,connection.clientIds,
    connection.credentialSource ?? null]);
}
export function exportModelPolicyProposal(input:Pick<ModelPolicyProposal,'deploymentId'|'manager'|'configurationGeneration'|'groups'>,
  now = Date.now()) {
  const value = modelPolicyProposal.parse({format:1,intent:'review-model-allowlist-additions',proposalId:randomUUID(),exportedAt:now,...input});
  return {proposal:value,proposalDigest:modelPolicyProposalDigest(value)};
}
