# Original Admission Gateway adapter (Phase XXIV A1)

This default-off candidate connects the actual Gateway strict workload route to
the Admission V2 original engine. Set `originalAdmission: true` in the
protected Gateway Runtime Trust file under `workloadIndependentAdmission`
and in the protected Admission service file under `v2`. The latter requires a
pinned independent Recovery Anchor. Enable the two together. Gateway sends
fresh claims to the distinct authenticated `/v2/original-claim` endpoint;
it never falls back to the legacy claim endpoint. The original-only Admission
service refuses fresh legacy claims while retaining historical lookup. This
changes neither the workload request contract nor the V2 receipt format.

The Gateway retains the verified workload proof, original operation and
execution ID, policy and configuration generation, dispatch destination,
request digest, cancellation, deadline, and audit lease. Its callback is
local only; it is never sent over the wire or accepted from a workload.
The same pinned Admission TLS client checks that context before sending and
after verifying the response and bounds the socket to the original deadline.
At Admission, the authenticated claim token, exact configured owner scope,
local approved catalog/pin (where configured), connected original request,
and service-side elapsed deadline are separate checks. The independent
Anchor must acknowledge the exact committed signed receipt before the
Admission response is issued. An in-flight Gateway revocation can consume a
durable admission without making it dispatchable; a remote commit is not
transactional with Gateway policy or process cancellation.

The original HTTP response binds the service nonce, operation/request digests
and execution ID. Only the matching new response can arm the one in-memory
Gateway dispatch. The existing final Gateway reauthorization, completed
durable-intent boundary and independent audit checks still apply. Aborts,
unconfirmed/ambiguous results, and historical responses never become a retry
or new execution permission. Admission confirmation does not prove that the
upstream applied a side effect. This candidate runs one original per commit;
public microbatch scheduling, fair queues, new performance claims, and
distributed atomic trust are outside A1.
