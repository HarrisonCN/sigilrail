import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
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

it.skipIf(process.platform === 'win32')('stages an authenticated native signed V2 tail without moving the retained checkpoint', () => {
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
    const migrationFloor = floor(executionAdmissionTransaction(legacy, claim(0), undefined, key.privateKey).receipt!);
    const destination = { ...legacy, db: join(dir, 'v2.db'), migrationFloor };
    const migration = migrateExecutionAdmissionV2(destination, legacy.db, key.privateKey);
    const source = { ...destination, expectedMigrationDigest: migration.migrationDigest };
    writer = openExecutionAdmissionV2(source, key.privateKey);
    let oldReceipt;
    for (let i = 1; i <= 192; i++) oldReceipt = writer.decide(claim(i), undefined, true).receipt!;
    const old = floor(oldReceipt!);
    writer.close(); writer = undefined;
    const retainedIndex = join(dir, 'retained-index.db');
    const authority = { authorityId: 'offline-custodian', keyId: 'epoch-one', keyVersion: 1, publicKey: signer.publicKey };
    const retained = issueIndependentAdmissionCheckpoint(source, old, retainedIndex, authority, signer.privateKey, 1, null);
    const oldBytes = readFileSync(retainedIndex);
    const operation = claim(193);
    const priorGap = provePersistentAdmissionIndex(retainedIndex, retained.indexPin, operation.operationKey);
    expect(verifyPersistentAdmissionIndex(retained.indexPin, operation.operationKey, priorGap)).toEqual({ kind: 'absent' });
    writer = openExecutionAdmissionV2(source, key.privateKey);
    const member = writer.decide(operation, undefined, true).receipt!;
    const next = floor(writer.decide(claim(194), undefined, true).receipt!);
    writer.close(); writer = undefined;
    const ctx = { authority, admission: roots, now: Date.now(), trustPolicyVersion: 1 };
    const output = join(dir, 'candidate.db');
    expect(() => stageIndependentAdmissionCheckpointTail(source, floor(member), retainedIndex, output, retained,
      ctx, signer.privateKey, 60_000)).toThrow('exact external history head');
    expect(() => stageIndependentAdmissionCheckpointTail(source, { ...next, digest: '0'.repeat(64) }, retainedIndex, output,
      retained, ctx, signer.privateKey, 60_000)).toThrow('independently retained terminal digest');
    expect(() => stageIndependentAdmissionCheckpointTail(source, next, retainedIndex, output,
      { ...retained, pin: { ...retained.pin, digest: '0'.repeat(64) } }, ctx, signer.privateKey, 60_000)).toThrow('retained pin');
    expect(() => stageIndependentAdmissionCheckpointTail(source, next, retainedIndex, output, retained,
      { ...ctx, now: ctx.now + 60_000 }, signer.privateKey, 60_000)).toThrow('freshness');
    expect(() => stageIndependentAdmissionCheckpointTail(source,
      { ...next, sequence: migrationFloor.sequence + ADMISSION_SEGMENT_CAPACITY }, retainedIndex, output,
      retained, ctx, signer.privateKey, 60_000)).toThrow('use full replay');

    const candidate = stageIndependentAdmissionCheckpointTail(source, next, retainedIndex, output, retained, ctx, signer.privateKey, 60_000);
    expect(candidate.status).toBe('IndependentlyVerifiedTailCandidate');
    expect(candidate.inserted).toBe(2);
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
      ctx, signer.privateKey, 60_000)).toThrow(/EEXIST/);
    expect(readFileSync(retainedIndex)).toEqual(oldBytes);
    expect(provePersistentAdmissionIndex(retainedIndex, retained.indexPin, operation.operationKey)).toEqual(priorGap);
  } finally { writer?.close(); rmSync(dir, { recursive: true, force: true }); }
}, 30_000);
