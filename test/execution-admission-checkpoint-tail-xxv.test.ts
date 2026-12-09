import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadSqlite } from '../src/monitor/audit.js';
import {
  issueIndependentAdmissionCheckpoint, stageIndependentAdmissionCheckpointTail, verifyIndependentAdmissionCheckpoint,
} from '../src/security/execution-admission-independent-checkpoint.js';
import {
  provePersistentAdmissionIndex, verifyPersistentAdmissionIndex, rebuildAdmissionCheckpointIndex,
} from '../src/security/execution-admission-persistent-index.js';
import { ADMISSION_SEGMENT_CAPACITY, migrateExecutionAdmissionV2, openExecutionAdmissionV2 } from '../src/security/execution-admission-v2.js';
import { executionAdmissionReceiptDigest, executionAdmissionTransaction, initializeExecutionAdmission, type ExecutionAdmissionReceipt } from '../src/security/execution-admission.js';
import { hybridKeygen } from '../src/security/pq.js';
import { hash } from '../src/security/witness-v2.js';

it.skipIf(process.platform === 'win32').each(['unsealed', 'first-seal'] as const)(
  'stages an authenticated native signed V2 tail without moving the retained checkpoint (%s)', transition => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'admission-checkpoint-tail-'));
  let writer: ReturnType<typeof openExecutionAdmissionV2> | undefined;
  try {
    const key = hybridKeygen('ml-dsa-65', 'native'), signer = hybridKeygen('ml-dsa-65', 'native'), stream = randomUUID();
    const scope = { stream, tenant: 'tenant', domain: 'workload', subject: 'caller', workload: 'operation',
      operation: 'inventory.lookup', protocol: 'connect' as const };
    const roots = { stream, publicKey: key.publicKey, witnessId: 'independent-dispatch' };
    const legacy = { db: join(dir, 'v1.db'), roots, scopes: [scope] };
    const claim = (operation: number) => ({ ...scope, operationKey: hash({ operation }), requestDigest: hash({ request: operation }), executionId: randomUUID() });
    const floor = (r: ExecutionAdmissionReceipt) => ({ sequence: r.payload.sequence, digest: executionAdmissionReceiptDigest(r) });
    initializeExecutionAdmission(legacy);
    const migrationReceipt = executionAdmissionTransaction(legacy, claim(0), undefined, key.privateKey).receipt!;
    const migrationFloor = floor(migrationReceipt);
    const destination = { ...legacy, db: join(dir, 'v2.db'), migrationFloor };
    const migration = migrateExecutionAdmissionV2(destination, legacy.db, key.privateKey);
    const source = { ...destination, expectedMigrationDigest: migration.migrationDigest };
    writer = openExecutionAdmissionV2(source, key.privateKey);
    const cross = transition === 'first-seal';
    const oldCount = cross ? ADMISSION_SEGMENT_CAPACITY - 2 : 192;
    let oldReceipt;
    for (let i = 1; i <= oldCount; i++) oldReceipt = writer.decide(claim(i), undefined, true).receipt!;
    const old = floor(oldReceipt!);
    writer.close(); writer = undefined;
    const retainedIndex = join(dir, 'retained-index.db');
    const authority = { authorityId: 'offline-custodian', keyId: 'epoch-one', keyVersion: 1, publicKey: signer.publicKey };
    const retained = issueIndependentAdmissionCheckpoint(source, old, retainedIndex, authority, signer.privateKey, 1, null);
    const oldBytes = readFileSync(retainedIndex);
    const operation = claim(oldCount + 1);
    const priorGap = provePersistentAdmissionIndex(retainedIndex, retained.indexPin, operation.operationKey);
    expect(verifyPersistentAdmissionIndex(retained.indexPin, operation.operationKey, priorGap)).toEqual({ kind: 'absent' });
    writer = openExecutionAdmissionV2(source, key.privateKey);
    const member = writer.decide(operation, undefined, true).receipt!;
    const second = writer.decide(claim(oldCount + 2), undefined, true).receipt!;
    const next = floor(cross ? writer.decide(claim(oldCount + 3), undefined, true).receipt! : second);
    writer.close(); writer = undefined;
    const ctx = { authority, admission: roots, now: Date.now(), trustPolicyVersion: 1 };
    const output = join(dir, 'candidate.db');
    const badHead = cross ? { ...next, sequence: next.sequence + 1 } : floor(member);
    expect(() => stageIndependentAdmissionCheckpointTail(source, badHead, retainedIndex, output, retained,
      ctx, signer.privateKey, 60_000, transition)).toThrow('exact external history head');
    expect(() => stageIndependentAdmissionCheckpointTail(source, { ...next, digest: '0'.repeat(64) }, retainedIndex, output,
      retained, ctx, signer.privateKey, 60_000, transition)).toThrow('independently retained terminal digest');
    expect(() => stageIndependentAdmissionCheckpointTail(source, next, retainedIndex, output,
      { ...retained, pin: { ...retained.pin, digest: '0'.repeat(64) } }, ctx, signer.privateKey, 60_000, transition)).toThrow('retained pin');
    expect(() => stageIndependentAdmissionCheckpointTail(source, next, retainedIndex, output, retained,
      { ...ctx, now: ctx.now + 60_000 }, signer.privateKey, 60_000, transition)).toThrow('freshness');
    expect(() => stageIndependentAdmissionCheckpointTail(source,
      { ...next, sequence: migrationFloor.sequence + ADMISSION_SEGMENT_CAPACITY }, retainedIndex, output,
      retained, ctx, signer.privateKey, 60_000, transition)).toThrow('use full replay');

    if (cross) {
      expect(() => stageIndependentAdmissionCheckpointTail(source, next, retainedIndex, output, retained,
        ctx, signer.privateKey, 60_000)).toThrow('use full replay');
      const incomplete = join(dir, 'missing-seal.db');
      copyFileSync(source.db, incomplete);
      const db = new (loadSqlite()!.DatabaseSync)(incomplete);
      try { db.exec('DELETE FROM admission_seals'); } finally { db.close(); }
      expect(() => stageIndependentAdmissionCheckpointTail({ ...source, db: incomplete }, next, retainedIndex, output,
        retained, ctx, signer.privateKey, 60_000, transition)).toThrow('exact supported seal directory');
      expect(() => stageIndependentAdmissionCheckpointTail({ ...source, archivePins: [{ file: '/unused', digest: '0'.repeat(64) }] },
        next, retainedIndex, output, retained, ctx, signer.privateKey, 60_000, transition)).toThrow('use full replay');
    }
    const broken = join(dir, 'missing-leaf.db'), rejected = join(dir, 'rejected.db');
    copyFileSync(retainedIndex, broken);
    const brokenDb = new (loadSqlite()!.DatabaseSync)(broken);
    try {
      brokenDb.exec("DELETE FROM nodes WHERE digest = (SELECT digest FROM nodes WHERE json_extract(value, '$.kind') = 'leaf' LIMIT 1)");
    } finally { brokenDb.close(); }
    expect(() => stageIndependentAdmissionCheckpointTail(source, next, broken, rejected, retained, ctx,
      signer.privateKey, 60_000, transition)).toThrow('Missing persistent admission index node');
    const candidate = stageIndependentAdmissionCheckpointTail(source, next, retainedIndex, output, retained, ctx, signer.privateKey, 60_000, transition);
    expect(candidate.status).toBe('IndependentlyVerifiedTailCandidate');
    expect(candidate.inserted).toBe(cross ? 3 : 2);
    expect(candidate.document.payload.previousCheckpointDigest).toBe(retained.pin.digest);
    const rebuilt = rebuildAdmissionCheckpointIndex(join(dir, 'rebuilt-index.db'), source, next, old);
    expect(candidate.indexPin).toBe(rebuilt.pin);
    expect(verifyIndependentAdmissionCheckpoint(candidate, ctx, {
      head: next, migrationDigest: migration.migrationDigest, catalogDigest: null, maxAgeMs: 60_000,
    }).indexPin).toBe(rebuilt.pin);
    expect(verifyPersistentAdmissionIndex(candidate.indexPin, operation.operationKey,
      provePersistentAdmissionIndex(output, candidate.indexPin, operation.operationKey))).toEqual({
      kind: 'present', entry: { operationKey: operation.operationKey, sequence: member.payload.sequence, receiptDigest: floor(member).digest },
    });
    expect(() => provePersistentAdmissionIndex(output, retained.indexPin, operation.operationKey)).toThrow('pin mismatch');
    expect(() => stageIndependentAdmissionCheckpointTail(source, next, retainedIndex, output, retained,
      ctx, signer.privateKey, 60_000, transition)).toThrow(/EEXIST/);
    if (cross) {
      writer = openExecutionAdmissionV2(source, key.privateKey);
      const terminalReceipt = writer.decide(claim(oldCount + 4), undefined, true).receipt!;
      const terminal = floor(terminalReceipt);
      writer.close(); writer = undefined;
      const follow = (input: typeof source, target: string) => stageIndependentAdmissionCheckpointTail(input, terminal,
        output, target, candidate, { ...ctx, now: Date.now() }, signer.privateKey, 60_000, 'after-first-seal');
      const changed = join(dir, 'changed-manifest.db');
      copyFileSync(source.db, changed);
      const changedDb = new (loadSqlite()!.DatabaseSync)(changed);
      try { changedDb.exec("UPDATE admission_seals SET body = '{}' WHERE segment = 1"); } finally { changedDb.close(); }
      expect(() => follow({ ...source, db: changed }, join(dir, 'invalid-seal-index.db'))).toThrow('retained signed history');
      const continued = follow(source, join(dir, 'continued-index.db'));
      const files = Object.entries({ reader: { ...roots, migrationDigest: migration.migrationDigest,
        endpoint: { port: 4000, caFile: join(dir, 'offline-ca'), tokenFile: join(dir, 'offline-token') } },
        scopes: [scope], terminalReceipt, authority, migrationReceipt, signer: signer.privateKey,
        checkpoint: candidate.document, retainedPin: candidate.pin });
      for (const [name, value] of files) writeFileSync(join(dir, name), JSON.stringify(value), { mode: 0o600 });
      const cli = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'pq', 'execution-admission',
        'stage-v2-checkpoint', join(dir, 'reader'), join(dir, 'scopes'), join(dir, 'terminalReceipt'),
        '--authority', join(dir, 'authority'), '--policy-version', '1', '--catalog-digest', 'genesis',
        '--database', source.db, '--migration-receipt', join(dir, 'migrationReceipt'), '--signing-key', join(dir, 'signer'),
        '--checkpoint', join(dir, 'checkpoint'), '--checkpoint-pin', join(dir, 'retainedPin'), '--max-age-ms', '60000',
        '--previous-index', output, '--new-index', join(dir, 'cli-candidate.db'), '--transition', 'after-first-seal', '--json'],
      { encoding: 'utf8' }));
      expect(cli).toMatchObject({ ok: true, status: 'IndependentlyVerifiedTailCandidate', inserted: 1, indexPin: continued.indexPin });
      expect(continued.inserted).toBe(1);
      expect(continued.document.payload.previousCheckpointDigest).toBe(candidate.pin.digest);
      expect(continued.indexPin).toBe(rebuildAdmissionCheckpointIndex(join(dir, 'rebuilt-continuation.db'), source, terminal, next).pin);
    }
    expect(readFileSync(retainedIndex)).toEqual(oldBytes);
    expect(provePersistentAdmissionIndex(retainedIndex, retained.indexPin, operation.operationKey)).toEqual(priorGap);
  } finally { writer?.close(); rmSync(dir, { recursive: true, force: true }); }
}, 30_000);
