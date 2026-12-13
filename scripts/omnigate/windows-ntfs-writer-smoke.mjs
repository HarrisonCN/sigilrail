// Real NTFS + separate processes, disposable fixtures only; no Provider credentials or Gateway.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  linkSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { qualifyJournal } from '../../experiments/windows-model-storage/sqlite-live-journal.mjs';

assert.equal(process.platform, 'win32', 'the writer qualification requires native Windows');
const executable = process.argv[2];
assert.ok(executable && isAbsolute(executable), 'pass the freshly built native helper by absolute path');
const options = { timeout: 10_000, maxBuffer: 8_192, windowsHide: true, encoding: 'utf8' };

function call(cwd, mode, accepted, expectedFailure) {
  const result = spawnSync(executable, [mode], { ...options, cwd });
  assert.ifError(result.error);
  const stderr = result.stderr.trim().replaceAll('\r\n', '\n');
  const label = stderr.match(/^SQLite (database|journal) check failed: [a-z-]+(?=\n)/)?.[0];
  assert.equal(result.status, accepted ? 0 : 1, label ?? mode);
  assert.equal(result.stdout, '');
  const reason = expectedFailure ? 'SQLite ' + expectedFailure + '\n' : '';
  assert.equal(stderr, accepted ? '' : reason + 'Windows writer qualification unavailable');
}

function extraReadGrant(target) {
  // Explicit read access for the local Administrators group on a disposable,
  // non-sensitive test object. A widened ACL is rejected even when still owner-readable.
  const tool = join(process.env.SystemRoot, 'System32', 'icacls.exe');
  const result = spawnSync(tool, [target, '/grant', '*S-1-5-32-544:R'], options);
  assert.ifError(result.error);
  assert.equal(result.status, 0, 'could not create widened-ACL test fixture');
}

async function compete(cwd, whileHeld) {
  const writer = spawn(executable, ['hold'], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(writer, 'close');
  try {
    const [ready] = await Promise.race([
      once(writer.stdout, 'data', { signal: AbortSignal.timeout(10_000) }),
      closed.then(() => assert.fail('writer exited before holding a lock')),
    ]);
    assert.equal(ready.toString(), '1');
    call(cwd, 'probe', false);
    if (whileHeld) {
      whileHeld();
      call(cwd, 'probe', false);
    }
    assert.equal(writer.exitCode, null, 'the original holder must remain live');
  } finally {
    writer.kill('SIGKILL');
    await closed;
  }
}

const cwd = mkdtempSync(join(tmpdir(), 'sigilrail-ntfs-'));
const dir = join(cwd, 'model-store');
const sentinel = join(dir, 'writer.lock');
const sibling = join(cwd, 'sibling');
try {
  call(cwd, 'probe', false);
  assert.deepEqual(readdirSync(cwd), []);
  call(cwd, 'init', true);
  call(cwd, 'init', false);
  call(cwd, 'probe', true);
  const original = statSync(sentinel, { bigint: true });
  assert.equal(original.size, 0n);
  await compete(cwd);
  call(cwd, 'probe', true);
  const reopened = statSync(sentinel, { bigint: true });
  assert.equal(reopened.ino, original.ino);
  assert.equal(reopened.dev, original.dev);

  linkSync(sentinel, sibling);
  call(cwd, 'probe', false);
  unlinkSync(sibling);
  call(cwd, 'probe', true);

  renameSync(dir, sibling);
  symlinkSync(sibling, dir, 'junction');
  call(cwd, 'probe', false);
  unlinkSync(dir);
  renameSync(sibling, dir);
  call(cwd, 'probe', true);

  renameSync(sentinel, sibling);
  call(cwd, 'probe', false);
  assert.deepEqual(readdirSync(dir), [], 'reopen must not recreate a missing writer lock');
  renameSync(sibling, sentinel);
  call(cwd, 'probe', true);
  extraReadGrant(sentinel);
  call(cwd, 'probe', false);
} finally {
  rmSync(cwd, { force: true, recursive: true });
}

// Test directory ACL rejection separately with an intact lock.
const other = mkdtempSync(join(tmpdir(), 'sigilrail-ntfs-dir-'));
try {
  call(other, 'init', true);
  extraReadGrant(join(other, 'model-store'));
  call(other, 'probe', false);
} finally {
  rmSync(other, { force: true, recursive: true });
}
console.log('NTFS experiment: owner-only ACLs, lock contention, exit recovery and path rejection passed.');

// Exercise the real on-disk rollback journal while a write is staged. No keys
// or sensitive data are present during the disposable extra-grant check.
const journalRoot = mkdtempSync(join(tmpdir(), 'sigilrail-live-journal-'));
try {
  call(journalRoot, 'init', true);
  call(journalRoot, 'inspect-db', false, 'database check failed: metadata');
  await compete(journalRoot, () => {
    qualifyJournal(join(journalRoot, 'model-store'), journal => {
      call(journalRoot, 'inspect-live', true);
      extraReadGrant(journal);
      call(journalRoot, 'inspect-db', true);
      call(journalRoot, 'inspect-live', false, 'journal check failed: grant-count');
      // The same live file must pass again once only our test grant is gone.
      const tool = join(process.env.SystemRoot, 'System32', 'icacls.exe');
      const restored = spawnSync(tool, [journal, '/remove:g', '*S-1-5-32-544'], options);
      assert.ifError(restored.error);
      assert.equal(restored.status, 0, 'could not undo temporary journal grant');
      call(journalRoot, 'inspect-live', true);
    });
  });
  call(journalRoot, 'probe', true);
  call(journalRoot, 'inspect-db', true);
  call(journalRoot, 'inspect-live', false, 'journal check failed: metadata'); // no journal remains after close
  extraReadGrant(join(journalRoot, 'model-store', 'fixture.sqlite'));
  call(journalRoot, 'inspect-db', false, 'database check failed: grant-count');
} finally {
  rmSync(journalRoot, { force: true, recursive: true, maxRetries: 3 });
}
console.log('NTFS experiment: live SQLite database and rollback journal owner/ACL checks passed.');
