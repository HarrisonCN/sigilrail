# Live original group measurements

**Decision:** keep both Gateway candidates opt-in. The two-original integration
commits two authorized originals together, but the measured group policy does
not meet the strict 8 offers/s or closed-width-four goal.

## Untraced comparison

Both routes use the same measured tree and dependency lock. The ordered
route is the existing single-original Gateway/Admission path. The group route
can collect two originals for up to 16 ms. Every run starts fresh Gateway,
Admission, independent witnesses, Anchor and Connect/GraphQL upstreams.
Four requests warm the services; each measurement offers 32 more. Open mode
uses a fixed arrival rate, closed mode maintains at most four outstanding
requests until all 32 offers are issued. The security checks and independent
service budgets are identical. These shared-host probes include other local
verification work. They do not qualify fixed-hardware capacity.

Remote baseline main `9a7b93e9680a81f5b1d42f319b17091521cd61b0`; both
measurement selectors used local commit `6d346afd978c0e5c9429a44eb16257d06a271ee8`,
whose tree `2b9e46548189e6ed291a91d97a664b4081f4b0d5` matches the
[remote measured implementation](https://github.com/HarrisonCN/sigilrail/commit/f1bd076c87daa2cf2137622d9de419dd9ca89b21).
Lockfile SHA-256 `aa366d620bc9ae611277bf377c7ea4ecbd9a9280b2114e4d1cee6369d4f5ab81`.
Each raw file includes the runtime, hardware, process CPU, sampled RSS,
per-request latencies and the retained floors. Percentiles use successes only.
With 16 observations or fewer per protocol, P99 is usually the maximum.

| Raw run in execution order | Route | Load | Success / offered | Expected refusal | Unexpected error | Driver drops | Upstream effects | Exact final floor |
|---|---|---|---:|---:|---:|---:|---:|---|
| [0-2-ordered](data/live-original-group/0-2-ordered.json.gz) | ordered | 2 offers/s | 32/32 | 0 | 0 | 0 | 32 | yes |
| [1-2-group](data/live-original-group/1-2-group.json.gz) | group | 2 offers/s | 32/32 | 0 | 0 | 0 | 32 | yes |
| [2-2-group](data/live-original-group/2-2-group.json.gz) | group | 2 offers/s | 32/32 | 0 | 0 | 0 | 32 | yes |
| [3-2-ordered](data/live-original-group/3-2-ordered.json.gz) | ordered | 2 offers/s | 32/32 | 0 | 0 | 0 | 32 | yes |
| [4-8-group](data/live-original-group/4-8-group.json.gz) | group | 8 offers/s | 4/32 | 0 | 28 | 0 | 4 | yes |
| [5-8-ordered](data/live-original-group/5-8-ordered.json.gz) | ordered | 8 offers/s | 4/32 | 0 | 28 | 0 | 4 | no |
| [6-closed-ordered](data/live-original-group/6-closed-ordered.json.gz) | ordered | closed 4 | 4/32 | 0 | 28 | 0 | 4 | yes |
| [7-closed-group](data/live-original-group/7-closed-group.json.gz) | group | closed 4 | 2/32 | 10 | 20 | 0 | 2 | yes |
| [8-8-ordered](data/live-original-group/8-8-ordered.json.gz) | ordered | 8 offers/s | 4/32 | 0 | 28 | 0 | 4 | no |
| [9-8-group](data/live-original-group/9-8-group.json.gz) | group | 8 offers/s | 4/32 | 0 | 28 | 0 | 4 | yes |

All 2/s runs met the strict fixture. Every 8/s and closed-four run failed its
strict assertions; the raw reports are retained even on failure. At 2/s the
driver never had two requests in flight, so those runs measure singleton
latency. At 8/s both implementations completed 4/32 in both repetitions.
No end-to-end speedup or multi-tenant fairness result follows from these
samples. The scheduler unit test uses multiple trusted tenant identities;
the end-to-end load driver uses one tenant.

## Traced group diagnostics

A separate instrumented tree links each successful Gateway original to the
batch diagnostic ID. The link is process-local and carries no authority.
The raw files include original queue wait, Admission and Anchor commits,
receipt signing, each process's resources, sample latencies and side effects.
[Remote instrumentation](https://github.com/HarrisonCN/sigilrail/commit/ccb74a4318a44fc3154120df7d8deae6d9aea6ca)
matches the raw local source tree `d064946865e93087d19663029d0fcf84cea6ae3c`.
Warmup and sample counts match the untraced probes.

| Raw run | Success / offered | Local commits | Independent advances | Signed activations | Upstream effects | Median wait for owners |
|---|---:|---:|---:|---:|---:|---:|
| [trace-2](data/live-original-group/trace-2.json.gz) | 32/32 | 32 | 32 | 32 | 32 | 17.09 ms |
| [trace-8](data/live-original-group/trace-8.json.gz) | 4/32 | 5 | 4 | 4 | 4 | 17.30 ms |
| [trace-closed](data/live-original-group/trace-closed.json.gz) | 2/32 | 1 | 1 | 2 | 2 | 2.59 ms |

The 8/s trace contains five local commits and four independent advances.
The fifth advance was refused at the Anchor write budget (HTTP 429).
The Gateway refused further new group claims after the uncertain RPC.
Four downstream effects were observed. At closed width four the fixture
observed ten explicit Gateway busy refusals, twenty challenges returning
403, and two successful originals sharing one commit and one confirmation.
Those challenge refusals retain the fixture's unexpected-error classification.

Reproduce with `node bench/h2-strict-concurrent.mjs --mode open --rate 8
--concurrency 4 --samples 16 --admission group --out ./group.json` on one
shell line. Add `--trace` to collect stage data; use `--mode closed` and
omit `--rate` for closed load. Give each run a fresh output filename.
