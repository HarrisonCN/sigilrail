# OMNIGATE Phase I: SDK catalog foundation

OMNIGATE extends Sigilrail's existing Model Hub, admission and trust components.
The first increment is a **read-only, caller-filtered model catalog**, not a
second inference gateway or an issuer of universal API keys.

## Baseline and capability matrix

Initial repository audit: main [031e33f](https://github.com/HarrisonCN/sigilrail/tree/031e33f9957c9068820e030257c992a476298f1e),
package 18.1.0, Node ≥ 24, configuration v13. GitHub stable remains
[v18.1.0](https://github.com/HarrisonCN/sigilrail/releases/tag/v18.1.0).
This candidate requires no database migration or release channel change.

| Phase | Component | Status in this change | Current implementation or prerequisites |
| --- | --- | --- | --- |
| I | Provider registry | PARTIALLY_IMPLEMENTED | Existing compiled text registry (eight providers), plus OpenAI discovery observations. No dynamic adapter loading or entitlement inference. |
| I | Encrypted credential vault | PARTIALLY_IMPLEMENTED | [Separate PR #385](https://github.com/HarrisonCN/sigilrail/pull/385) covers local encrypted provider slots; no independent rollback authority, KMS custody or tenant lifecycle is claimed. |
| I | Universal key issuer | MISSING | Extend existing key authentication only after explicit scope, durable revocation and ownership rules. Existing named Gateway keys are not universal keys. |
| I | OpenAI-compatible API | PARTIALLY_IMPLEMENTED | New read-only models list/retrieve; existing MCP-to-tools bridge is unchanged. No new generation route. |
| II | Model invocation, pool, usage and playground | PARTIALLY_IMPLEMENTED | Existing single-turn isolated text preview and separate usage ingestion. A discovered model does not authorize inference. No provider pool, native billing or unified cross-provider invocation via `/v1`. |
| III | Bounded agent runtime, routing and assets | MISSING | Depends on scoped execution authorization, explicit capability negotiation, safe routing and asset access control. Existing MCP/A2A are retained independently. |
| IV | Multi-agent, virtual models and ensemble | MISSING | Depends on qualified runtime, budgets, data-transfer controls and attribution. |
| V | Distributed/autonomous OMNIGATE work | BLOCKED | No production claim until crash recovery, writer ownership, budget, approvals, stop conditions and distributed isolation are verified. |

### Dependency order and migration

```text
existing Gateway auth + compiled provider allowlists
                    |
                    v
        read-only SDK catalog (this PR)
                    |
scoped issuance + current revocation + budget reservations
                    |
                    v
   constrained invocation + actual usage and settlement
                    |
                    v
 bounded agents -> orchestration -> distributed qualification
```

This proposal adds only an optional v13 setting; old configuration, providers,
the Dashboard and `/openai/v1/tools` do not require changes. Existing aliases
are derived from already authorized configuration, not persisted or copied to
another subsystem. Roll back by removing the new setting and restarting with
the old configuration. The registration time of these process-local aliases
is not the provider model's creation date, and `owned_by: "sigilrail"`
describes the alias namespace, not ownership of a vendor model.

## Configure and check

In an existing [Model Hub preview setup](model-hub-text-preview.md), add
`modelHub.openaiCompatibleCatalog: true` alongside the provider configuration.
Use existing dedicated Model Hub caller keys. This stays disabled when not set
and is limited to direct IPv4 loopback, the same origin and supported local
API-key mode. Deployments with trust, tenant or policy controls not supported
by the preview still refuse the catalog. Keep custom application routes clear
of these opt-in paths.

- `GET /v1/models` lists only configured aliases the current caller may see.
- `GET /v1/models/{id}` looks up one URL-encoded `provider/native-model` ID.
  A model that is not authorized for an otherwise permitted caller is returned
  as not found, just like an absent alias.
- The endpoints do not accept query parameters or request bodies. They never
  resolve an upstream credential, call a provider, fetch discovery results,
  claim entitlement, consume tokens or enable execution.
- A configured catalog is bounded to 128 aliases. No dynamic cache is used;
  authorization is checked again after rate limiting before projection.

The response follows the official [list-models contract](https://developers.openai.com/api/reference/resources/models/methods/list)
for the fields needed by standard SDKs.

```typescript
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: "http://127.0.0.1:3000/v1",
  apiKey: process.env.SIGILRAIL_GATEWAY_API_KEY,
  maxRetries: 0,
});
const page = await client.models.list();
if (page.data.length) console.log((await client.models.retrieve(page.data[0].id)).id);
```

SDK catalog tests run against an isolated actual Gateway. They do not validate
vendor accounts, inference, production eligibility or Gate A/B/C for 18.2.0.

## Local performance and compatibility evidence

Reproduce the 128-alias comparison with `npm run build` then
`node bench/omnigate-catalog.mjs`. [Raw runs](../perf/data/omnigate-phase-i-catalog-local.json)
alternate native and SDK-shaped requests on the same Gateway; three pairs,
50 warmup and 300 timed requests per route in each pair, concurrency 1, Node
24.24.0 on shared Linux (AMD EPYC 9V74). Timings include HTTP and decoding in
the same process. They exclude provider time and token accounting. Native
P95 varied from 0.59–2.01 ms; SDK P95 varied from 0.67–1.89 ms. The ordering
was not stable across the pairs, and the payload formats differ, so no
speedup is claimed. RSS is a cumulative process sample, not the memory cost
of one route. This is not dedicated-hardware production qualification.

The published OpenAI JavaScript SDK 7.74.0 was smoke-tested against the
loopback Gateway: list, retrieve a provider-qualified ID, and return 404 for
an absent ID. No SDK runtime dependency was added to Sigilrail.
