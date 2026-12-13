// Test fixture only. No credentials, ciphertext, provider calls, or Gateway.
import assert from 'node:assert/strict';
import { closeSync, lstatSync, mkdtempSync, openSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

function identity(file) {
  const stat = lstatSync(file, { bigint: true });
  assert.ok(stat.isFile() && stat.nlink === 1n && stat.ino !== 0n);
  return [stat.dev, stat.ino, stat.birthtimeNs];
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

  function transaction(first, inspect, prepareJournal) {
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
      assert.equal(db.prepare('SELECT revision FROM sample').get().revision, 1);
      db.exec('BEGIN EXCLUSIVE; UPDATE sample SET revision=2');
      assert.equal(db.prepare('SELECT revision FROM sample').get().revision, 2);
      assert.deepEqual(names(), ['fixture.sqlite', 'fixture.sqlite-journal']);
      for (const [path, bound] of [[file, 131072], [journal, 262144]]) {
        const stat = lstatSync(path);
        assert.ok(stat.isFile() && stat.nlink === 1 && stat.size >= 4096 && stat.size <= bound);
      }
      const live = identity(journal);
      if (journalId) assert.deepEqual(live, journalId);
      assert.deepEqual(identity(file), fileId);
      // Must run synchronously before rollback while SQLite owns both files.
      assert.equal(inspect(journal), undefined);
      assert.deepEqual(identity(journal), live);
      db.exec('ROLLBACK');
      assert.equal(db.prepare('SELECT revision FROM sample').get().revision, 1);
    } finally { db.close(); }
    assert.deepEqual(names(), ['fixture.sqlite']);
    assert.deepEqual(identity(file), fileId);
  }

  transaction(true, inspectAutomatic);
  if (control) {
    // A prepared file and a newly SQLite-created journal are different claims.
    transaction(false, control.inspectPrepared, control.createJournal);
    transaction(false, inspectAutomatic);
  }
}

// Portable control validates the actual journal lifetime, not NTFS security.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = mkdtempSync(join(tmpdir(), 'sigilrail-journal-control-'));
  try {
    qualifyJournal(dir, journal => {
      console.log('Live rollback journal bytes:', lstatSync(journal).size);
    });
  } finally { rmSync(dir, { force: true, recursive: true, maxRetries: 3 }); }
  console.log('SQLite rollback and close control passed (no NTFS or DPAPI qualification).');
}
