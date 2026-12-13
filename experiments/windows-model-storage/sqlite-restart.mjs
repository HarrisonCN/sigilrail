// Test driver only. A supplied loadKey must return a fresh, disposable 32-byte buffer.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const worker = fileURLToPath(new URL('./sqlite-restart-worker.mjs', import.meta.url));
const digest = value => createHash('sha256').update(value).digest();

export async function qualifyRestart(store, loadKey, otherKey) {
  const cwd = mkdtempSync(join(tmpdir(), 'sigilrail-restart-'));
  const file = join(cwd, 'fixture.sqlite');
  const first = randomBytes(32), second = randomBytes(32);
  const original = digest(first), replacement = digest(second);
  const args = (mode, id = store) => ['--disable-warning=ExperimentalWarning', worker, mode, id];
  function input(pin, payload, key = loadKey()) {
    try {
      assert.equal(key.length, 32);
      return Buffer.concat([key, pin, payload]);
    } finally { key.fill(0); }
  }
  function check(accept, pin, {mode = 'probe', id = store, key, directory = cwd} = {}) {
    const frame = input(pin, mode === 'init' ? first : Buffer.alloc(32), key);
    try {
      const r = spawnSync(process.execPath, args(mode, id), {
        cwd:directory, input:frame, timeout:10_000, maxBuffer:1024, windowsHide:true,
      });
      assert.ifError(r.error);
      assert.equal(r.status, accept ? 0 : 1, mode + (accept ? ' should succeed' : ' should refuse'));
      assert.equal(r.stdout.length + r.stderr.length, 0, 'worker leaked diagnostics');
    } finally { frame.fill(0); }
  }
  // Never overwrite the live fixture by path. Each negative control gets a
  // fresh, create-only copy under the driver's private temporary directory.
  function rejectSnapshot(bytes, validPin, mutation) {
    const directory = mkdtempSync(join(cwd, 'sigilrail-restart-'));
    try {
      const copy = join(directory, 'fixture.sqlite');
      writeFileSync(copy, bytes, {flag:'wx', mode:0o600});
      check(true, validPin, {directory}); // Prove the snapshot is readable first.
      if (mutation) {
        const db = new DatabaseSync(copy);
        try { db.exec(mutation); } finally { db.close(); }
      }
      check(false, replacement, {directory});
      check(true, replacement); // The committed original is still intact.
    } finally { rmSync(directory, {force:true, recursive:true, maxRetries:3}); }
  }
  function inspectDisk() {
    const key = loadKey();
    try {
      for (const name of readdirSync(cwd)) {
        const bytes = readFileSync(join(cwd, name));
        assert.ok(!bytes.includes(key) && !bytes.includes(first) && !bytes.includes(second), 'unexpected cleartext');
      }
    } finally { key.fill(0); }
  }
  async function interrupt(mode) {
    const frame = input(original, second);
    const writer = spawn(process.execPath, args(mode), {cwd, windowsHide:true, stdio:['pipe','pipe','pipe']});
    const closed = once(writer, 'close');
    try {
      writer.stdin.end(frame);
      const [marker] = await Promise.race([
        once(writer.stdout, 'data', {signal:AbortSignal.timeout(10_000)}),
        closed.then(() => assert.fail('writer exited before interruption')),
      ]);
      assert.ok(marker.length === 1 && marker.toString() === (mode === 'stage' ? 'S' : 'C'));
      const rival = new DatabaseSync(file);
      try {
        assert.throws(() => rival.exec('BEGIN EXCLUSIVE'), e => e.errcode === 5); // SQLITE_BUSY
      } finally { rival.close(); }
    } finally {
      const killed = writer.kill('SIGKILL');
      const [code, signal] = await closed;
      frame.fill(0);
      assert.ok(killed && (signal === 'SIGKILL' || (process.platform === 'win32' && code === 1)));
    }
    inspectDisk();
  }
  try {
    check(false, original);
    assert.ok(!existsSync(file), 'probe created a missing store');
    check(true, original, {mode:'init'});
    check(false, original, {mode:'init'});
    check(true, original);
    check(false, original, {key:otherKey()});
    check(false, original, {id:randomUUID()});
    const prior = readFileSync(file);
    await interrupt('stage');
    check(true, original);
    check(false, replacement);
    await interrupt('commit');
    check(true, replacement);
    check(false, original);

    // One-sided rollback is detected only because the parent retained the expected pin.
    const committed = readFileSync(file);
    rejectSnapshot(prior, original);
    for (const mutation of ['UPDATE sample SET revision=1', 'UPDATE sample SET tag=zeroblob(16)', 'DELETE FROM sample']) {
      rejectSnapshot(committed, replacement, mutation);
    }
    unlinkSync(file);
    check(false, replacement);
    assert.ok(!existsSync(file));
  } finally {
    first.fill(0);
    second.fill(0);
    rmSync(cwd, {force:true, recursive:true, maxRetries:3});
  }
}

// Portable control exercises only SQLite and AES-GCM; never used as a DPAPI fallback.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const key = randomBytes(32);
  try { await qualifyRestart(randomUUID(), () => Buffer.from(key), () => randomBytes(32)); }
  finally { key.fill(0); }
  console.log('Portable SQLite/AES-GCM process interruption control passed (no DPAPI).');
}
