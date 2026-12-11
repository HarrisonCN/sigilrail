# Independent Admission State Checkpoints (Phase XXIV)

**Offline, opt-in.** These commands are separate from the Gateway and Admission service. They do not grant activation, change readiness, or enable startup replay to be skipped.

On a separate custodian host, stop the writer or use a correctly quiesced read-only snapshot and its required detached archives. Preserve the supported private POSIX path and generation metadata (successor state is path-bound). Use independently retained signed Migration and terminal receipts, archive pins and Reader profile, not values learned from the snapshot being checked. Custody of the checkpoint hybrid signing key and of the retained latest checkpoint pin must be separate from the writer. Both public-key components must differ from the Admission signing key. Keep the separately retained trust-policy version and authority key epoch with the pin.

```sh
sigilrail pq execution-admission issue-v2-checkpoint reader.json scopes.json terminal.json \
  --authority authority.json --policy-version 1 --catalog-digest "$RETAINED_CATALOG_SHA256" --database /private/admission.sqlite \
  --migration-receipt v1-terminal.json --archive-pins archives.json \
  --new-index /private/new-index.sqlite --signing-key authority-private.json --bootstrap
```

Use `--catalog-digest genesis` and omit `--archive-pins` for the original V2 generation. For an update, replace `--bootstrap` with `--previous` pointing to the previous checkpoint document and the independently retained pin, as `{ "document": ..., "pin": ... }`. The authority rebuilds the existing SQLite Patricia projection from the complete signed history in one source transaction; it never signs a supplied root. It confirms the predecessor receipt at its exact sequence and checks continuity of the generation and archive commitments. This slice does not perform an authority key or policy transition. Bootstrap is an explicit custodian action, not an automatic recovery fallback.

Store the returned signed document and publish the exact pin under independent monotonic custody only after verification. The issue command outputs JSON; it does not install or advance any external pin. Retrying after interruption requires a fresh index path: a committed but unpinned index is inert. Never recover by replacing a retained pin with one read from a candidate index or document.

```sh
sigilrail pq execution-admission verify-v2-checkpoint reader.json scopes.json terminal.json \
  --authority authority.json --policy-version 1 --checkpoint checkpoint.json \
  --checkpoint-pin retained-pin.json --catalog-digest genesis --max-age-ms 60000
```

For a physical successor, supply the independently selected canonical generation catalog digest instead of `genesis`. Verification requires an exact external pin, the selected receipt and migration, the authority and policy, a native dual signature, and a bounded age measured using a trusted clock. Freshness here is an offline age bound, not a live lease or revocation check. The verified index pin may be used for offline Patricia proofs only; non-membership is relative to that exact historical root and must not authorize new execution.

The cost of issuance remains a complete replay plus Patricia construction; verification authenticates the document, not availability of every index node. Missing or invalid nodes on a proof path fail closed. No startup or throughput improvement, expanded history capacity, or distributed consistency is claimed.

## Phase XXV: bounded offline tail candidate

`stageIndependentAdmissionCheckpointTail` takes the current, independently
retained checkpoint document/pin and its authority-owned Patricia SQLite file,
plus a separately retained **exact new signed receipt floor**. It verifies
checkpoint age, trust-policy version, authority/key epoch and Admission identity,
then reads only the old boundary receipt and at most 32 new receipts in one
read-only SQLite snapshot. Each receipt must pass native Ed25519 and ML-DSA-65
verification with exact sequence/chain, scope, timestamp, migration and the
first segment's null seal reference. Both boundary receipt digests must
match. This does not discover an authoritative latest head.

For now only generation zero and its first unsealed V2 segment are supported.
Missing anchors, seal creation/crossing, physical rotation, detached archives,
or unmatched retained floors fail closed; use the existing independent full
replay/rebuild path when they change. Pre-checkpoint history is trusted only
through the already retained independent checkpoint, not a local unsigned
claim that an older prefix exists.

The operation copies the bounded, quiescent retained projection to a distinct
new private file, verifies the copied prior root against the signed checkpoint,
and inserts the verified tail in one SQLite transaction. Existing Patricia
paths are authenticated before insertion and exact duplicate keys are rejected.
The trust authority signs the resulting candidate with the prior document
digest; caller/operator custody still decides whether to retain the returned
candidate pin. Neither the old SQLite file nor retained pin is updated, and
an abandoned file after loss or failure has no authority. The implementation
does not provide independent online currentness, runtime startup/authorization,
a copy-free persistent tree, or an end-to-end performance claim.
Before applying a tail, staging now verifies every node reachable from the
independently pinned root inside the private candidate's write transaction.
It recomputes node digests, rejects repeat visits, and checks the exact
`2 × receipt count − 1` node count against the table. A missing sibling
outside the append path therefore stops publication. This costs a linear
index scan per staged copy. Receipt signature verification remains bounded
to the selected tail or segment. On failure, discard the unpinned candidate
and rebuild from the signed history and separately held pins.

## Phase XXVI: explicit first-seal transition

The default tail path still accepts only the first unsealed V2 segment.
The optional `'first-seal'` transition requires a retained checkpoint strictly
before the first seal and an independently retained exact receipt head after
it, no more than 32 new receipts later. A head exactly at the seal cannot
qualify, because only a subsequent signed receipt binds the manifest digest
to that independently pinned history. The caller must not obtain either pin
from the snapshot being checked.

This mode replays the complete 512 original V2 receipts in the first
logical segment from the retained migration terminal. It verifies both native
signature components on each receipt, recalculates the complete ordered segment
and historical index commitments, and verifies the exact signed first manifest
with a null predecessor. It then verifies that every selected post-seal receipt
references that manifest digest and extends the signed receipt chain through
the independently pinned head. Only new leaves enter the staged index; the old
checkpoint and projection remain unchanged.

This is unrotated generation zero only. No detached segment, second seal,
physical rotation, cross-generation authority or runtime admission is supported.
It skips replay of the V1 prefix but deliberately re-verifies the first V2
segment; this is not a storage-startup or throughput improvement claim.


## Continuing inside the second logical segment

Select `after-first-seal` for two heads strictly after the first seal and
strictly before the second. The new head may advance by 1–32 receipts.
The authority verifies the original signed predecessor against its separately
retained checkpoint. That receipt authenticates the hash of the exact signed
first manifest in the one-entry seal directory. Each new signed receipt must
name that same manifest, extend the exact chain, and meet the existing scope
and time checks. Replacing the first manifest fails this step. This mode
inherits the independently verified prefix and does not reread its 512
signatures. The caller still supplies an independently retained terminal head.

From a quiescent generation-zero snapshot, the custodian can stage the same
verified continuation through the operator CLI. Supply the previous signed
document and its separately retained pin as distinct files. The terminal
receipt is the independently held *new* head.

```sh
sigilrail pq execution-admission stage-v2-checkpoint reader.json scopes.json new-terminal.json \
  --authority authority.json --policy-version 1 --catalog-digest genesis \
  --database /private/admission.sqlite --migration-receipt v1-terminal.json \
  --signing-key authority-private.json --checkpoint previous-document.json \
  --checkpoint-pin retained-pin.json --max-age-ms 60000 --transition after-first-seal \
  --previous-index /private/previous.sqlite --new-index /private/candidate.sqlite
```

### Signed history scale

`node --import tsx bench/xxii-admission-state-index.mjs 2048 --custodian`
creates one hybrid-signed history, replays it under the custodian key, and
verifies the resulting document, one exact membership and one exact absence.

| Receipts | Full issuance wall time | Patricia bytes | Raw observation |
|---:|---:|---:|---|
| 1,024 | 954 ms | 663,552 | [1,024](../perf/data/checkpoint-custody/1024.json) |
| 2,048 | 1,909 ms | 1,347,584 | [2,048](../perf/data/checkpoint-custody/2048.json) |

One sample per size on shared Linux x64, Node 24.22.3. The raw local commit
and [remote measurement source](https://github.com/HarrisonCN/sigilrail/commit/1a091a96f1d37ffcb252bbc313f6614ec7e27800)
share tree `bca72601fb21992a3a8155a15b8bed389d073c77`. V2 permits at most
512 V1 plus 2,048 V2 receipts per history. A 10,000-receipt run requires
a separately versioned successor with a verified migration and recovery path.

Staging a retained index uses a descriptor-bound 64 KiB copy buffer. The candidate must be a new private file. The source must have stable identity, size and timestamps and no SQLite sidecars. Signing still rehashes the complete reachable tree, checks its row count, verifies the signed continuation and consumes an independent external pin. A failed stage can leave an inert candidate. Select a fresh output path for the next attempt. This reduces the staging buffer bound without changing the V2 receipt limit or the amount of storage copied.
