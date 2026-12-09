# H2.6 prerequisite: original-route confirmation diagnostics

These measurements trace the opt-in A1 original route, not the ordered queue or
live group commit. No security budget or dispatch policy changed. The new
in-process stages distinguish the durable local batch, networked independent
confirmation, and signed activation response. They observe outcomes without
altering them. The diagnostic ID carries no authority.

```sh
node bench/h2-strict-concurrent.mjs --mode open --rate 2 --concurrency 4 --samples 8 --admission original --trace --out original-2.json
node bench/h2-strict-concurrent.mjs --mode open --rate 4 --concurrency 4 --samples 8 --admission original --trace --out original-4.json
```

Source base `c256a8a5000f3274ef27e0823299b6e122a67a86`; measured
instrumentation is local `da5cb25`, tree
`0cdbebdf99c0330a1251cece9b08dbcbcc5afaa0`. Shared Linux x64 host,
Node 24.22.3, OpenSSL 3.5.9, SQLite 3.54.1. Same local strict dependency
fixture, four warmed requests and an alternating Connect/GraphQL workload.

| Run (raw gzip JSON) | HTTP successes | Actual upstream calls | Exact final floor, audit caught up | Fixture |
|---|---:|---:|---|---|
| [2 offers/s](data/h26-original-diagnostics/original-2.json.gz) | 16/16 | 16 | yes | passed |
| [4 offers/s A](data/h26-original-diagnostics/original-4-a.json.gz) | 15/16 | 15 | yes | failed, one unexpected 503 |
| [4 offers/s B](data/h26-original-diagnostics/original-4-b.json.gz) | 15/16 | 15 | yes | failed, one unexpected 503 |

For the failing request in each 4 offers/s run, the same diagnostic ID
records successful local durability, an independent Anchor advance refused
at its write budget (HTTP 429), an unconfirmed original activation, and a
Gateway 503 reporting unknown admission outcome. There was no matching
activation attestation or measured upstream execution for either refused
request. The driver and the three traced processes reported no drops.

These traces classify those two new samples, not the two untraced 503s from
[H2.5](h25-original-route.md). The four-offer runs still failed the existing
fixture: do not count them as qualified throughput, alter the budget, or
retry the consumed original. This is diagnostic evidence, not a four-mode
comparison, proof of general capacity, or performance improvement.
