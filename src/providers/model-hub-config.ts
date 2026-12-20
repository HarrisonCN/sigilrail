import { z } from 'zod';
import { OpenAiTextAttemptQuoteV1, QUOTED_OPENAI_TEXT_MODEL } from '../costs/model-attempt-quote.js';

export const ModelHubModelIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const clientId = z.string().regex(/^key:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const unique = (values: string[]) => new Set(values).size === values.length;

export const modelProviderIds = ['openai', 'anthropic', 'gemini', 'xai', 'deepseek', 'moonshot', 'qwen', 'zai'] as const;
export type ModelProviderId = typeof modelProviderIds[number];
export const discoveryProviderIds = ['openai', 'anthropic', 'gemini', 'xai', 'deepseek', 'moonshot'] as const;
export type DiscoveryProviderId = typeof discoveryProviderIds[number];
export function hasModelDiscovery(provider: string): provider is DiscoveryProviderId {
  return discoveryProviderIds.some(id=>id===provider);
}
export const geminiModelId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const managerClientIds = z.array(clientId).min(1).max(8).refine(unique);
const providerSettings = z.object({
  apiKeyEnv: z.string().regex(/^SIGILRAIL_PROVIDER_[A-Z][A-Z0-9_]{0,63}$/).optional(),
  credentialSource: z.enum(['managed-memory', 'managed-encrypted']).optional(),
  models: z.array(ModelHubModelIdSchema).min(1).max(16).refine(unique),
  clientIds: z.array(clientId).min(1).max(8).refine(unique),
  maxOutputTokens: z.number().int().min(16).max(4096).optional(),
  timeoutMs: z.number().int().min(1000).max(60_000).optional(),
  discoveryCacheSeconds: z.number().int().min(5).max(300).optional(),
}).strict();
// Unlike an ordinary provider, a directory-only slot has neither an allowlist
// nor any caller. Both shapes are explicit in the public JSON Schema.
const discoveryProviderSettings = providerSettings.extend({
  discoveryOnly: z.literal(true),
  apiKeyEnv: z.never().optional(),
  credentialSource: z.literal('managed-encrypted'),
  models: z.array(ModelHubModelIdSchema).length(0),
  clientIds: z.array(clientId).length(0),
  maxOutputTokens: z.never().optional(),
});
const discoveryCapableSettings = providerSettings.or(discoveryProviderSettings);
const geminiSettings = providerSettings.extend({ models: z.array(z.string().regex(geminiModelId)).min(1).max(16).refine(unique) })
  .or(discoveryProviderSettings);
export type ProviderSettings = z.infer<typeof discoveryCapableSettings>;

const isCallable = (slot:ProviderSettings|undefined):boolean => !!slot?.models.length;

export const ModelHubSchema = z.object({
  authorizationProposalDeploymentId: z.uuidv4().optional(),
  /** Optional, read-only SDK-compatible model catalog; not a new inference or credential surface. */
  openaiCompatibleCatalog: z.literal(true).optional(),
  /** Separate opt-in for bounded, synchronous text POSTs on the SDK surface. */
  openaiCompatibleInference: z.literal(true).optional(),
  /** Opt-in to one streaming protocol, never implied by the non-streaming SDK switch. */
  openaiResponsesStreaming: z.literal(true).optional(),
  /** Independent, single-turn Grok text preview on SDK-compatible Responses. */
  xaiResponsesStreaming: z.literal(true).optional(),
  /** Independent, single-turn Anthropic text preview on SDK-compatible Chat. */
  anthropicChatStreaming: z.literal(true).optional(),
  /** Independent, single-turn Gemini text preview on SDK-compatible Chat. */
  geminiChatStreaming: z.literal(true).optional(),
  /** Independent, single-turn DeepSeek text preview on SDK-compatible Chat. */
  deepseekChatStreaming: z.literal(true).optional(),
  /** Independent, single-turn Kimi text preview on SDK-compatible Chat. */
  moonshotChatStreaming: z.literal(true).optional(),
  /** Independent, single-turn Qwen text preview on SDK-compatible Chat. */
  qwenChatStreaming: z.literal(true).optional(),
  /** Independent, single-turn Z.ai text preview on SDK-compatible Chat. */
  zaiChatStreaming: z.literal(true).optional(),
  /** Operator-supplied single-attempt USD quote gate; not the durable budget ledger. */
  openaiTextAttemptQuote: OpenAiTextAttemptQuoteV1.optional(),
  universalKeys: z.object({
    file: z.string().max(512).regex(/^\/(?!\/)[^\u0000]+$/),
    storeId: z.uuid(),
    integrityKeyEnv: z.string().regex(/^SIGILRAIL_UNIVERSAL_KEYS_[A-Z][A-Z0-9_]{0,63}$/),
    authorizationEpochEnv: z.string().regex(/^SIGILRAIL_MODEL_KEY_EPOCH_[A-Z][A-Z0-9_]{0,63}$/).optional(),
    /** Conservatively age out a previous owner's in-memory RPM window. */
    restartRpmSafetyHold: z.literal(true).optional(),
    issuerClientIds: z.array(clientId).min(1).max(8).refine(unique),
  }).strict().optional(),
  openai: discoveryCapableSettings.optional(),
  anthropic: discoveryCapableSettings.optional(),
  gemini: geminiSettings.optional(),
  xai: discoveryCapableSettings.optional(),
  deepseek: discoveryCapableSettings.optional(),
  moonshot: discoveryCapableSettings.optional(),
  qwen: providerSettings.optional(),
  zai: providerSettings.optional(),
  credentialManagement: z.discriminatedUnion('mode', [
    z.object({mode: z.literal('memory'), managerClientIds}).strict(),
    z.object({
      mode: z.literal('encrypted-local'),
      managerClientIds,
      file: z.string().max(512).regex(/^\/(?!\/)[^\u0000]+$/),
      storeId: z.uuid(),
      masterKeyEnv: z.string().regex(/^SIGILRAIL_MODEL_VAULT_[A-Z][A-Z0-9_]{0,63}$/),
      keyId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
      keyVersion: z.number().int().min(1).max(1_000_000),
      checkpointPinEnv: z.string().regex(/^SIGILRAIL_VAULT_PIN_[A-Z][A-Z0-9_]{0,63}$/).optional(),
    }).strict(),
  ]).optional(),
}).strict().superRefine((hub, ctx) => {
  if (hub.openaiCompatibleInference && !hub.openaiCompatibleCatalog) {
    ctx.addIssue({code:'custom', path:['openaiCompatibleInference'], message:'Requires the SDK-compatible catalog'});
  }
  if (hub.openaiResponsesStreaming && (!isCallable(hub.openai) || !hub.openaiCompatibleInference)) {
    ctx.addIssue({code:'custom', path:['openaiResponsesStreaming'], message:'Requires OpenAI and SDK-compatible inference'});
  }
  if(hub.xaiResponsesStreaming&&(!isCallable(hub.xai)||!hub.openaiCompatibleInference)){
    ctx.addIssue({code:'custom',path:['xaiResponsesStreaming'],message:'Requires Grok and SDK-compatible inference'});
  }
  if (hub.anthropicChatStreaming && (!isCallable(hub.anthropic) || !hub.openaiCompatibleInference)) {
    ctx.addIssue({code:'custom',path:['anthropicChatStreaming'],message:'Requires Anthropic and SDK-compatible inference'});
  }
  if(hub.geminiChatStreaming&&(!isCallable(hub.gemini)||!hub.openaiCompatibleInference)){
    ctx.addIssue({code:'custom',path:['geminiChatStreaming'],message:'Requires Gemini and SDK-compatible inference'});
  }
  if(hub.deepseekChatStreaming&&(!isCallable(hub.deepseek)||!hub.openaiCompatibleInference)){
    ctx.addIssue({code:'custom',path:['deepseekChatStreaming'],message:'Requires DeepSeek and SDK-compatible inference'});
  }
  if(hub.moonshotChatStreaming&&(!isCallable(hub.moonshot)||!hub.openaiCompatibleInference)){
    ctx.addIssue({code:'custom',path:['moonshotChatStreaming'],message:'Requires Kimi and SDK-compatible inference'});
  }
  if(hub.qwenChatStreaming&&(!hub.qwen||!hub.openaiCompatibleInference)){
    ctx.addIssue({code:'custom',path:['qwenChatStreaming'],message:'Requires Qwen and SDK-compatible inference'});
  }
  if(hub.zaiChatStreaming&&(!hub.zai||!hub.openaiCompatibleInference)){
    ctx.addIssue({code:'custom',path:['zaiChatStreaming'],message:'Requires Z.ai and SDK-compatible inference'});
  }
  if (hub.universalKeys && !hub.openaiCompatibleInference) {
    ctx.addIssue({code:'custom', path:['universalKeys'], message:'Requires SDK-compatible inference'});
  }
  const providers = modelProviderIds.flatMap(id => hub[id] ? [[id, hub[id]] as const] : []);
  if (!providers.length) ctx.addIssue({ code: 'custom', message: 'At least one provider is required' });
  if (hub.openaiTextAttemptQuote &&
      (!hub.openaiCompatibleInference || !hub.universalKeys || hub.openaiResponsesStreaming || hub.xaiResponsesStreaming || hub.anthropicChatStreaming || hub.geminiChatStreaming || hub.deepseekChatStreaming || hub.moonshotChatStreaming || hub.qwenChatStreaming || hub.zaiChatStreaming ||
       providers.length !== 1 || hub.openai?.models.length !== 1 || hub.openai.models[0] !== QUOTED_OPENAI_TEXT_MODEL)) {
    ctx.addIssue({code:'custom', path:['openaiTextAttemptQuote'],
      message:'Requires the quoted OpenAI snapshot alone, non-streaming SDK inference and SI Key issuance'});
  }
  const reservation = hub.openaiTextAttemptQuote?.lifetimeReservation;
  if (reservation && (!hub.openai?.apiKeyEnv || !hub.universalKeys ||
      reservation.file === hub.universalKeys.file || reservation.storeId === hub.universalKeys.storeId)) {
    ctx.addIssue({code:'custom',path:['openaiTextAttemptQuote','lifetimeReservation'],
      message:'Requires the environment-backed provider and a distinct budget store file and identity'});
  }
  if (reservation?.observerClientIds?.some(id=>hub.universalKeys?.issuerClientIds.includes(id) ||
      providers.some(([, provider])=>provider.clientIds.includes(id)))) {
    ctx.addIssue({code:'custom',path:['openaiTextAttemptQuote','lifetimeReservation','observerClientIds'],
      message:'Budget observers must be separate from model callers and SI Key issuers'});
  }
  const refs = providers.flatMap(([, c]) => c.apiKeyEnv ? [c.apiKeyEnv] : []);
  if (!unique(refs)) ctx.addIssue({ code: 'custom', message: 'Use a distinct credential reference for each provider' });
  const managed = providers.flatMap(([, c]) => c.credentialSource ? [c.credentialSource] : []);
  const expected = hub.credentialManagement?.mode === 'memory' ? 'managed-memory' : 'managed-encrypted';
  if (!!managed.length !== !!hub.credentialManagement || managed.some(source => source !== expected)) {
    ctx.addIssue({ code: 'custom', path: ['credentialManagement'], message: 'Credential management mode must match all explicitly managed slots' });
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
  model: ModelHubModelIdSchema,
  input: z.string().min(1).max(8192)
    .refine((value) => value.trim().length > 0 && Buffer.byteLength(value, 'utf8') <= 8192),
}).strict();

export type ModelInference = z.infer<typeof ModelInferenceSchema>;

export type NativeTextTurn = Readonly<{role:'user'|'assistant';content:string}>;
export type NativeTextDialogue<Provider extends 'anthropic' | 'gemini'> = Readonly<{
  provider: Provider;
  model: string;
  input: readonly NativeTextTurn[];
  // A leading Chat system message is caller text, not Gateway policy.
  system?: string;
}>;
