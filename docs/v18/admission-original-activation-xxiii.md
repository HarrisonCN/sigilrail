# Phase XXIII: original activation candidate

An isolated adapter now signs testable per-original Admission responses
after atomic V2 persistence and exact signed acknowledgement from the
existing Recovery Anchor. No server, worker or Gateway route calls it.

Before durable consumption, the adapter snapshots each original nonce,
claim and prior floor; it refuses an invalid prior or historical claim
using the existing writer, and checks current adapter eligibility,
cancellation and a monotonic deadline. It checks eligibility again
after confirmation, before signing, and before returning the signed
response. The batch cannot grant execution authority as a group. An
original skipped before commit has no new receipt; once committed, a
cancelled or unconfirmed original is consumed without an activation.
An old claim cannot be resubmitted as new.

In the real SQLite and hybrid-signed TLS test, one cancelled original
does not reach local commit, a second receives a verified original-bound
activation, and a third is cancelled after independent commit and
remains historical. A separate lost-ack test keeps the original-only
boundary. The prototype is not a production authorization oracle or
a scheduler; the eligibility input is trusted adapter state, not an
HTTP-supplied claim. The output is not a Gateway execution permit.

Pending: bind live session/authorization generation and deadlines across
the real Gateway handoff, implement bounded fair scheduling, and cover
process failure at each boundary with actual dispatch and effects.
No budgets were changed. No H2.4 performance gain is claimed.
