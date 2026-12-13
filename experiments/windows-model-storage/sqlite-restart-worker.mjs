// Disposable single-row qualification only. No CLI, provider secrets or production schema.
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const file = 'fixture.sqlite';
const schema = 'CREATE TABLE sample (revision INTEGER PRIMARY KEY CHECK(revision IN (1,2)), nonce BLOB NOT NULL CHECK(length(nonce)=12), tag BLOB NOT NULL CHECK(length(tag)=16), body BLOB NOT NULL CHECK(length(body)=32)) STRICT';
function requireValid(value) {
  if (!value) throw new Error('Rejected fixture');
}

function verify(db, key, aad, expected) {
  const rows = db.prepare('SELECT revision,nonce,tag,body FROM sample LIMIT 2').all();
  requireValid(rows.length === 1);
  const {revision, nonce, tag, body} = rows[0];
  requireValid((revision === 1 || revision === 2) && nonce.length === 12 && tag.length === 16 && body.length === 32);
  const cipher = createDecipheriv('aes-256-gcm', key, nonce, {authTagLength: 16});
  cipher.setAAD(aad(revision));
  cipher.setAuthTag(tag);
  const clear = cipher.update(body);
  try {
    cipher.final(); // Authenticate before using any plaintext.
    requireValid(timingSafeEqual(createHash('sha256').update(clear).digest(), expected));
  } finally { clear.fill(0); }
  return revision;
}

async function run(frame) {
  const [mode, store] = process.argv.slice(2);
  requireValid(/^sigilrail-restart-[a-zA-Z0-9]{6}$/.test(basename(process.cwd())));
  requireValid(['init','probe','stage','commit'].includes(mode) && /^[0-9a-f-]{36}$/.test(store));
  // The trusted parent writes exactly one 96-byte frame through a private pipe.
  let offset = 0;
  for await (const chunk of process.stdin) {
    try {
      requireValid(offset + chunk.length <= frame.length);
      offset += chunk.copy(frame, offset);
    } finally { chunk.fill(0); }
  }
  requireValid(offset === frame.length);
  const key = frame.subarray(0,32), expected = frame.subarray(32,64), payload = frame.subarray(64);
  const aad = revision => Buffer.from(JSON.stringify(['sigilrail:qualification:provider-vault', 1, store, revision]));
  if (mode === 'init') closeSync(openSync(file, 'wx', 0o600));
  const stat = lstatSync(file);
  requireValid(stat.isFile() && stat.nlink === 1 && stat.size <= 131072 && (mode === 'init' || stat.size > 0));
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=EXTRA; PRAGMA busy_timeout=150; PRAGMA locking_mode=EXCLUSIVE');
    requireValid(db.prepare('PRAGMA journal_mode').get().journal_mode === 'delete');
    requireValid(db.prepare('PRAGMA synchronous').get().synchronous === 3);
    const page = db.prepare('PRAGMA page_size').get().page_size;
    requireValid(page >= 512 && page <= 65536);
    db.exec('PRAGMA max_page_count=' + Math.floor(131072 / page));
    db.exec('BEGIN EXCLUSIVE');
    if (mode === 'init') db.exec(schema);
    else {
      const objects = db.prepare('SELECT sql FROM sqlite_schema LIMIT 2').all();
      requireValid(objects.length === 1 && objects[0].sql === schema);
      const old = verify(db, key, aad, expected);
      if (mode === 'probe') {
        db.exec('COMMIT');
        return;
      }
      requireValid(old === 1);
      db.exec('DELETE FROM sample');
    }
    const revision = mode === 'init' ? 1 : 2;
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad(revision));
    const body = Buffer.concat([cipher.update(payload), cipher.final()]);
    db.prepare('INSERT INTO sample VALUES (?,?,?,?)').run(revision, nonce, cipher.getAuthTag(), body);
    verify(db, key, aad, createHash('sha256').update(payload).digest());
    frame.fill(0);
    if (mode !== 'stage') db.exec('COMMIT');
    if (mode !== 'init') {
      // The parent kills this process while the database is still open.
      process.stdout.write(mode === 'stage' ? 'S' : 'C');
      await new Promise(resolve => setTimeout(resolve, 30_000));
      process.exit(93); // Missing interruption must never count as a successful test.
    }
  } finally { db.close(); }
}

const frame = Buffer.alloc(96);
try { await run(frame); }
catch { process.exitCode = 1; }
finally { frame.fill(0); }
