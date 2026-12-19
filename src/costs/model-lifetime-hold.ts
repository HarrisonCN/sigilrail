import { createHash } from 'node:crypto';
import { requireModelHubStoragePlatform } from '../secrets/model-hub-storage-platform.js';
import { MODEL_HUB_LIFETIME_HOLD_DOMAIN, MODEL_HUB_MINUTE_DISPATCH_LEASE_MS, ModelBudgetStore, type ModelBudgetScope, type ReadTextBudgetPolicy } from './model-budget.js';
import { formatModelMoney, parseModelMoney } from './model-pricing.js';
import { openAiTextBudgetTerms, type LifetimeReservationOptions, type OpenAiTextAttemptQuoteTerms } from './model-attempt-quote.js';

export function lifetimeStoreOptions({file,storeId,integrityKeyEnv,maximumReservedTokens,maximumReservedTokensPerMinute}:LifetimeReservationOptions) {
  return {file,storeId,integrityKeyEnv,currency:'USD',purpose:MODEL_HUB_LIFETIME_HOLD_DOMAIN,maximumReservedTokens,maximumReservedTokensPerMinute} as const;
}

export function initializeModelHubLifetimeHold(options:LifetimeReservationOptions):void {
  requireModelHubStoragePlatform('Model Hub lifetime budget store');
  ModelBudgetStore.open(lifetimeStoreOptions(options),true).close();
}

type Active = { id:string; read:()=>ReturnType<ReadTextBudgetPolicy> };
type Attempt = {
  id:string; revision:string; terms:OpenAiTextAttemptQuoteTerms; maxOutputTokens:number;
  providerSecret:string; grantExpiresAt:number;
  /** Synchronous current-generation and original authenticated request guard, without I/O. */
  authorized:()=>boolean;
};

/** One local Gateway. Holds are never released or settled by this integration. */
export class ModelHubLifetimeHold {
  private constructor(private readonly ledger:ModelBudgetStore,private readonly scopes:readonly ModelBudgetScope[],
    private readonly rootDigest:string,private readonly state:{ active?:Active },
    private readonly maximumReservedTokens:number|undefined) {}

  static open(options:LifetimeReservationOptions):ModelHubLifetimeHold {
    requireModelHubStoragePlatform('Model Hub lifetime budget store');
    const root = process.env[options.integrityKeyEnv];
    if (!root) throw new Error('Model Budget store unavailable');
    const rootDigest = createHash('sha256').update(root).digest('hex');
    const actor = 'hub-lifetime:'+options.storeId;
    const scopes = [{id:actor,limits:[{period:'lifetime',mode:'hard',maximum:parseModelMoney(options.maximumUsd)}]}] as const;
    const state:{active?:Active} = {};
    try {
      return new ModelHubLifetimeHold(ModelBudgetStore.open(lifetimeStoreOptions(options),false,Date.now,
        id=>state.active?.id===id ? state.active.read() : null), scopes, rootDigest,state,options.maximumReservedTokens);
    } catch { throw new Error('Model Budget store unavailable'); }
  }

  reserveDispatch(attempt:Attempt):'admitted'|'limit'|'token-limit'|'token-minute-limit'|'unavailable' {
    if (this.state.active || this.rootDigest===createHash('sha256').update(attempt.providerSecret).digest('hex')) return 'unavailable';
    const observedAt = Date.now(), born = performance.now();
    const expiresAt = Math.min(observedAt+MODEL_HUB_MINUTE_DISPATCH_LEASE_MS,attempt.terms.expiresAt,attempt.grantExpiresAt);
    const terms = openAiTextBudgetTerms(attempt.terms,attempt.maxOutputTokens);
    const active = () => {
      const wall = Date.now();
      return attempt.authorized() && wall>=observedAt && wall<expiresAt && observedAt + performance.now()-born < expiresAt;
    };
    this.state.active = {id:attempt.id,read:()=>active() ? {
      attemptId:attempt.id,actor:this.scopes[0]!.id,revision:attempt.revision,
      observedAt,expiresAt,terms,scopes:this.scopes,
    } : null};
    try {
      if (!active()) return 'unavailable';
      const result = this.ledger.reserveText(attempt.id,terms,this.scopes);
      if (result.kind==='denied' && (result.reason==='limit' || result.reason==='token-limit' ||
          result.reason==='token-minute-limit')) return result.reason;
      // Commit the hold before dispatch. Even a failed mark, crash or unknown
      // provider outcome never calls cancel/settle or revives the permit.
      return result.kind==='admitted' && result.permit.markDispatch() && active() ? 'admitted' : 'unavailable';
    } catch { return 'unavailable'; }
    finally { this.state.active=undefined; }
  }

  summary() {
    const {recordedHolds,reserved,reservedTokenUpper,rollingMinuteTokens}=this.ledger.summarizeLifetimeHolds();
    const maximum=this.scopes[0]!.limits[0]!.maximum;
    const tokenCap=this.maximumReservedTokens;
    return {
      version:1,scope:'deployment-lifetime',basis:'conservative-local-reservations',currency:'USD',
      maximumUsd:formatModelMoney(maximum),reservedUsd:formatModelMoney(reserved),
      remainingUsd:formatModelMoney(reserved<maximum ? maximum-reserved : 0n),
      recordedHolds,
      lifetimeTokens:tokenCap===undefined ? null : {
        maximum:tokenCap,reservedUpperBound:reservedTokenUpper,
        remaining:Math.max(0,tokenCap-reservedTokenUpper),
      },
      rollingMinuteTokens,
    } as const;
  }

  close():void { this.ledger.close(); }
}
