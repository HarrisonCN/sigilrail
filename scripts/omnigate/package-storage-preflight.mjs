// Usage: node scripts/omnigate/package-storage-preflight.mjs LEGACY_PREFIX SIGILRAIL_PREFIX
// Use two fresh trusted installs of this checkout's pack:dual tarballs (--ignore-scripts --omit=dev).
// No addon may be required by the existing entry points. Windows tests *refusal*, not native support.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { debuglog } from 'node:util';

// The parent child_process diagnostic prints spawn options, including generated fixture keys.
assert(!debuglog('child_process').enabled, 'Disable NODE_DEBUG child_process before running this smoke');

const names = ['@winstonsayno/mcp-gateway', '@winstonsayno/sigilrail'];
const version = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url))).version;
assert.equal(process.argv.length, 4, 'Expected one clean install prefix per package');
const targets = names.map((name, i) => {
  const cwd = realpathSync(process.argv[i + 2]);
  const root = join(cwd, 'node_modules', name);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json')));
  assert.equal(pkg.name, name);
  assert.equal(pkg.version, version);
  assert.deepEqual(pkg.bin, {'mcp-gateway':'dist/cli.js', sigilrail:'dist/cli.js'});
  return {name, cwd, cli:join(root, 'dist/cli.js')};
});
assert.notEqual(targets[0].cwd, targets[1].cwd, 'Package names need separate installs');

// Never pass operator credentials or deployment overrides to test children.
const win = process.platform === 'win32';
const base = win ? {SystemRoot:process.env.SystemRoot, TEMP:tmpdir(), TMP:tmpdir()} : {};
function run({cwd, name}, stage, args, extra = {}, status = 0, timeout = 30_000) {
  const r = spawnSync(process.execPath, ['--no-addons', ...args], {
    // Node propagates NODE_V8_COVERAGE even across an allowlisted env unless explicitly overridden.
    cwd, env:{...base, ...extra, NODE_V8_COVERAGE:''}, encoding:'utf8', windowsHide:true,
    timeout, killSignal:'SIGKILL', maxBuffer:128*1024,
  });
  assert.ifError(r.error);
  assert.equal(r.status, status, name + ': ' + stage);
  // Never include captured CLI output in diagnostics, even if a future regression logs a key.
  return r.stdout;
}

for (const target of targets) {
  assert(run(target, 'version', [target.cli, '--version']).trim() === version);
  run(target, 'ESM entry points', ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import {pathToFileURL} from 'node:url';
    import {join} from 'node:path';
    assert.equal(process.env.NODE_V8_COVERAGE, '');
    const name = process.argv[1];
    for (const [suffix, entry] of Object.entries({'':'index', '/gateway':'gateway/public', '/edge':'edge/entry', '/testing':'testing/index'})) {
      assert.equal(import.meta.resolve(name + suffix), pathToFileURL(join(process.cwd(),'node_modules',name,'dist',entry+'.js')).href);
      await import(name + suffix);
    }
  `, target.name]);
  if (win) {
    // The existing preflight spawns four CLIs, each bounded at 15s. Preserve no-addons and
    // allow the full 60s inner budget plus 30s for the parent, process startup and cleanup.
    run(target, 'Windows refusal', [fileURLToPath(new URL('./windows-storage-preflight.mjs', import.meta.url))],
      {DASHBOARD_SMOKE_CLI:target.cli, NODE_OPTIONS:'--no-addons'}, 0, 90_000);
  }
}

if (!win) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'sigilrail-pair-'));
  try {
    const secret = () => randomBytes(32).toString('base64url');
    const config = join(dir, 'config.json');
    const vault = {mode:'encrypted-local', managerClientIds:['key:manager'], file:join(dir,'vault.db'),
      storeId:randomUUID(), masterKeyEnv:'SIGILRAIL_MODEL_VAULT_PAIR', keyId:'fixture', keyVersion:1};
    const keys = {file:join(dir,'keys.db'), storeId:randomUUID(),
      integrityKeyEnv:'SIGILRAIL_UNIVERSAL_KEYS_PAIR', issuerClientIds:['key:issuer']};
    const env = {[vault.masterKeyEnv]:secret(), [keys.integrityKeyEnv]:secret()};
    writeFileSync(config, JSON.stringify({
      version:13, host:'127.0.0.1', servers:[], logLevel:'error',
      auth:{strategy:'api-key', apiKeys:[{name:'manager',key:secret()},{name:'issuer',key:secret()}]},
      modelHub:{credentialManagement:vault, universalKeys:keys, openaiCompatibleCatalog:true, openaiCompatibleInference:true,
        gemini:{credentialSource:'managed-encrypted', models:['gemini-fixture'], clientIds:['key:issuer']}},
    }), {flag:'wx', mode:0o600});
    // Each package creates one store. The opposite one must refuse overwrite before opening both.
    for (const [i, command] of ['init-model-hub-vault', 'init-universal-model-keys'].entries()) {
      const file = [vault.file, keys.file][i];
      run(targets[i], command, [targets[i].cli,command,'-c',config], env);
      const before = readFileSync(file);
      assert(before.length > 0);
      run(targets[1-i], 'refuse overwrite', [targets[1-i].cli,command,'-c',config], env, 1);
      assert(readFileSync(file).equals(before), 'Refused initialization must leave the store intact');
    }
    for (const target of targets) {
      const reopen = ['--input-type=module','-e', `
        import assert from 'node:assert/strict';
        const {Gateway,loadConfig} = await import(process.argv[1] + '/gateway');
        const gateway = new Gateway({...await loadConfig(process.argv[2]), port:0});
        if (process.argv[3]) {
          await assert.rejects(() => gateway.start(), {message:process.argv[3]});
          assert(!gateway.address());
        } else {
          await gateway.start();
          try { assert(gateway.address()?.port > 0); } finally { await gateway.stop(); }
        }
      `, target.name, config];
      run(target, 'refuse wrong vault key', [...reopen, 'Model Hub encrypted credential store unavailable'],
        {...env, [vault.masterKeyEnv]:secret()});
      run(target, 'refuse wrong SI integrity key', [...reopen, 'Universal model key store unavailable'],
        {...env, [keys.integrityKeyEnv]:secret()});
      run(target, 'reopen both stores', reopen, env);
    }
  } finally { rmSync(dir, {recursive:true, force:true}); }
}
console.log('Installed pair: ESM and CLI with addons disabled; ' +
  (win ? 'Windows refusal only.' : 'POSIX dual-store initialization, overwrite refusal and Gateway reopen.'));
