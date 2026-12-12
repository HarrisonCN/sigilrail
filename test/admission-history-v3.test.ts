import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadSqlite } from '../src/monitor/audit.js';
import { stageAdmissionHistoryV3, verifyAdmissionHistoryV3 } from '../src/security/admission-history-v3.js';
import { executionAdmissionReceiptDigest, executionAdmissionTransaction, initializeExecutionAdmission } from '../src/security/execution-admission.js';
import { migrateExecutionAdmissionV2, openExecutionAdmissionV2 } from '../src/security/execution-admission-v2.js';
import { hybridKeygen } from '../src/security/pq.js';
import { hash } from '../src/security/witness-v2.js';

it.skipIf(process.platform === 'win32')('replays a signed continuation, preserves predecessor bytes and rejects ambiguous or divergent histories', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'admission-v3-'));
  try {
    const key = hybridKeygen('ml-dsa-65', 'native'), stream = randomUUID();
    const scope = { stream, tenant: 'team', subject: 'caller', operation: 'lookup', workload: 'stock',
      protocol: 'connect' as const, domain: 'workload' };
    const claim = (i: number) => ({ ...scope, executionId: randomUUID(), operationKey: hash({ i }), requestDigest: hash(i) });
    const legacy = { roots: { witnessId: 'original', stream, publicKey: key.publicKey }, scopes: [scope], db: join(dir, 'legacy') };
    initializeExecutionAdmission(legacy);
    const first = executionAdmissionTransaction(legacy, claim(1), undefined, key.privateKey).receipt!;
    const destination = { ...legacy, db: join(dir, 'prefix'), migrationFloor: { sequence: 1, digest: executionAdmissionReceiptDigest(first) } };
    const migration = migrateExecutionAdmissionV2(destination, legacy.db, key.privateKey);
    const store = { ...destination, expectedMigrationDigest: migration.migrationDigest };
    const writer = openExecutionAdmissionV2(store, key.privateKey);
    const second = writer.decide(claim(2), undefined, true).receipt!;
    writer.close();
    const source = { store, terminal: { sequence: 2, digest: executionAdmissionReceiptDigest(second) } };
    const before = readFileSync(store.db);
    const file = join(dir, 'candidate');
    const stage = (name: string, records: Iterable<ReturnType<typeof claim>>) =>
      stageAdmissionHistoryV3(join(dir, name), source, records, key.privateKey);
    const pin = stage('candidate', Array.from({ length: 257 }, (_, i) => claim(i + 3)));
    const verified = verifyAdmissionHistoryV3(file, source, pin);
    expect(verified).toMatchObject({ sequence: 259, segments: 2 });
    expect(verified.receiptDigest(claim(1).operationKey)).toEqual(executionAdmissionReceiptDigest(first));
    expect(verified.receiptDigest(claim(2).operationKey)).toEqual(source.terminal.digest);
    expect(verified.receiptDigest(claim(259).operationKey)).toHaveLength(64);
    expect(verified.receiptDigest(claim(260).operationKey)).toBeUndefined();
    expect(() => stage('candidate', [claim(3)])).toThrow(/EEXIST/);
    expect(() => stage('legacy-duplicate', [claim(1)])).toThrow('Duplicate');
    expect(() => stage('prefix-duplicate', [claim(2)])).toThrow('Duplicate');
    expect(() => stage('duplicate', [claim(3), claim(3)])).toThrow('Duplicate');
    expect(() => stage('cross', [{ ...claim(3), tenant: 'wrong' }])).toThrow('unauthorized');
    expect(() => stageAdmissionHistoryV3(join(dir, 'wrong'), source, [claim(3)], hybridKeygen('ml-dsa-65', 'native').privateKey))
      .toThrow('key mismatch');
    expect(() => verifyAdmissionHistoryV3(file, source, { ...pin, manifest: hash('other') })).toThrow('pin mismatch');
    expect(() => verifyAdmissionHistoryV3(file, source, { ...pin, segments: 1 })).toThrow('segment count');
    for (const [name, sql, failure] of [
      ['truncated', 'DELETE FROM history WHERE id=259', 'Truncated'],
      ['edited', "UPDATE history SET body=json_set(body,'$.payload.claim.tenant','other') WHERE id=1", 'unauthorized'],
      ['schema', 'CREATE TABLE extra(id INTEGER)', 'schema'],
      ['signature', "UPDATE history SET body=json_set(body,'$.signature.ed25519',replace(hex(zeroblob(44)),'0','A')) WHERE id=1", 'Untrusted'],
    ] as const) {
      const altered = join(dir, name);
      copyFileSync(file, altered);
      const db = new (loadSqlite()!.DatabaseSync)(altered);
      try { db.exec(sql); } finally { db.close(); }
      expect(() => verifyAdmissionHistoryV3(altered, source, pin)).toThrow(failure);
    }
    // Kill the writer after a signed segment, before COMMIT. Transfer ephemeral test material only via stdin.
    const interrupted = join(dir, 'interrupted');
    const killed = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { readFileSync } from 'node:fs';
      import { stageAdmissionHistoryV3 } from './src/security/admission-history-v3.ts';
      const { file, source, records, key } = JSON.parse(readFileSync(0, 'utf8'));
      function* partial() {
        yield* records;
        process.kill(process.pid, 'SIGKILL');
      }
      stageAdmissionHistoryV3(file, source, partial(), key);
    `], { timeout: 15000, input: JSON.stringify({ file: interrupted, source, key: key.privateKey,
      records: Array.from({ length: 256 }, (_, i) => claim(i + 3)) }) });
    expect(killed.signal).toBe('SIGKILL');
    expect(() => verifyAdmissionHistoryV3(interrupted, source, pin)).toThrow();
    const partial = readFileSync(interrupted);
    expect(() => stage('interrupted', [claim(3)])).toThrow(/EEXIST|rollback journal/);
    expect(readFileSync(interrupted)).toEqual(partial);
    expect(verifyAdmissionHistoryV3(file, source, pin).sequence).toBe(259);
    expect(readFileSync(store.db)).toEqual(before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30000);
