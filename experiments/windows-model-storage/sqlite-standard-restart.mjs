// Isolated test only. No account changes, prepared files, Gateway or credentials.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [helper, step] = process.argv.slice(2);
assert.ok(process.argv.length === 3 || (process.argv.length === 4 && step));
const native = process.platform === 'win32';
assert.ok(native ? helper && isAbsolute(helper) : helper === '--sqlite-control-only',
  'use a freshly built helper on Windows, or --sqlite-control-only on a different OS');
const options = { windowsHide: true, encoding: 'utf8', maxBuffer: 8_192, timeout: 5_000 };
const directory = 'model-store';
const file = join(directory, 'fixture.sqlite');
const journal = file + '-journal';

function check(root, command) {
  const result = spawnSync(helper, [command], { ...options, cwd: root });
  assert.ifError(result.error);
  assert.equal(result.status, 0, command);
  assert.equal(result.stderr, '');
  return result.stdout.trim();
}

function preflight(root) {
  if (!native) return true;
  const profile = check(root, 'standard-profile');
  assert.match(profile, /^(standard|other)$/);
  return profile === 'standard';
}

function identity(path, maxBytes, minBytes = 4096n) {
  const s = lstatSync(path, { bigint: true });
  assert.ok(s.isFile() && s.nlink === 1n && s.ino !== 0n && s.size >= minBytes && s.size <= maxBytes);
  return [s.dev, s.ino, s.birthtimeNs];
}

function closedFiles(initial) {
  const entries = native ? ['writer.lock'] : [];
  if (!initial) entries.push('fixture.sqlite');
  assert.deepEqual(readdirSync(directory).sort(), entries.sort());
  if (!initial) {
    if (native) assert.equal(check('.', 'inspect-db'), '');
    return identity(file, 131072n);
  }
}

// The bootstrap journal contains only a sector header. Populated database
// updates must instead use the normal (larger) live-journal bounds.
function inspectTransaction(seed, committed, databaseId) {
  const entries = ['fixture.sqlite', 'fixture.sqlite-journal'];
  if (native) entries.push('writer.lock');
  assert.deepEqual(readdirSync(directory).sort(), entries.sort());
  const live = () => seed ? identity(journal, 65_536n, 512n) : identity(journal, 262_144n);
  const dbId = () => seed && !committed ? identity(file, 0n, 0n) : identity(file, 131_072n);
  const journalId = live();
  assert.deepEqual(dbId(), databaseId);
  if (native) {
    const mode = seed ? (committed ? 'inspect-seeded' : 'inspect-bootstrap') : 'inspect-live';
    assert.equal(check('.', mode), '');
  }
  assert.deepEqual(dbId(), databaseId);
  assert.deepEqual(live(), journalId);
  return journalId;
}

async function worker() {
  assert.match(basename(process.cwd()), /^sigilrail-standard-[a-zA-Z0-9]{6}$/);
  assert.ok(['seed', 'advance', 'repeat', 'verify'].includes(step));
  assert.ok(preflight('.'));
  assert.deepEqual(readdirSync('.'), [directory]);
  assert.ok(lstatSync(directory).isDirectory());
  if (native) {
    assert.equal(check('.', 'owner-profile'), 'user');
    assert.equal(check('.', 'probe'), '');
  }
  const seed = step === 'seed';
  const readOnly = step === 'verify';
  const previous = closedFiles(seed);
  const { DatabaseSync } = await import('node:sqlite');
  let opened = previous;
  const db = new DatabaseSync(file, { readOnly });
  const read = () => db.prepare('SELECT revision FROM sample LIMIT 2').all().map(row => row.revision);
  try {
    // No prepared file or ownership repair. The SQLite VFS creates the file.
    if (seed) opened = identity(file, 0n, 0n);
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=150');
    if (readOnly) {
      assert.deepEqual(read(), [3]);
      assert.equal(db.prepare('PRAGMA quick_check(1)').get().quick_check, 'ok');
    } else {
      db.exec('PRAGMA page_size=4096; PRAGMA synchronous=EXTRA');
      assert.equal(db.prepare('PRAGMA page_size').get().page_size, 4096);
      assert.equal(db.prepare('PRAGMA max_page_count=32').get().max_page_count, 32);
      assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 3);
      assert.equal(db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete');
      assert.equal(db.prepare('PRAGMA locking_mode=EXCLUSIVE').get().locking_mode, 'exclusive');
      db.exec('BEGIN EXCLUSIVE');
      if (seed) {
        db.exec('CREATE TABLE sample (revision INTEGER PRIMARY KEY CHECK(revision BETWEEN 1 AND 3)) STRICT; INSERT INTO sample VALUES(1)');
      } else {
        const expected = step === 'advance' ? 1 : 2;
        assert.deepEqual(read(), [expected]);
        db.exec('UPDATE sample SET revision=revision+1');
        assert.deepEqual(read(), [expected + 1]);
      }
      const live = inspectTransaction(seed, false, opened);
      db.exec('COMMIT');
      assert.deepEqual(inspectTransaction(seed, true, opened), live);
    }
  } finally { db.close(); }
  const current = closedFiles(false);
  assert.deepEqual(current, opened);
  process.stdout.write(JSON.stringify(current.map(String)));
}

if (step) {
  await worker();
} else {
  const root = mkdtempSync(join(tmpdir(), 'sigilrail-standard-'));
  try {
    if (!preflight(root)) {
      assert.deepEqual(readdirSync(root), []);
      console.error('Standard-account restart blocked: requires a loaded ordinary interactive Windows profile.');
      process.exitCode = 2;
    } else {
      if (native) assert.equal(check(root, 'init'), '');
      else mkdirSync(join(root, directory), { mode: 0o700 });
      let original;
      for (const phase of ['seed', 'advance', 'repeat', 'verify']) {
        const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning',
          fileURLToPath(import.meta.url), helper, phase], { ...options, timeout: 20_000, cwd: root });
        assert.ifError(result.error);
        assert.equal(result.status, 0, phase);
        assert.equal(result.stderr, '');
        const id = JSON.parse(result.stdout);
        assert.ok(Array.isArray(id) && id.length === 3 && id.every(n => typeof n === 'string' && /^-?\d+$/.test(n)));
        original ??= id;
        assert.deepEqual(id, original);
      }
      console.log(native
        ? 'NTFS: standard-account SQLite creation, bootstrap and two recreated journals and clean restart passed.'
        : 'SQLite control: creation, two live journals and clean restart passed; no Windows qualification.');
    }
  } finally { rmSync(root, { force: true, recursive: true, maxRetries: 3 }); }
}
