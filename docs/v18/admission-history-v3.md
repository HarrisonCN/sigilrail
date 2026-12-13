# Phase XXVII · offline signed admission history V3

**Experimental.** Measure a 10,000-record authenticated history without changing V2 capacity, the live Admission writer, Anchor or any activation rule. This is a separate offline format. A record here cannot authorize or resume execution.

## Decision and trust boundary

Use a sequential signed continuation and full read-only replay before building a process-local exact lookup map. This measures the cost of retaining every original signature. It gives no succinct proof to a remote verifier. Memory and startup work grow with history length. There is no compaction, live append, automatic upgrade, independent publication service or key change in this experiment.

- For staging, supply a quiescent V2 snapshot in a private POSIX directory, not a cutover-frozen writer. Use trusted roots, scopes, migration commitment and an exact terminal floor from outside the candidate. Staging can replay the selected path-bound successor with its original archive pins; the format-1 independent checkpoint below requires an unrotated original, while format 2 requires a separately approved successor. Keep the original and any archives. Use a fresh path for each build.
- In `src/security/admission-history-v3.ts`, staging replays the original store. A migration signature binds the stream, Admission root, V2 migration, terminal head, physical catalog commitment, prior entry commitment and segment size. The same pinned Admission identity signs the continuation. Only authorized offline inputs may reach this signer. It checks claim format, configured scope and uniqueness, and does not authenticate a live workload.
- Each receipt commits to the migration, sequence, predecessor and claim. Each manifest commits to an ordered array of envelope hashes, segment number, range, migration and predecessor manifest (initially the migration). Distinct V3 signing domains use the existing canonical document codec and native Ed25519 **and** ML-DSA-65. The first receipt follows the migration. Segments contain 256 records except for the final partial segment. Limits are 64 new segments, 8 KiB per row and 160 MiB per successor database.
- One exclusive rollback-journal transaction commits before staging returns a candidate pin. Retain the exact version, sequence, segment count and last manifest digest independently. Read-only replay requires that pin, the original inputs and every contiguous signed row. A local pin retained by this benchmark cannot detect simultaneous rollback or establish which of two valid forks was approved.
- On interruption or mismatch, quarantine the entire candidate including any journal. Do not repair it in place, reuse the path or derive a replacement pin from it. Check the original against its external floor before rebuilding under a fresh name. The old writer never switches to this format. Rollback of the experiment simply stops offline reads.

## Reproduction on Node 24 with native ML-DSA

```sh
node_modules/.bin/vitest run test/admission-history-v3.test.ts
node --import tsx bench/xxii-admission-state-index.mjs 1024 --custodian
node --import tsx bench/xxii-admission-state-index.mjs 2048 --custodian
node --import tsx bench/xxii-admission-state-index.mjs 10000 --offline-v3
```

The regression covers duplicate keys across formats, unauthorized scope, wrong key, wrong retained endpoint, removal, signature modification, unexpected schema and SIGKILL after the first segment before commit. It also checks the previous store byte for byte.

[Raw measurements](../perf/data/phase27-history/) include source commits. On one shared Linux host the 1,024 and 2,048 record V2 runs took 952 and 1,667 ms for the offline checkpoint workload. Those runs include a Patricia index and a separate signing identity. The different V3 workload used a 1,024-record prefix and 8,976 new records across 36 segments. Staging took 15.89 s, reopening and full verification 4.54 s, and 10,000 lookups plus an absence check with key hashing and assertions 23.8 ms. Peak process RSS was 275,576 KiB. Each run used a fresh fixture. These single observations cannot establish a speedup, online throughput or production capacity. The separate checkpoint experiment below adds independent offline custody, not a live transition.

## First independent V3 history checkpoint

**Format 1: offline experiment, unrotated V2 prefix only.** “Offline” means that no
Admission or Gateway writer runs. Both commands require a separate, live
[read-only V2 Recovery Anchor](admission-recovery-anchor-xviii.md) on local
pinned TLS. Its head covers V2 **only**, not any V3 receipt. Stop the
original writer and keep the histories quiescent throughout; stopping it
is an operator responsibility, not a fencing mechanism. Neither command
changes a database, advances a pin or Anchor, issues an Admission receipt,
grants execution or imports a checkpoint into a live service.

On an independently controlled custodian host use a protected JSON profile
(owner-only regular file, private POSIX directories, absolute paths). Supply
the root identities, scopes, receipts, retained pins and policy from approved
channels **outside** the snapshot under review. Never copy a pin out of the
document or database it is supposed to authenticate. Example profile:

```json
{
  "format": 1,
  "readerProfile": "/private/reader.json",
  "scopesFile": "/private/scopes.json",
  "database": "/private/v2.sqlite",
  "migrationReceipt": "/private/v1-terminal.json",
  "terminalReceipt": "/private/v2-terminal.json",
  "anchorReader": "/private/anchor-reader.json",
  "v2Checkpoint": "/private/v2-checkpoint.json",
  "v2CheckpointPin": "/private/retained-v2-checkpoint-pin.json",
  "v2Authority": "/private/v2-authority.json",
  "history": "/private/v3.sqlite",
  "historyPin": "/private/retained-v3-endpoint.json",
  "authority": "/private/v3-authority.json",
  "policyVersion": 1,
  "maxAgeMs": 60000
}
```

- Use a V2 Admission reader pinned to the migration digest and the original
  signed V1 and V2 terminal receipts. Pair them with the retained
  [independent V2 checkpoint](admission-independent-checkpoint-xxiv.md) for
  exactly this terminal, its public authority and separate checkpoint pin.
  The source must have at least one V2 receipt. Frozen cutover markers,
  detached successors and archive overrides are not supported.
- `history` is the candidate produced by `stageAdmissionHistoryV3`; its
  separately selected `historyPin` is the exact
  `{format: 3, sequence, segments, manifest}` endpoint, **not** a checkpoint pin.
- `authority` is a public `{purpose, authorityId, keyId, keyVersion, publicKey}`
  document. Set `purpose` to `offline-admission-history-v3`. Both key components
  must be dedicated to this role. The four identities (Admission, V2 Anchor,
  V2 checkpoint, V3 checkpoint) may not share either Ed25519 or ML-DSA-65
  components. Separate operators and key custody are deployment assumptions.
- Use one policy version and a trusted clock. Both checkpoints must be younger
  than `maxAgeMs` (1–86,400,000 inclusive); the V3 signing time may not predate
  the V2 checkpoint. Both commands replay the original canonical signed rows
  before challenging the authenticated read endpoint with a new nonce.
  The Anchor's stream, scopes, migration, genesis and exact head must match;
  ahead, behind, expired observation or unavailability all fail closed.
  The read has a five-second freshness ceiling, not a lease.

```sh
sigilrail pq execution-admission issue-v3-history-checkpoint /private/profile.json \
  --signing-key /private/v3-checkpoint-private.json
sigilrail pq execution-admission verify-v3-history-checkpoint /private/profile.json \
  --checkpoint /private/candidate-document.json --checkpoint-pin /private/retained-checkpoint-pin.json
```

Issuance prints a candidate `document` and `pin` to stdout. Only an independent
custodian can approve and retain the exact `{format: 1, sequence, digest}`
pin separately. Verification needs no private signing key. It reconstructs
the signed facts, verifies the dedicated hybrid signature in domain
`sigilrail-offline-admission-history-v3-checkpoint:v1` and requires that exact pin.
The signature binds the V2 predecessor checkpoint, V3 endpoint, migration
and last receipt digests, pinned Anchor identity, policy and key epoch.
The V2 prefix's ordered entry digest is **not** its Patricia root; this command
does not inspect Patricia file availability. The V3 envelope records the
custodian's observation, not a reusable Anchor attestation.

This is an initial checkpoint referencing V2, not an update chain, authority
rotation or a publication service. Replay remains linear and subject to the
existing limits above. A fork selected by a compromised custodian, simultaneous
rollback of all trusted inputs, or changes after the observation are not
solved. On interruption retain previous pins and reject unapproved candidates.
To exercise real ephemeral native signatures, SQLite, TLS and separate CLI
processes locally:

```sh
npm test -- test/admission-history-checkpoint.test.ts --maxWorkers=1
SIGILRAIL_OFFLINE_V3_REPORT=1 SIGILRAIL_OFFLINE_V3_SCALE=10000 npm test -- test/admission-history-checkpoint.test.ts --maxWorkers=1
```

The default unrotated case is 3,073 records. Both sizes use one V1 and two V2
receipts; **only those first three records** reach the V2 terminal. The
rest are offline V3 records. Optional reporting prints fixture commitments,
file digests (V2, V3, Anchor, endpoint pin, V2 checkpoint pin) and elapsed
wall times including process startup and handoff. This does not measure live
admission capacity or throughput.

## Detached V2 prefix: independent V3 checkpoint format 2

The same issue and verify commands also accept a **distinct protected format-2
profile** for a quiescent, path-bound physical V2 successor. Use the same
common fields as above with `"format": 2` and add a required `detached` object:

- `archivePins`: absolute path to the complete, ordered list of archive file
  paths and exact SHA-256 digests, independently retained at export.
- `authority`: absolute path to the separately trusted public catalog signer.
  Use a single signer epoch for the full selection.
- `approvals`: one to four ordered `{document, pin}` pairs of absolute paths.
  Start at generation 1 and include **every** independently pinned signed
  [generation approval](admission-generation-approval-xxi.md), not just the tip.
  Generation 2 means two rotations and three physical V2 databases including
  the original. Each generation must add at least one signed, sealed archive.
- `catalogDigest`: the independently approved final generation catalog digest.
  This domain-separated digest differs from the plain hash of the catalog
  inside the signed V3 migration. The existing V2 checkpoint must attest this
  physical projection and the exact selected V2 terminal.
- `registerReader`: absolute path to the protected `{roots, endpoint}` reader
  for the independent [catalog register](catalog-register.md). The reader and
  V2 Anchor need different local ports, pinned certificates and read credentials.
  Provision a read token, not a publisher token. The witness read route can
  accept a privileged token too; the client cannot infer its remote privileges.
  Use separate hybrid signing components for the four roles above, catalog
  authority and register witness. The witness's Ed25519 authority key must
  also be separate. These checks do not prove independent administration.

Keep the selected successor at its original authorized absolute path. Stop
Admission writers and keep all selected files stable. The earlier, frozen
sources stay frozen; the commands do not open those databases. The ordered
archives, cutover receipt for each approval and the actual final catalog
must agree with the **same** original signed V2 prefix replay. Both the
migration commitment and independent catalog digest must match. Every
approval must still fall inside `maxAgeMs` (maximum one day); this narrow
experiment cannot qualify older chains or a catalog key change.

After replay each command requests the exact V2 Anchor head and a fresh,
nonce-bound register-only observation at `/v2/catalog/current`. A static
approval witness is insufficient. The register's one-second deadline and
the Anchor's five-second deadline must still hold at the final check. The
catalog pins are re-read; loss or mismatch refuses the operation. Neither
check is a writer lease or proof of cross-service atomicity. A later change
or rollback of all independently held inputs remains undetectable.

Retain the new `{format: 2, sequence, digest}` pin independently. The
`sigilrail-offline-admission-history-v3-checkpoint:v2` signature binds the
approval pin chain, catalog digest and authority epoch, witness roots digest
and the existing history evidence. This does not publish to either service,
activate a writer or authorize a new operation. Format 1 remains unchanged
and cannot consume a detached source or format-2 checkpoint.

```sh
SIGILRAIL_OFFLINE_V3_REPORT=1 npm test -- test/admission-history-checkpoint.test.ts --maxWorkers=1 -t "requires all detached cutovers"
```

This separate case uses three SQLite generations with two detached 512-row
archives. The live V2 Anchor checks genesis 2 and 128 ordered groups of
eight receipts through sequence **1,026**, respecting its normal limits.
The remaining 2,047 records up to **3,073** are signed offline V3 history.
This exercises custody and exact replay, not live V3 scale.
