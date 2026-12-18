import { createHash } from 'node:crypto';
import type { TokenCounts } from '../observability/token-normalize.js';

/** Exact local estimates, not provider bills. One monetary unit = 10^9 atoms. */
export const MONEY_UNIT = 1_000_000_000n;
export const MAX_MODEL_MONEY = 1_000_000_000n * MONEY_UNIT;
const MILLION = 1_000_000n;
const tokenMax = 1_000_000_000;

export function parseModelMoney(value: unknown): bigint {
  if (typeof value !== 'string' || !/^(?:0|[1-9]\d{0,9})(?:\.\d{1,9})?$/.test(value)) throw new Error('Invalid exact model amount');
  const [whole, fraction=''] = value.split('.');
  const atoms = BigInt(whole!) * MONEY_UNIT + BigInt(fraction.padEnd(9, '0'));
  if (atoms > MAX_MODEL_MONEY) throw new Error('Exact model amount is out of range');
  return atoms;
}

export function formatModelMoney(atoms: bigint): string {
  if (typeof atoms !== 'bigint' || atoms < 0n || atoms > MAX_MODEL_MONEY) throw new Error('Exact model amount is out of range');
  return (atoms / MONEY_UNIT).toString() + '.' + (atoms % MONEY_UNIT).toString().padStart(9, '0');
}

export type ModelTokenRates = {
  /** Applied to the ordinary (non-cache) portion of input. All rates are per million tokens. */
  input: string;
  cachedInput: string;
  cacheWriteInput: string;
  /** Applied to the ordinary (non-reasoning) portion of output. */
  output: string;
  reasoningOutput: string;
};
export type TextPrice = {
  provider: string;
  /** Exact configured provider-model ID; no wildcard matching. */
  model: string;
  version: string;
  source: { kind: 'administrator' } | { kind: 'official'; url: string };
  currency: string;
  validFrom: number;
  expiresAt: number;
  /** Only a flat, text-token-only schedule. Other schedules cannot use this quote. */
  kind: 'flat-text-token-v1';
  rates: ModelTokenRates;
};

const exactKeys = (value:object, ...keys:string[]) => Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k));
const label = /^[A-Za-z0-9][A-Za-z0-9_.:/@+()-]{0,127}$/;
export function isModelCurrency(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Z]{3}$/.test(v);
}

const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= tokenMax;
const above = (n:unknown,max:number) => typeof n==='number' && Number.isSafeInteger(n) && n>max;
const millis = (n: number) => Number.isSafeInteger(n) && n > 0;
const max = (...ns: bigint[]) => ns.reduce((a,b) => a > b ? a : b);
function compute(parts: ReadonlyArray<readonly [number,bigint]>): bigint | null {
  const numerator = parts.reduce((total,[n,rate]) => total + BigInt(n)*rate, 0n);
  // Round up once, not separately per token class.
  const cost = (numerator + MILLION - 1n) / MILLION;
  return cost <= MAX_MODEL_MONEY ? cost : null;
}

// These are count relationships only. A complete partition says nothing
// about the applicable schedule, enforceable ceilings or billable outcome.
function alignedTotals(i:number,o:number,t:number|null,c:number|null,read:number|null) {
  return t===i+o && c===read;
}
function validSubsets(i:number,o:number,c:number|null,w:number|null,r:number|null) {
  return (c===null || count(c)) && (w===null || count(w)) && (r===null || count(r)) &&
    (c??0)+(w??0)<=i && (r??0)<=o;
}

export function textTokenBreakdown(usage:TokenCounts):'unclassifiedCounts' | 'missingInputDetail' |
  'missingOutputDetail' | 'missingBothDetails' | 'allClassesReported' {
  const {inputTokens:i,outputTokens:o,totalTokens:t,cachedInputTokens:c,cacheReadTokens:read,
    cacheWriteTokens:w,reasoningTokens:r}=usage;
  if (!count(i) || !count(o) || !alignedTotals(i,o,t,c,read) || !validSubsets(i,o,c,w,r)) return 'unclassifiedCounts';
  if (c===null || w===null) return r===null ? 'missingBothDetails' : 'missingInputDetail';
  return r===null ? 'missingOutputDetail' : 'allClassesReported';
}

type Usage = {
  inputTokens: number | null;
  outputTokens: number | null;
  /** Normalized disjoint subsets of total input. null = not known; zero must be supported by evidence. */
  cachedInputTokens: number | null;
  cacheWriteInputTokens: number | null;
  /** Inclusive of output, not an additional token count. null = not known. */
  reasoningTokens: number | null;
};

export type TextPriceEvaluation = {kind:'priced'; actual:bigint} | {kind:'unknown'} |
  {kind:'mismatch'; reason:'ceiling-exceeded'};

export type TextPriceQuote = Readonly<{
  currency: string;
  provider: string;
  model: string;
  version: string;
  maximum: bigint;
  /** Inclusive upper bound; cache and reasoning tokens are subsets, not additions. */
  totalTokenUpper: number;
  expiresAt: number;
  /** Canonical commitment to the original schedule, effective interval, exact target and inclusive ceilings. */
  commitment: string;
  /** A local estimate; a violated assumption must be treated differently from missing usage. */
  evaluate(usage: Usage):TextPriceEvaluation;
  /** Strict ledger path: the normalized total must be fully attributable to the priced token classes. */
  evaluateCounts(usage: TokenCounts):TextPriceEvaluation;
}>;

/**
 * @param ceiling A conservative total-input and total-output bound enforced by the trusted adapter.
 * Never pass a request's self-reported usage, optimistic tokenizer estimate, or a provider cap
 * that excludes billed reasoning tokens, cache writes, or other priced tokens.
 */
export function quoteTextPrice(price: TextPrice, target: {provider:string; model:string; currency:string},
  ceiling: {inputTokens:number; outputTokens:number}, now: number): TextPriceQuote | null {
  if (!price || !target || !ceiling || price.kind !== 'flat-text-token-v1' ||
      typeof price.provider!=='string' || typeof price.model!=='string' || typeof price.version!=='string' ||
      !label.test(price.provider) || !label.test(price.model) || !label.test(price.version) ||
      !isModelCurrency(price.currency) || price.provider !== target.provider || price.model !== target.model || price.currency !== target.currency ||
      !millis(now) || !millis(price.validFrom) || !millis(price.expiresAt) || now < price.validFrom || now >= price.expiresAt ||
      !count(ceiling.inputTokens) || !count(ceiling.outputTokens)) return null;
  try {
    // Unknown price components cannot silently disappear from the upper bound.
    if (!exactKeys(price,'kind','provider','model','version','source','currency','validFrom','expiresAt','rates') ||
        !exactKeys(price.rates,'input','cachedInput','cacheWriteInput','output','reasoningOutput')) return null;
    if (price.source.kind === 'official') {
      if (!exactKeys(price.source,'kind','url') || typeof price.source.url!=='string' || price.source.url.length>2048) return null;
      const url = new URL(price.source.url);
      if (url.protocol !== 'https:' || url.username || url.password) return null;
    } else if (price.source.kind !== 'administrator' || !exactKeys(price.source,'kind')) return null;
    const rates = price.rates;
    const [input, cached, write, output, reasoning] = [rates.input, rates.cachedInput, rates.cacheWriteInput, rates.output, rates.reasoningOutput]
      .map(parseModelMoney) as [bigint,bigint,bigint,bigint,bigint];
    const maxInput = ceiling.inputTokens, maxOutput = ceiling.outputTokens;
    const maximum = compute([[maxInput,max(input,cached,write)],[maxOutput,max(output,reasoning)]]);
    if (maximum === null) return null;
    const commitment = createHash('sha256').update(JSON.stringify([
      'sigilrail:model-budget:text-quote:v1', price.kind, price.provider, price.model, price.currency, price.version,
      price.source.kind, price.source.kind==='official' ? price.source.url : null, price.validFrom, price.expiresAt,
      maxInput, maxOutput, ...[input,cached,write,output,reasoning].map(String),
    ])).digest('hex');
    function evaluate(usage: Usage):TextPriceEvaluation {
      const {inputTokens:i, outputTokens:o, cachedInputTokens:c, cacheWriteInputTokens:w, reasoningTokens:r} = usage;
      if (above(i,maxInput) || above(o,maxOutput)) return {kind:'mismatch',reason:'ceiling-exceeded'};
      if (!count(i) || !count(o) || !validSubsets(i,o,c,w,r)) return {kind:'unknown'};
      if (((c===null || w===null) && !(input===cached && input===write)) || (r===null && output!==reasoning)) return {kind:'unknown'};
      const actual=compute([[i-(c??0)-(w??0),input],[c??0,cached],[w??0,write],[o-(r??0),output],[r??0,reasoning]]);
      return actual===null ? {kind:'mismatch',reason:'ceiling-exceeded'} : {kind:'priced',actual};
    }
    return Object.freeze({currency:price.currency, provider:price.provider, model:price.model, version:price.version,
      maximum, totalTokenUpper:maxInput+maxOutput, expiresAt:price.expiresAt, commitment, evaluate,
      evaluateCounts(usage:TokenCounts):TextPriceEvaluation {
        const {inputTokens:i, outputTokens:o, cachedInputTokens:c, cacheReadTokens:read, cacheWriteTokens:w,
          reasoningTokens:r, totalTokens:t} = usage;
        if (above(t,maxInput+maxOutput) || above(i,maxInput) || above(o,maxOutput) ||
            above(c,maxInput) || above(read,maxInput) || above(w,maxInput) || above(r,maxOutput)) {
          return {kind:'mismatch',reason:'ceiling-exceeded'};
        }
        // cacheRead and cachedInput are aliases in the Model Hub adapters, never additive.
        if (!count(i) || !count(o) || !alignedTotals(i,o,t,c,read)) return {kind:'unknown'};
        return evaluate({inputTokens:i, outputTokens:o, cachedInputTokens:c, cacheWriteInputTokens:w, reasoningTokens:r});
      },
    });
  } catch { return null; }
}
