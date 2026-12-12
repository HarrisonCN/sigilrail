import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { approveGenerationCatalog, generationCatalogDigest } from '../src/security/admission-generation-approval.js';
import { fetchPinnedCatalog } from '../src/security/catalog-observation.js';
import { catalogRegister } from '../src/security/catalog-register.js';
import { hybridKeygen } from '../src/security/pq.js';
import { initializeWitness, startWitness } from '../src/security/witness-service.js';
import { deployment, seal } from './helpers/witness-deployment.js';

it.skipIf(process.platform === 'win32')('serializes competing signed successors, observes the winner and detects restore below custody floor', async () => {
  const h = await deployment();
  let server: Awaited<ReturnType<typeof startWitness>> | undefined;
  try {
    const key = hybridKeygen('ml-dsa-65', 'native');
    const authority = { authorityId: 'publisher', keyId: 'catalog-1', keyVersion: 1, publicKey: key.publicKey as typeof h.roots.publicKey };
    const admissionKey = h.regKey.publicKey as typeof h.roots.publicKey;
    const digest = '2'.repeat(64);
    const catalog = { format: 1 as const, generation: 1, admissionRoot: digest, stream: randomUUID(), migrationDigest: digest,
      predecessorArchiveDigests: [], predecessorRotation: null, destination: digest, rotation: digest,
      cutoverEndpoint: { sequence: 513, digest }, archives: [{ contentDigest: digest, manifestDigest: digest }] };
    const first = approveGenerationCatalog(catalog, generationCatalogDigest(catalog), authority, admissionKey, key.privateKey);
    const db = join(h.dir, 'catalog.sqlite'), file = join(h.dir, 'custody.json'), backup = join(h.dir, 'catalog.bak');
    const config = { db, genesis: first.pin, retained: first.pin, authority, admissionKey };
    seal(file, config);
    expect(catalogRegister(file, { kind: 'init', document: first.document }).pin).toEqual(first.pin);
    copyFileSync(db, backup);
    const candidates = ['3', '4'].map(ch => {
      const d = ch.repeat(64);
      const next = { ...catalog, generation: 2, predecessorRotation: digest, predecessorArchiveDigests: [digest], rotation: d,
        destination: d, cutoverEndpoint: { sequence: 1025, digest: d }, archives: [...catalog.archives, { manifestDigest: d, contentDigest: d }] };
      return approveGenerationCatalog(next, generationCatalogDigest(next), authority, admissionKey, key.privateKey, { ...first, authority });
    });
    const results = await Promise.allSettled(candidates.map((candidate, i) => {
      const path = join(h.dir, 'candidate-' + i);
      seal(path, candidate.document);
      return promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'pq', 'witness', 'catalog-publish', file, path, '--json']);
    }));
    expect(results.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    const winner = candidates[results.findIndex(x => x.status === 'fulfilled')]!;
    expect(catalogRegister(file, { kind: 'publish', document: winner.document }).pin).toEqual(winner.pin);
    const policy = { authority, admissionKey, retained: winner.pin };
    seal(file, { ...config, retained: winner.pin });
    seal(h.wc, { ...h.wcfg, catalogObservation: { ...policy, registerConfig: file } });
    initializeWitness(h.wc);
    server = await startWitness(h.wc);
    expect(await fetchPinnedCatalog(h.endpoints.wread!, policy, h.roots)).toEqual(winner.document);
    copyFileSync(backup, db);
    expect(() => catalogRegister(file, { kind: 'read' })).toThrow('floor missing');
    await expect(fetchPinnedCatalog(h.endpoints.wread!, policy, h.roots)).rejects.toThrow();
  } finally {
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await h.close();
  }
}, 30000);
