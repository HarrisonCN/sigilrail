import { z } from 'zod';
import { parseModelMoney, quoteTextPrice } from './model-pricing.js';
import type { TextBudgetTerms } from './model-budget.js';

// This first policy deliberately does not follow a moving model alias.
export const QUOTED_OPENAI_TEXT_MODEL = 'gpt-5.4-mini-2026-03-17';
export const MODEL_HUB_DEFAULT_OUTPUT_TOKENS = 1024;
const inputCeiling = 400_000; // entire documented context window, not a local token estimate
const outputCeiling = 128_000;
const maxAgeMs = 7 * 24 * 60 * 60_000;
// Positive exact USD decimal strings; a missing or zero rate must not masquerade as coverage.
const amount = z.string().regex(/^(?!0(?:\.0{1,9})?$)(?:0|[1-9]\d{0,8})(?:\.\d{1,9})?$/);

const LifetimeReservation = z.object({
  file: z.string().max(512).regex(/^\/(?!\/)[^\u0000]+$/),
  storeId: z.uuid(),
  integrityKeyEnv: z.string().regex(/^SIGILRAIL_MODEL_BUDGET_[A-Z][A-Z0-9_]{0,63}$/),
  maximumUsd: amount,
  maximumReservedTokens: z.number().int().min(1).max(1_000_000_000).optional(),
  maximumReservedTokensPerMinute: z.number().int().min(1).max(1_000_000_000).optional(),
  // Opt-in deployment-level totals for existing trusted operators, not SI Keys.
  observerClientIds: z.array(z.string().regex(/^key:[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)).min(1).max(8)
    .refine(ids=>new Set(ids).size===ids.length).optional(),
}).strict();
export type LifetimeReservationOptions = z.infer<typeof LifetimeReservation>;

export const OpenAiTextAttemptQuoteV1 = z.object({
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
  validFrom: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  maximumUsd: amount,
  lifetimeReservation: LifetimeReservation.optional(),
  ratesUsdPerMillion: z.object({
    input: amount, cachedInput: amount, cacheWriteInput: amount, output: amount, reasoningOutput: amount,
  }).strict(),
}).strict().refine(terms => terms.expiresAt > terms.validFrom && terms.expiresAt - terms.validFrom <= maxAgeMs, {
  path: ['expiresAt'], message: 'A quote tariff must have a positive validity window of at most seven days',
});
export type OpenAiTextAttemptQuoteTerms = z.infer<typeof OpenAiTextAttemptQuoteV1>;

const target = { provider:'openai', model:QUOTED_OPENAI_TEXT_MODEL, currency:'USD' } as const;

export function openAiTextBudgetTerms(terms: OpenAiTextAttemptQuoteTerms, maxOutputTokens: number): TextBudgetTerms {
  const valid = Number.isSafeInteger(maxOutputTokens) && maxOutputTokens >= 16 && maxOutputTokens <= outputCeiling;
  return { provider:target.provider, model:target.model,
    price:{ ...target, kind:'flat-text-token-v1', source:{kind:'administrator'}, version:terms.version,
      validFrom:terms.validFrom, expiresAt:terms.expiresAt, rates:terms.ratesUsdPerMillion },
    ceiling:valid ? {inputTokens:inputCeiling,outputTokens:maxOutputTokens} : null };
}

export function quoteOpenAiTextAttempt(terms:OpenAiTextAttemptQuoteTerms,maxOutputTokens:number,now:number) {
  const {price,ceiling}=openAiTextBudgetTerms(terms,maxOutputTokens);
  return price && ceiling ? quoteTextPrice(price,target,ceiling,now) : null;
}

export function admitOpenAiTextAttempt(terms: OpenAiTextAttemptQuoteTerms, maxOutputTokens: number, now: number):
  'approved' | 'over-limit' | 'unavailable' {
  const quote=quoteOpenAiTextAttempt(terms,maxOutputTokens,now);
  if (!quote) return 'unavailable';
  try {
    return quote.maximum > parseModelMoney(terms.maximumUsd) ? 'over-limit' : 'approved';
  } catch { return 'unavailable'; }
}
