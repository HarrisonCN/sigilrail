import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, openSync, closeSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { qualifyRestart } from '../../experiments/windows-model-storage/sqlite-restart.mjs';

assert.equal(process.platform, 'win32', 'the DPAPI smoke requires native Windows');
const executable = process.argv[2];
assert.ok(executable && isAbsolute(executable), 'pass an absolute location for the freshly built test executable');
const vault = randomUUID();
const other = randomUUID();
const call = (action, purpose, store, input = Buffer.alloc(0), stdio = 'pipe') =>
  spawnSync(executable, [action, purpose, store], {input, stdio, timeout: 10_000, maxBuffer: 8_192, windowsHide: true});
function output(result, length) {
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, 'native helper must succeed');
  assert.equal(result.stderr.length, 0);
  assert.equal(result.stdout.length, length ?? result.stdout.length);
  return result.stdout;
}
function refuses(result) {
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1, 'native helper must fail closed');
  assert.equal(result.stdout?.length ?? 0, 0);
  assert.equal(result.stderr.toString(), 'Windows model storage key custody unavailable\r\n');
}

const first = output(call('create', 'provider-vault', vault));
const second = output(call('create', 'provider-vault', vault));
assert.ok(first.length > 32 && first.length <= 4096);
assert.ok(second.length > 32 && second.length <= 4096);
const key = output(call('open', 'provider-vault', vault, first), 32);
const recovered = output(call('open', 'provider-vault', vault, first), 32);
const fresh = output(call('open', 'provider-vault', vault, second), 32);
try {
  assert.ok(key.equals(recovered), 'same account recovers an identical key in a new native process');
  assert.ok(!key.equals(fresh), 'independent generations are not reused');
} finally { key.fill(0); recovered.fill(0); fresh.fill(0); }
const needsBoth = output(call('create', 'universal-keys', vault));
output(call('open', 'universal-keys', vault, needsBoth), 32).fill(0);
refuses(call('open', 'provider-vault', other, first));
refuses(call('open', 'universal-keys', vault, first));
refuses(call('open', 'provider-vault', vault, needsBoth));
refuses(call('open', 'provider-vault', vault, first.subarray(0, first.length - 1)));
const damaged = Buffer.from(first);
damaged[damaged.length - 1] ^= 0x80;
refuses(call('open', 'provider-vault', vault, damaged));
refuses(call('open', 'provider-vault', vault, Buffer.alloc(4_097)));
refuses(call('open', 'provider-vault', vault));
refuses(call('create', 'provider-vault', vault, Buffer.from([1])));
refuses(call('create', 'invalid', vault));
refuses(call('create', 'provider-vault', 'bad-store-id'));

const temp = mkdtempSync(join(tmpdir(), 'sigilrail-dpapi-smoke-'));
try {
  const sink = join(temp, 'must-remain-empty');
  const fd = openSync(sink, 'wx');
  try { refuses(call('open', 'provider-vault', vault, first, ['pipe', fd, 'pipe'])); }
  finally { closeSync(fd); }
  assert.equal(readFileSync(sink).length, 0);

  // The trusted driver owns this disposable wrapper. Reopen through a fresh
  // DPAPI process for every transaction, never reuse the initial clear key.
  const wrapper = join(temp, 'sealed-key');
  writeFileSync(wrapper, first, {flag:'wx'});
  await qualifyRestart(vault, () => {
    const blob = readFileSync(wrapper);
    assert.ok(blob.equals(first), 'unexpected test wrapper');
    return output(call('open', 'provider-vault', vault, blob), 32);
  }, () => output(call('open', 'provider-vault', vault, second), 32));
  console.log('Windows DPAPI + SQLite/AES-GCM process interruption and reopen qualification passed.');
} finally { rmSync(temp, {recursive: true, force: true}); }
console.log('Native Windows DPAPI custody: same-account recovery, scope binding and rejection checks passed.');
