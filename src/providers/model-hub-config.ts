import { z } from 'zod';

const modelId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const clientId = z.string().regex(/^key:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const unique = (values: string[]) => new Set(values).size === values.length;

export const modelProviderIds = ['openai', 'anthropic', 'gemini'] as const;
export type ModelProviderId = typeof modelProviderIds[number];
export const geminiModelId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const providerSettings = z.object({
  apiKeyEnv: z.string().regex(/^SIGILRAIL_PROVIDER_[A-Z][A-Z0-9_]{0,63}$/),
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
}).strict().refine(c => modelProviderIds.some(id => c[id] !== undefined), 'At least one provider is required')
  .refine(c => unique(modelProviderIds.flatMap(id => c[id] ? [c[id].apiKeyEnv] : [])), 'Use a distinct credential reference for each provider');

export type ModelHubConfig = z.infer<typeof ModelHubSchema>;

export const ModelInferenceSchema = z.object({
  provider: z.enum(modelProviderIds),
  model: modelId,
  input: z.string().min(1).max(8192)
    .refine((value) => value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= 8192),
}).strict();

export type ModelInference = z.infer<typeof ModelInferenceSchema>;
