import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { preflightModelBudget } from '../src/costs/model-budget-preflight.js';
import { QUOTED_OPENAI_TEXT_MODEL } from '../src/costs/model-attempt-quote.js';
import { ModelHubSchema } from '../src/providers/model-hub-config.js';

const exact='0.500160000', tooLow='0.500159999', tokens=400_032;
const hub=(now:number, budgetFile='/planned/budget.db',keyFile='/planned/si-keys.db')=>({
  openaiCompatibleCatalog:true,openaiCompatibleInference:true,
  openai:{apiKeyEnv:'SIGILRAIL_PROVIDER_BUDGET_CHECK_FIXTURE',models:[QUOTED_OPENAI_TEXT_MODEL],clientIds:['key:issuer'],maxOutputTokens:32},
  universalKeys:{file:keyFile,storeId:randomUUID(),integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_BUDGET_CHECK_FIXTURE',issuerClientIds:['key:issuer']},
  openaiTextAttemptQuote:{version:'fixture-v1',validFrom:now-30_000,expiresAt:now+60_000,maximumUsd:exact,
    ratesUsdPerMillion:{input:'1',cachedInput:'0.1',cacheWriteInput:'1.25',output:'4',reasoningOutput:'5'},
    lifetimeReservation:{file:budgetFile,storeId:randomUUID(),integrityKeyEnv:'SIGILRAIL_MODEL_BUDGET_CHECK_FIXTURE',
      maximumUsd:exact,maximumReservedTokens:tokens,maximumReservedTokensPerMinute:tokens}},
});

it('distinguishes quote validity, absent caps, and default output size',()=>{
  const now=100_000, raw=hub(now), parsed=ModelHubSchema.parse(raw);
  expect(preflightModelBudget(undefined,now)).toMatchObject({ok:false,status:'not-configured'});
  expect(preflightModelBudget(parsed,raw.openaiTextAttemptQuote.validFrom-1)).toMatchObject({ok:false,status:'quote-not-yet-valid'});
  expect(preflightModelBudget(parsed,raw.openaiTextAttemptQuote.expiresAt)).toMatchObject({ok:false,status:'quote-expired'});
  expect(preflightModelBudget(parsed,NaN)).toMatchObject({ok:false,status:'quote-unavailable'});
  const perRequest=ModelHubSchema.parse({...raw,openai:{...raw.openai,maxOutputTokens:undefined},
    openaiTextAttemptQuote:{...raw.openaiTextAttemptQuote,maximumUsd:'1',lifetimeReservation:undefined}});
  expect(preflightModelBudget(perRequest,now)).toMatchObject({ok:true,status:'fits-empty-configured-caps',maxOutputTokens:1024,
    upperBound:{usd:'0.505120000',tokens:401_024},limits:{lifetimeUsd:null,lifetimeTokens:null,rollingMinuteTokens:null}});
});

it.skipIf(process.platform==='win32')('checks an operator file without a database or credentials and never rewrites it',()=>{
  const dir=mkdtempSync(join(tmpdir(),'model-budget-config-check-'));
  const config=join(dir,'gateway.json'), budget=join(dir,'budget.db'), keys=join(dir,'si-keys.db');
  const raw=hub(Date.now(),budget,keys);
  const marker=randomBytes(32).toString('base64url');
  const env={...process.env};
  for(const name of ['MCP_GATEWAY_HOST','MCP_GATEWAY_PORT','MCP_GATEWAY_LOG_LEVEL','MCP_GATEWAY_REDIS_URL','MCP_GATEWAY_API_KEYS',
    raw.openai.apiKeyEnv,raw.universalKeys.integrityKeyEnv,raw.openaiTextAttemptQuote.lifetimeReservation.integrityKeyEnv])
    delete env[name];
  function run(modelHub:unknown) {
    const input=JSON.stringify({version:13,host:'127.0.0.1',servers:[],
      auth:{strategy:'api-key',apiKeys:[{name:'issuer',key:marker}]},modelHub});
    writeFileSync(config,input,{mode:0o600});
    const result=spawnSync(process.execPath,['--import','tsx','src/cli.ts','check-model-budget','--config',config],
      {env,encoding:'utf8',timeout:12_000});
    expect(result.error).toBeUndefined();
    expect(readFileSync(config,'utf8')).toBe(input);
    expect(existsSync(keys)).toBe(false);
    expect(result.stdout+result.stderr).not.toContain(marker);
    expect(result.stdout+result.stderr).not.toContain(dir);
    return result;
  }
  try {
    const accepted=run(raw);
    expect(accepted.status).toBe(0);
    expect(accepted.stderr).toBe('');
    expect(readdirSync(dir)).toEqual(['gateway.json']);
    expect(JSON.parse(accepted.stdout)).toMatchObject({scope:'configuration-only',ledgerChecked:false,providerContacted:false,
      ok:true,status:'fits-empty-configured-caps',upperBound:{usd:exact,tokens},blockedBy:[]});
    const quote=raw.openaiTextAttemptQuote;
    // Provision only a synthetic sentinel file. The command must neither open nor replace it.
    writeFileSync(budget,'untouched fixture',{mode:0o600,flag:'wx'});
    const denied=run({...raw,openaiTextAttemptQuote:{...quote,maximumUsd:tooLow,
      lifetimeReservation:{...quote.lifetimeReservation,maximumUsd:tooLow,
        maximumReservedTokens:tokens-1,maximumReservedTokensPerMinute:tokens-1}}});
    expect(denied.status).toBe(2);
    expect(denied.stderr).toBe('');
    expect(JSON.parse(denied.stdout)).toMatchObject({ok:false,status:'blocked-by-configured-caps',upperBound:{usd:exact,tokens},
      blockedBy:['single-request-usd','lifetime-usd','lifetime-token-upper-bound','rolling-minute-token-upper-bound']});
    expect(readFileSync(budget,'utf8')).toBe('untouched fixture');
    const invalid=run({...raw,openaiTextAttemptQuote:{...quote,maximumUsd:'0'}});
    expect(invalid.status).toBe(1);
    expect(invalid.stdout).toBe('');
    expect(invalid.stderr.trim()).toBe('Could not check the local Model Hub budget. Validate the specified configuration first.');
    expect(readFileSync(budget,'utf8')).toBe('untouched fixture');
  } finally { rmSync(dir,{recursive:true,force:true}); }
},25_000);
