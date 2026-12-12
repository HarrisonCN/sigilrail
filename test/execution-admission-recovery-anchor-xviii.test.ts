import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { expect, it } from 'vitest';
import { executionAdmissionReceiptDigest, executionAdmissionTransaction, initializeExecutionAdmission, verifyExecutionAdmissionResponse } from '../src/security/execution-admission.js';
import { openExecutionAdmissionV2 } from '../src/security/execution-admission-v2.js';
import { executionAdmissionClientRoots, migrateExecutionAdmissionService, startExecutionAdmissionService } from '../src/security/execution-admission-service.js';
import { advanceExecutionAdmissionRecoveryAnchor, bindExecutionAdmissionRecoveryAnchor, bindGatewayRecoveryAnchor, fetchExecutionAdmissionRecoveryAnchor,
  initializeExecutionAdmissionRecoveryAnchor, startExecutionAdmissionRecoveryAnchor } from '../src/security/execution-admission-recovery-anchor.js';
import { experimentActivateOriginalAdmissionBatch, experimentConfirmAdmissionBatch, experimentQueueOriginalAdmissions } from '../src/security/execution-admission-batch-experiment.js';
import { hybridKeygen } from '../src/security/pq.js';
import { bindGatewayAdmissionRecovery } from '../src/security/gateway-admission-recovery.js';
import { bindTrustRequest } from '../src/security/trust-service-io.js';
import { hash } from '../src/security/witness-v2.js';
import { startStrictMeasurement } from './helpers/strict-workload-benchmark.js';
import { cli, localCert, port, seal, sha, stop } from './helpers/witness-deployment.js';

const modes = ['reservation', 'subprocess', 'live-in-process', 'live-group-experiment', 'original-activation-experiment', 'original-queue-experiment', ...(process.env.SIGILRAIL_ANCHOR_BATCH_JSON ? ['batch-experiment'] : [])];
it.skipIf(process.platform === 'win32').each(modes)('anchors exact Admission V2 receipts over real TLS and detects a stale floor (%s)', async mode => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'admission-recovery-anchor-'));
  let child: ChildProcess | undefined;
  let server: Awaited<ReturnType<typeof startExecutionAdmissionRecoveryAnchor>> | undefined;
  async function closePeer() {
    if (server) {
      const current = server;
      server = undefined;
      current.closeAllConnections();
      await new Promise<void>((done, reject) => current.close(error => error ? reject(error) : done()));
    }
    if (child) { await stop(child); child = undefined; }
  }
  try {
    const signer = hybridKeygen('ml-dsa-65', 'native'), anchor = hybridKeygen('ml-dsa-65', 'native'), stream = randomUUID();
    const scope = { stream, tenant: 'tenant', domain: 'workload', subject: 'caller', workload: 'operation',
      operation: 'inventory.lookup', protocol: 'connect' as const };
    const roots = { stream, publicKey: signer.publicKey, witnessId: 'independent-dispatch' };
    const legacy = { db: join(dir, 'v1.db'), roots, scopes: [scope] };
    const claim = (i: number) => ({ ...scope, operationKey: hash({ i }), requestDigest: hash({ request: i }), executionId: randomUUID() });
    initializeExecutionAdmission(legacy);
    const v1 = executionAdmissionTransaction(legacy, claim(0), undefined, signer.privateKey).receipt!;
    const migrationFloor = { sequence: 1, digest: executionAdmissionReceiptDigest(v1) };
    const migrationReceiptFile = join(dir, 'v1-receipt.json'), signingKeyFile = join(dir, 'admission-key.json');
    seal(migrationReceiptFile, v1); seal(signingKeyFile, signer.privateKey);
    const db = join(dir, 'v2.db'), file = join(dir, 'admission.json'), tls = localCert(dir), admissionPort = await port();
    seal(file, { port: admissionPort, tls, db, signingKeyFile, witnessId: roots.witnessId, stream, witnessKeyDigest: hash(signer.publicKey),
      scopes: [scope], readTokenSha256: sha('admission-read'), claimTokenSha256: sha('admission-claim'), v2: { migrationReceiptFile } });
    const migration = migrateExecutionAdmissionService(file, legacy.db);
    const writer = openExecutionAdmissionV2({ ...legacy, db, migrationFloor, expectedMigrationDigest: migration.migrationDigest }, signer.privateKey);
    const batching = mode === 'batch-experiment';
    const liveActivation = mode === 'original-activation-experiment';
    const liveQueue = mode === 'original-queue-experiment';
    const liveGroup = mode === 'reservation' || mode === 'live-group-experiment' || liveActivation || liveQueue;
    const count = liveGroup ? 1 : batching ? 9 : 3;
    let records;
    try { records = Array.from({ length: count }, (_unused, i) => i + 1).map(i => writer.decide(claim(i), undefined, true).receipt!); }
    finally { writer.close(); }
    const [genesis, next, tip] = records;
    const genesisFloor = { sequence: 2, digest: executionAdmissionReceiptDigest(genesis!) };
    const custody = join(dir, 'custody');
    mkdirSync(custody, { mode: 0o700 });
    const configFile = join(custody, 'service.json'), reader = join(custody, 'reader.json'), submit = join(custody, 'submit.json');
    const anchorDb = join(custody, 'anchor.db'), genesisReceiptFile = join(custody, 'genesis.json'), anchorKeyFile = join(custody, 'key.json');
    seal(genesisReceiptFile, genesis); seal(anchorKeyFile, anchor.privateKey);
    const pin = { anchorId: 'recovery-custodian', anchorPublicKey: anchor.publicKey, migrationDigest: migration.migrationDigest,
      migrationFloor, genesis: genesisFloor, admission: roots, scopes: [scope] };
    const endpoint = { port: await port(), caFile: '', tokenFile: join(custody, 'read-token') };
    const anchorTls = localCert(custody);
    endpoint.caFile = anchorTls.certFile;
    const submitEndpoint = { ...endpoint, tokenFile: join(custody, 'submit-token') };
    const [readToken, submitToken] = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')];
    writeFileSync(endpoint.tokenFile, readToken, { mode: 0o600 });
    writeFileSync(submitEndpoint.tokenFile, submitToken, { mode: 0o600 });
    seal(configFile, { reserveOriginalBudget: mode === 'reservation' ? true : undefined, pin, db: anchorDb, signingKeyFile: anchorKeyFile, genesisReceiptFile, port: endpoint.port, tls: anchorTls,
      submitTokenSha256: sha(submitToken), readTokenSha256: sha(readToken) });
    seal(reader, { pin, endpoint }); seal(submit, { pin, endpoint: submitEndpoint });
    if (mode !== 'live-in-process' && !liveGroup) {
      expect(cli('pq', 'execution-admission', 'recovery-anchor', 'init', configFile, '--json')).toMatchObject({ ok: true, floor: genesisFloor });
    } else {
      expect(initializeExecutionAdmissionRecoveryAnchor(configFile)).toEqual(genesisFloor);
    }
    const stale = join(custody, 'stale.db');
    copyFileSync(anchorDb, stale);
    async function launch() {
      if (mode === 'live-in-process' || liveGroup) { server = await startExecutionAdmissionRecoveryAnchor(configFile); return; }
      const current = child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'pq', 'execution-admission', 'recovery-anchor', 'start', configFile, '--json']);
      await new Promise<void>((ready, reject) => {
        createInterface({ input: current.stdout! }).once('line', line => JSON.parse(line).ok ? ready() : reject(new Error('Anchor refused startup')));
        current.once('error', reject); current.once('exit', () => reject(new Error('Anchor stopped')));
      });
    }
    if (liveGroup) {
      await launch();
      const options = { ...legacy, db, migrationFloor, expectedMigrationDigest: migration.migrationDigest };
      const local = openExecutionAdmissionV2(options, signer.privateKey);
      const originalA = claim(2), originalB = claim(3), originalC = claim(4), originalD = claim(5);
      const remote = { batchLimit: 8, advance: (floor: typeof genesisFloor, receipts: unknown[]) =>
        advanceExecutionAdmissionRecoveryAnchor(submit, floor, receipts) };
      if (mode === 'reservation') {
        const bound = bindExecutionAdmissionRecoveryAnchor(reader, submit, options, admissionPort);
        const reserve = () => bound.reserveOriginal(genesisFloor, [originalA, originalB]);
        try {
          const competing = await Promise.allSettled([reserve(), reserve()]);
          const granted = competing.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
          expect(granted).toHaveLength(1);
          await granted[0]!.cancel();
          await expect(granted[0]!.cancel()).rejects.toThrow();
          const abandoned = await reserve();
          await sleep(1050);
          expect(abandoned.valid()).toBe(false);
          await expect(abandoned.cancel()).rejects.toThrow();
          await expect(bound.reserveOriginal(genesisFloor, [{ ...originalA, tenant: 'different' }])).rejects.toThrow();
          const beforeRestart = await reserve();
          await closePeer();
          await launch();
          await expect(beforeRestart.cancel()).rejects.toThrow();
          const lease = await reserve();
          const records = local.commitFreshBatch([originalA, originalB], genesisFloor);
          await expect(bound.advance(genesisFloor, records)).rejects.toThrow();
          await expect(lease.advance(genesisFloor, [...records].reverse())).rejects.toThrow();
          expect((await bound.head(genesisFloor)).payload.floor).toEqual(genesisFloor);
          expect((await lease.advance(genesisFloor, records)).payload.disposition).toBe('advanced');
          await expect(lease.advance(genesisFloor, records)).rejects.toThrow();
          let floor = (await bound.head(genesisFloor)).payload.floor;
          expect(floor.sequence).toBe(4);
          // Begin a fresh service window. Spend all four physical write slots using real receipts.
          await closePeer();
          await launch();
          for (let i = 0; i < 4; i++) {
            const receipt = local.commitFreshBatch([claim(100 + i)], floor);
            floor = (await bound.advance(floor, receipt)).payload.floor;
          }
          const denied = claim(200);
          await expect(experimentActivateOriginalAdmissionBatch(local, bound, floor, [{
            claim: denied, nonce: randomBytes(32).toString('base64url'), prior: floor,
            deadlineMs: performance.now() + 4500, signal: new AbortController().signal, isEligible: () => true,
          }], { roots, key: signer.privateKey, migrationDigest: migration.migrationDigest }, bound.reserveOriginal))
            .rejects.toMatchObject({ status: 429 });
          expect(local.decide(denied, floor, true, false).disposition).toBe('unknown');
          expect(local.status().sequence).toBe(floor.sequence);
        } finally { local.close(); }
        return;
      }
      if (liveQueue) {
        const bound = bindExecutionAdmissionRecoveryAnchor(reader, submit, options, admissionPort);
        const reached = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
        const queuedAbort = new AbortController(), committedAbort = new AbortController();
        const original = (request: ReturnType<typeof claim>, signal = new AbortController().signal) => ({
          claim: request, nonce: randomBytes(32).toString('base64url'), prior: genesisFloor, signal,
          deadlineMs: performance.now() + 5000, isEligible: () => true,
        });
        let pauses = 0;
        const queue = experimentQueueOriginalAdmissions(local, { ...bound, async advance(floor, receipts) {
          const result = await bound.advance(floor, receipts);
          if (pauses++ === 0) { reached.resolve(); await finish.promise; }
          return result;
        } }, genesisFloor, { roots, key: signer.privateKey, migrationDigest: migration.migrationDigest }, 3);
        try {
          const a = original(originalA), b = original(originalB, committedAbort.signal);
          const first = queue.enqueue(a), second = queue.enqueue(b);
          await Promise.race([reached.promise, first.then(() => { throw new Error('Queue must wait for original acknowledgement'); })]);
          await expect(queue.enqueue({ ...original(originalC), nonce: a.nonce })).rejects.toThrow('already queued');
          const waiting = queue.enqueue(original(originalC, queuedAbort.signal));
          await expect(queue.enqueue(original(originalD))).rejects.toThrow('queue is full');
          queuedAbort.abort();
          expect(await waiting).toEqual({ status: 'not-committed' });
          committedAbort.abort();
          const d = original(originalD), following = queue.enqueue(d);
          finish.resolve();
          const [aResult, bResult, dResult] = await Promise.all([first, second, following]);
          expect(bResult).toEqual({ status: 'consumed-without-activation' });
          for (const [result, request, sequence] of [[aResult, a, 3], [dResult, d, 5]] as const) {
            if (result.status !== 'activation-issued') throw new Error('Expected authenticated original response');
            expect(verifyExecutionAdmissionResponse(result.response, roots, request.nonce, 'claim',
              request.claim, request.prior, 2, migration.migrationDigest)).toMatchObject({
              disposition: 'new', receipt: { payload: { executionId: request.claim.executionId, sequence } },
            });
          }
          expect(local.decide(originalB, genesisFloor, true, false).disposition).toBe('historical');
          expect(local.decide(originalC, genesisFloor, true, false).disposition).toBe('unknown');
          expect((await bound.head(genesisFloor)).payload.floor.sequence).toBe(5);
          await closePeer();
          await expect(queue.enqueue(original(originalC))).rejects.toThrow('queue stopped; no activation returned');
          expect(local.decide(originalC, genesisFloor, true, false).disposition).toBe('unknown');
          await expect(queue.enqueue(original(originalC))).rejects.toThrow('queue is closed');
        } finally { finish.resolve(); queue.close(); local.close(); }
        return;
      }
      if (liveActivation) {
        try {
          const cancelledBefore = new AbortController(), cancelledAfter = new AbortController();
          cancelledBefore.abort();
          const original = (request: ReturnType<typeof claim>, signal = new AbortController().signal) => ({
            claim: request, nonce: randomBytes(32).toString('base64url'), prior: genesisFloor, signal,
            deadlineMs: performance.now() + 5000, isEligible: () => true,
          });
          const skipped = original(originalA, cancelledBefore.signal);
          const completed = original(originalB);
          const cancelled = original(originalC, cancelledAfter.signal);
          const signerConfig = { roots, key: signer.privateKey, migrationDigest: migration.migrationDigest };
          const result = await experimentActivateOriginalAdmissionBatch(local, {
            ...remote,
            async advance(floor, receipts) {
              const acknowledged = await remote.advance(floor, receipts);
              cancelledAfter.abort();
              return acknowledged;
            },
          }, genesisFloor, [skipped, completed, cancelled], signerConfig);
          expect(result.map(r => r.status)).toEqual(['not-committed', 'activation-issued', 'consumed-without-activation']);
          for (const index of [0, 2]) expect(result[index]).not.toHaveProperty('response');
          const accepted = result[1]!;
          if (accepted.status !== 'activation-issued') throw new Error('Missing fixture activation');
          expect(verifyExecutionAdmissionResponse(accepted.response, roots, completed.nonce, 'claim',
            completed.claim, completed.prior, 2, migration.migrationDigest)).toMatchObject({
            disposition: 'new', receipt: { payload: { executionId: completed.claim.executionId, sequence: 3 } },
          });
          expect(local.decide(originalA, genesisFloor, true, false).disposition).toBe('unknown');
          expect(local.decide(originalC, genesisFloor, true, false).disposition).toBe('historical');
          const latest = (await fetchExecutionAdmissionRecoveryAnchor(reader)).payload.floor;
          expect(latest.sequence).toBe(4);
          const retried = await experimentActivateOriginalAdmissionBatch(local, remote, latest,
            [original(originalC), { ...original(originalD), prior: { ...genesisFloor, digest: '5'.repeat(64) } }], signerConfig);
          expect(retried).toEqual([{ status: 'not-committed' }, { status: 'not-committed' }]);
          expect((await fetchExecutionAdmissionRecoveryAnchor(reader)).payload.floor).toEqual(latest);
        } finally { local.close(); }
        return;
      }
      let provenTip: typeof genesisFloor;
      try {
        expect(() => local.commitFreshBatch([originalA, originalA], genesisFloor)).toThrow('distinct fresh');
        expect(local.status().sequence).toBe(genesisFloor.sequence);
        expect((await fetchExecutionAdmissionRecoveryAnchor(reader)).payload.floor).toEqual(genesisFloor);
        const first = await experimentConfirmAdmissionBatch(local, remote, genesisFloor, [originalA, originalB]);
        expect(first).toMatchObject({ status: 'confirmed', count: 2, floor: { sequence: 4 } });
        expect(first).not.toHaveProperty('activation');
        if (first.status !== 'confirmed') throw new Error('Exact batch confirmation required');
        const prior = first.floor;
        const lost = await experimentConfirmAdmissionBatch(local, {
          ...remote,
          async advance(floor, receipts) {
            // Real remote commit and authenticated acknowledgement; model losing
            // only the original handler's response after that durable boundary.
            await remote.advance(floor, receipts);
            throw new Error('Fixture: acknowledgement not delivered to original handler');
          },
        }, prior, [originalC, originalD]);
        expect(lost).toEqual({ status: 'locally-consumed-not-confirmed', count: 2 });
        expect(lost).not.toHaveProperty('activation');
        const history = local.recoveryHistory(prior, 8);
        expect(history.receipts).toHaveLength(2);
        provenTip = history.head;
        expect((await remote.advance(prior, history.receipts)).payload.disposition).toBe('historical');
        await expect(experimentConfirmAdmissionBatch(local, remote, provenTip, [originalC]))
          .rejects.toThrow('distinct fresh');
      } finally { local.close(); }
      await closePeer();
      await launch();
      expect((await fetchExecutionAdmissionRecoveryAnchor(reader, provenTip!)).payload.floor).toEqual(provenTip!);
      const recovered = openExecutionAdmissionV2({ ...options, retainedFloor: provenTip! }, signer.privateKey);
      try {
        expect(recovered.status().sequence).toBe(6);
        for (const original of [originalA, originalB, originalC, originalD]) {
          expect(recovered.decide(original, undefined, true)).toMatchObject({ disposition: 'historical',
            receipt: { payload: { executionId: original.executionId } } });
        }
        // Exercise the real segment-seal boundary in the same writer. This
        // portion is local durability only; the anchor stays at provenTip.
        let localFloor = provenTip!;
        for (let i = 6; i <= 511; i++) {
          const receipt = recovered.decide(claim(i), localFloor, true).receipt!;
          localFloor = { sequence: receipt.payload.sequence, digest: executionAdmissionReceiptDigest(receipt) };
        }
        const crossing = recovered.commitFreshBatch([claim(512), claim(513), claim(514)], localFloor);
        expect(crossing.map(r => r.payload.sequence)).toEqual([513, 514, 515]);
        expect(crossing[0]!.payload).toMatchObject({ sealedSegmentDigest: null });
        expect(crossing[1]!.payload).toMatchObject({ sealedSegmentDigest: recovered.status().manifestHead });
        expect(recovered.status().sealedSegments).toBe(1);
      } finally { recovered.close(); }
      const sealed = openExecutionAdmissionV2({ ...options, retainedFloor: provenTip! }, signer.privateKey);
      try { expect(sealed.status()).toMatchObject({ sequence: 515, sealedSegments: 1 }); }
      finally { sealed.close(); }
      return;
    }
    const tipFloor = { sequence: 4, digest: executionAdmissionReceiptDigest(tip!) };
    if (batching) {
      const expected = { sequence: 10, digest: executionAdmissionReceiptDigest(records.at(-1)!) };
      const requests = records.slice(1);
      const trials = [];
      for (const width of [1, 8, 8, 1]) {
        copyFileSync(stale, anchorDb);
        await launch();
        expect((await fetchExecutionAdmissionRecoveryAnchor(reader)).payload.floor).toEqual(genesisFloor);
        const metrics = startStrictMeasurement(child!.pid!, 'Recovery Anchor subprocess; pacing included');
        const began = performance.now(), rtts: number[] = [];
        let floor = genesisFloor;
        try {
          for (let i = 0; i < requests.length; i += width) {
            const start = performance.now();
            const r = await advanceExecutionAdmissionRecoveryAnchor(submit, floor, requests.slice(i, i + width));
            rtts.push(performance.now() - start);
            expect(r.payload.disposition).toBe('advanced');
            expect(r.payload.kind).toBe('advance');
            expect(r.payload).not.toHaveProperty('activation');
            floor = r.payload.floor;
            if (i + width < requests.length) await sleep(Math.max(0, 275 - (performance.now() - start)));
          }
        } finally {
          const wallMs = performance.now() - began;
          trials.push({ width, requests: rtts.length, wallMs, rtts, anchorProcess: metrics.stop().gatewayProcess });
        }
        expect(floor).toEqual(expected);
        await closePeer();
        await launch();
        expect((await fetchExecutionAdmissionRecoveryAnchor(reader, expected)).payload.floor).toEqual(expected);
        await closePeer();
      }
      writeFileSync(process.env.SIGILRAIL_ANCHOR_BATCH_JSON!, JSON.stringify({
        receiptsPerTrial: requests.length, node: process.version, openssl: process.versions.openssl,
        intervalMs: 275, scope: 'historical recovery only', trials,
      }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
      return;
    }
    await launch();
    const before = await fetchExecutionAdmissionRecoveryAnchor(reader);
    expect(before.payload.floor).toEqual(genesisFloor);
    await expect(advanceExecutionAdmissionRecoveryAnchor(reader, genesisFloor, [next])).rejects.toThrow();
    await expect(advanceExecutionAdmissionRecoveryAnchor(submit, genesisFloor, [tip])).rejects.toThrow();
    await expect(advanceExecutionAdmissionRecoveryAnchor(submit, genesisFloor, [next, next])).rejects.toThrow();
    expect((await fetchExecutionAdmissionRecoveryAnchor(reader)).payload.floor).toEqual(genesisFloor);
    const committed = await advanceExecutionAdmissionRecoveryAnchor(submit, genesisFloor, [next, tip]);
    expect(committed.payload).toMatchObject({ disposition: 'advanced', floor: tipFloor });
    if (mode === 'live-in-process') {
      // Keep these real TLS/SQLite services in-process so the coverage job
      // observes the same production handler exercised by the Gateway fixture.
      const admissionEndpoint = { port: admissionPort, caFile: tls.certFile };
      const migrationDigest = migration.migrationDigest;
      const makeProfile = (role: string) => {
        const profile = join(dir, role + '-profile'), tokenFile = join(dir, role + '-token');
        const secret = randomBytes(32).toString('base64url');
        writeFileSync(tokenFile, secret, { mode: 0o600 });
        seal(profile, { ...roots, migrationDigest, endpoint: { ...admissionEndpoint, tokenFile } });
        return { profile, secret };
      };
      const readRole = makeProfile('admission-reader'), writeRole = makeProfile('admission-writer'), historyRole = makeProfile('admission-history');
      const provision = { port: admissionPort, tls, db, signingKeyFile, witnessId: roots.witnessId, stream,
        witnessKeyDigest: hash(roots.publicKey), scopes: [scope],
        readTokenSha256: sha(readRole.secret), claimTokenSha256: sha(writeRole.secret),
        v2: { migrationReceiptFile, migrationDigest, originalAdmission: true,
          recoveryAnchor: { readerProfile: reader, submitProfile: submit }, recoveryHistoryTokenSha256: sha(historyRole.secret) } };
      seal(file, { ...provision, v2: { ...provision.v2, recoveryHistoryTokenSha256: sha(readRole.secret) } });
      await expect(startExecutionAdmissionService(file)).rejects.toThrow('Invalid admission service provisioning');
      seal(file, provision);
      const admission = await startExecutionAdmissionService(file);
      try {
        expect(() => bindGatewayRecoveryAnchor(reader, roots, migrationDigest, admissionPort, [endpoint.port])).toThrow('anchor pin differs');
        const readerRoots = executionAdmissionClientRoots(readRole.profile);
        const recover = bindGatewayAdmissionRecovery({ historyFile: historyRole.profile, anchorReaderFile: reader },
          executionAdmissionClientRoots(writeRole.profile), readerRoots, []);
        const historyRequest = { prior: genesisFloor, limit: 2 };
        const path = '/v2/recovery-history';
        await expect(bindTrustRequest(readerRoots.endpoint).call(path, 8192, historyRequest, 401)).resolves.toBeDefined();
        const historyWire = bindTrustRequest(executionAdmissionClientRoots(historyRole.profile).endpoint);
        await expect(historyWire.call(path, 8192, { ...historyRequest, limit: 0 }, 400)).resolves.toBeDefined();
        await expect(recover(genesisFloor, new AbortController().signal)).resolves.toEqual({ floor: tipFloor, verifiedReceipts: 2 });
        await expect(recover(tipFloor, new AbortController().signal)).resolves.toEqual({ floor: tipFloor, verifiedReceipts: 0 });
      } finally {
        admission.closeAllConnections();
        await new Promise<void>((done, reject) => admission.close(error => error ? reject(error) : done()));
      }
    }
    const retry = await advanceExecutionAdmissionRecoveryAnchor(submit, genesisFloor, [next, tip]);
    expect(retry.payload).toMatchObject({ disposition: 'historical', floor: tipFloor });
    expect(new Set([before.payload.nonce, committed.payload.nonce, retry.payload.nonce]).size).toBe(3);
    await closePeer();
    await launch();
    expect((await fetchExecutionAdmissionRecoveryAnchor(reader, tipFloor)).payload.floor).toEqual(tipFloor);
    await closePeer();
    copyFileSync(stale, anchorDb);
    await launch();
    await expect(fetchExecutionAdmissionRecoveryAnchor(reader, tipFloor)).rejects.toThrow();
    expect((await fetchExecutionAdmissionRecoveryAnchor(reader)).payload.floor).toEqual(genesisFloor);
  } finally { await closePeer(); rmSync(dir, { recursive: true, force: true }); }
}, 60_000);
