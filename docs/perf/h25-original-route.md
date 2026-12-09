# H2.5 strict legacy/original admission pairing (Phase XXV)

**Diagnostic only.** This selector exercises two actual Gateway paths: the existing legacy anchored claim (the default) and the opt-in original-bound activation from #354. Neither enables a wait queue or multirequest group commit. Both runs use the same security fixture, alternating Connect/GraphQL workloads, independent Recovery Anchor, journal, audit witness, budgets, and strict dispatch checks. The output records observed upstream effects separately from HTTP success.

```sh
node bench/h2-strict-concurrent.mjs --mode open --rate 2 --concurrency 4 --samples 8 --admission legacy --out legacy.json
node bench/h2-strict-concurrent.mjs --mode open --rate 2 --concurrency 4 --samples 8 --admission original --out original.json
```

Files are create-only. Use an isolated host and new output paths for repetitions. This is a dependency-backed local probe, not a production load generator. Original-path stage attribution is not compared by these runs. CPU and sampled RSS cover Gateway and Anchor children only in the following untraced probes.

Source runtime: f8f3d07604928f5030eae8210e8f5aae12d1ad25. Measured local harness commit: a3ae876c00bf94641e609ac5def3ceb8f8504141; tree 689c3a94035889020bb423ac38ee420d89033ae3. package-lock SHA-256: aa366d620bc9ae611277bf377c7ea4ecbd9a9280b2114e4d1cee6369d4f5ab81. Runs performed serially on one shared Linux x64 host (Node 24.22.3, OpenSSL 3.5.9, SQLite 3.54.1, AMD EPYC 9V74, nine available logical CPUs in the fixture; no dedicated-hardware qualification).

| Run | Status | Offered | Successful / observed effects | Success/s within window | Known refusals / unexpected errors / drops | Connect / GraphQL p95 ms | Gateway / Anchor CPU ms | Gateway / Anchor peak MiB |
|---|---|---:|---|---:|---|---|---|---|
| [2-legacy-a](data/h25-original-route/2-legacy-a.json) | pass | 16 | 16 / 16 | 2.00 | 0 / 0 / 0 | 68.59 / 69.64 | 860 / 240 | 169.4 / 118.8 |
| [2-original-a](data/h25-original-route/2-original-a.json) | pass | 16 | 16 / 16 | 2.00 | 0 / 0 / 0 | 66.21 / 53.25 | 690 / 140 | 167.3 / 117.5 |
| [2-original-b](data/h25-original-route/2-original-b.json) | pass | 16 | 16 / 16 | 2.00 | 0 / 0 / 0 | 72.85 / 93.15 | 760 / 310 | 170.3 / 119.4 |
| [2-legacy-b](data/h25-original-route/2-legacy-b.json) | pass | 16 | 16 / 16 | 2.00 | 0 / 0 / 0 | 162.12 / 280.97 | 1000 / 170 | 166.9 / 118.0 |
| [4-legacy-a](data/h25-original-route/4-legacy-a.json) | pass | 16 | 16 / 16 | 4.00 | 0 / 0 / 0 | 53.61 / 207.31 | 620 / 160 | 166.0 / 116.2 |
| [4-original-a](data/h25-original-route/4-original-a.json) | fixture failed | 16 | 14 / 14 | 3.50 | 0 / 2 / 0 | 59.49 / 91.45 | 490 / 140 | 167.5 / 118.8 |

At 2 offers/s, the ABBA order reduces order bias but does not remove shared-host noise. The 4 offers/s pair is exploratory. The original route failed the fixture because two results were not classified as known refusals (HTTP 503, HTTP 503); the untraced run cannot attribute their underlying cause. Small per-protocol populations make p95/p99 effectively sample maxima here; no p99.9 is reported or claimed. Refusals, errors and driver drops are not successes. Fixture failure rows are retained and are not qualification passes. No stable speedup, production capacity, or H2.6 claim follows. Queue and real group variants must be compared separately after integration, using the same security budgets.
