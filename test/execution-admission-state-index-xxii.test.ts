import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { buildExecutionAdmissionStateIndex, exportExecutionAdmissionStateCheckpoint, openExecutionAdmissionStateCheckpoint, verifyExecutionAdmissionStateProof } from '../src/security/execution-admission-state-index.js';
import { activateExecutionAdmissionV2Archive, ADMISSION_SEGMENT_CAPACITY, inspectExecutionAdmissionV2Generation, migrateExecutionAdmissionV2, openExecutionAdmissionV2 } from '../src/security/execution-admission-v2.js';
import { exportDetachedAdmissionV2Segment } from '../src/security/execution-admission-v2-archive.js';
import { executionAdmissionReceiptDigest, executionAdmissionTransaction, initializeExecutionAdmission, type ExecutionAdmissionReceipt } from '../src/security/execution-admission.js';
import { projectPersistentAdmissionIndex, provePersistentAdmissionIndex, verifyPersistentAdmissionIndex } from '../src/security/execution-admission-persistent-index.js';
import { issueIndependentAdmissionCheckpoint, verifyIndependentAdmissionCheckpoint } from '../src/security/execution-admission-independent-checkpoint.js';
import { canonical } from '../src/security/pq-documents.js';
import { hybridKeygen } from '../src/security/pq.js';
import { hash } from '../src/security/witness-v2.js';

it.skipIf(process.platform === 'win32')('binds exact historical membership and ordered gaps to a complete signed replay across physical cutover', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'admission-state-index-'));
  let writer: ReturnType<typeof openExecutionAdmissionV2> | undefined;
  try {
    const key = hybridKeygen('ml-dsa-65', 'native'), stream = randomUUID();
    const scope = { stream, tenant: 'tenant', domain: 'workload', subject: 'caller', workload: 'operation',
      operation: 'inventory.lookup', protocol: 'connect' as const };
    const roots = { stream, publicKey: key.publicKey, witnessId: 'independent-dispatch' };
    const v1 = { db: join(dir, 'v1.db'), roots, scopes: [scope] };
    const claim = (operationKey: string) => ({ ...scope, operationKey, requestDigest: hash({ operationKey }), executionId: randomUUID() });
    const h = (n: string) => n.repeat(64);
    const floor = (receipt: ExecutionAdmissionReceipt) => ({ sequence: receipt.payload.sequence, digest: executionAdmissionReceiptDigest(receipt) });
    initializeExecutionAdmission(v1);
    const legacy = executionAdmissionTransaction(v1, claim(h('2')), undefined, key.privateKey).receipt!;
    const migrationFloor = floor(legacy);
    const v2 = { ...v1, db: join(dir, 'source.db'), migrationFloor };
    const migrated = migrateExecutionAdmissionV2(v2, v1.db, key.privateKey);
    const source = { ...v2, expectedMigrationDigest: migrated.migrationDigest };
    writer = openExecutionAdmissionV2(source, key.privateKey);
    const first = writer.decide(claim(h('6')), undefined, true).receipt!;
    let last = first;
    for (let i = 2; i <= ADMISSION_SEGMENT_CAPACITY; i++) {
      last = writer.decide(claim('b' + i.toString(16).padStart(63, '0')), undefined, true).receipt!;
    }
    writer.close();
    writer = undefined;
    const retainedFloor = floor(last);
    const baseline = buildExecutionAdmissionStateIndex(source, retainedFloor);
    const signer = hybridKeygen('ml-dsa-65', 'native'), now = Date.now();
    const authority = { authorityId: 'independent-state-custodian', keyId: 'checkpoint-one', keyVersion: 1, publicKey: signer.publicKey };
    const ctx = { authority, admission: roots, now, trustPolicyVersion: 1 };
    const genesis = issueIndependentAdmissionCheckpoint(source, retainedFloor, join(dir, 'custody-genesis.db'),
      authority, signer.privateKey, 1, null, undefined, now);
    expect(() => issueIndependentAdmissionCheckpoint(source, retainedFloor, join(dir, 'shared-key.db'),
      { ...authority, publicKey: { ...authority.publicKey, ed25519: key.publicKey.ed25519 } },
      signer.privateKey, 1, null, undefined, now)).toThrow('independent signing keys');
    expect(() => issueIndependentAdmissionCheckpoint(source, floor(first), join(dir, 'truncated.db'),
      authority, signer.privateKey, 1, null, undefined, now)).toThrow('exact external history head');
    const persistent = join(dir, 'persistent.db');
    expect(() => projectPersistentAdmissionIndex(source.db, source, retainedFloor)).toThrow('admission source path');
    const initial = projectPersistentAdmissionIndex(persistent, source, retainedFloor);
    expect(initial.inserted).toBe(513);
    const previousGap = provePersistentAdmissionIndex(persistent, initial.pin, h('4'));
    expect(verifyPersistentAdmissionIndex(initial.pin, h('4'), previousGap)).toEqual({ kind: 'absent' });
    const file = join(dir, 'segment.json');
    const pin = { file, digest: exportDetachedAdmissionV2Segment(source, 1, file).digest };
    const successor = { ...source, db: join(dir, 'successor.db'), retainedFloor, archivePins: [pin] };
    activateExecutionAdmissionV2Archive({ ...source, retainedFloor, archivePins: [pin] }, successor.db);
    const index = buildExecutionAdmissionStateIndex(successor, retainedFloor);
    expect(index.commitmentDigest).toBe(baseline.commitmentDigest);
    const verify = (op: string, proof = index.prove(op)) =>
      verifyExecutionAdmissionStateProof(baseline.commitmentDigest, op, index.commitment, proof);
    expect(verify(h('2'))).toEqual({ kind: 'present', entry: { operationKey: h('2'), sequence: 1, receiptDigest: floor(legacy).digest } });
    expect(verify(h('6'))).toEqual({ kind: 'present', entry: { operationKey: h('6'), sequence: 2, receiptDigest: floor(first).digest } });
    expect(verify(last.payload.operationKey)).toMatchObject({ kind: 'present', entry: { sequence: 513 } });
    for (const gap of ['0', '4', 'f']) expect(verify(h(gap))).toEqual({ kind: 'absent' });
    expect(() => verify(h('5'), index.prove(h('2')))).toThrow('Invalid admission membership proof');
    expect(() => verify(h('6'), index.prove(h('4')))).toThrow('Invalid admission nonmembership proof');
    expect(() => verifyExecutionAdmissionStateProof(h('0'), h('4'), index.commitment, index.prove(h('4')))).toThrow('pin mismatch');
    expect(() => buildExecutionAdmissionStateIndex(successor, floor(first))).toThrow('exact external history head');
    expect(() => buildExecutionAdmissionStateIndex({ ...successor, archivePins: [] }, retainedFloor)).toThrow();
    writer = openExecutionAdmissionV2(successor, key.privateKey);
    const fresh = writer.decide(claim(h('4')), undefined, true).receipt!;
    writer.close();
    writer = undefined;
    const advanced = buildExecutionAdmissionStateIndex(successor, floor(fresh));
    expect(advanced.commitmentDigest).not.toBe(baseline.commitmentDigest);
    expect(verifyExecutionAdmissionStateProof(advanced.commitmentDigest, h('4'), advanced.commitment, advanced.prove(h('4'))))
      .toMatchObject({ kind: 'present', entry: { sequence: 514 } });
    expect(() => buildExecutionAdmissionStateIndex(successor, retainedFloor)).toThrow('exact external history head');
    expect(() => verifyExecutionAdmissionStateProof(baseline.commitmentDigest, h('4'), advanced.commitment, advanced.prove(h('4')))).toThrow('pin mismatch');

    const updated = projectPersistentAdmissionIndex(persistent, successor, floor(fresh), initial.pin);
    expect(updated.inserted).toBe(1);
    const freshIndex = join(dir, 'custody-successor.db');
    const { catalogDigest } = inspectExecutionAdmissionV2Generation({ ...successor, retainedFloor: floor(fresh) });
    expect(() => issueIndependentAdmissionCheckpoint(successor, floor(fresh), join(dir, 'wrong-catalog.db'),
      authority, signer.privateKey, 1, h('0'), genesis, now)).toThrow('independently retained catalog digest');
    const signed = issueIndependentAdmissionCheckpoint(successor, floor(fresh), freshIndex,
      authority, signer.privateKey, 1, catalogDigest, genesis, now);
    expect(signed.document.payload.previousCheckpointDigest).toBe(genesis.pin.digest);
    expect(signed.document.payload.physical.archives).toMatchObject([{ contentDigest: pin.digest }]);
    expect(signed.indexPin).toBe(updated.pin);
    const expected = { head: floor(fresh), migrationDigest: migrated.migrationDigest,
      catalogDigest, maxAgeMs: 1000 };
    const verified = verifyIndependentAdmissionCheckpoint(signed, ctx, expected);
    expect(verified.indexPin).toBe(updated.pin);
    expect(verifyPersistentAdmissionIndex(verified.indexPin, h('2'), provePersistentAdmissionIndex(freshIndex, verified.indexPin, h('2'))))
      .toMatchObject({ kind: 'present', entry: { sequence: 1, receiptDigest: floor(legacy).digest } });
    expect(() => verifyIndependentAdmissionCheckpoint(genesis, ctx, expected)).toThrow('selected state');
    expect(() => verifyIndependentAdmissionCheckpoint(signed, { ...ctx, now: now + 1000 }, expected)).toThrow('stale');
    expect(() => verifyIndependentAdmissionCheckpoint(signed, { ...ctx, trustPolicyVersion: 2 }, expected)).toThrow('signature, identity or retained pin');
    expect(() => verifyIndependentAdmissionCheckpoint({ ...signed, pin: genesis.pin }, ctx, expected)).toThrow('retained pin');
    expect(() => issueIndependentAdmissionCheckpoint({ ...successor, archivePins: [] }, floor(fresh), join(dir, 'missing-archive.db'),
      authority, signer.privateKey, 1, catalogDigest, genesis, now)).toThrow();
    expect(() => issueIndependentAdmissionCheckpoint(successor, floor(fresh), freshIndex,
      authority, signer.privateKey, 1, catalogDigest, genesis, now)).toThrow(/EEXIST/);
    expect(projectPersistentAdmissionIndex(join(dir, 'rebuilt.db'), successor, floor(fresh)).pin).toBe(updated.pin);
    expect(() => provePersistentAdmissionIndex(persistent, initial.pin, h('4'))).toThrow('pin mismatch');
    expect(() => verifyPersistentAdmissionIndex(updated.pin, h('4'), previousGap)).toThrow('pin mismatch');
    expect(projectPersistentAdmissionIndex(persistent, successor, floor(fresh), updated.pin).inserted).toBe(0);
    const checkpoint = join(dir, 'proof-checkpoint.json');
    expect(() => exportExecutionAdmissionStateCheckpoint(successor, floor(fresh), baseline.commitmentDigest, checkpoint)).toThrow('pin mismatch');
    expect(exportExecutionAdmissionStateCheckpoint(successor, floor(fresh), advanced.commitmentDigest, checkpoint))
      .toEqual({ commitment: advanced.commitment, commitmentDigest: advanced.commitmentDigest });
    expect(() => exportExecutionAdmissionStateCheckpoint(successor, floor(fresh), advanced.commitmentDigest, checkpoint)).toThrow(/EEXIST/);
    const invalid = join(dir, 'incomplete-checkpoint.json');
    const decoded = JSON.parse(readFileSync(checkpoint, 'utf8'));
    decoded.entries.pop();
    writeFileSync(invalid, canonical(decoded), { flag: 'wx', mode: 0o600 });
    expect(() => openExecutionAdmissionStateCheckpoint(invalid, advanced.commitmentDigest)).toThrow('incomplete history');
    const changed = join(dir, 'unmatched-checkpoint.json');
    const modified = JSON.parse(readFileSync(checkpoint, 'utf8'));
    modified.entries[0].receiptDigest = h('0');
    writeFileSync(changed, canonical(modified), { flag: 'wx', mode: 0o600 });
    expect(() => openExecutionAdmissionStateCheckpoint(changed, advanced.commitmentDigest)).toThrow('entries do not match pinned tree');
    expect(() => openExecutionAdmissionStateCheckpoint(checkpoint, baseline.commitmentDigest)).toThrow('pin mismatch');
    renameSync(successor.db, successor.db + '.offline');
    renameSync(file, file + '.offline');
    const reopened = openExecutionAdmissionStateCheckpoint(checkpoint, advanced.commitmentDigest);
    expect(reopened.status).toBe('VerifiedPinnedCheckpoint');
    for (const op of [h('2'), h('4'), h('5'), h('6'), h('f'), last.payload.operationKey]) {
      const result = provePersistentAdmissionIndex(persistent, updated.pin, op);
      expect(verifyPersistentAdmissionIndex(updated.pin, op, result))
        .toEqual(verifyExecutionAdmissionStateProof(advanced.commitmentDigest, op, advanced.commitment, advanced.prove(op)));
      expect(reopened.prove(op)).toEqual(advanced.prove(op));
      expect(verifyExecutionAdmissionStateProof(advanced.commitmentDigest, op, reopened.commitment, reopened.prove(op)))
        .toEqual(verifyExecutionAdmissionStateProof(advanced.commitmentDigest, op, advanced.commitment, advanced.prove(op)));
    }
  } finally { writer?.close(); rmSync(dir, { recursive: true, force: true }); }
}, 90_000);
