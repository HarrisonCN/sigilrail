# Verified Gateway floor reconciliation (Phase XXVI R1/R2)

This opt-in operator recovery handles a bounded independently confirmed suffix
that the Gateway did not retain. It does not repair the upstream or retry a
business operation. A historical receipt can establish remote admission, but
never establishes either dispatch or a known external outcome.

Enable ordered originals first. In the protected Gateway Runtime Trust file,
add `floorRecovery: { historyFile, anchorReaderFile }` inside
`workloadIndependentAdmission`. The two entries are absolute paths to a
protected Admission client profile with a **separate recovery-only credential**,
and a protected independent Recovery Anchor read profile. The history profile uses
the same exact Admission root, migration, TLS endpoint and certificate as normal
Admission but cannot read or claim operations on the ordinary routes. Configure
the distinct SHA-256 token digest as `v2.recoveryHistoryTokenSha256` in the
protected Admission service config; never give this role to workload clients.
Its bounded response contains signed receipts with scope and operation
identifiers. The Gateway operator endpoint does not expose those receipts.

An authenticated loopback operator with a current runtime trust lease can POST
`{"confirm":true}` to `/api/v1/admin/api-upstreams/admission/reconcile`.
A bounded recovery turn uses the same Gateway floor owner as dispatch
admission. Gateway verifies independent nonce-bound current Anchor responses
before and after the Admission history read, plus the original hybrid receipt
signatures, exact sequence and previous digest, root, migration, and scoped
receipt validity. It then uses a single journal CAS on the exact retained
floor; policy generation and Trust revision must not change in flight.
A failed attempt advances nothing. A zero-delta request reports already-caught-up
without writing. The API does not issue, recreate, or store Activation.

R1/R2 supports at most eight receipts in the first unsealed V2 segment, with no
physical rotation, separately sealed archive, or catalog approval mode. Larger
gaps or unsupported generations remain fail-closed. No distributed external
atomicity, automatic retry, all-window SIGKILL qualification, or production
qualification is claimed.


## Lost-response recovery test

The POSIX integration case `v2-lost-ack` pauses the actual Admission process
inside its signing span after the Anchor confirmed the receipt and before
the TLS response can be written. The test observes the independently advanced
head and the unchanged Gateway journal, then kills the Gateway with SIGKILL.
Restart uses the same protected files. After a fresh runtime trust lease, the
operator reconciles exactly one receipt. A second request for the interrupted
operation returns historical status and the GraphQL effects file is empty.
A distinct authorized mutation subsequently creates exactly one effect.
The fault hook is loaded only into the test child. Other commit and dispatch
windows and extended soak qualification require separate runs.

The `v2-group-lost-ack` case repeats this interruption on two distinct,
concurrent GraphQL originals. The independent head advances by two in one
group, while the Gateway is still at the prior head. Recovery installs
exactly two verified receipts. Retrying either operation returns a historical
duplicate with no upstream mutation; a distinct new operation succeeds once.

| Additional two-original boundary | Observation before restart | Post-recovery observation |
|---|---|---|
| Local Admission commit, before independent advance | Both receipts are locally durable. Anchor and Gateway are still at the prior head when Gateway is killed. | Anchor later confirms both receipts. Operator recovers two entries; neither historical original dispatches. |
| Independent confirmation, before TLS response, one caller cancels | The cancelled socket disconnects; the other original receives 503. Gateway retains the old floor and the external effects file stays empty. | Both originals resolve as historical after restart and reconciliation. Only the subsequent distinct mutation produces an effect. |
