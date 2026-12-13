/** Detached V3 custody: no writer, approval publication or stored latest-head assumption. */
import { z } from 'zod';
import { catalogAuthority, catalogRegisterSuccessor, generationApprovalPin, independentCatalogAuthority,
  verifyGenerationApproval } from './admission-generation-approval.js';
import { replayDetachedAdmissionHistoryV3 } from './admission-history-v3.js';
import { bindCatalogCustodyReader } from './catalog-observation.js';
import { MAX_ADMISSION_V2_SEGMENTS } from './execution-admission-v2.js';
import { parseExecutionAdmissionV2CutoverPins } from './execution-admission-v2-archive.js';
import { ed25519PublicKey, type HybridPublicKey } from './pq.js';
import { protectedText, trustPath } from './trust-service-io.js';
import { digestHex, hash } from './witness-v2.js';

export const detachedHistoryProfile = z.object({
  archivePins: trustPath, authority: trustPath, registerReader: trustPath, catalogDigest: digestHex,
  approvals: z.array(z.object({ document: trustPath, pin: trustPath }).strict()).min(1).max(MAX_ADMISSION_V2_SEGMENTS),
}).strict();

type Source = Parameters<typeof replayDetachedAdmissionHistoryV3>[1];
type Publication = ReturnType<typeof catalogRegisterSuccessor>;
type Profile = z.infer<typeof detachedHistoryProfile>;
const read = (file: string): unknown => JSON.parse(protectedText(file, 32768, true));

/** Every link is selected externally, not inferred from the final approval or database. */
export function bindDetachedHistory(profile: Profile, admissionKey: HybridPublicKey, started: number, maxAgeMs: number) {
  const authority = independentCatalogAuthority(catalogAuthority.parse(read(profile.authority)), admissionKey);
  const documents: Publication[] = [];
  const pins = profile.approvals.map(({ document, pin }) => {
    const next = catalogRegisterSuccessor(read(document), authority, admissionKey, documents.at(-1));
    const retained = generationApprovalPin.parse(read(pin));
    if (retained.sequence !== next.payload.catalog.generation || retained.digest !== hash(next)) {
      throw new Error('Unmatched independent catalog floor');
    }
    documents.push(next);
    return retained;
  });
  const latest = documents.at(-1)!, retained = pins.at(-1)!;
  const { catalog, catalogDigest } = latest.payload;
  if (catalogDigest !== profile.catalogDigest) throw new Error('Unexpected catalog digest');
  const archivePins = parseExecutionAdmissionV2CutoverPins(read(profile.archivePins));
  const register = bindCatalogCustodyReader(profile.registerReader, { authority, admissionKey, retained });
  const { roots } = register;
  const witness = { authorityId: roots.witnessId, keyId: roots.keyId, keyVersion: roots.keyVersion, publicKey: roots.publicKey };
  independentCatalogAuthority(witness, authority.publicKey);
  const trustRoot = ed25519PublicKey(roots.authorityPublicKey);
  function separate(key: HybridPublicKey) {
    independentCatalogAuthority(witness, key);
    independentCatalogAuthority(authority, key);
    if (trustRoot.equals(ed25519PublicKey(key.ed25519))) throw new Error('Witness root requires independent signing keys');
  }
  separate(admissionKey);
  if (trustRoot.equals(ed25519PublicKey(authority.publicKey.ed25519))) throw new Error('Independent catalog root required');

  function checkAge(now: number) {
    if (now < latest.payload.approvedAt || now - documents[0]!.payload.approvedAt >= maxAgeMs) {
      throw new Error('Stale catalog approval chain');
    }
  }
  checkAge(started);

  return {
    separate, register,
    physical: { ordinal: catalog.generation, rotation: catalog.rotation, previousRotation: catalog.predecessorRotation,
      catalogDigest, archives: catalog.archives },
    commitment: { catalogDigest, pins, authorityDigest: hash(authority), authorityEpoch: authority.keyVersion,
      witnessRootsDigest: hash(roots) },
    replay(history: string, source: Source, endpoint: unknown) {
      const { physical, evidence } = replayDetachedAdmissionHistoryV3(history,
        { ...source, store: { ...source.store, archivePins } }, endpoint, documents.map(d => d.payload.catalog));
      verifyGenerationApproval(physical, latest, authority, admissionKey, retained);
      return evidence;
    },
    requireFresh(now: number, signedAt: number) {
      checkAge(now);
      checkAge(signedAt);
      for (const [i, file] of profile.approvals.entries()) {
        const pin = generationApprovalPin.parse(read(file.pin));
        if (pin.sequence !== pins[i]!.sequence || pin.digest !== pins[i]!.digest) throw new Error('Catalog floor changed');
      }
      if (!register.fresh()) throw new Error('Catalog register observation expired');
    },
  };
}
