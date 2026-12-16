// Real NTFS + separate processes, disposable fixtures only; no Provider credentials or Gateway.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  linkSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isAbsolute, join } from 'node:path';
import { qualifyHotJournal, qualifyJournal } from '../../experiments/windows-model-storage/sqlite-live-journal.mjs';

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
      await whileHeld();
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

// Predict default ownership independently of the inspector's result. The
// native profile still rejects group ownership, even for an elevated caller.
function defaultsToUser(root) {
  const result = spawnSync(executable, ['owner-profile'], { ...options, cwd: root });
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.match(result.stdout.trim(), /^(user|group)$/);
  return result.stdout.trim() === 'user';
}

const automatic = mkdtempSync(join(tmpdir(), 'sigilrail-default-creator-'));
try {
  call(automatic, 'init', true);
  const user = defaultsToUser(automatic);
  await compete(automatic, () => {
    qualifyJournal(join(automatic, 'model-store'), () => {
      call(automatic, 'inspect-db', user, user ? undefined : 'database check failed: group-owner');
      call(automatic, 'inspect-live', user, user ? undefined : 'database check failed: group-owner');
    });
  });
  console.log(user ? 'NTFS: default database owner verified.' : 'NTFS: group-owned default database rejected.');
} finally {
  rmSync(automatic, { force: true, recursive: true, maxRetries: 3 });
}

// The database has an explicit per-user owner. Of the three rollback tests
// only the middle one gets a pre-created journal. Each later commit gets its own.
const root = mkdtempSync(join(tmpdir(), 'sigilrail-live-journal-'));
try {
  call(root, 'init', true);
  call(root, 'inspect-db', false, 'database check failed: metadata');
  const user = defaultsToUser(root);
  let observations = 0, commitChecks = 0;
  await compete(root, () => {
    qualifyJournal(join(root, 'model-store'), () => {
      call(root, 'inspect-db', true);
      call(root, 'inspect-live', user, user ? undefined : 'journal check failed: group-owner');
      observations++;
    }, {
      createDatabase() {
        call(root, 'create-db', true);
        call(root, 'create-db', false);
      },
      createJournal() {
        call(root, 'create-journal', true);
        call(root, 'create-journal', false);
      },
      inspectDatabase() { call(root, 'inspect-db', true); },
      inspectCommit() {
        call(root, 'inspect-live', true);
        commitChecks++;
      },
      inspectPrepared(journal) {
        call(root, 'inspect-live', true);
        extraReadGrant(journal);
        call(root, 'inspect-db', true);
        call(root, 'inspect-live', false, 'journal check failed: grant-count');
        const tool = join(process.env.SystemRoot, 'System32', 'icacls.exe');
        const restored = spawnSync(tool, [journal, '/remove:g', '*S-1-5-32-544'], options);
        assert.ifError(restored.error);
        assert.equal(restored.status, 0, 'could not undo temporary journal grant');
        call(root, 'inspect-live', true);
      },
    });
  });
  assert.equal(observations, 2);
  assert.equal(commitChecks, 4); // Before and after each of two commits.
  let liveChecks = 0;
  await compete(root, () => qualifyHotJournal(join(root, 'model-store'), {
    inspectDatabase() { call(root, 'inspect-db', true); },
    createJournal() { call(root, 'create-journal', true); },
    inspectLive() {
      call(root, 'inspect-live', true);
      liveChecks++;
    },
  }));
  assert.equal(liveChecks, 3); // Live, interrupted, and after read-only refusal.
  console.log('NTFS: same-account prepared hot journal verified before exact SQLite crash recovery.');
  call(root, 'probe', true);
  call(root, 'inspect-db', true);
  call(root, 'inspect-live', false, 'journal check failed: metadata');
  extraReadGrant(join(root, 'model-store', 'fixture.sqlite'));
  call(root, 'inspect-db', false, 'database check failed: grant-count');
  console.log('NTFS: explicitly owned live database and prepared journal passed ACL controls.');
  console.log('NTFS: same-account pre-provisioned fixture committed twice and reopened in fresh readers; not automatic storage.');
  console.log(user ? 'NTFS: SQLite-created and recreated journal owner/ACL checks passed.'
    : 'NTFS: group-owned SQLite-created and recreated journals rejected; automatic storage unsupported.');
} finally {
  rmSync(root, { force: true, recursive: true, maxRetries: 3 });
}

// A hosted administrator's rejection is not a standard-user qualification.
const restart = fileURLToPath(new URL('../../experiments/windows-model-storage/sqlite-standard-restart.mjs', import.meta.url));
const result = spawnSync(process.execPath, [restart, executable], { ...options, timeout: 100_000 });
assert.ifError(result.error);
if (result.status === 2) {
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim(), 'Standard-account restart blocked: requires a loaded ordinary interactive Windows profile.');
  console.log('NTFS: standard-account preflight refused this profile; clean restart NOT qualified.');
} else {
  assert.equal(result.status, 0, 'standard-account restart qualification failed');
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim(), 'NTFS: standard-account SQLite creation, bootstrap and two recreated journals and clean restart passed.');
  console.log(result.stdout.trim());
}
