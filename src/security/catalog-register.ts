import { lstatSync } from 'node:fs';
import { z } from 'zod';
import { loadSqlite } from '../monitor/audit.js';
import { catalogAuthority, catalogRegisterSuccessor, generationApprovalPin } from './admission-generation-approval.js';
import { databasePath, requireRollbackJournal } from './durable-trust.js';
import { canonical } from './pq-documents.js';
import { protectedText, trustPath } from './trust-service-io.js';
import { hash } from './witness-v2.js';

const settings = z.object({ db: trustPath, authority: catalogAuthority, admissionKey: catalogAuthority.shape.publicKey,
  genesis: generationApprovalPin, retained: generationApprovalPin }).strict();
const ddl = 'CREATE TABLE publications (seq INTEGER PRIMARY KEY CHECK(seq BETWEEN 1 AND 4), body TEXT NOT NULL CHECK(length(CAST(body AS BLOB))<=32768)) STRICT';
type Action = { kind: 'read' } | { kind: 'init' | 'publish'; document: unknown };
const matches = (pin: { sequence: number; digest: string }, sequence: number, digest: string) =>
  pin.sequence === sequence && pin.digest === digest;

/** One local custodian. Replaying all four possible archive generations bounds work on restored storage. */
export function catalogRegister(file: string, action: Action) {
  const c = settings.parse(JSON.parse(protectedText(file, 16384, true)));
  if (c.genesis.sequence !== 1 || (action.kind === 'init' && !matches(c.retained, 1, c.genesis.digest))) {
    throw new Error('Invalid independently provisioned catalog floors');
  }
  const sqlite = loadSqlite();
  if (!sqlite) throw new Error('Catalog register requires SQLite');
  const path = databasePath(c.db, action.kind === 'init');
  const original = lstatSync(path);
  if (original.size > 256 * 1024) throw new Error('Oversized catalog register');
  const db = new sqlite.DatabaseSync(path);
  try {
    requireRollbackJournal(db);
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=EXTRA; PRAGMA busy_timeout=1000; BEGIN IMMEDIATE');
    if (action.kind === 'init') db.exec(ddl);
    const schema = db.prepare('SELECT type, CASE WHEN length(sql)<512 THEN sql END AS sql FROM sqlite_schema LIMIT 2').all();
    if (schema.length !== 1 || schema[0]?.type !== 'table' || schema[0].sql !== ddl) throw new Error('Unexpected catalog register schema');
    const rows = db.prepare('SELECT seq,CASE WHEN length(CAST(body AS BLOB))<=32768 THEN body END AS body FROM publications ORDER BY seq LIMIT 5').all();
    if (rows.length > 4) throw new Error('Oversized catalog history');
    let head: ReturnType<typeof catalogRegisterSuccessor> | undefined;
    let retained = false;
    for (const [index, row] of rows.entries()) {
      if (row.seq !== index + 1 || typeof row.body !== 'string') throw new Error('Incomplete catalog history');
      head = catalogRegisterSuccessor(JSON.parse(row.body), c.authority, c.admissionKey, head);
      const digest = hash(head);
      if (row.body !== canonical(head) || head.payload.catalog.generation !== row.seq ||
          (index === 0 && digest !== c.genesis.digest)) throw new Error('Invalid catalog history');
      if (matches(c.retained, row.seq, digest)) retained = true;
    }
    if (action.kind !== 'init' && (!head || !retained)) throw new Error('Independent catalog floor missing');
    if (action.kind !== 'read' && (!head || hash(action.document) !== hash(head))) {
      const next = catalogRegisterSuccessor(action.document, c.authority, c.admissionKey, head);
      const sequence = next.payload.catalog.generation;
      if ((!head && !matches(c.genesis, sequence, hash(next))) ||
          (head && !matches(c.retained, head.payload.catalog.generation, hash(head)))) throw new Error('Catalog publication conflict');
      db.prepare('INSERT INTO publications VALUES (?,?)').run(sequence, canonical(next));
      head = next;
    }
    if (!head) throw new Error('No verified catalog');
    db.exec('COMMIT');
    const after = lstatSync(databasePath(c.db, false));
    if (after.dev !== original.dev || after.ino !== original.ino) throw new Error('Catalog database replaced');
    return { document: head, pin: { sequence: head.payload.catalog.generation, digest: hash(head) } };
  } finally { db.close(); }
}
