# Ordered Gateway Admission coordinator (Phase XXV A2.1)

This default-off candidate requires `originalAdmission: true` and
`orderedOriginalAdmission: true` under `workloadIndependentAdmission`
in the protected Gateway Runtime Trust file. The Admission service must
have `originalAdmission: true` and its independently pinned V2 Recovery
Anchor. The client only uses the dedicated ordered original route.

Up to four verified originals (active plus queued) can await Gateway
admission. Parsing and preliminary authorization remain ahead of the
coordinator. A single FIFO owner rechecks target, generation, proof,
deadline, cancellation, and current authorization before the durable intent
and again before the pinned Admission call. The owner is retained through
receipt verification and local floor installation. A queued original that
expires or disconnects never acquires the floor or creates intent. Duplicate
in-flight operation keys and a full coordinator are refused.

The service compares the Gateway's exact prior floor with the independently
confirmed current floor before committing a new original. A Gateway without
a floor can start only against the independently provisioned Anchor genesis.
The response must extend the previous floor by one, with matching previous
receipt digest; the journal installs it by CAS. If a durable remote claim
loses its response before floor install, later fresh claims refuse until
operator recovery rather than skipping the missing receipt. A recovery and
verified floor-installation workflow for this case is not included in A2.1.
See [R1/R2 verified floor reconciliation](gateway-floor-reconciliation-xxvi.md)
for the later, explicitly enabled narrow case. Status and
historical responses continue to carry no execution authority. No automatic
re-execution is performed. The final dispatch, current trust and audit
checks are unchanged.

This is ordered waiting, not live group commit, fair multi-tenant scheduling,
distributed fencing, or an external exactly-once guarantee. Independent
requests can await a turn concurrently but do not overlap floor writes.

## Runtime candidates for 18.2.0

**Tenant rotation.** Set `tenantRotation: true` alongside both original
Admission flags in the Gateway trust file. Gateway takes the tenant from the
verified workload binding. At most four requests, including the active owner,
may enter the coordinator, with at most two per tenant. On release the served
tenant moves behind the other waiters. Within a tenant, waiters keep arrival
order. A loopback operator uses a separate queue identity. These are local
ownership limits; they do not reserve independent Anchor quota.

**Two-original commit.** Enable `groupOriginalAdmission: true` alongside
`originalAdmission: true` on Admission V2 and the Gateway. The Gateway also
requires `orderedOriginalAdmission: true`. Tenant rotation and this group
mode are separate choices. The first claim bootstraps alone against the
independently provisioned genesis. With a retained floor, Gateway collects
up to two originals for at most 16 ms. It holds a floor owner, rechecks
each caller, and submits their individual nonces and identities over pinned
TLS. Admission charges each original to the claim budget, commits their
signed receipts in one transaction and requires the exact independent
Anchor advance. Each caller still needs its own signed activation. Gateway
verifies the entire ordered response against the prior floor, checks each
caller's eligibility and installs the terminal floor by CAS before dispatch.

A disconnected or expired member can suppress the whole group. If an RPC
has been sent and its outcome cannot be accepted, the Gateway refuses new
group claims and reports Admission unavailable. Stop new submissions, inspect
the independent heads and use the explicitly provisioned historical recovery
procedure for a supported gap. Restart with the verified journal and resume
with a new operation. Restart alone cannot bridge an unconfirmed gap. The
Gateway never requeues the consumed originals. A group commit spans one
Admission database; the external journal, Anchor and upstream are separate.
