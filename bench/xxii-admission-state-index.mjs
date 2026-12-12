/** Compare two complete native-signed history reads on the same local dataset. */
import { stageAdmissionHistoryV3, verifyAdmissionHistoryV3 } from '../src/security/admission-history-v3.ts';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {
  executionAdmissionReceiptDigest, executionAdmissionTransaction, initializeExecutionAdmission,
} from '../src/security/execution-admission.ts';
import { migrateExecutionAdmissionV2, openExecutionAdmissionV2 } from '../src/security/execution-admission-v2.ts';
import { buildExecutionAdmissionStateIndex, verifyExecutionAdmissionStateProof } from '../src/security/execution-admission-state-index.ts';
import { hybridKeygen } from '../src/security/pq.ts';
import { hash } from '../src/security/witness-v2.ts';

import { issueIndependentAdmissionCheckpoint, verifyIndependentAdmissionCheckpoint } from '../src/security/execution-admission-independent-checkpoint.ts';
import { provePersistentAdmissionIndex, verifyPersistentAdmissionIndex } from '../src/security/execution-admission-persistent-index.ts';

const count = Number(process.argv[2]);
const successor = process.argv[3] === '--offline-v3';
const custody = process.argv[3] === '--custodian';
if (process.argv.length > (custody || successor ? 4 : 3)) throw Error('Unsupported benchmark option');
if ((successor ? count !== 10000 : ![1024, 2048].includes(count)) || process.platform === 'win32') {
  throw new Error('Usage: node --import tsx bench/xxii-admission-state-index.mjs 1024|2048 [--custodian] or 10000 --offline-v3 (POSIX)');
}
const dir = mkdtempSync(join(realpathSync(tmpdir()), 'sigilrail-state-index-bench-'));
const measure = fn => {
  const cpu = process.cpuUsage(), start = performance.now(), value = fn();
  const elapsed = process.cpuUsage(cpu);
  return { wallMs: performance.now() - start, cpuMs: (elapsed.user + elapsed.system) / 1000, value };
};
try {
  const key = hybridKeygen('ml-dsa-65', 'native'), stream = randomUUID();
  const scope = { stream, tenant: 'bench', domain: 'workload', subject: 'caller', workload: 'operation',
    operation: 'inventory.lookup', protocol: 'connect' };
  const roots = { stream, publicKey: key.publicKey, witnessId: 'index-benchmark' };
  const legacy = { roots, scopes: [scope], db: join(dir, 'v1.db') };
  const claim = i => ({ ...scope, operationKey: hash({ i }), requestDigest: hash({ request: i }), executionId: randomUUID() });
  const expectedKey = hash({ i: count - 1 }), missingKey = hash({ i: count });
  const floorOf = receipt => ({ sequence: receipt.payload.sequence, digest: executionAdmissionReceiptDigest(receipt) });
  initializeExecutionAdmission(legacy);
  const original = executionAdmissionTransaction(legacy, claim(0), undefined, key.privateKey).receipt;
  const migrationFloor = floorOf(original);
  const base = { ...legacy, db: join(dir, 'v2.db'), migrationFloor };
  const { migrationDigest: expectedMigrationDigest } = migrateExecutionAdmissionV2(base, legacy.db, key.privateKey);
  const cfg = { ...base, expectedMigrationDigest };
  const builder = openExecutionAdmissionV2(cfg, key.privateKey);
  const prefixCount = successor ? 1024 : count;
  let head;
  try {
    let last = original;
    for (let i = 1; i < prefixCount; i++) {
      const current = builder.decide(claim(i), undefined, true);
      assert.equal(current.disposition, 'new');
      assert.equal(current.receipt.payload.sequence, i + 1);
      last = current.receipt;
    }
    head = floorOf(last);
  } finally { builder.close(); }
  const exact = { ...cfg, retainedFloor: head };
  if (successor) {
    const source = { store: exact, terminal: head }, path = join(dir, 'successor.sqlite');
    function* claims() {
      for (let i = prefixCount; i < count; i++) yield claim(i);
    }
    const staged = measure(() => stageAdmissionHistoryV3(path, source, claims(), key.privateKey));
    const retained = structuredClone(staged.value);
    const replay = measure(() => verifyAdmissionHistoryV3(path, source, retained));
    assert.equal(replay.value.sequence, count);
    const lookups = measure(() => {
      for (let i = 0; i < count; i++) assert.match(replay.value.receiptDigest(hash({ i })), /^[0-9a-f]{64}$/);
      assert.equal(replay.value.receiptDigest(missingKey), undefined);
    });
    const time = ({ wallMs, cpuMs }) => ({ wallMs, cpuMs });
    console.log(JSON.stringify({ records: count, prefixCount, host: cpus()[0]?.model, node: process.version,
      openssl: process.versions.openssl, commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      retained, prefixBytes: statSync(cfg.db).size, successorBytes: statSync(path).size,
      stage: time(staged), replay: time(replay), lookupWithKeyHashAndAssertions: time(lookups),
      processPeakRssKiBOnLinux: process.resourceUsage().maxRSS,
      scope: 'Offline signed V2 prefix and V3 continuation. Fixture retains the pin locally. No live writer or independent custody.' }, null, 2));
  } else if (custody) {
    const signer = hybridKeygen('ml-dsa-65', 'native');
    const authority = { authorityId: 'offline-custodian', keyId: 'epoch-one', keyVersion: 1, publicKey: signer.publicKey };
    const index = join(dir, 'custody.sqlite');
    const run = measure(() => issueIndependentAdmissionCheckpoint(exact, head, index, authority, signer.privateKey, 1, null));
    const { document, pin } = run.value;
    const verified = verifyIndependentAdmissionCheckpoint({ document, pin }, {
      authority, admission: roots, now: Date.now(), trustPolicyVersion: 1,
    }, { head, migrationDigest: expectedMigrationDigest, catalogDigest: null, maxAgeMs: 60000 });
    for (const [k, kind] of [[expectedKey, 'present'], [missingKey, 'absent']]) {
      const proof = provePersistentAdmissionIndex(index, verified.indexPin, k);
      assert.equal(verifyPersistentAdmissionIndex(verified.indexPin, k, proof).kind, kind);
    }
    console.log(JSON.stringify({ records: count, host: cpus()[0]?.model, node: process.version, openssl: process.versions.openssl,
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      databaseBytes: statSync(cfg.db).size, indexBytes: statSync(index).size, processPeakRssKiBOnLinux: process.resourceUsage().maxRSS,
      wallMs: run.wallMs, cpuMs: run.cpuMs, receiptFloor: head, checkpointPin: pin, status: verified.status,
      scope: 'one fresh local fixture; independently keyed offline full replay and Patricia build; exact membership and absence verified' }, null, 2));
  } else {
    const passes = [];
    for (const mode of ['reopen', 'index', 'index', 'reopen', 'reopen', 'index']) {
      if (mode === 'reopen') {
        const run = measure(() => {
          const writer = openExecutionAdmissionV2(exact, key.privateKey);
          try { return writer.status(); } finally { writer.close(); }
        });
        assert.equal(run.value.sequence, count);
        passes.push({ mode, wallMs: run.wallMs, cpuMs: run.cpuMs });
      } else {
        const run = measure(() => buildExecutionAdmissionStateIndex(exact, head));
        const { commitment, commitmentDigest, prove } = run.value;
        const member = prove(expectedKey), absent = prove(missingKey);
        // The fixture uses the newly derived commitment as the known verifier
        // expectation. This does not model production independent custody.
        const checks = measure(() => {
          for (let i = 0; i < 128; i++) {
            const result = verifyExecutionAdmissionStateProof(commitmentDigest, expectedKey, commitment, member);
            assert.equal(result.kind, 'present');
            assert.equal(result.entry.receiptDigest, head.digest);
            assert.equal(verifyExecutionAdmissionStateProof(commitmentDigest, missingKey, commitment, absent).kind, 'absent');
          }
        });
        passes.push({ mode, wallMs: run.wallMs, cpuMs: run.cpuMs, proofChecks: 256, proofCheckWallMs: checks.wallMs,
          membershipBytes: Buffer.byteLength(JSON.stringify(member)), nonMembershipBytes: Buffer.byteLength(JSON.stringify(absent)) });
      }
    }
    console.log(JSON.stringify({ records: count, host: cpus()[0]?.model, node: process.version, openssl: process.versions.openssl,
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      databaseBytes: statSync(cfg.db).size, processPeakRssKiBOnLinux: process.resourceUsage().maxRSS, passes,
      scope: 'shared-host full signed replay, one workstream per process, no per-mode isolated RSS or production claims' }, null, 2));
  }
} finally { rmSync(dir, { recursive: true, force: true }); }
