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

### Optional in-process queue experiment

`experimentQueueOriginalAdmissions` accepts trusted, already authenticated
originals only, with at most eight outstanding slots (queued and in flight),
one active batch, and one bounded microtask drain. The operator chooses a
smaller positive cap if needed. The queue snapshots each parsed claim, nonce
and prior, rejects simultaneous duplicate operations or nonces, and drops a
queued cancellation without committing it. Each drain obtains a new
authenticated Anchor head and checks exact equality with the verified local
history before calling the existing original activation experiment. An
exception stops the whole queue without reusing consumed admissions. A
returned activation still requires the original's current eligibility after
acknowledgement; cancellation, close, or deadline expiry suppresses it.
A historical retry never returns an activation.

This is single-process only. It adds no Gateway or HTTP route, dispatch
permit, startup recovery/retry behavior, or performance claim. The queue
cannot revoke a response already handed back to its caller; downstream
authorization is separate and still required.
