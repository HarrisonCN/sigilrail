import type { ModelHubConfig } from '../providers/model-hub-config.js';
import { MODEL_HUB_DEFAULT_OUTPUT_TOKENS, QUOTED_OPENAI_TEXT_MODEL, quoteOpenAiTextAttempt } from './model-attempt-quote.js';
import { formatModelMoney, parseModelMoney } from './model-pricing.js';

/** Only a configured ceiling comparison: no credentials, I/O, ledger, or dispatch decision. */
export function preflightModelBudget(hub:ModelHubConfig|undefined,now:number) {
  const basis={ scope:'configuration-only',ledgerChecked:false,providerContacted:false } as const;
  const terms=hub?.openaiTextAttemptQuote, provider=hub?.openai;
  if(!terms || !provider) return {...basis,ok:false,status:'not-configured'} as const;

  const model='openai/'+QUOTED_OPENAI_TEXT_MODEL, currency='USD';
  const maxOutputTokens=provider.maxOutputTokens ?? MODEL_HUB_DEFAULT_OUTPUT_TOKENS;
  const current={...basis,model,currency,maxOutputTokens} as const;
  if(!Number.isSafeInteger(now) || now<0) return {...current,ok:false,status:'quote-unavailable'} as const;
  if(now<terms.validFrom) return {...current,ok:false,status:'quote-not-yet-valid'} as const;
  if(now>=terms.expiresAt) return {...current,ok:false,status:'quote-expired'} as const;
  const quote=quoteOpenAiTextAttempt(terms,maxOutputTokens,now);
  if(!quote) return {...current,ok:false,status:'quote-unavailable'} as const;
  const lifetime=terms.lifetimeReservation;
  const singleRequestUsd=parseModelMoney(terms.maximumUsd);
  const lifetimeUsd=lifetime ? parseModelMoney(lifetime.maximumUsd) : null;
  const lifetimeTokens=lifetime?.maximumReservedTokens ?? null;
  const rollingMinuteTokens=lifetime?.maximumReservedTokensPerMinute ?? null;
  const blockedBy:string[]=[];
  if(quote.maximum>singleRequestUsd) blockedBy.push('single-request-usd');
  if(lifetimeUsd!==null && quote.maximum>lifetimeUsd) blockedBy.push('lifetime-usd');
  if(lifetimeTokens!==null && quote.totalTokenUpper>lifetimeTokens) blockedBy.push('lifetime-token-upper-bound');
  if(rollingMinuteTokens!==null && quote.totalTokenUpper>rollingMinuteTokens) blockedBy.push('rolling-minute-token-upper-bound');
  const ok=!blockedBy.length;
  return {...current,ok,status:ok ? 'fits-empty-configured-caps' : 'blocked-by-configured-caps',
    upperBound:{usd:formatModelMoney(quote.maximum),tokens:quote.totalTokenUpper},
    limits:{singleRequestUsd:formatModelMoney(singleRequestUsd),lifetimeUsd:lifetimeUsd===null ? null : formatModelMoney(lifetimeUsd),
      lifetimeTokens,rollingMinuteTokens},blockedBy} as const;
}
