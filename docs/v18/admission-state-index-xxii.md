# Experimental offline Admission state index

An offline builder reads a quiescent Admission V2 database in a single
read-only transaction, then replays the original native hybrid signatures,
receipt sequence, migration, and any detached signed seals through the existing
validator. The caller must retain the exact head digest and sequence, migration
digest, roots, and detached archive pins independently. An earlier ancestor is
not an exact head and cannot seed this builder. There is no new history format.

The tree orders the existing owner-bound operation keys as lowercase hex. Each
leaf commits to the key, original sequence and original signed receipt's
digest. A pin commits to the tree root, root identity, migration and head;
derive it by replay and retain it in independent custody. Membership supplies
an authenticated leaf and position. Nonmembership supplies both immediate
authenticated neighbors enclosing the query, or the appropriate boundary
neighbor. Odd tree levels repeat their last node, and the verifier checks the
repetition and exact path length from the pinned count. Leaf, branch and
commitment hash contexts are distinct.

The verifier needs that independent commitment pin; it cannot safely learn the
pin from the proof channel. The result means present or absent **at that one
pinned snapshot**, not current authorization, permission to retry, or proof of
an upstream outcome. The caller is responsible for freshness and for
protecting the proof channel: boundary proofs expose neighboring operation and
receipt digests. Nothing here issues, renews or dispatches an admission. There
is no network API, serving index, pruning, write integration, new capacity,
faster restart claim or change to retention/anchoring requirements. Full
bounded replay still runs when the index is built.

## Signed-history component probe

Run `node --import tsx bench/xxii-admission-state-index.mjs 1024` or
`node --import tsx bench/xxii-admission-state-index.mjs 2048`.
Each size uses one migrated signed V1 receipt and the remaining real
signed V2 receipts in SQLite, evaluates both full replays against the
same exact head, and alternates the order over three pairs. No persistent
index, trusted checkpoint skip, or authorizing service call is involved.

| Signed receipts | Existing reopen wall, median | Full index build wall, median | Membership / nonmembership proof |
|---:|---:|---:|---:|
| 1,024 | 452.90 ms | 457.68 ms | 918 / 1,813 bytes |
| 2,048 | 902.34 ms | 901.16 ms | 986 / 1,948 bytes |

Shared Linux AMD EPYC 9V74, Node 24.22.3, source instrumentation commit
`ffebaffbc3b7ccaf4b5060758d050b43a0777df0`. Median CPU for reopen and
index: 515.36 / 501.74 ms at 1,024 and 968.60 / 986.66 ms at 2,048.
Process peak RSS includes data setup and both modes, so it does not
compare peak memory by mode. The experiment demonstrates small
independently verifiable proofs, not a startup improvement. It does not
improve capacity. Demonstrating a bounded hot view and a secure
independently anchored checkpoint remains a separate requirement.

## Phase XXIII: persisted, read-only checkpoint

`exportExecutionAdmissionStateCheckpoint` derives a canonical bounded
checkpoint by the same complete signed replay, at the exact externally
retained head. It compares the independently held index digest before writing
a private, create-only artifact. The destination directory must be private and
canonical. There is no replacement or rotation of the Admission database.

`openExecutionAdmissionStateCheckpoint` needs only the checkpoint and the
separately retained commitment digest. It checks encoding and bounds, ordered
unique keys and sequences, entry count and terminal receipt digest, and
reconstructs the exact independently pinned tree before returning
`VerifiedPinnedCheckpoint`. The open step does not verify signatures again:
it relies on the provenance of the pin from independent complete replay.
The checkpoint discloses all retained operation and receipt digests and should
remain in private custody. It is not a backup of signed receipts or a restore
mechanism, does not assert freshness, and cannot authorize an execution.
Proof lookups are logarithmic after opening, but open itself still reads and
rehashes all bounded leaves. There is no incremental writer, runtime
dependency, capacity increase or production performance claim.

### Experimental persistent projection (Phase XXIII)

The SQLite-backed Patricia index is a separate offline projection, not an
Admission writer or a replacement for the existing ordered proof format. Its
distinct root commits to the source admission root, migration digest, exact
verified receipt floor, and bitwise tree root. Terminal entries bind the
operation key to the original receipt digest and sequence; fetching the signed
receipt itself remains a separate operation. Non-membership is exact for a
specific independently pinned complete projection, never for a newer head.

Initial projection replays the complete hybrid-signed source and checks the
separately retained exact receipt floor. An incremental update still performs
that full signed replay, verifies the prior projected root against an externally
retained pin, checks that the signed receipt chain extends its exact prefix,
then inserts only the new suffix. The projection root and changed nodes publish
in one SQLite rollback-journal transaction. For each insertion it rewrites only
the affected path, at most 256 branch bits, without rebuilding the tree.
Independently pinned reads verify the node digests on the requested path and
fail on missing nodes; they don't establish availability of untouched paths.
The live tree uses at most two nodes per operation and the sidecar has an 8 MiB
database budget. The Admission V2 protocol and storage limits are unchanged.

Use only a private canonical directory with trusted filesystem ownership.
Custodians must validate and retain the new projection pin out of band. An old
pin cannot establish currentness. The receipt database and this sidecar are
not a single transaction: if a source changes, use the exact retained source
head for a new projection pass; if initialization is interrupted, recreate the
sidecar at a new path from signed history. An independently signed checkpoint
publisher, startup replay reduction, and in-transaction authorization remain
unimplemented. Do not use any result from this projection to grant execution.
If an update commits but its returned pin was not retained, the previous pin
fails closed on that sidecar. Rebuild at a new path from an independently
retained exact signed source head; do not adopt a pin read only from the
untrusted sidecar. There is no cross-custodian atomic publication in this format.
