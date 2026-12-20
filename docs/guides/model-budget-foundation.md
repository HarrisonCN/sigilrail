# Model Hub budget foundation

**Status:** The restricted text path below supports a default-off local
single-attempt quote and a separate default-off deployment lifetime hold in
the durable Model Budget Store, with an optional lifetime token ceiling. The
Gateway does not settle actual provider
charges. Tool CostLedger and Token Intelligence keep their existing behavior.

## Gateway preview boundary

When Model Hub is configured, adding, changing or removing the top-level
`costs` policy requires a restart. Configuration diff marks the change
`restart: true`; hot apply rejects the entire change (`409 MODEL_HUB_COST_RESTART_REQUIRED`
on the admin API) and keeps the previous generation in service. Do not assume a rejected edit has stopped calls.
Starting with tool costs configured makes Model Hub unavailable, not
monetarily capped. Reloadable quota, billing and realtime-budget controls
also block the preview while configured.

SI Keys limit request rate and concurrency. The optional deployment-wide
ceilings below do not introduce separate budgets per SI Key. A successful
SDK response returns the requested alias, not proof of the billed model.
Unverified model identities and unavailable prices remain unknown in usage
reports. See `test/model-budget-runtime-boundary.test.ts`.

## Experimental single-attempt quote check

Set `modelHub.openaiTextAttemptQuote` explicitly to reject requests before
upstream dispatch when a conservative local USD quote is above a per-attempt
maximum. Without the setting, the existing preview behavior is unchanged.
When enabled, this Gateway accepts only an authorized SI Key's stateless
single-input text request to `POST /v1/responses` for the
[`gpt-5.4-mini-2026-03-17` snapshot](https://developers.openai.com/api/docs/models/gpt-5.4-mini)
on the Model Hub. No streaming, instructions, conversation state, tools,
ordinary Gateway credentials, native Model Hub calls, or Chat Completions
can use that Hub's inference path. Configure only that model, SDK inference,
and SI Key issuance. Model Hub configuration changes require a restart.

The setting takes `version`, `validFrom` and `expiresAt` (UTC Unix
milliseconds, at most seven days apart), `maximumUsd`, and
`ratesUsdPerMillion` with `input`, `cachedInput`, `cacheWriteInput`, `output`,
and `reasoningOutput`. All amounts are positive decimal strings. The
operator must provision ceilings for **all** applicable account token rates,
covering every billed class. No prices are built in or automatically verified.
The quote uses the snapshot's entire documented input context window rather
than an optimistic tokenizer estimate. The bounded output parameter, explicit
standard tier and disabled truncation are sent to the
[Responses endpoint](https://developers.openai.com/api/reference/resources/responses/methods/create).
Unknown or expired terms fail closed. A trusted host clock is still required
on restart; the running process will not revive an expired tariff based on an
observed clock regression or stalled clock.

The gateway enforces the local quote under the operator's contract, not the
supplier's billed amount. A rate assumption can still be wrong. The
single-attempt check alone does not reserve anything.

### Check the configured limits before initialization or restart

```sh
sigilrail check-model-budget --config /path/to/your-gateway.yml
```

This offline command computes the same conservative per-request USD and Token
upper bound used by the Gateway and compares it with the configured single
request, lifetime USD, lifetime Token, and rolling-minute Token limits. It
lists every configured cap too small for one quoted request even if the stores
were empty. An absent, expired, or not-yet-valid quote is reported separately.
Exit status is 0 for `fits-empty-configured-caps`, 2 for a configuration
without a usable quote or with an insufficient cap, and 1 for an invalid or
unreadable configuration.

A passing check is not dispatch authorization or a platform qualification. It
does not open or initialize stores, validate credentials, check current
reservations or restart protection, fetch provider prices, or contact the
provider. The live Gateway still checks its current policy, authorization,
store integrity, and reservations before dispatch. Prices remain operator
inputs; the figures are local estimates, not provider bills.

### Optional durable lifetime allowance for local quotes

Set `modelHub.openaiTextAttemptQuote.lifetimeReservation` only if you want
the Gateway to hold the full quote of each dispatch against a single
deployment-wide USD ceiling. Its fields are `maximumUsd` (positive exact
decimal string), `file` (absolute path in a private local POSIX directory),
`storeId` (a dedicated UUID), and `integrityKeyEnv` (a dedicated
`SIGILRAIL_MODEL_BUDGET_...` environment variable containing a 32-byte
base64url key without padding). Use a fresh identity, a separate file and
key, and the same store across restarts. This mode requires the provider
credential to come from its own environment variable.

Initialize with `sigilrail init-model-lifetime-hold --config <path>` before
starting the Gateway. Initialization never overwrites an existing file.
Startup refuses an unavailable or unauthentic store. The supported security
boundary is one Gateway with private local storage and a trusted operator.
The store has its own MAC domain and is not interchangeable with the SI
Key store or the standalone budget component's original file format.

At the final eligible dispatch, the Gateway durably reserves the entire
current quote and commits the one-shot dispatch permit before contacting
the provider. A quote over the remaining allowance, unavailable or locked
store, or expired/unknown quote prevents provider I/O. A hold may remain
even if a crash or local refusal prevents dispatch after reservation.
Successful and unknown outcomes both keep the full hold. There is no
refund, retry, pruning, settlement or reset through this Gateway.
Rotating SI Keys does not change the deployment allowance.

Set `maximumReservedTokens` under the same `lifetimeReservation` to also cap
the deployment's cumulative **reserved** tokens. It is an optional integer
from 1 through 1,000,000,000. Each admitted attempt occupies the full input
bound (400,000) plus its configured output bound, not its observed usage.
Cached and reasoning tokens are subsets, so they are not added again. Both
limits are checked and recorded in one SQLite transaction. If only the
token limit prevents a new hold, the response is HTTP 402
(`model_lifetime_token_hold_exhausted`) and no request goes upstream.
An absent, invalid or expired quote cannot supply a token bound.

Use the same existing hold ledger when enabling the token cap. Older
holds and holds written with the token cap off each count as 528,000
tokens (the full v1 input plus maximum supported output), never as zero.
Once a token-bound hold is written, earlier binaries do not understand
that row and refuse to open the store. A configuration change requires a
restart, and neither an unknown result nor a successful request releases
the reserved tokens.

### Read the local lifetime reservation allowance

To enable the loopback-only read at `GET /api/v1/ai/budget/lifetime`, add
`observerClientIds: [key:budget-operator]` under `lifetimeReservation` and
restart. Use an existing trusted deployment operator's unique named Gateway
credential. Up to eight named operators may be configured. This grants no
model-call permission; an observer must not be a model caller or SI Key
issuer. The endpoint accepts the operator's regular Gateway authentication,
not a delegated SI Key. Without this setting it is unavailable.

In the local Dashboard, sign in with that observer and open **AI Model Hub →
Local budget reservations → Read local budget**. This performs one read, not
a provider request or background poll. Failed reads clear the old numbers.
Switching accounts or leaving the panel clears the snapshot; after 30 seconds
it also clears automatically. Select **Read local budget** again to get a new
snapshot.

The authenticated ledger returns exact USD decimal strings `maximumUsd`,
`reservedUsd`, and `remainingUsd` plus the number of recorded holds. If a
lifetime token cap is enabled, `lifetimeTokens` reports its maximum, occupied
conservative upper bound, and remainder; otherwise it is null. The response
does not contain credentials, store IDs, model requests, individual hold IDs,
or amounts by caller. There are no provider calls, writes, releases, or
settlements. Reads are limited to one per second per process. If the store
cannot be read and authenticated, no totals are returned.

An unknown provider outcome still occupies the entire quote, even after
restart. This is a snapshot of deployment-wide local holds, not live provider
spend, remaining provider balance, or a promise that another request will be
allowed. When the local rolling-minute token cap is enabled,
`rollingMinuteTokens` separately reports its maximum, occupied conservative
upper bound, and remainder using the same clock, dispatch lease, and restart
protection as admission. It is null when that cap is not enabled. The Dashboard
only shows the rolling section when the Gateway reports it. This is not
provider TPM; it does not calculate a reset time or permit a new dispatch.

### Optional local rolling-minute token reservation

Set `maximumReservedTokensPerMinute` under the same `lifetimeReservation` for
a deployment-wide rolling 60-second limit on the same trusted request upper
bound. This opt-in integer takes values from 1 through 1,000,000,000. Admission
checks the bound before any provider I/O and records it in the same SQLite
transaction as the other holds. For the live writer the persisted dispatch mark
is counted for the minute plus its bounded five-second dispatch lease, so
SQLite commit time cannot shorten the effective window. Exhaustion returns HTTP 429
(`model_token_minute_hold_exhausted`) without contacting the provider.

This mode holds a [SQLite exclusive file lock](https://www.sqlite.org/pragma.html#pragma_locking_mode)
for the lifetime of the local store connection. Do not share the database
with another Gateway. It uses a monotonic clock for rate-window age; moving
wall time forward does not replenish these reservations. On restart, all
previous holds count against the new window for the first 60 seconds,
including older rows without a trustworthy timestamp. Rows without an exact
stored Token upper use the full v1 bound (528,000). Rate-window expiry
never refunds a lifetime money or Token hold. A store already opened in this
mode refuses to open without the option, rather than silently dropping the
rate policy.

This is local pacing by reserved tokens at the Gateway dispatch boundary,
not observed or provider-enforced TPM, account quotas, or token streaming
rate. The allowances are for local upper bounds, not actual token usage or
vendor invoices. This preview does not implement per-key/tenant, daily or
monthly budgets, refunds, independently verified whole-file rollback protection or a supported
multi-instance deployment. Controlled loopback tests verify dispatch,
concurrent rejection, restart preservation and failure behavior, not paid
provider costs or account-specific rate guarantees.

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

## Current policy for text reservations

The `reserveText` path requires a trusted in-process policy reader
(fourth argument to `ModelBudgetStore.open`). The optional lifetime mode
uses a request-local binding to call it without exposing a permit or a
settlement endpoint. The reader takes only the server attempt ID. It must independently resolve
current authorization, actor, limits, tariff and adapter ceilings, returning
`null` on cancellation, revocation or uncertainty. It must be synchronous and
bounded, without network, database work or re-entry. Repeating caller-supplied
terms or trusting an old snapshot would not establish current policy.

Both reservation and the one-shot `markDispatch()` resolve policy under the
SQLite writer lock. The authenticated row commits to the attempt, reservation
time, actor (a listed scope), policy revision, ordered scopes and limits, and
the exact quote including both token ceilings. Equal cost alone is insufficient.
Each observation must be current, valid for at most 30 seconds and no older
than the first. Neither a refresh nor a stalled wall clock extends the original
process-local monotonic deadline. The retained wall-clock floor detects an
observed regression, not rollback of the whole database or the authority.
This only protects the local transition. It does not verify the authority,
provide a live adapter, authorize external dispatch or guarantee a final bill.

The optional `textPolicyV1` commitment is written only on new text holds.
Older strict readers reject those rows; stop old writers before upgrading.
Existing text holds remain inspectable. Previously dispatched or pending
attempts can settle against their original quote without a current policy;
orphaned reservations stay held. No reader can recover a permit from a row.
The numeric `reserve` API remains separate and cannot settle text holds.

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

Tests: `npm test -- test/model-budget-omnigate.test.ts test/model-budget-text-binding.test.ts`.
They exercise current policy changes, legacy text rows, exact
arithmetic and pricing, SQLite lock contention and restart, duplicate admission
and settlement, unknown outcome retention, clock rollback, state authenticity,
scope isolation and auditable mismatch quarantine. They do not prove a live
Gateway or provider bills according to these rates.
