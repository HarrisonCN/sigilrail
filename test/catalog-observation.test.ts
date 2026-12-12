import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { approveGenerationCatalog, generationCatalogDigest } from '../src/security/admission-generation-approval.js';
import { bindCatalogWriterFence, fetchPinnedCatalog, verifyCatalogObservation } from '../src/security/catalog-observation.js';
import { hybridKeygen } from '../src/security/pq.js';
import { trustRequest } from '../src/security/trust-service-io.js';
import { initializeWitness, startWitness } from '../src/security/witness-service.js';
import { deployment, seal } from './helpers/witness-deployment.js';

it.skipIf(process.platform === 'win32')('observes an independently selected signed catalog across pinned TLS and rejects stale or conflicting evidence', async () => {
  const h = await deployment();
  let server: Awaited<ReturnType<typeof startWitness>> | undefined;
  try {
    const key = hybridKeygen('ml-dsa-65', 'native');
    const authority = { authorityId: 'catalog', keyId: 'catalog-1', keyVersion: 1,
      publicKey: key.publicKey as typeof h.roots.publicKey };
    const admissionKey = h.regKey.publicKey as typeof h.roots.publicKey;
    const digest = '3'.repeat(64);
    const catalog = { format: 1 as const, stream: randomUUID(), admissionRoot: digest, migrationDigest: digest,
      generation: 1, predecessorRotation: null, predecessorArchiveDigests: [], rotation: digest, destination: digest,
      cutoverEndpoint: { sequence: 513, digest }, archives: [{ contentDigest: digest, manifestDigest: digest }] };
    const signed = approveGenerationCatalog(catalog, generationCatalogDigest(catalog), authority, admissionKey, key.privateKey);
    const policy = { authority, admissionKey, retained: signed.pin };
    const file = join(h.dir, 'catalog-approval.json');
    seal(file, signed.document);
    seal(h.wc, { ...h.wcfg, catalogObservation: { ...policy, approvalFile: file } });
    initializeWitness(h.wc);
    server = await startWitness(h.wc);
    const endpoint = h.endpoints.wread!;
    const fenceFile = join(h.dir, 'generation-fence-reader.json');
    seal(fenceFile, { endpoint, roots: h.roots });
    const fence = bindCatalogWriterFence(fenceFile, policy, h.acfg.port);
    await expect(fence.refresh()).rejects.toThrow();
    expect(fence.fresh()).toBe(false);
    fence.close();
    const reader = join(h.dir, 'catalog-reader.json');
    seal(reader, { endpoint, roots: h.roots, selection: policy });
    const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/cli.ts',
      'pq', 'witness', 'observe-catalog', reader, '--json']);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, status: 'PinnedCatalogObserved', pin: signed.pin });
    const nonce = randomBytes(32).toString('base64url');
    const call = (ep = endpoint) => trustRequest(ep, '/v2/catalog/observe', 49152, { nonce });
    const reply = await call() as { document: unknown; proof: { payload: { observedAt: number }; signature: { ed25519: string } } };
    expect(() => verifyCatalogObservation(reply, policy, randomBytes(32).toString('base64url'), h.roots)).toThrow();
    expect(() => verifyCatalogObservation(reply, policy, nonce, h.roots, reply.proof.payload.observedAt + 10000)).toThrow();
    expect(() => verifyCatalogObservation(reply, { ...policy, retained: { ...signed.pin, sequence: 2 } }, nonce, h.roots)).toThrow();
    expect(() => verifyCatalogObservation({ ...reply, proof: { ...reply.proof, signature: { ...reply.proof.signature, ed25519: '' } } }, policy, nonce, h.roots)).toThrow();
    await expect(call({ ...endpoint, tokenFile: h.endpoints.register!.tokenFile })).rejects.toThrow();
    const fork = { ...catalog, destination: 'a'.repeat(64) };
    const conflicting = approveGenerationCatalog(fork, generationCatalogDigest(fork), authority, admissionKey, key.privateKey);
    expect(() => verifyCatalogObservation({ ...reply, document: conflicting.document }, policy, nonce, h.roots)).toThrow();
    seal(file, conflicting.document);
    await expect(call()).rejects.toThrow();
    seal(file, signed.document);
    expect(await fetchPinnedCatalog(endpoint, policy, h.roots)).toEqual(signed.document);
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await h.close();
  }
}, 30000);
