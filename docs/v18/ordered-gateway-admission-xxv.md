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
