// Test fixture only. No credentials, ciphertext, provider calls, or Gateway.
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

function fileIdentity(stat) {
  assert.ok(stat.isFile() && stat.nlink === 1n && stat.ino !== 0n);
  return [stat.dev, stat.ino, stat.birthtimeNs];
}

function identity(file) {
  return fileIdentity(lstatSync(file, { bigint: true }));
}

// Verify the descriptor that supplies the bytes, not just an earlier stat
// of the name. Never read more than the bounded fixture size at open.
function snapshot(path, expectedId, budget) {
  const flags = process.platform === 'win32' ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(path, flags);
  try {
    const inspect = () => {
      const stat = fstatSync(fd, { bigint: true });
      assert.deepEqual(fileIdentity(stat), expectedId, 'unexpected snapshot identity');
      assert.deepEqual(identity(path), expectedId);
      assert.ok(stat.size >= 4096n && stat.size <= BigInt(budget), 'snapshot size outside budget');
      return [Number(stat.size), stat.mtimeNs];
    };
    const before = inspect();
    const bytes = Buffer.alloc(before[0]);
    assert.equal(readSync(fd, bytes, 0, bytes.length, 0), bytes.length);
    assert.deepEqual(inspect(), before);
    return bytes;
  } finally { closeSync(fd); }
}

// A fresh process must be blocked by the live exclusive writer and must see
// exactly the committed row after close. Never pass the expected result to it.
const script = fileURLToPath(import.meta.url);
function checkReader(dir, expected, inspected) {
  const args = inspected ? ['recover', ...inspected] : ['reader'];
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], {
    cwd: dir, timeout: 3_000, maxBuffer: 1024, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, args[0] + ' fixture check failed: ' + expected);
  assert.equal(result.stderr.length, 0);
  assert.equal(result.stdout.toString('utf8'), String(expected));
}

function checkFixtureDirectory() {
  const dir = process.cwd();
  assert.ok(/^sigilrail-journal-control-[a-zA-Z0-9]{6}$/.test(basename(dir)) ||
    (basename(dir) === 'model-store' && /^sigilrail-live-journal-[a-zA-Z0-9]{6}$/.test(basename(dirname(dir)))));
  identity('fixture.sqlite');
}

const digest = (id, bytes) => createHash('sha256').update(id.join(':') + '\n').update(bytes).digest('hex');

function readFixture(recover) {
  checkFixtureDirectory();
  if (recover) {
    // Bind this writable open to the two non-secret files just inspected in
    // the parent. This comparison is not an independent trust anchor.
    const fileId = identity('fixture.sqlite');
    const journalId = identity('fixture.sqlite-journal');
    assert.equal(digest(fileId, snapshot('fixture.sqlite', fileId, 131072)), process.argv[3]);
    assert.equal(digest(journalId, snapshot('fixture.sqlite-journal', journalId, 262144)), process.argv[4]);
  }
  const db = new DatabaseSync('fixture.sqlite', { readOnly: !recover });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0');
    if (recover) {
      db.exec('PRAGMA synchronous=EXTRA; PRAGMA locking_mode=EXCLUSIVE');
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } else db.exec('PRAGMA query_only=ON');
    let rows;
    try { rows = db.prepare('SELECT revision FROM sample LIMIT 2').all(); }
    catch (error) {
      if (!recover && error.errcode === 5) return 'busy'; // SQLITE_BUSY only
      if (!recover && error.errcode === 776) return 'hot'; // SQLITE_READONLY_ROLLBACK only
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

// Exercise the initialized two-page fixture, not first use. A simple UPDATE
// could stay in cache, so force eviction and check the actual spill below.
async function spill() {
  assert.ok(process.send);
  checkFixtureDirectory();
  identity('fixture.sqlite-journal');
  assert.equal(lstatSync('fixture.sqlite-journal').size, 0);
  const db = new DatabaseSync('fixture.sqlite');
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=EXTRA; PRAGMA busy_timeout=150; PRAGMA cache_size=3; PRAGMA cache_spill=ON');
    assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 3);
    assert.equal(db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete');
    assert.equal(db.prepare('PRAGMA locking_mode=EXCLUSIVE').get().locking_mode, 'exclusive');
    assert.equal(db.prepare('PRAGMA max_page_count=32').get().max_page_count, 32);
    db.exec('BEGIN EXCLUSIVE');
    assert.equal(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='sample'").get().rootpage, 2);
    assert.equal(db.prepare('UPDATE sample SET revision=2 WHERE revision=1').run().changes, 1);
    db.exec('CREATE TABLE spill(payload BLOB NOT NULL) STRICT');
    for (let i = 0; i < 12; i++) db.exec('INSERT INTO spill VALUES(zeroblob(3000))');
    assert.equal(db.prepare('SELECT revision FROM sample').get().revision, 2);
    assert.ok(db.isTransaction);
    process.send('staged');
    await new Promise(resolve => setTimeout(resolve, 15_000));
    assert.fail('parent did not interrupt the writer');
  } finally { db.close(); }
}

export async function qualifyHotJournal(dir, control) {
  const file = join(dir, 'fixture.sqlite');
  const journal = file + '-journal';
  const names = () => readdirSync(dir).filter(name => name !== 'writer.lock').sort();
  assert.deepEqual(names(), ['fixture.sqlite']);
  control.inspectDatabase();
  const fileId = identity(file);
  const readDatabase = () => snapshot(file, fileId, 131072);
  const committed = readDatabase();
  assert.equal(committed.length, 8192);
  control.createJournal();
  const journalId = identity(journal);
  const readJournal = () => snapshot(journal, journalId, 262144);
  // Neither another real fixture identity nor too small a read budget may
  // authorize reading this database. No manipulation of either file needed.
  assert.throws(() => snapshot(file, journalId, 131072), /unexpected snapshot identity/);
  assert.throws(() => snapshot(file, fileId, 4096), /snapshot size outside budget/);
  function inspectBoth() {
    assert.deepEqual(names(), ['fixture.sqlite', 'fixture.sqlite-journal']);
    assert.deepEqual(identity(file), fileId);
    assert.deepEqual(identity(journal), journalId);
    const bytes = lstatSync(journal).size;
    assert.ok(bytes >= 4096 && bytes <= 262144);
    assert.ok(lstatSync(file).size <= 131072);
    assert.equal(control.inspectLive(), undefined);
  }

  const child = fork(script, ['spill'], {
    cwd: dir, execArgv: ['--disable-warning=ExperimentalWarning'], windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const closed = once(child, 'close');
  try {
    const [stage] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(10_000) }),
      closed.then(() => assert.fail('writer exited before interruption')),
    ]);
    assert.equal(stage, 'staged');
    checkReader(dir, 'busy');
    inspectBoth();
  } finally {
    const killed = child.kill('SIGKILL');
    const [code, signal] = await closed;
    assert.ok(killed && (signal === 'SIGKILL' || (process.platform === 'win32' && code === 1)));
  }

  // Inspect *before* opening any SQLite connection that can recover. Require
  // a changed pre-existing sample page, not just file growth or a sidecar.
  inspectBoth();
  const dirty = readDatabase();
  assert.ok(dirty.length > committed.length);
  assert.ok(!dirty.subarray(4096, 8192).equals(committed.subarray(4096)));
  const hot = readJournal();
  assert.equal(hot.subarray(0, 8).toString('hex'), 'd9d505f920a163d7');
  assert.equal(hot.readUInt32BE(16), 2); // Original page count.
  assert.equal(hot.readUInt32BE(24), 4096);
  checkReader(dir, 'hot');
  inspectBoth();
  assert.ok(hot.equals(readJournal()) && dirty.equals(readDatabase()));
  checkReader(dir, 1, [digest(fileId, dirty), digest(journalId, hot)]);
  assert.deepEqual(names(), ['fixture.sqlite']);
  assert.deepEqual(identity(file), fileId);
  control.inspectDatabase();
  assert.ok(committed.equals(readDatabase()), 'rollback must restore every committed byte');
  checkReader(dir, 1);
}

// Portable control validates the actual journal lifetime, not NTFS security.
if (process.argv[1] === script && process.argv[2] === 'spill') {
  try { await spill(); } catch { process.exitCode = 1; }
} else if (process.argv[1] === script && ['reader', 'recover'].includes(process.argv[2])) {
  try { process.stdout.write(readFixture(process.argv[2] === 'recover')); } catch { process.exitCode = 1; }
} else if (process.argv[1] === script) {
  const dir = mkdtempSync(join(tmpdir(), 'sigilrail-journal-control-'));
  try {
    const create = name => closeSync(openSync(join(dir, name), 'wx', 0o600));
    const inspect = file => { identity(file); };
    const control = {
      createDatabase: () => create('fixture.sqlite'),
      createJournal: () => create('fixture.sqlite-journal'),
      inspectPrepared: inspect, inspectCommit: inspect,
      inspectDatabase: () => inspect(join(dir, 'fixture.sqlite')),
      inspectLive: () => inspect(join(dir, 'fixture.sqlite-journal')),
    };
    qualifyJournal(dir, journal => {
      console.log('Live rollback journal bytes:', lstatSync(journal).size);
    }, control);
    await qualifyHotJournal(dir, control);
  } finally { rmSync(dir, { force: true, recursive: true, maxRetries: 3 }); }
  console.log('SQLite rollback and close control passed (no NTFS or DPAPI qualification).');
  console.log('Portable prepared journal: two commits, exclusive contention and fresh-process reads passed.');
  console.log('Portable forced spill: interruption, read-only rollback refusal and exact recovery passed.');
}
