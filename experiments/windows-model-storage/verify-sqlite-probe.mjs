// Manual experiment only. Use a freshly built, trusted local binary and a
// trusted disposable temporary directory. No download, installation or CI hook.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const [profile, binary, ...extra] = process.argv.slice(2);
const windows = process.platform === 'win32';
const groupOwner = profile === '--ntfs-group-owner';
assert.ok(windows ? groupOwner || profile === '--ntfs-user-owner' : profile === '--portable',
  'Choose an explicit profile for this platform; no fallback is allowed.');
assert.ok(!extra.length && binary && isAbsolute(binary) &&
  (!windows || (/^[a-z]:\\/i.test(binary) && binary.toLowerCase().endsWith('.exe'))) &&
  lstatSync(binary).isFile(), 'Pass the absolute path to the freshly compiled local probe.');

function run(mode, expectedDiagnostic = '') {
  const cwd = mkdtempSync(join(tmpdir(), 'sigilrail-vfs-'));
  try {
    const child = spawnSync(binary, [mode], {
      cwd, timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 8_192, windowsHide: true, encoding: 'utf8',
    });
    assert.ifError(child.error);
    assert.equal(child.signal, null);
    assert.equal(child.status, 0, mode + ' failed');
    assert.equal(child.stderr.replaceAll('\r\n', '\n'), expectedDiagnostic);
    const lines = child.stdout.replaceAll('\r\n', '\n').split('\n');
    assert.equal(lines.pop(), '');
    return lines;
  } finally {
    rmSync(cwd, { force: true, recursive: true, maxRetries: 3 });
  }
}

const handle = run(windows ? '--ntfs-handle-control' : '--portable-control',
  groupOwner ? 'SQLite journal check failed: group-owner\n' : '');
assert.deepEqual(handle, [
  'SQLite control: pre-owned commits passed; journal absent after close',
  !windows ? 'Portable VFS control: pre-owned accepted; unsupported handle opcode rejected; revision 2. NOT Windows.'
    : groupOwner ? 'SQLite handle control: pre-owned accepted; Administrators-owned journal rejected; revision 2'
      : 'SQLite handle control: pre-owned and automatic journal accepted; revision 3',
]);

const recovery = run(windows ? '--ntfs-recovery' : '--portable-recovery');
const spill = /^Rollback outage: dirty DB ([1-9][0-9]{0,5}), hot journal ([1-9][0-9]{0,5}) bytes, [1-9][0-9]* mutation\(s\) blocked$/.exec(recovery[0]);
assert.ok(spill && +spill[1] > 8_192 && +spill[1] <= 131_072 && +spill[2] >= 4_096 && +spill[2] <= 262_144,
  'Expected a bounded dirty database, hot journal and a blocked rollback mutation.');
assert.deepEqual(recovery.slice(1), [
  'Rejected mismatches at probe and playback; read-only rollback required; restored all 8192 bytes',
  'Cold PERSIST: read-only probe, no playback or deletion, revision 4',
  windows ? 'Pre-owned NTFS handle control only; NOT Gateway qualification.' : 'Portable pager control only. NOT Windows.',
]);

console.log([...handle, ...recovery].join('\n'));
console.log('Injected I/O outage only. NOT standard-user, Gateway, DPAPI or power-loss qualification.');
