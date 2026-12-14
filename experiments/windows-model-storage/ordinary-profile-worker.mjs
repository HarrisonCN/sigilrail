// Private two-user CI worker. No accounts, secrets or files supplied by a user.
// Only the sealed bytes cross the controller pipe; never log helper data or errors.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';

const purposes = ['provider-vault', 'universal-keys'];
const root = import.meta.dirname;
const writer = join(root, 'ntfs-writer-qualification.exe');
const dpapi = join(root, 'dpapi-key-custody.exe');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
let stage = 10;

function call(exe, args, input = Buffer.alloc(0), timeout = 15_000) {
  const result = spawnSync(exe, args, { input, stdio: 'pipe', maxBuffer: 8_192, windowsHide: true, timeout });
  assert.ok(!result.error && result.signal === null);
  return result;
}

function output(result) {
  assert.ok(result.status === 0 && result.stderr.length === 0);
  return result.stdout;
}

function qualifyProfile({ name, sid }) {
  assert.match(name, /^siq[a-f0-9]{14}$/);
  assert.match(sid, /^S-1-5-21-\d+-\d+-\d+-\d+$/);
  const identity = output(call(join(process.env.SystemRoot, 'System32', 'whoami.exe'),
    ['/user', '/fo', 'csv', '/nh'])).toString().trim();
  assert.ok(identity.match(/^"[^"]+","(S-[0-9-]+)"$/)?.[1] === sid);
  // libuv consults GetUserProfileDirectoryW on this process token.
  const profile = userInfo();
  const home = profile.homedir;
  assert.ok(profile.username === name && home.toLowerCase() === 'c:\\users\\' + name);
  assert.ok(lstatSync(home).isDirectory() && realpathSync.native(home).toLowerCase() === home.toLowerCase());
  process.env.USERPROFILE = process.env.TMP = process.env.TEMP = home;
  assert.ok(output(call(writer, ['standard-profile'])).toString().trim() === 'standard');
}

function open(purpose, store, ciphertext) {
  const key = output(call(dpapi, ['open', purpose, store], ciphertext));
  assert.ok(key.length === 32);
  return key;
}

function probe(purpose, store, own, peer) {
  const create = own === undefined;
  const bytes = create ? output(call(dpapi, ['create', purpose, store])) : Buffer.from(own.blob, 'base64');
  assert.ok(bytes.length > 32 && bytes.length <= 4_096);
  if (!create) assert.ok(sha(bytes) === own.digest);
  const first = open(purpose, store, bytes);
  try {
    if (!create) {
      // The exact ciphertext that succeeded for the other SID is delivered
      // directly. A file ACL denial or missing helper cannot pass this check.
      const other = Buffer.from(peer.blob, 'base64');
      assert.ok(other.length > 32 && other.length <= 4_096 && sha(other) === peer.digest && !other.equals(bytes));
      const denied = call(dpapi, ['open', purpose, store], other);
      try {
        assert.ok(denied.status === 1 && denied.stdout.length === 0 &&
          denied.stderr.toString() === 'Windows model storage key custody unavailable\r\n');
      } finally { denied.stdout.fill(0); }
    }
    const again = open(purpose, store, bytes);
    try { assert.ok(timingSafeEqual(first, again)); } finally { again.fill(0); }
    return create ? { blob: bytes.toString('base64'), digest: sha(bytes) } : peer.digest;
  } finally { first.fill(0); }
}

async function run() {
  assert.ok(process.platform === 'win32' && process.arch === 'x64' && process.versions.node.startsWith('24.'));
  assert.ok(process.argv.length === 2 && process.cwd() === root);
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk.toString('utf8');
    assert.ok(input.length <= 32_768);
  }
  const task = JSON.parse(input.trim());
  stage = 11;
  qualifyProfile(task);
  const issue = task.mode === 'issue';
  assert.ok(issue || task.mode === 'verify');
  if (issue) {
    stage = 12;
    const restart = output(call(process.execPath, [join(root, 'sqlite-standard-restart.mjs'), writer], undefined, 100_000));
    assert.ok(restart.toString().trim() ===
      'NTFS: standard-account SQLite creation, bootstrap and two recreated journals and clean restart passed.');
  } else {
    assert.ok(task.own.length === 2 && task.peer.length === 2);
    assert.ok(task.own.every(Boolean) && task.peer.every(Boolean));
  }
  stage = 13;
  assert.match(task.store, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  const checks = purposes.map((p, i) => probe(p, task.store, task.own?.[i], task.peer?.[i]));
  process.stdout.write(JSON.stringify({ mode: task.mode, checks }));
}

run().catch(() => { process.exitCode = stage; });
