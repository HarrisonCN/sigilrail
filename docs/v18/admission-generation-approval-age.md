# Admission V2: optional generation approval age limit

Set `v2.generationApproval.maxAgeMs` (1,000 through 86,400,000, in milliseconds)
to bound the age of the **signed** `approvedAt` in the exact verified, independently
pinned catalog approval. This only applies to an Admission V2 writer configured
with the detached archive catalog and its signed approval. Existing deployments
without this setting keep their current behavior.

An expired approval makes the service unready (`GET /healthz` returns 503,
`AdmissionGenerationApprovalExpired`). Authenticated historical decisions remain
available but cannot grant a new activation. For new operations the writer
checks the approval before commit, and again immediately before returning a
new activation. If the approval expires after a durable commit (including
while waiting for an independent anchor), the operation remains historical;
retrying cannot reissue an activation. An expired approval already present
at startup also keeps the service unready.

The running process remembers an observed expiry; setting the wall clock back
cannot reactivate it. Monotonic elapsed time also prevents a running process
from extending the remaining interval by moving wall time backwards. Restart
re-evaluates the age using the host clock and the protected pinned files. This
is a fail-closed local age ceiling, **not** a proof of current online authority,
remote revocation, a trusted timestamp, or rollback resistance across restarts.
It does not refresh or reload signed approvals while running. Keep this option
off unless operations can provision an independently approved eligible
catalog and coordinate a service restart within the chosen interval.

## Optional continuous retained pin

Set `v2.generationApproval.continuousPin` to `true` to sample the independently
retained pin from its protected, bounded file during readiness checks, before
any new local commit, and again immediately before returning a new activation
(after any required independent anchor acknowledgement). Every observed
pin must identify the exact signed approval checked at startup. A missing,
unreadable, malformed or different pin returns
`AdmissionGenerationPinUnavailable` and latches the writer unready. Restoring
the file does not clear a running writer's latch. The service never installs a
different generation without reopening and verifying its configured archive,
catalog approval and retained pin. Authenticated history remains historical.

Keep the pin and its parent directories under independent operator custody;
publish replacements by atomic rename on a trusted local filesystem. Do not
put this file on a network filesystem: the checks perform bounded synchronous
local reads and rely on the operator's filesystem visibility. The checks are
observations, not a transactional fence against a change between the last
read and sending a response. Changes that occur entirely between observations
cannot be detected. This option is not a remote signing-authority protocol,
a revocation feed, or a retained anti-rollback guarantee when both the writer
and custodian's copy roll back. It can be enabled with the age ceiling above.
