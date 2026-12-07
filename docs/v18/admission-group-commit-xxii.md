# Phase XXII: experimental ordered Admission V2 commit

This is an isolated experiment, not a Gateway or Admission service mode.
No HTTP endpoint, configuration flag, budget, migration, database format
or default single-request path changes. It never issues an activation.

## Decision and trust boundaries

Use the existing exclusive SQLite writer and the current signed V2
receipt and segment formats. Preflight one to eight distinct, fresh
operation keys against the scoped and verified local history and an
exact expected local head. A preflight refusal commits nothing. Build
an ordered receipt chain, including a seal when crossing the 512-record
boundary, and persist the rows and seal in the same SQLite transaction
using the existing durability configuration. Only then consult the
separately authenticated Recovery Anchor through the existing pinned
TLS client, which verifies that the signed acknowledgement binds the
nonce, previous floor and entire ordered digest vector. A higher head
alone or a historical response does not confirm the original live
batch. The experimental call returns a status, never an execution
permit or an activation attestation.

A failure before confirmed remote acknowledgement never grants
execution. A committed batch without an acknowledgement remains
consumed locally; replay finds original receipts and recovery must
not reactivate them. An ambiguous local transaction result faults the
writer. This prototype provides no atomicity across the two stores.
It relies on the existing single-writer rules and on a separately
authenticated custodian, not a new identity system or a second writer.

## Verification and limits

The integration fixture uses real native Ed25519 + ML-DSA-65, SQLite
writers and a pinned TLS Recovery Anchor. It covers duplicate preflight,
one batch of two original receipts, loss of the acknowledgement at the
caller boundary after the real remote commit, historical-only retry,
restart of both stores, and a separate local batch spanning a signed seal.
Response loss is simulated at the caller boundary; a killed-process matrix
and physical custody tests are still required. No upper-level authorization
or actual dispatch is inferred from this storage and anchor experiment.

Remaining work includes per-request live eligibility and cancellation,
tenant-fair queues, original-response binding, crash tests at commit
boundaries, fault isolation, equivalent strict end-to-end trials, and
proof that the default path can safely adopt a faster implementation.
