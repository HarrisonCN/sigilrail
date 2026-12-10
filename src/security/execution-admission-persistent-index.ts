/** Offline signed-history projection. No admission, activation, or startup authorization. */
import { closeSync, fsyncSync, lstatSync, openSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadSqlite, type SqliteDatabase } from '../monitor/audit.js';
import { databasePath, requireRollbackJournal } from './durable-trust.js';
import { z } from 'zod';
import { executionAdmissionFloorV2, MAX_V2_ADMISSIONS, type ExecutionAdmissionFloor } from './execution-admission.js';
import { readExecutionAdmissionV2CheckpointEntries, readExecutionAdmissionV2IndexEntries, type ExecutionAdmissionV2Store } from './execution-admission-v2.js';
import { readDetachedArchive } from './execution-admission-archive.js';
import { canonical } from './pq-documents.js';
import { digestHex, hash } from './witness-v2.js';

const nodesDdl = 'CREATE TABLE nodes(digest TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID';
const rootDdl = 'CREATE TABLE root(id INTEGER PRIMARY KEY CHECK(id = 1), value TEXT NOT NULL) STRICT';
const leaf = z.object({
  kind: z.literal('leaf'), operationKey: digestHex, receiptDigest: digestHex,
  sequence: z.number().int().min(1).max(MAX_V2_ADMISSIONS),
}).strict();
const split = z.number().int().min(0).max(255);
const branch = z.object({ kind: z.literal('branch'), bit: split, left: digestHex, right: digestHex }).strict();
const nodeSchema = z.discriminatedUnion('kind', [leaf, branch]);
export const persistentAdmissionRoot = z.object({
  format: z.literal(1), admissionRoot: digestHex, migrationDigest: digestHex, head: executionAdmissionFloorV2, treeRoot: digestHex,
}).strict();
type Node = z.infer<typeof nodeSchema>;
type Leaf = z.infer<typeof leaf>;
type Root = z.infer<typeof persistentAdmissionRoot>;
type Step = { bit: number; sibling: string };

const nodeHash = (node: Node) => hash({ domain: 'sigilrail-admission-patricia-node:v1', node });
export const persistentAdmissionRootPin = (root: Root) => hash({ domain: 'sigilrail-admission-patricia-root:v1', root });
const right = (key: string, bit: number) => Boolean(parseInt(key[bit >> 2]!, 16) & (8 >> (bit & 3)));
const parent = (key: string, bit: number, child: string, sibling: string): Node =>
  right(key, bit) ? { kind: 'branch', bit, left: sibling, right: child } : { kind: 'branch', bit, left: child, right: sibling };

function open(file: string, mode: 'create' | 'update' | 'read') {
  const sqlite = loadSqlite();
  if (!sqlite) throw new Error('Built-in SQLite is unavailable');
  const path = databasePath(file, mode === 'create');
  const check = () => {
    const f = lstatSync(path);
    if (!f.isFile() || f.uid !== process.getuid?.() || (f.mode & 0o077) || f.nlink !== 1 || f.size > 8 * 1024 * 1024) {
      throw new Error('Persistent admission index file is not private or exceeds its budget');
    }
    return f;
  };
  const initial = check();
  const db = new sqlite.DatabaseSync(path, { readOnly: mode === 'read' });
  try {
    const current = check();
    if (initial.ino !== current.ino || initial.dev !== current.dev) throw new Error('Persistent admission index file changed');
    db.exec('PRAGMA trusted_schema = OFF');
    requireRollbackJournal(db);
    if (mode === 'create') db.exec('PRAGMA page_size = 4096');
    else if (db.prepare('PRAGMA page_size').all()[0]?.page_size !== 4096) throw new Error('Unexpected persistent index page size');
    if (mode !== 'read') db.exec('PRAGMA synchronous = EXTRA; PRAGMA max_page_count = 2048');
    return db;
  } catch (e) { db.close(); throw e; }
}

function getRoot(db: SqliteDatabase, expected: string) {
  const schema = db.prepare('SELECT type, CASE WHEN length(sql) <= 256 THEN sql END AS sql FROM sqlite_schema ORDER BY name LIMIT 3').all();
  if (schema.length !== 2 || schema.some((row, i) => row.type !== 'table' || row.sql !== [nodesDdl, rootDdl][i])) {
    throw new Error('Unexpected persistent admission index schema');
  }
  const row = db.prepare('SELECT value FROM root WHERE id = 1 AND length(CAST(value AS BLOB)) <= 1024').all()[0];
  const root = persistentAdmissionRoot.parse(JSON.parse(String(row?.value)));
  if (persistentAdmissionRootPin(root) !== digestHex.parse(expected)) throw new Error('Persistent admission index pin mismatch');
  return root;
}

function reader(db: SqliteDatabase) {
  const select = db.prepare('SELECT value FROM nodes WHERE digest = ? AND length(CAST(value AS BLOB)) <= 256');
  function get(digest: string) {
    const row = select.all(digest)[0];
    if (!row) throw new Error('Missing persistent admission index node');
    const node = nodeSchema.parse(JSON.parse(String(row.value)));
    if (nodeHash(node) !== digest) throw new Error('Persistent admission index node digest mismatch');
    return node;
  }
  function trace(treeRoot: string, key: string) {
    const path: Array<Step & { digest: string }> = [];
    let digest = treeRoot, previous = -1;
    for (;;) {
      const node = get(digest);
      if (node.kind === 'leaf') {
        if (path.some(x => right(key, x.bit) !== right(node.operationKey, x.bit))) {
          throw new Error('Persistent admission index routing mismatch');
        }
        return { terminal: node, path };
      }
      if (node.bit <= previous || node.left === node.right) throw new Error('Invalid persistent admission index branch');
      previous = node.bit;
      const goRight = right(key, node.bit);
      path.push({ bit: node.bit, sibling: goRight ? node.left : node.right, digest });
      digest = goRight ? node.right : node.left;
    }
  }
  function verifyComplete(root: Root) {
    // The independently pinned tree has one leaf per receipt and N-1 branches.
    // Rehash every reachable node, including siblings outside the append paths.
    const expected = 2 * root.head.sequence - 1;
    const pending = [root.treeRoot], seen = new Set<string>();
    while (pending.length) {
      const digest = pending.pop()!;
      if (seen.has(digest) || seen.size >= expected) throw new Error('Invalid persistent admission index topology');
      seen.add(digest);
      const node = get(digest);
      if (node.kind === 'branch') pending.push(node.left, node.right);
    }
    if (seen.size !== expected || db.prepare('SELECT count(*) AS total FROM nodes').all()[0]?.total !== expected) {
      throw new Error('Incomplete or unexpected persistent admission index nodes');
    }
  }
  return { trace, verifyComplete };
}

/** Build only from complete signed history at the separately retained exact receipt head.
 * Update requires a second, separately retained pin for the previous trusted projection.
 * The SQLite rows and root advance together; the source receipt database is not written.
 */
export function projectPersistentAdmissionIndex(
  file: string, source: ExecutionAdmissionV2Store, head: ExecutionAdmissionFloor, previousPin?: string,
) {
  if (resolve(file) === resolve(source.db)) throw new Error('Persistent admission index must not use the admission source path');
  const history = readExecutionAdmissionV2IndexEntries(source, head);
  return project(file, history, previousPin);
}

/** Authority-side, create-only reconstruction. Neither a writer-provided tree nor a prior local root is trusted. */
export function rebuildAdmissionCheckpointIndex(
  file: string, source: ExecutionAdmissionV2Store, head: ExecutionAdmissionFloor, predecessor?: ExecutionAdmissionFloor,
) {
  if (resolve(file) === resolve(source.db)) throw new Error('Checkpoint index must not use the admission source path');
  const history = readExecutionAdmissionV2CheckpointEntries(source, head, predecessor);
  return { ...project(file, history), physicalCatalog: history.physicalCatalog };
}

/** Stage only from an authority-verified tail. The trusted prior file remains untouched. */
export function stageAdmissionCheckpointIndex(
  candidate: string, retained: string, sourcePath: string, previous: Root,
  history: ReturnType<typeof readExecutionAdmissionV2IndexEntries>,
) {
  if (resolve(candidate) === resolve(retained) || resolve(candidate) === resolve(sourcePath) || resolve(retained) === resolve(sourcePath)) {
    throw new Error('Checkpoint candidate, retained index and admission source require distinct paths');
  }
  const priorPin = persistentAdmissionRootPin(previous);
  // Same bounded private snapshot as detached archives; refuses any SQLite sidecars.
  const snapshot = readDetachedArchive(retained);
  const target = databasePath(candidate, true);
  const fd = openSync(target, 'r+');
  try { writeFileSync(fd, snapshot); fsyncSync(fd); } finally { closeSync(fd); }
  return project(candidate, history, priorPin, previous.head);
}

function project(file: string, history: ReturnType<typeof readExecutionAdmissionV2IndexEntries>, previousPin?: string,
  tailPrior?: ExecutionAdmissionFloor,
) {
  const db = open(file, previousPin === undefined ? 'create' : 'update');
  try {
    db.exec('BEGIN IMMEDIATE');
    if (previousPin === undefined) db.exec(nodesDdl + '; ' + rootDdl);
    const prior = previousPin === undefined ? undefined : getRoot(db, previousPin);
    if (prior && (prior.admissionRoot !== history.admissionRoot || prior.migrationDigest !== history.migrationDigest ||
      (tailPrior ? canonical(tailPrior) !== canonical(prior.head) :
        history.entries[prior.head.sequence - 1]?.receiptDigest !== prior.head.digest))) {
      throw new Error('Persistent admission index history does not extend the retained root');
    }
    let treeRoot = prior?.treeRoot;
    const { trace, verifyComplete } = reader(db);
    if (prior && tailPrior) verifyComplete(prior);
    const insert = db.prepare('INSERT INTO nodes(digest, value) VALUES (?, ?)');
    const erase = db.prepare('DELETE FROM nodes WHERE digest = ?');
    const put = (node: Node) => {
      const digest = nodeHash(node);
      insert.run(digest, canonical(node));
      return digest;
    };
    const entries = tailPrior ? history.entries : history.entries.slice(prior?.head.sequence ?? 0);
    for (const entry of entries) {
      if (!treeRoot) { treeRoot = put({ kind: 'leaf', ...entry }); continue; }
      const { terminal, path } = trace(treeRoot, entry.operationKey);
      if (terminal.operationKey === entry.operationKey) throw new Error('Duplicate persistent admission index key');
      let bit = 0;
      while (right(terminal.operationKey, bit) === right(entry.operationKey, bit)) bit++;
      const end = path.findIndex(x => x.bit > bit);
      const replace = end === -1 ? path : path.slice(0, end);
      const sibling = end === -1 ? nodeHash(terminal) : path[end]!.digest;
      let next = put(parent(entry.operationKey, bit, put({ kind: 'leaf', ...entry }), sibling));
      for (const old of replace.reverse()) {
        next = put(parent(entry.operationKey, old.bit, next, old.sibling));
        erase.run(old.digest);
      }
      treeRoot = next;
    }
    const root = persistentAdmissionRoot.parse({ format: 1, admissionRoot: history.admissionRoot, migrationDigest: history.migrationDigest, head: history.head, treeRoot });
    db.prepare('INSERT INTO root(id, value) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value = excluded.value').run(canonical(root));
    db.exec('COMMIT');
    return { root, pin: persistentAdmissionRootPin(root), inserted: entries.length };
  } finally { db.close(); }
}

export function provePersistentAdmissionIndex(file: string, expectedPin: string, operationKey: string) {
  const key = digestHex.parse(operationKey);
  const db = open(file, 'read');
  try {
    db.exec('BEGIN');
    const root = getRoot(db, expectedPin);
    const { terminal, path } = reader(db).trace(root.treeRoot, key);
    return { root, proof: { terminal, path: path.map(({ bit, sibling }) => ({ bit, sibling })) } };
  } finally { db.close(); }
}

/** A terminal with a different key proves absence only at this separately trusted exact root. */
export function verifyPersistentAdmissionIndex(expectedPin: string, operationKey: string, value: unknown) {
  const key = digestHex.parse(operationKey);
  const input = value as { proof?: { path?: unknown } } | undefined;
  if (!Array.isArray(input?.proof?.path) || input.proof.path.length > 256) throw new Error('Invalid persistent admission index proof size');
  const { root, proof: { terminal, path } } = z.object({
    root: persistentAdmissionRoot, proof: z.object({ terminal: leaf, path: z.array(z.object({ bit: split, sibling: digestHex }).strict()).max(256) }).strict(),
  }).strict().parse(value);
  if (persistentAdmissionRootPin(root) !== digestHex.parse(expectedPin)) throw new Error('Persistent admission index pin mismatch');
  if (terminal.sequence > root.head.sequence ||
      (terminal.sequence === root.head.sequence && terminal.receiptDigest !== root.head.digest)) {
    throw new Error('Invalid persistent admission index receipt sequence or terminal digest');
  }
  let digest = nodeHash(terminal);
  for (let i = path.length - 1; i >= 0; i--) {
    const { bit, sibling } = path[i]!;
    if ((i > 0 && path[i - 1]!.bit >= bit) || right(key, bit) !== right(terminal.operationKey, bit) || sibling === digest) {
      throw new Error('Invalid persistent admission index proof path');
    }
    digest = nodeHash(parent(key, bit, digest, sibling));
  }
  if (digest !== root.treeRoot) throw new Error('Persistent admission index proof root mismatch');
  if (terminal.operationKey !== key) return { kind: 'absent' as const };
  const { kind: _, ...entry } = terminal;
  return { kind: 'present' as const, entry };
}
