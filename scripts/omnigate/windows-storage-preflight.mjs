// Run only on a native Windows CI worker. These are rejection tests, not Windows storage qualification.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

assert.equal(process.platform, 'win32', 'Run on a native Windows Node process');
const cli = resolve(process.env.DASHBOARD_SMOKE_CLI ?? 'dist/cli.js');
const fixture = mkdtempSync(join(tmpdir(), 'sigilrail-win-storage-'));
const config = join(fixture, 'gateway.json');
const file = join(fixture, 'private.db').replace(/^[A-Za-z]:/, '').replaceAll('\\', '/');
const caller = 'key:caller';
const common = {
  version: 13, host: '127.0.0.1', servers: [],
  auth: { strategy: 'api-key', apiKeys: [{name:'caller', key:'fixture-not-a-production-key'}] },
};
const storeId = 'c48be4f3-56b5-48f1-b33d-9742336ed58c';
const profiles = [
  ['init-model-hub-vault', 'Model Hub encrypted credential store', {
    credentialManagement:{mode:'encrypted-local',managerClientIds:['key:manager'],file,storeId,
      masterKeyEnv:'SIGILRAIL_MODEL_VAULT_WIN_FIXTURE',keyId:'fixture',keyVersion:1},
    openai:{credentialSource:'managed-encrypted',models:['fixture'],clientIds:[caller]},
  }],
  ['init-universal-model-keys', 'Universal Model Key store', {
    openaiCompatibleCatalog:true,openaiCompatibleInference:true,
    universalKeys:{file,storeId,integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_WIN_FIXTURE',issuerClientIds:[caller]},
    openai:{apiKeyEnv:'SIGILRAIL_PROVIDER_WIN_FIXTURE',models:['fixture'],clientIds:[caller]},
  }],
  ['init-model-lifetime-hold', 'Model Hub lifetime budget store', {
    openaiCompatibleCatalog:true,openaiCompatibleInference:true,
    universalKeys:{file,storeId,integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_WIN_FIXTURE',issuerClientIds:[caller]},
    openai:{apiKeyEnv:'SIGILRAIL_PROVIDER_WIN_FIXTURE',models:['gpt-5.4-mini-2026-03-17'],clientIds:[caller]},
    openaiTextAttemptQuote:{version:'fixture-v1',validFrom:1,expiresAt:1000,maximumUsd:'1',
      ratesUsdPerMillion:{input:'1',cachedInput:'1',cacheWriteInput:'1',output:'1',reasoningOutput:'1'},
      lifetimeReservation:{file:file+'.hold',storeId:'48665378-d26b-4db4-b615-da3a6e41d118',
        integrityKeyEnv:'SIGILRAIL_MODEL_BUDGET_WIN_FIXTURE',maximumUsd:'2'}},
  }],
];

try {
  for (const [command, label, modelHub] of profiles) {
    writeFileSync(config,JSON.stringify({...common,modelHub}));
    for (const args of [[command],['start','--no-watch','--port','0']]) {
      const result = spawnSync(process.execPath,[cli,...args,'-c',config],
        {cwd:fixture,encoding:'utf8',timeout:15_000,windowsHide:true});
      assert.ifError(result.error);
      assert.equal(result.status,1,result.stderr);
      const output = result.stdout + result.stderr;
      assert(output.includes(label + ' is unavailable on native Windows'),output);
      assert(!output.includes('fixture-not-a-production-key'));
      assert(!output.includes(file));
      assert.deepEqual(readdirSync(fixture),['gateway.json']);
    }
  }
  console.log('Native Windows rejects the private Model Hub stores on initialization and startup; no database or sidecar created.');
} finally {
  rmSync(fixture,{recursive:true,force:true});
}
