# Independent catalog generation register

An operator can keep the existing signed generation approvals in a dedicated local SQLite register on the witness custodian's host. Use a private POSIX directory and the existing catalog authority and Admission public keys. Keep the separately retained floor outside the database backup domain. The protected configuration contains the absolute `db` path, `authority`, `admissionKey`, and two {sequence,digest} pins named `genesis` and `retained`. Initially both identify the externally selected first signed publication.

```sh
sigilrail pq witness catalog-init custody.json first-approval.json --json
sigilrail pq witness catalog-publish custody.json successor-approval.json --json
sigilrail pq witness catalog-read custody.json --json
```

Publication requires the configured retained pin to equal the current predecessor and the signed successor to extend it. SQLite serializes publishers. A competing successor fails, while resubmission of the installed head returns the same pin. Retain the winning pin independently before attempting another publication. After a lost response, inspect the head. An inconclusive read grants no execution authority. Initialization exclusively creates a new database. A failed initialization may leave an unusable file for operator inspection.

For TLS observation, select the exact generation as before and set `registerConfig` to the absolute protected custody configuration path in place of `approvalFile`. Every read replays the bounded signed history, verifies archive continuity and both independent pins, and selects the head inside one SQLite transaction. The witness signs the existing nonce-bound, exact-selection observation. The wire evidence has the same meaning for either backing store. Deployment configuration determines which store was consulted.

A restore below an independently retained floor blocks publication and observation. Restoring both the register and the floor, or losing an acknowledged successor before retaining it elsewhere, can conceal a rollback. One trusted POSIX custodian owns these files. The process account can replace them. The protocol does not implement cross-host consensus, automated root rotation, revocation distribution or dispatch fencing. This version supports one provisioned catalog signing key and up to four physical archive generations. Key changes require a separately reviewed migration. To disable the experiment, remove the optional register-backed observation configuration and preserve the register and external floors.

## Admission writer freshness

An Admission V2 writer with verified physical archive pins can also require the custodian's live register. In the protected service config enable `v2.generationApproval.continuousPin` and supply `v2.generationApproval.registerReaderFile`. That private file contains the independently provisioned witness `roots` and read `endpoint`. The selection comes from the already verified writer approval, local Admission public key and external retained pin. A witness configured only with an approval file cannot serve this check.

At startup and then 500 ms after each completed refresh, Admission challenges the pinned TLS witness at `/v2/catalog/current`. The register-specific hybrid signature binds the nonce and the exact selected generation. One in-flight refresh per writer and a maximum one-second interval bound remote work and staleness. Elapsed time starts before the request. Both the local monotonic deadline and signed wall time constrain validity. Restart requires another observation. Health reports the current local eligibility state. A failed refresh immediately closes the fence. Stopping the service cancels its timer and outstanding TLS request. One writer uses up to two of the witness’s four observation slots per second. Qualify shared witness capacity before adding writers.

An unavailable or mismatched register prevents new local admissions after that interval. Previously signed historical results remain readable on a running writer. With a matching live register, the writer still verifies physical history and the external approval pin. This fence covers new Admission commits and release of their original activations. Gateway dispatch, already delivered signatures, remote side effects, multi-writer consensus and rollback of all independently retained floors remain outside this check.
