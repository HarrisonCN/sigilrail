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
