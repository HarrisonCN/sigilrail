import { z } from 'zod';

const modelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const clientId = z.string().regex(/^key:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const unique = (values: string[]) => new Set(values).size === values.length;

export const modelProviderIds = ['openai', 'anthropic', 'gemini', 'xai', 'deepseek', 'moonshot', 'qwen', 'zai'] as const;
export type ModelProviderId = typeof modelProviderIds[number];
export const geminiModelId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const providerSettings = z.object({
  apiKeyEnv: z.string().regex(/^SIGILRAIL_PROVIDER_[A-Z][A-Z0-9_]{0,63}$/).optional(),
  credentialSource: z.literal('managed-memory').optional(),
  models: z.array(modelId).min(1).max(16).refine(unique),
  clientIds: z.array(clientId).min(1).max(8).refine(unique),
  maxOutputTokens: z.number().int().min(16).max(4096).optional(),
  timeoutMs: z.number().int().min(1000).max(60_000).optional(),
}).strict();
export type ProviderSettings = z.infer<typeof providerSettings>;

export const ModelHubSchema = z.object({
  openai: providerSettings.optional(),
  anthropic: providerSettings.optional(),
  gemini: providerSettings.extend({ models: z.array(z.string().regex(geminiModelId)).min(1).max(16).refine(unique) }).optional(),
  xai: providerSettings.optional(),
  deepseek: providerSettings.optional(),
  moonshot: providerSettings.optional(),
  qwen: providerSettings.optional(),
  zai: providerSettings.optional(),
  credentialManagement: z.object({
    mode: z.literal('memory'),
    managerClientIds: z.array(clientId).min(1).max(8).refine(unique),
  }).strict().optional(),
}).strict().superRefine((hub, ctx) => {
  const providers = modelProviderIds.flatMap(id => hub[id] ? [[id, hub[id]] as const] : []);
  if (!providers.length) ctx.addIssue({ code: 'custom', message: 'At least one provider is required' });
  const refs = providers.flatMap(([, c]) => c.apiKeyEnv ? [c.apiKeyEnv] : []);
  if (!unique(refs)) ctx.addIssue({ code: 'custom', message: 'Use a distinct credential reference for each provider' });
  const hasMemory = providers.some(([, c]) => c.credentialSource === 'managed-memory');
  if (hasMemory !== !!hub.credentialManagement) {
    ctx.addIssue({ code: 'custom', path: ['credentialManagement'], message: 'Memory management and explicitly managed slots are both required' });
  }
  for (const [id, c] of providers) {
    if (!!c.apiKeyEnv === !!c.credentialSource) ctx.addIssue({ code: 'custom', path: [id], message: 'Select exactly one credential source' });
    if (hub.credentialManagement?.managerClientIds.some(client => c.clientIds.includes(client))) {
      ctx.addIssue({ code: 'custom', path: [id, 'clientIds'], message: 'Credential managers cannot be model callers' });
    }
  }
});


export type ModelHubConfig = z.infer<typeof ModelHubSchema>;

export const ModelInferenceSchema = z.object({
  provider: z.enum(modelProviderIds),
  model: modelId,
  input: z.string().min(1).max(8192)
    .refine((value) => value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= 8192),
}).strict();

export type ModelInference = z.infer<typeof ModelInferenceSchema>;
