# Agent Token Intelligence

An opt-in observation surface for operators and tenant administrators. It never writes to the Cost Ledger, Billing, model budgets, Admission, or activation state. It does not require prompt text, response text, credentials, or hidden reasoning. Token counts are not proof of actual model execution or an invoice.

## Enable on the Gateway

```yaml
version: 13
tokenIntelligence:
  enabled: true
  retentionDays: 30
  maxEvents: 10000
  sqlitePath: ./private/token-usage.db  # omit for bounded memory
  servers:
    model-tools: { provider: openai, format: openai-responses }
```

Restart to change these settings. Keep the optional SQLite file and its WAL/SHM in an operator-owned, private directory; share it only across same-host Gateway processes with the same retention and capture settings. Without SQLite, observations and deduplication are process-local. Cross-host Redis collection is not implemented. A queue of at most 256 records is drained in batches of 32; a full or locked store can drop observations without blocking execution on a database lock. The global drop counter is local to the queried process and visible only to operators. Tenant summaries cannot assert complete capture. Retention affects the deduplication window. SQLite storage uses WAL, with no wait for a competing writer; it is not an immutable evidence store. Do not copy the live database file on its own.

An unrestricted operator's `GET /api/v1/token-usage/summary` includes
`localDropped` and its breakdown `localDropReasons`. Both are omitted for
tenant and SI-key queries. They count automatic observations since this
Gateway ledger started, **not** just the selected time range, agent, model,
session or provider. They reset on restart even with shared SQLite:

- `queueFull`: no free slot in the 256-event queue.
- `storeFull`: retention capacity reached; existing records were not evicted.
- `writeFailure`: events in a failed batch, including SQLite writer contention.
- `other`: other detected losses, such as a conflicting attempt or capture error.

An exact duplicate detected during insert is not a drop. Synchronous SDK
ingestion refusals are returned to the producer, not counted here. Zero
detected drops does not guarantee complete capture or imply a zero bill.

Default mode observes the outcome of an actual MCP upstream tool attempt, using its reported usage fields. Gateway cache hits and plugin-only responses do not re-observe the tool. A configured server may use a documented provider field format; the provenance is still **Tool Reported** because this Gateway received it from the tool. In controlled workloads with verified delegated principals, attribution uses the authenticated actor chain and the acting tenant. Model labels are not identities. The dashboard distinguishes unknown counts from explicit zeros.

When Model Hub and Token Intelligence are both enabled in automatic mode, the
same ledger also observes native Model Hub, OpenAI-compatible SDK and
`sk-si-` dispatches. Model catalog reads and locally rejected requests do not
create observations. The Gateway derives the named caller, provider, known
model and optional SI key ID; the JSON event includes `gatewayIdentity`,
`credentialConnection`, `siKeyId` and `invocationSurface`. The current
credential connection is a single `provider:default` slot, not a credential
fingerprint or a multi-connection registry. Unrecognized provider model labels
are omitted. Prompts, response content, hidden reasoning and all credential
material are excluded. Observed counts retain their original completeness;
unknown outcomes have null counts. This path does not estimate or settle costs.

Only the original named Gateway identity using the direct IPv4-loopback
deployment can read its Model Hub entries; the delegated bearer itself cannot
read the ledger. Tenant-scoped queries never include these non-tenant entries.
Existing MCP/SDK authorization rules are unchanged. The existing CSV projection
is unchanged; use JSON for the additional metadata.

When the filtered result contains the caller's own Model Hub observations,
`GET /api/v1/token-usage/summary` includes `modelHub.siKeys` (non-secret SI
key IDs only), `modelHub.connections` and `modelHub.surfaces`. Each has
`rows` (top 25 by observed total tokens, unknowns last) and `omittedGroups`.
Each row contains `key`, `events`, `lastObservedAt` (Unix milliseconds),
`complete`, `incomplete`, `unknown` and `totals`. Totals sum only reported
counts, or remain null if none were reported. The three views overlap:
do not add them together. These are retained observations, not the live key
inventory, a complete record of dispatches or an invoice.

The same summary exposes `modelHub.textUsageCoverage` before the top-25
group cutoff. Each retained Model Hub attempt contributes to exactly one
counter, in order:

1. `notSuccessful`: failed, interrupted, incomplete or unknown outcome.
   This does **not** mean free. Reported usage remains in the totals.
2. `modelUnconfirmed`: the requested and reported model IDs cannot be
   matched exactly, including missing IDs. No alias inference.
3. `unclassifiedCounts`: incomplete usage, unaccounted total, conflicting
   cache-read aliases or invalid subsets. Cache reads and writes must fit
   within input together; reasoning must fit within output.
4. `missingInputDetail`, `missingOutputDetail` or `missingBothDetails`:
   the cache read/write or reasoning split is unknown. A flat text estimate
   would require equal rates for all classes on each affected side.
5. `allClassesReported`: the normalized counts include all those splits,
   including any measured zeros.

These are count diagnostics for the same filtered, owner-only observations.
They do not verify a provider tariff, certify a billable model or ceiling,
create a quote, reserve funds, change limits or settle spend.

Use `GET /api/v1/token-usage/summary?siKeyId=<issuance-UUID>` to narrow the
same scoped observations to one SI key before grouping, even when it is
outside the top 25. This summary-only filter accepts a non-secret UUID
from the issuer's key inventory, **never** an API key. It uses the original
named Gateway identity and direct-local read boundary. The filter neither
checks the current grant inventory nor reports process-wide drops. Absent,
unobserved and out-of-scope IDs produce the same empty summary within an
otherwise authorized query. Rotation assigns a different ID. Filtered
observations can outlast revocation, within ledger retention.

The Gateway key **name** is the logical principal, not the credential epoch.
Rotating that credential under the same name preserves access to prior
observations. Do not reassign names while observations can be retained, and
never share a usage ledger across unrelated identity namespaces.

Starting both features upgrades an automatic-mode SQLite usage database to
format 3 before accepting Model Hub observations. Stop all processes sharing
that local database before upgrading. Existing MCP rows are preserved; older
binaries refuse format 3 rather than reading it without the identity filter.
For a downgrade use a separate empty usage database, not the format 3 database.
The tenant-scoped SDK ingestion database remains a separate format.

Alternatively set `acceptAgentEvents: true` to select SDK-only collection. This disables automatic MCP observations in that deployment so the same invocation cannot enter both paths. Use a separate database when changing modes; an existing SQLite data store cannot be switched between capture modes. Only configured tenant admins/owners can submit, and their authenticated principal is the agent identity. Subagent counters cannot be independently attributed from a producer without its own authenticated principal. Supply an opaque request ID and a stable attempt ID per actual model call, not a parent-session aggregate. Resubmitting the same event returns duplicate; a changed payload for the same attempt is refused. No time, actor, tenant, price or provenance assertion from the JSON body is accepted.

```json
{
  "schemaVersion": 1,
  "requestId": "request-124",
  "attemptId": "attempt-1",
  "provider": "openai",
  "actualModel": "example-model",
  "inputTokens": 120,
  "outputTokens": 40,
  "cachedInputTokens": 20,
  "reasoningTokens": 6,
  "status": "success",
  "complete": true
}
```

Both cached and reasoning counts are subsets in the canonical event. Do not add them to the total. If both primary counts exist, a missing total can be derived. A failed or cancelled SDK attempt can explicitly carry real counts and its completion state. Missing counts remain null. Model estimates reuse configured model prices when pricing is known and there is no reported cache component; unavailable and mixed-currency totals are not silently converted or treated as actual cost. Estimates are subtotals of priceable observations, not the tenant's bill.

## Read and explore

The main Dashboard **Overview** has a token card and a **Token Intelligence** details view. It reads the Gateway API, refreshes on its existing live signals, and falls back to bounded polling. The production card never inserts fixture values. The separate developer portal is unchanged.

Under `/api/v1`:

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/token-usage` | Timestamp/ID cursor, at most 200 events per response; JSON or `format=csv` |
| GET | `/token-usage/summary` | Observed totals, provenance, coverage, estimates and breakdowns |
| GET | `/token-usage/agents`, `/models`, `/sessions` (under `/token-usage`) | Top 25 per dimension |
| GET | `/token-usage/timeseries` | UTC count buckets; missing activity is not a measured zero |
| POST | `/token-usage/events?tenant=…` | Authenticated SDK event, when enabled |

Use `since` and `until` as Unix milliseconds, half-open, up to 32 days per query. Default range is 24 hours. Exact optional filters are `agent`, `provider`, `model` (actual model), `session`, and `tenant`. Tenant admins only see an eligible tenant; operators can inspect the whole deployment. Authentication-less instances never expose this API. A valid API credential is necessary but does not itself confer tenant admin permissions.

## Support matrix: adapters vs collection

| Source | Status in this PR | Boundary |
| --- | --- | --- |
| Model Hub, OpenAI-compatible SDK and SI Key dispatch | Provider-reported if counts are available | Strict local preview, own named identity only. Existing text dispatch only; no invoice or spending settlement |
| MCP usage metadata | Supported, tool-reported | Only authorized calls through Gateway; tools must emit the convention or a configured format |
| OpenAI Chat/Responses, Anthropic, Gemini, Ollama | Partial | Count parsers verified with fixtures; no native HTTP provider proxy or wire streaming capture |
| DeepSeek, OpenRouter, OpenAI-compatible | Partial | Supported compatible count fields through configured tools; no account or upstream invoice reconciliation |
| OpenTelemetry GenAI | Partial | Count-only attribute adapter and existing Gateway GenAI exporter; no OTLP receiver |
| Custom Agent SDK | Partial | Authorized canonical HTTP ingestion tested; only the producer's observations and authenticated identity |
| [Claude Code](https://code.claude.com/docs/en/monitoring-usage#api-request-event) | Partial source available; not directly integrated | Authorized OTLP API-request events. Normalize cache semantics once; strip identity attributes and content |
| [OpenAI Codex](https://github.com/openai/codex/blob/main/sdk/typescript/src/events.ts) | Partial source available; not directly integrated | Authorized structured completed turns, not per-provider-call spend |
| [Gemini CLI](https://geminicli.com/docs/cli/telemetry/) | Partial source available; not directly integrated | Authorized telemetry. Set `telemetry.logPrompts: false`; never forward response or error text |
| [Cursor](https://cursor.com/docs/account/teams/admin-api#get-usage-events-data) | Partial for authorized teams; otherwise unobservable here | Delayed admin data; do not treat an overlapping window as additive |
| [GitHub Copilot SDK](https://docs.github.com/en/copilot/how-tos/copilot-sdk/features/usage-and-billing) | Partial source available; not directly integrated | Authorized live usage events; organization usage aggregates and SDK events overlap |

The count-only stream accumulator implements cumulative/delta logic, sequence deduplication and interrupted streams in unit tests. It is not a production SSE parser. Cross-source reconciliation, distributed Redis, provider bills, secure remote producer leases, native streaming capture, price-book versioning, budget forecasts and anomaly detection are not implemented. A green test is not a production-capacity claim.

Performance probe: from a clean build run `node bench/token-intelligence.mjs`. It alternates disabled, memory and SQLite on the same host, uses an actual Gateway and a deterministic stdio MCP peer, and saves raw per-request timings. It is not a strict Admission/Anchor benchmark.
