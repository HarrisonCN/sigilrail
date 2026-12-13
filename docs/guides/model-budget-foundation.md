# Model Hub budget foundation

**Status: component-verified, not enabled by Gateway.** No new Gateway setting,
API endpoint, Dashboard toggle, or provider call is enabled by these modules.
The existing tool CostLedger and Token Intelligence routes keep their current
behavior. Do not treat either telemetry or this local ledger as an upstream bill.

## Gateway preview boundary

When Model Hub is configured, adding, changing or removing the top-level
`costs` policy requires a restart. Configuration diff marks the change
`restart: true`; hot apply rejects the entire change (`409 MODEL_HUB_COST_RESTART_REQUIRED`
on the admin API) and keeps the previous generation in service. Do not assume a rejected edit has stopped calls.
Starting with tool costs configured makes Model Hub unavailable, not
monetarily capped. Reloadable quota, billing and realtime-budget controls
also block the preview while configured.

SI keys currently limit request rate and concurrency, not spend. A successful
SDK response returns the requested alias, not proof of the billed model.
Unverified model identities and unavailable prices remain unknown in usage
reports. See `test/model-budget-runtime-boundary.test.ts`.

## Exact prices and quotation

The text pricer accepts only a flat token schedule for a configured, exact
provider/model/currency. Each schedule has a version, source (administrator or
official HTTPS reference), effective time and expiry. The source reference is
metadata; it does not fetch or verify a provider's tariff. No fallback or bundled
prices are used. Tiered, long-context, regional, multimodal, account-specific and
unknown rates are not inferred. A strict integration must refuse such requests
until it can price them safely.

Amounts are integers in billionths of one currency unit. Price inputs are
decimal strings for rates per million tokens, with distinct ordinary, cache-read,
cache-write and reasoning classes. Trusted calling adapters must document and
enforce ceilings that bound *all* billable tokens in each direction; a visible
output limit or user-supplied estimate is not necessarily such a bound.
The upper bound uses the maximum rate for each direction. Reconciliation prices
an exclusive partition of the total token counts and only rounds once, up to
the nearest unit. Missing counts remain unknown if they can affect the price.

## Reservation and failure boundary

1. After authentication, authorization and rate admission, reserve using the
   server-generated unique attempt ID, the trusted price quote and stable,
   tenant-qualified scope IDs. The transaction atomically checks all configured
   hard limits (UTC day, Monday-based UTC week, UTC month, lifetime) and reserves
   the same upper bound once per scope without representing it as settled spend.
   Soft thresholds report crossings at 50%, 80%, 90% and 100%; these component
   signals do not send notifications or claim durable alert deduplication.
2. Commit the original permit's dispatch transition just before the provider I/O.
   That permit is process-local, can attempt dispatch only once, and is never
   recovered after restart. A duplicate attempt ID returns no permit. Only the
   original undispatched permit can cancel and release its reservation. Price
   expiry, clock rollback and stale/calendar-crossing permits prevent new dispatch.
3. Reconcile matching, supported and complete provider observations using the
   original quote's `evaluate()`. An ordinary unknown provider outcome keeps
   the full reservation as pending. Explicit observed ceiling/model mismatches
   are audited separately, keep the full reservation, and quarantine future
   reservations and dispatch permits in the store until an operational recovery
   mechanism is qualified. A known monetary overrun also quarantines. Contradictory
   amounts cannot replace a settled amount or silently refund the ledger.

Connecting this component requires a real adapter bound and model-identity check,
a trusted mapping from Gateway identity/SI key to stable scope IDs, and a
failure-safe integration test at the actual provider dispatch point. The
`inspect()` audit lookup is internal and assumes the caller has already
authorized the supplied tenant-qualified scope. The ledger contains no
credentials, prompts, completions, or raw provider payloads.

## Storage and qualification

Private canonical POSIX path, persistent SQLite rollback journal, authenticated
versioned state, exclusive writer transaction, and `synchronous=EXTRA` are
required. Initialize explicitly; runtime never silently replaces missing or
incompatible stores. Authenticity is bound to the independent configured store
ID, currency and secret. Windows remains unsupported by this component; do not
skip platform ownership checks.

The first component is deliberately bounded to 768 durable attempts, a 512 KiB
authenticated snapshot and a 2 MiB database. At capacity, reservations refuse
rather than discarding lifetime spend or deduplication history. There is no
automatic pruning, cross-host/distributed consensus, whole-file rollback
detection, provider-invoice matching, operational quarantine recovery, or
production-scale throughput qualification. Backing up and restoring an older
authentic file can roll back its budget state under this trust model. The same
rules apply to two connections sharing the same locally secured SQLite file;
uncoordinated database copies are not a shared budget.

Tests: `npm test -- test/model-budget-omnigate.test.ts`. They exercise exact
arithmetic and pricing, SQLite lock contention and restart, duplicate admission
and settlement, unknown outcome retention, clock rollback, state authenticity,
scope isolation and auditable mismatch quarantine. They do not prove a live
Gateway or provider bills according to these rates.
