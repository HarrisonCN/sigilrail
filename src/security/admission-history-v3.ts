/** Offline successor experiment. No active writer, execution permit or migration of a live store. */
import { lstatSync } from 'node:fs';
import { z } from 'zod';
import { loadSqlite, type SqliteDatabase } from '../monitor/audit.js';
import { databasePath, requireRollbackJournal } from './durable-trust.js';
import { admissionScopeAllowed, executionAdmissionClaim, type ExecutionAdmissionClaim, type ExecutionAdmissionFloor } from './execution-admission.js';
import { ADMISSION_SEGMENT_CAPACITY, MAX_ADMISSION_V2_SEGMENTS, readExecutionAdmissionV2CheckpointEntries, type ExecutionAdmissionV2Store } from './execution-admission-v2.js';
import { canonical, signDocument, verifyDocument } from './pq-documents.js';
import type { HybridPrivateKey } from './pq.js';
import { digestHex, hash } from './witness-v2.js';

const segmentSize = 256;
const maxSegments = 64;
const maxBytes = 160 * 1024 * 1024;
const ddl = 'CREATE TABLE history (id INTEGER PRIMARY KEY, body TEXT NOT NULL CHECK(length(CAST(body AS BLOB))<=8192)) STRICT';
const domains = {
  migration: 'sigilrail-offline-admission-migration:v3',
  receipt: 'sigilrail-offline-admission-receipt:v3',
  manifest: 'sigilrail-offline-admission-segment:v3',
};
type Kind = keyof typeof domains;
type Source = { store: ExecutionAdmissionV2Store; terminal: ExecutionAdmissionFloor };
const pinSchema = z.object({ format: z.literal(3), sequence: z.number().int().positive(),
  segments: z.number().int().min(1).max(maxSegments), manifest: digestHex }).strict();
type Pin = z.infer<typeof pinSchema>;
const envelope = z.object({
  keyId: z.string(), payload: z.record(z.string(), z.unknown()),
  signature: z.object({ alg: z.literal('ed25519+ml-dsa-65'), ed25519: z.string().length(88), mldsa: z.string().length(4412) }).strict(),
}).strict();

function prefix(input: Source, cutovers?: readonly { cutoverEndpoint: ExecutionAdmissionFloor; archives: unknown[] }[]) {
  const { store, terminal } = structuredClone(input);
  const history = readExecutionAdmissionV2CheckpointEntries(store, terminal);
  if (cutovers) {
    if (!history.physicalCatalog || cutovers.length !== history.physicalCatalog.generation ||
        cutovers.length > MAX_ADMISSION_V2_SEGMENTS) throw new Error('Incomplete physical generation history');
    for (const { cutoverEndpoint, archives } of cutovers) {
      const firstEligible = store.migrationFloor.sequence + archives.length * ADMISSION_SEGMENT_CAPACITY;
      if (cutoverEndpoint.sequence < firstEligible ||
          history.entries[cutoverEndpoint.sequence - 1]?.receiptDigest !== cutoverEndpoint.digest) {
        throw new Error('Unmatched historical cutover endpoint');
      }
    }
  }
  const migration = { format: 3, stream: store.roots.stream, admissionRoot: history.admissionRoot,
    v2Migration: history.migrationDigest, terminal: history.head, catalog: hash(history.physicalCatalog ?? null),
    segmentSize, priorIndex: hash(history.entries) };
  const index = new Map(history.entries.map(entry => [entry.operationKey, entry.receiptDigest]));
  const first = history.entries[store.migrationFloor.sequence];
  const genesis = first && { sequence: first.sequence, digest: first.receiptDigest };
  return { store, migration, index, genesis, physical: history.physicalCatalog };
}

function transaction<T>(file: string, create: boolean, work: (db: SqliteDatabase) => T) {
  const sqlite = loadSqlite();
  if (!sqlite) throw new Error('SQLite unavailable');
  const path = databasePath(file, create);
  const identity = lstatSync(path);
  if (identity.size > maxBytes) throw new Error('History file exceeds budget');
  const db = new sqlite.DatabaseSync(path, { readOnly: !create });
  try {
    requireRollbackJournal(db);
    db.exec('PRAGMA trusted_schema=OFF');
    if (create) {
      db.exec('PRAGMA page_size=4096; PRAGMA max_page_count=40960; PRAGMA synchronous=EXTRA; BEGIN EXCLUSIVE');
      db.exec(ddl);
    } else {
      db.exec('BEGIN');
      const schema = db.prepare('SELECT type, CASE WHEN length(sql)<256 THEN sql END AS sql FROM sqlite_schema LIMIT 2').all();
      if (schema.length !== 1 || schema[0]?.type !== 'table' || schema[0].sql !== ddl) throw new Error('Unexpected V3 schema');
    }
    const result = work(db);
    db.exec('COMMIT');
    const after = lstatSync(databasePath(path, false));
    if (after.dev !== identity.dev || after.ino !== identity.ino || after.size > maxBytes) throw new Error('History file changed');
    return result;
  } finally { db.close(); }
}

function extend(state: ReturnType<typeof prefix>, migration: string, previous: string, sequence: number, input: unknown) {
  const claim = executionAdmissionClaim.parse(input);
  if (!admissionScopeAllowed(state.store, claim) || state.index.has(claim.operationKey)) {
    throw new Error('Duplicate or unauthorized history operation');
  }
  return { format: 3, migration, sequence, previous, claim };
}

function manifest(migration: string, predecessor: string, segment: number, last: number, digests: string[]) {
  return { format: 3, migration, predecessor, segment, first: last - digests.length + 1, last, contentDigest: hash(digests) };
}

/** Build a fresh immutable candidate in one transaction. Return its pin only after commit. */
export function stageAdmissionHistoryV3(file: string, source: Source, claims: Iterable<ExecutionAdmissionClaim>, key: HybridPrivateKey): Pin {
  const state = prefix(source);
  const { witnessId, publicKey } = state.store.roots;
  return transaction(file, true, db => {
    const insert = db.prepare('INSERT INTO history VALUES (?,?)');
    let row = 0;
    function write(kind: Kind, payload: Record<string, unknown>) {
      const doc = signDocument(payload, witnessId, key, domains[kind], 'native');
      if (!verifyDocument(doc, publicKey, domains[kind], { keyId: witnessId, backend: 'native' }).ok) throw new Error('History key mismatch');
      insert.run(row++, canonical(doc));
      return hash(doc);
    }
    const migration = write('migration', state.migration);
    let predecessor = migration, previous = migration, sequence = state.migration.terminal.sequence, segments = 0;
    const digests: string[] = [];
    function seal() {
      predecessor = write('manifest', manifest(migration, predecessor, ++segments, sequence, digests));
      digests.length = 0;
    }
    for (const claim of claims) {
      if (segments === maxSegments) throw new Error('V3 history capacity reached');
      const payload = extend(state, migration, previous, ++sequence, claim);
      previous = write('receipt', payload);
      state.index.set(payload.claim.operationKey, previous);
      digests.push(previous);
      if (digests.length === segmentSize) seal();
    }
    if (digests.length) seal();
    return pinSchema.parse({ format: 3, sequence, segments, manifest: predecessor });
  });
}

/** Read-only full replay. Only a separately selected exact pin can qualify the resulting in-memory index. */
export function verifyAdmissionHistoryV3(file: string, source: Source, retained: Pin) {
  return replay(file, source, retained).lookup;
}

function replay(file: string, source: Source, retained: Pin, cutovers?: Parameters<typeof prefix>[1]) {
  const pin = pinSchema.parse(retained);
  const state = prefix(source, cutovers);
  const { witnessId, publicKey } = state.store.roots;
  const count = pin.sequence - state.migration.terminal.sequence;
  if (Math.ceil(count / segmentSize) !== pin.segments) throw new Error('Invalid retained segment count');
  return transaction(file, false, db => {
    const total = 1 + count + pin.segments;
    if (db.prepare('SELECT count(*) AS n FROM history').all()[0]?.n !== total) throw new Error('Truncated or extended history');
    const select = db.prepare('SELECT body FROM history WHERE id=? AND length(CAST(body AS BLOB))<=8192');
    let row = 0;
    function read(kind: Kind, expected: (payload: Record<string, unknown>) => Record<string, unknown>) {
      const body = select.all(row++)[0]?.body;
      if (typeof body !== 'string') throw new Error('Missing bounded history row');
      const doc = envelope.parse(JSON.parse(body));
      const payload = { ...expected(doc.payload), keyId: witnessId, signatureAlgorithm: 'ed25519+ml-dsa-65' };
      if (canonical(doc) !== body || canonical(doc.payload) !== canonical(payload) ||
          !verifyDocument(doc, publicKey, domains[kind], { keyId: witnessId, backend: 'native' }).ok) {
        throw new Error('Untrusted V3 history');
      }
      return hash(doc);
    }
    const migration = read('migration', () => state.migration);
    let previous = migration, predecessor = migration, sequence = state.migration.terminal.sequence;
    for (let segment = 1; segment <= pin.segments; segment++) {
      const digests: string[] = [];
      while (digests.length < segmentSize && sequence < pin.sequence) {
        let operationKey: string;
        previous = read('receipt', payload => {
          const receipt = extend(state, migration, previous, ++sequence, payload.claim);
          operationKey = receipt.claim.operationKey;
          return receipt;
        });
        state.index.set(operationKey!, previous);
        digests.push(previous);
      }
      predecessor = read('manifest', () => manifest(migration, predecessor, segment, sequence, digests));
    }
    if (predecessor !== pin.manifest) throw new Error('V3 manifest pin mismatch');
    const lookup = { sequence, segments: pin.segments, receiptDigest: (operationKey: string) => state.index.get(digestHex.parse(operationKey)) };
    return { lookup, prefix: state.migration, physical: state.physical, genesis: state.genesis,
      migration, lastReceipt: previous, endpoint: { format: 3 as const, sequence, segments: pin.segments, manifest: predecessor } };
  });
}

/** Recomputed evidence only. A successful replay says nothing about custody, approval or currentness. */
export function replayUnrotatedAdmissionHistoryV3(file: string, source: Source, retained: unknown) {
  if (source.store.archivePins !== undefined) throw new Error('V3 custody requires an unrotated V2 source');
  const { lookup: _, physical, genesis, ...facts } = replay(file, source, pinSchema.parse(retained));
  if (physical || !genesis) throw new Error('V3 custody requires an unrotated V2 receipt prefix');
  return { ...facts, genesis };
}

/** Use the exact catalog and cutover rows from the same signed prefix replay.
 * Caller must authenticate each publication and its independently retained pin. */
export function replayDetachedAdmissionHistoryV3(file: string, source: Source, retained: unknown,
  cutovers: NonNullable<Parameters<typeof prefix>[1]>) {
  const { lookup: _, physical, genesis, ...facts } = replay(file, source, pinSchema.parse(retained), cutovers);
  if (!physical || !genesis) throw new Error('V3 custody requires a detached V2 prefix');
  return { physical, evidence: { ...facts, genesis } };
}
