import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { catalogAuthority } from '../src/security/admission-generation-approval.js';
import { issueHistoryCheckpoint, verifyHistoryCheckpoint } from '../src/security/admission-history-checkpoint.js';
import { stageAdmissionHistoryV3 } from '../src/security/admission-history-v3.js';
import { executionAdmissionReceiptDigest, executionAdmissionTransaction, initializeExecutionAdmission, type ExecutionAdmissionReceipt } from '../src/security/execution-admission.js';
import { issueIndependentAdmissionCheckpoint } from '../src/security/execution-admission-independent-checkpoint.js';
import { advanceExecutionAdmissionRecoveryAnchor, initializeExecutionAdmissionRecoveryAnchor,
  startExecutionAdmissionRecoveryAnchor } from '../src/security/execution-admission-recovery-anchor.js';
import { activateExecutionAdmissionV2Archive, migrateExecutionAdmissionV2, openExecutionAdmissionV2 } from '../src/security/execution-admission-v2.js';
import { exportDetachedAdmissionV2Segment } from '../src/security/execution-admission-v2-archive.js';
import { hybridKeygen } from '../src/security/pq.js';
import { hash } from '../src/security/witness-v2.js';
import { localCert, port, seal, sha } from './helpers/witness-deployment.js';

const purpose = 'offline-admission-history-v3';
const floor = (r: ExecutionAdmissionReceipt) => ({ sequence: r.payload.sequence, digest: executionAdmissionReceiptDigest(r) });
const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
const generate = () => hybridKeygen('ml-dsa-65', 'native');
const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
  ['--import', 'tsx', 'src/cli.ts', 'pq', 'execution-admission', ...args], { timeout: 60000, maxBuffer: 32768 })).stdout);

async function fixture(dir: string, count: number, prefix = 3) {
  const root = (name: string) => join(dir, name);
  const save = (name: string, value: unknown) => { seal(root(name), value); return root(name); };
  const writer = generate(), anchor = generate(), prior = generate(), custodian = generate();
  const stream = randomUUID(), roots = { stream, witnessId: 'original', publicKey: writer.publicKey };
  const scope = { stream, tenant: 'team', subject: 'caller', operation: 'lookup', workload: 'stock',
    protocol: 'connect' as const, domain: 'workload' };
  const claim = (i: number) => ({ ...scope, executionId: randomUUID(), operationKey: hash({ i }), requestDigest: hash(i) });
  const legacy = { roots, scopes: [scope], db: root('v1') };
  initializeExecutionAdmission(legacy);
  const first = executionAdmissionTransaction(legacy, claim(1), undefined, writer.privateKey).receipt!;
  const base = { ...legacy, db: root('v2'), migrationFloor: floor(first) };
  const { migrationDigest } = migrateExecutionAdmissionV2(base, legacy.db, writer.privateKey);
  const store = { ...base, expectedMigrationDigest: migrationDigest };
  const active = openExecutionAdmissionV2(store, writer.privateKey);
  const receipts: ExecutionAdmissionReceipt[] = [];
  try {
    for (let i = 2; i <= prefix; i++) receipts.push(active.decide(claim(i), undefined, true).receipt!);
  } finally { active.close(); }
  const terminal = floor(receipts.at(-1)!);
  const priorAuthority = catalogAuthority.parse({ authorityId: 'prefix', keyId: 'prefix-v1', keyVersion: 1, publicKey: prior.publicKey });
  const priorCheckpoint = issueIndependentAdmissionCheckpoint(store, terminal, root('index'), priorAuthority, prior.privateKey, 1, null);
  const authority = { purpose, authorityId: 'successor', keyId: 'v3-custody', keyVersion: 2, publicKey: custodian.publicKey };
  const history = root('v3');
  function* tail() { for (let i = prefix + 1; i <= count; i++) yield claim(i); }
  const endpoint = stageAdmissionHistoryV3(history, { store, terminal }, tail(), writer.privateKey);

  const pin = { anchorId: 'observer', anchorPublicKey: anchor.publicKey, migrationDigest, migrationFloor: store.migrationFloor,
    genesis: floor(receipts[0]!), admission: roots, scopes: [scope] };
  mkdirSync(root('anchor'), { mode: 0o700 });
  const tls = localCert(root('anchor'));
  const endpointFor = (port: number, tokenFile: string) => ({ port, tokenFile: root(tokenFile), caFile: tls.certFile });
  const endpointPort = await port();
  const anchorDb = root('anchor/state');
  const read = randomBytes(32).toString('base64url'), submit = randomBytes(32).toString('base64url');
  writeFileSync(root('read'), read, { mode: 0o600 });
  writeFileSync(root('submit'), submit, { mode: 0o600 });
  const service = save('anchor/service', { pin, db: anchorDb, signingKeyFile: save('anchor/key', anchor.privateKey),
    genesisReceiptFile: save('anchor/genesis', receipts[0]), port: endpointPort, tls, submitTokenSha256: sha(submit), readTokenSha256: sha(read) });
  const reader = { pin, endpoint: endpointFor(endpointPort, 'read') };
  const submitter = save('advance', { pin, endpoint: endpointFor(endpointPort, 'submit') });
  const profile = { format: 1, database: store.db, history, historyPin: save('endpoint', endpoint),
    readerProfile: save('source', { ...roots, migrationDigest, endpoint: endpointFor(await port(), 'unused') }),
    scopesFile: save('scopes', [scope]), migrationReceipt: save('first', first), terminalReceipt: save('terminal', receipts.at(-1)),
    anchorReader: save('reader', reader), v2Authority: save('predecessor', priorAuthority),
    v2Checkpoint: save('prior', priorCheckpoint.document), v2CheckpointPin: save('prior-pin', priorCheckpoint.pin),
    authority: save('authority', authority), policyVersion: 1, maxAgeMs: 120000 };
  const key = save('key', custodian.privateKey);
  const file = save('profile', profile);
  initializeExecutionAdmissionRecoveryAnchor(service);
  const server = await startExecutionAdmissionRecoveryAnchor(service);
  return { file, profile, key, save, root, endpoint, priorCheckpoint, pin, reader, authority, prior, store, terminal, writer,
    anchorDb, submitter, claim, close: async () => {
      if (!server.listening) return;
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }, advance: () => advanceExecutionAdmissionRecoveryAnchor(submitter, pin.genesis, [receipts[1]!]) };
}

describe.skipIf(process.platform === 'win32')('independent offline history custody', () => {
  const total = process.env.SIGILRAIL_OFFLINE_V3_SCALE === '10000' ? 10000 : 3073;
  it(`issues and verifies ${total} actual hybrid-signed records in separate CLI processes without writing the histories`, async () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'offline-custody-'));
    let f: Awaited<ReturnType<typeof fixture>> | undefined;
    try {
      f = await fixture(dir, total);
      await f.advance();
      const files = [f.profile.database, f.profile.history, f.anchorDb, f.profile.historyPin, f.profile.v2CheckpointPin];
      const before = files.map(digest);
      const start = performance.now();
      const result = await cli('issue-v3-history-checkpoint', f.file, '--signing-key', f.key);
      const issued = performance.now();
      expect(result).toMatchObject({ ok: true, status: 'SignedOfflineHistoryCandidate', pin: { format: 1, sequence: total },
        document: { payload: { purpose, previousCheckpoint: f.priorCheckpoint.pin, keyEpoch: 2,
          evidence: { prefix: { terminal: f.terminal }, genesis: f.pin.genesis, endpoint: f.endpoint } } } });
      expect(f.endpoint.segments).toBe(Math.ceil((total - 3) / 256));
      unlinkSync(f.key);
      const check = () => cli('verify-v3-history-checkpoint', f!.file, '--checkpoint', f!.root('signed'), '--checkpoint-pin', f!.root('retained'));
      f.save('signed', result.document); f.save('retained', result.pin);
      expect(await check()).toEqual({ ok: true, status: 'VerifiedOfflineHistory', endpoint: f.endpoint, pin: result.pin });
      const verified = performance.now();
      f.save('retained', { ...result.pin, digest: hash('other') });
      await expect(check()).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.stringContaining('OfflineHistoryCheckpointRefused') });
      const after = files.map(digest);
      expect(after).toEqual(before);
      if (process.env.SIGILRAIL_OFFLINE_V3_REPORT === '1') {
        // Ephemeral fixture commitments only. Never print tokens, claims, keys, private files or messages.
        const { authorityDigest, priorAuthorityDigest, anchorRoot, previousCheckpoint, evidence } = result.document.payload;
        console.log(JSON.stringify({ records: total, authorityDigest, priorAuthorityDigest, anchorRoot, previousCheckpoint,
          evidence, pin: result.pin, before, after, issueCliMs: issued - start, verifyCliMs: verified - issued }));
      }
    } finally { await f?.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 120000);

  it('pins the exact observed prefix before signing and refuses stale, substituted or differently scoped custody', async () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'offline-refusal-'));
    let f: Awaited<ReturnType<typeof fixture>> | undefined;
    try {
      f = await fixture(dir, 9);
      const { file, key, save, authority, profile, reader, prior, writer, pin } = f;
      const issue = () => issueHistoryCheckpoint(file, key);
      await expect(issue()).rejects.toThrow(); // V2 terminal not yet anchored.
      await f.advance();
      const { document, pin: retained } = await issue();
      const verify = () => verifyHistoryCheckpoint(file, f!.root('signed'), f!.root('retained'));
      save('signed', document); save('retained', retained);
      expect(await verify()).toMatchObject({ status: 'VerifiedOfflineHistory', pin: retained });
      save('authority', { ...authority, keyVersion: authority.keyVersion + 1 });
      await expect(verify()).rejects.toThrow('Untrusted');
      save('authority', authority);
      const altered = { ...document, signature: { ...document.signature, mldsa: 'A'.repeat(4412) } };
      save('signed', altered);
      save('retained', { ...retained, digest: hash({ domain: 'sigilrail-offline-admission-history-v3-checkpoint:v1:document', document: altered }) });
      await expect(verify()).rejects.toThrow('Untrusted');
      save('signed', document); save('retained', retained);
      await expect(issueHistoryCheckpoint(file, save('wrong-key', prior.privateKey))).rejects.toThrow('Incorrect');
      for (const other of [writer.publicKey, prior.publicKey, pin.anchorPublicKey]) {
        for (const part of ['ed25519', 'mldsa'] as const) {
          save('authority', { ...authority, publicKey: { ...authority.publicKey, [part]: other[part] } });
          await expect(issue()).rejects.toThrow('independent signing keys');
        }
      }
      save('authority', { ...authority, purpose: 'another-purpose' });
      await expect(issue()).rejects.toThrow();
      save('authority', authority);
      save('profile', { ...profile, maxAgeMs: 1 });
      await expect(issue()).rejects.toThrow('stale');
      save('profile', { ...profile, v2CheckpointPin: save('other-prior', { sequence: 3, digest: hash('other') }) });
      await expect(issue()).rejects.toThrow('Invalid independent checkpoint');
      save('profile', { ...profile, policyVersion: 2 });
      await expect(issue()).rejects.toThrow('Invalid independent checkpoint');
      save('profile', profile);
      save('endpoint', { ...f.endpoint, manifest: hash('other') });
      await expect(issue()).rejects.toThrow('manifest pin');
      save('endpoint', f.endpoint);
      save('reader', { ...reader, pin: { ...pin, genesis: { ...pin.genesis, digest: hash('other') } } });
      await expect(issue()).rejects.toThrow('Unmatched');
      save('reader', reader);
      const snapshot = f.root('snapshot');
      copyFileSync(f.store.db, snapshot);
      save('profile', { ...profile, database: snapshot });
      const active = openExecutionAdmissionV2(f.store, writer.privateKey);
      let next;
      try { next = active.decide(f.claim(10), undefined, true).receipt!; } finally { active.close(); }
      await advanceExecutionAdmissionRecoveryAnchor(f.submitter, f.terminal, [next]);
      await expect(issue()).rejects.toThrow('advanced beyond');
      await expect(verify()).rejects.toThrow('advanced beyond');
      await f.close();
      await expect(verify()).rejects.toThrow();
    } finally { await f?.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 30000);

  it('refuses a frozen original and its detached successor', async () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), 'offline-cutover-'));
    let f: Awaited<ReturnType<typeof fixture>> | undefined;
    try {
      f = await fixture(dir, 514, 513);
      const archive = f.root('archive'), successor = f.root('successor');
      const pin = { file: archive, digest: exportDetachedAdmissionV2Segment(f.store, 1, archive).digest };
      activateExecutionAdmissionV2Archive({ ...f.store, archivePins: [pin], retainedFloor: f.terminal }, successor);
      await expect(issueHistoryCheckpoint(f.file, f.key)).rejects.toThrow('path-bound successor');
      seal(f.file, { ...f.profile, database: successor });
      await expect(issueHistoryCheckpoint(f.file, f.key)).rejects.toThrow('archive content pins');
    } finally { await f?.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 30000);
});
