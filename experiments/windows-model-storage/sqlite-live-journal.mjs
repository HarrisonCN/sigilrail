// Test fixture only. No credentials, ciphertext, provider calls, or Gateway.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, lstatSync, mkdtempSync, openSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

function identity(file) {
  const stat = lstatSync(file, { bigint: true });
  assert.ok(stat.isFile() && stat.nlink === 1n && stat.ino !== 0n);
  return [stat.dev, stat.ino, stat.birthtimeNs];
}

// A fresh process must be blocked by the live exclusive writer and must see
// exactly the committed row after close. Never pass the expected result to it.
const script = fileURLToPath(import.meta.url);
function checkReader(dir, expected) {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, 'reader'], {
    cwd: dir, timeout: 3_000, maxBuffer: 1024, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, 'read-only fixture check failed: ' + expected);
  assert.equal(result.stderr.length, 0);
  assert.equal(result.stdout.toString('utf8'), String(expected));
}

function readFixture() {
  const dir = process.cwd();
  assert.ok(/^sigilrail-journal-control-[a-zA-Z0-9]{6}$/.test(basename(dir)) ||
    (basename(dir) === 'model-store' && /^sigilrail-live-journal-[a-zA-Z0-9]{6}$/.test(basename(dirname(dir)))));
  identity('fixture.sqlite');
  const db = new DatabaseSync('fixture.sqlite', { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=0');
    let rows;
    try { rows = db.prepare('SELECT revision FROM sample LIMIT 2').all(); }
    catch (error) {
      if (error.errcode === 5) return 'busy'; // SQLITE_BUSY only
      throw error;
    }
    assert.equal(rows.length, 1);
    assert.ok(rows[0].revision === 1 || rows[0].revision === 2);
    return String(rows[0].revision);
  } finally { db.close(); }
}

export function qualifyJournal(dir, inspectAutomatic, control) {
  const file = join(dir, 'fixture.sqlite');
  const journal = file + '-journal';
  const names = () => readdirSync(dir).filter(name => name !== 'writer.lock').sort();
  assert.deepEqual(names(), []);
  if (control) control.createDatabase();
  else closeSync(openSync(file, 'wx', 0o600));
  const fileId = identity(file);
  assert.equal(lstatSync(file).size, 0);

  function transaction(first, inspect, prepareJournal, commit) {
    assert.deepEqual(names(), ['fixture.sqlite']);
    assert.deepEqual(identity(file), fileId);
    if (prepareJournal) prepareJournal();
    const journalId = prepareJournal ? identity(journal) : undefined;
    if (journalId) assert.equal(lstatSync(journal).size, 0);
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA page_size=4096; PRAGMA synchronous=EXTRA; PRAGMA busy_timeout=150');
      assert.equal(db.prepare('PRAGMA page_size').get().page_size, 4096);
      assert.equal(db.prepare('PRAGMA max_page_count=32').get().max_page_count, 32);
      assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 3);
      assert.equal(db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete');
      assert.equal(db.prepare('PRAGMA locking_mode=EXCLUSIVE').get().locking_mode, 'exclusive');
      if (first) db.exec('BEGIN EXCLUSIVE; CREATE TABLE sample (revision INTEGER PRIMARY KEY CHECK(revision IN (1,2))) STRICT; INSERT INTO sample VALUES(1); COMMIT');
      const next = commit ?? 2;
      assert.equal(db.prepare('SELECT revision FROM sample').get().revision, next === 2 ? 1 : 2);
      db.exec('BEGIN EXCLUSIVE');
      db.prepare('UPDATE sample SET revision=?').run(next);
      assert.equal(db.prepare('SELECT revision FROM sample').get().revision, next);
      assert.deepEqual(names(), ['fixture.sqlite', 'fixture.sqlite-journal']);
      for (const [path, bound] of [[file, 131072], [journal, 262144]]) {
        const stat = lstatSync(path);
        assert.ok(stat.isFile() && stat.nlink === 1 && stat.size >= 4096 && stat.size <= bound);
      }
      if (commit !== undefined) {
        assert.ok(journalId);
        checkReader(dir, 'busy');
      }
      const live = identity(journal);
      if (journalId) assert.deepEqual(live, journalId);
      assert.deepEqual(identity(file), fileId);
      // Must run synchronously while SQLite owns both files, before either outcome.
      assert.equal(inspect(journal), undefined);
      assert.deepEqual(identity(journal), live);
      if (commit !== undefined) {
        db.exec('COMMIT');
        assert.deepEqual(identity(journal), journalId);
        assert.deepEqual(identity(file), fileId);
        assert.equal(inspect(journal), undefined);
      } else {
        db.exec('ROLLBACK');
        assert.equal(db.prepare('SELECT revision FROM sample').get().revision, 1);
      }
    } finally { db.close(); }
    assert.deepEqual(names(), ['fixture.sqlite']);
    assert.deepEqual(identity(file), fileId);
    if (commit !== undefined) {
      control.inspectDatabase();
      checkReader(dir, commit);
      assert.deepEqual(names(), ['fixture.sqlite']);
      assert.deepEqual(identity(file), fileId);
    }
  }

  transaction(true, inspectAutomatic);
  if (control) {
    // A prepared file and a newly SQLite-created journal are different claims.
    transaction(false, control.inspectPrepared, control.createJournal);
    transaction(false, inspectAutomatic);
    // Only on the initialized fixture. Each clean open needs a fresh,
    // create-only journal. Never repair or replace an existing journal.
    for (const revision of [2, 1]) {
      control.inspectDatabase();
      transaction(false, control.inspectCommit, control.createJournal, revision);
    }
  }
}

// Portable control validates the actual journal lifetime, not NTFS security.
if (process.argv[1] === script && process.argv[2] === 'reader') {
  try { process.stdout.write(readFixture()); } catch { process.exitCode = 1; }
} else if (process.argv[1] === script) {
  const dir = mkdtempSync(join(tmpdir(), 'sigilrail-journal-control-'));
  try {
    const create = name => closeSync(openSync(join(dir, name), 'wx', 0o600));
    const inspect = file => { identity(file); };
    qualifyJournal(dir, journal => {
      console.log('Live rollback journal bytes:', lstatSync(journal).size);
    }, {
      createDatabase: () => create('fixture.sqlite'),
      createJournal: () => create('fixture.sqlite-journal'),
      inspectPrepared: inspect, inspectCommit: inspect,
      inspectDatabase: () => inspect(join(dir, 'fixture.sqlite')),
    });
  } finally { rmSync(dir, { force: true, recursive: true, maxRetries: 3 }); }
  console.log('SQLite rollback and close control passed (no NTFS or DPAPI qualification).');
  console.log('Portable prepared journal: two commits, exclusive contention and fresh-process reads passed.');
}
