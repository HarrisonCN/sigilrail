# Sigilrail Performance Ledger

Project Hypervelocity is part of every Sigilrail architecture phase. The
10,000× challenge is a research direction, not a promised result or a release
criterion. Compare compiler, startup, crypto, storage, protocol, scheduler
and strict end-to-end workloads separately. Never multiply local speedups
to infer system speedup.

## Phase XXVII offline history

[Signed continuation and exact replay](../v18/admission-history-v3.md) covers
1,024 and 2,048 V2 checkpoint fixtures and a separate 10,000-record V3 history.
The latter has no execution or activation path.

## OMNIGATE Phase I / local SDK catalog projection

[Three paired loopback runs](data/omnigate-phase-i-catalog-local.json) cover
native and SDK-shaped reads of all 128 permitted aliases. See
[method and boundaries](../guides/omnigate-phase-i.md#local-performance-and-compatibility-evidence).
No vendor calls or speedup claim.

## Contribution contract

1. Scan the current repository and pin both baseline and candidate commits.
2. Identify affected workloads and invariants before implementing. Record
   the profile and resource complexity whenever a hot path changes.
3. Build the change, establish functional/security equivalence and run
   relevant regression and performance tests before requesting review.
4. Compare equal work under the same security mode, hardware, runtime,
   dependencies, network/storage conditions, load and warmup. Keep cold,
   warm, incremental, component and end-to-end results distinct. Label
   unsupported or unmeasured scenarios instead of estimating an acceleration.
5. On each PR record the affected benchmark and link the raw runs and
   resulting CI. If no runtime, build or storage path changes, explain why
   no performance run is applicable. Keep larger performance experiments in
   separate PRs when that avoids contention with feature development.

No result is valid if it deletes functionality or weakens authorization,
including the final dispatch check, cryptographic strength, durability,
independent admission or required witnessing, history, tenant isolation,
resource bounds, necessary tests or release verification. Existing security
and production gates remain in force. Alternative languages, runtimes,
storage engines and hardware are open for investigation only when the
measured benefit and functional/security equivalence justify them.

## Entry template

| Field | Record |
|---|---|
| Baseline / candidate | Exact SHAs, dependencies, runtime, configuration and security mode |
| Workload / environment | Seed, sample count, data volume, concurrency, warmup, contact with real IO, hardware and OS |
| Bottleneck and strategy | Profile evidence, behavior changed, and complexity before / after at the measured scale |
| Timing and throughput | Raw samples, median and tails, throughput, errors / timeouts, uncertainty and comparison method |
| Resources | CPU, allocations / GC, RSS, event-loop lag and storage / network metrics when relevant |
| Equivalence | Expected artifacts and API behaviors; positive, negative, and security regression evidence |
| Outcome | Verified workload-specific ratio; remaining limits, unmeasured items and exact remote CI links |

## H1.0 / first local measurements

- **Baseline:** [df3b523](https://github.com/HarrisonCN/sigilrail/commit/df3b5230902381063656e971c78635a48d47331e).
  Tooling and candidate flags: [68e2d7a](https://github.com/HarrisonCN/sigilrail/commit/68e2d7ac90db86450a8e9f4165a932277d87e7c2), in [PR #318](https://github.com/HarrisonCN/sigilrail/pull/318).
  Subsequent governance documentation does not change benchmark or executable inputs.
- **Host and method:** Linux x64, Node 24.22.3 and TypeScript 5.9.3, same cloud
  host, three alternating paired builds. Not Gate B dedicated hardware.
  Reproduce with the [H1 harness](hypervelocity-h1.md).
- **Local type checking, no change:** full median 6.94 s; optional cached
  check 1.56 s, **4.45×** for this workload. Cold cache 6.77 → 7.14 s; one
  documentation-only source edit 6.69 → 6.83 s. Both modes correctly
  reported the same deliberate error. This skips redundant analysis only
  when TypeScript can reuse unchanged state. Runtime complexity is unchanged.
- **Full build:** one observed baseline 8.56 s, 1,040 emitted files; production
  build unchanged. Experimental incremental emission was not adopted after
  declaration bytes diverged following an edit. See the [paired emitter diagnostic](h1-emitter-equivalence.md) for reproduction.
- **Gateway baseline:** 4,000 local memory-store requests, seed 42, concurrency
  16, 997.58 req/s, p99 43.07 ms and zero unexpected errors. A baseline, not a
  strict-mode or before/after speedup. Five cold startup samples yield median
  268 ms (minimal) and 383.7 ms (all features); these are different configs.
- **Admission V1 baseline:** 320 real POSIX SQLite transactions: claim p50/p99
  2.76/6.71 ms, historic lookup p50/p99 0.73/1.43 ms, total history replay
  156.85 ms, DB 1,789,952 bytes. The sampling profile found native signing,
  verifying and key imports ahead of SQLite opening.
- **Native public key reuse feasibility:** 0.369 → 0.337 ms/op median across five
  paired rounds for the same valid hybrid signature, **1.10×**. Both signatures
  still verified and six differential cases matched. This is a microbenchmark
  only; no production signer, verifier, storage or authorization changed.
- **Not measured as improvements:** full compile, full test suite, strict
  end-to-end runtime, memory delta, storage throughput, multicore, hardware
  comparison, long-running stability and other protocol profiles. No system
  acceleration factor or claim of 10,000×. Production Gates A–C are unchanged.


## XVIII / strict execution and Admission V2 replay

- [Strict Gateway workload](../v18/strict-gateway-benchmark.md) records real
  protected loopback Connect and GraphQL calls and their observed audit and
  admission progress. Its paced completion rate is not maximum throughput.
- [Admission V2 matrix and paired replay](admission-v2-replay-xviii.md) records
  signed history at different sizes and the public key import optimization.
  V1 results remain independent. Replay speedup applies to one verified
  history workload, not serving or authorization latency.

## XIX / H2 strict anchored concurrency

- **Production baseline:** [2de15e2](https://github.com/HarrisonCN/sigilrail/commit/2de15e20bb3557ef02ddf3ef2cb6ea4015509ee8).
  Runner and test changes only. Use `node bench/h2-strict-concurrent.mjs
  --concurrency 4 --samples 16 --out ./strict-h2-width4.json`. Widths 1/2/4
  start one wave every 650 ms when the previous wave has finished; width 8
  uses 1100 ms to respect the existing proof budgets. Do not compare widths
  as equal offered load or claim a saturated capacity.
- **Method:** actual loopback Gateway, Trust Authority and Witness, Execution
  Witness, migrated Admission V2, separate Recovery Anchor and Connect +
  non-idempotent GraphQL fixture processes. Native hybrid signatures, exact
  independent admission and recovery floor, continuous audit and unmodified
  runtime limits. Four serial warmups, then alternating waves; no timed
  retry. Successful effects are counted independently and must match
  accepted results; final audit coverage and fresh signed Recovery Anchor
  floor must agree with the Gateway.
- **Initial measured width 4:** 32 attempts, 8 accepted, 24 expected
  non-retryable admission-busy 429 responses, zero unexpected errors.
  4.608 s elapsed, 1.736 accepted ops/s (paced fixture observation).
  End-to-end P50/P95/P99: Connect 54.574/306.104/306.104 ms (n=3),
  GraphQL 54.124/86.352/86.352 ms (n=5). Such small tails are sample
  maxima, not reliable production quantiles. Admission floor 6→14 and
  independent execution checkpoint coverage 12→39.
- **Resources:** Linux x64, Node 24.22.3, OpenSSL 3.5.9, SQLite 3.54.1,
  AMD EPYC 9V74, effectively nine available threads. Gateway PID CPU
  700 ms, sampled peak RSS 195,448,832 bytes; separate Recovery Anchor
  PID CPU 170 ms and sampled peak RSS 124,854,272 bytes, 47 samples
  each. Colocated processes contend for host resources; CPU is not
  whole-system and sampled RSS is not VmHWM. Gateway event-loop delay,
  saturation and dedicated hardware are unmeasured.
- **Evidence boundaries:** early controlled fixture with no before/after
  runtime change, no speedup ratio. The benchmark does not establish a
  capacity limit, detached storage durability, independent production
  operations, or a release gate. It does not weaken policy to increase
  accepted throughput.

  Additional independent fixture runs (pace and sample sizes vary; elapsed
  runs through the final response, so short-run rates have end effects):

  | Width |  Attempted / accepted / expected refusal / unexpected | Elapsed | Achieved accepted/s | End-to-end P50/P95/P99 ms (Connect; GraphQL) | Gateway / Anchor sampled CPU ms | Gateway / Anchor sampled peak RSS bytes |
  |---:|---|---:|---:|---|---|---|
  | 1 | 16 / 16 / 0 / 0 | 9.794 s | 1.634 | 40.863/71.044/71.044 (n=8); 40.860/103.139/103.139 (n=8) | 1160 / 220 | 160,854,016 / 124,108,800 |
  | 2 | 16 / 8 / 8 / 0 | 4.591 s | 1.743 | 35.658/48.476/48.476 (n=4); 39.615/59.325/59.325 (n=4) | 370 / 130 | 173,625,344 / 124,882,944 |
  | 4, repeat | 32 / 8 / 24 / 0 | 4.605 s | 1.737 | 50.900/55.491/55.491 (n=4); 51.777/58.717/58.717 (n=4) | 470 / 80 | 174,366,720 / 123,531,264 |
  | 8 | 16 / 2 / 14 / 0 | 1.155 s | 1.731 | 66.623/66.623/66.623 (n=1); 54.473/54.473/54.473 (n=1) | 190 / 30 | 155,193,344 / 118,546,432 |

  Measured peak client in-flight matched the selected width on the
  parameterized runs. All expected refusals were admission-busy;
  there were no scheduler-queue-full responses in these samples. Each
  profile verified the independently signed recovery floor and audit
  catch-up. Do not rank concurrency levels by the rates or the single
  width-8 latency sample. The offered wave cadence and short-run
  timing denominators differ. The two width-4 runs also demonstrate
  tail variability at the same stated pace.

- **Separate startup diagnostic (not deployed):** draft [PR #326](https://github.com/HarrisonCN/sigilrail/pull/326),
  candidate [8a2d2b7](https://github.com/HarrisonCN/sigilrail/commit/8a2d2b7705e2f008afa63b02141252a82497c6ea)
  evaluated local startup with 1,024 signed receipts. Median wall
  466.86→458.65 ms (candidate faster in 6/9 pairs) and 493.27→468.95 ms
  (faster in 5/9) across two series. Both candidate median RSS readings
  increased. This independent startup experiment did not change H2's
  production source, has no end-to-end gain claim, and remains experimental.

### H2.1: offered-load pilot on the 18.0.0 runtime

- **Production baseline:** `23f67b7f96456c2bbe6f3afc363d5471be181edf`.
  **Harness measured:** `e9fc33cc287dfd87e57342e32e92eed38647d542`;
  the source runtime is unchanged. Lockfile SHA-256
  `3f8736b1c520ba925ea8b9237c4cebbdfbd01f42e83223ae0852362fbbbfe2da`.
  Shared Linux x64, AMD EPYC 9V74, Node 24.22.3, OpenSSL 3.5.9, SQLite
  3.54.1. Existing strict controls, real local TLS, storage and witnesses.
- Reproduce with `node bench/h2-strict-concurrent.mjs --mode open --rate 1 --concurrency 4 --samples 8 --out open1.json`.
  Open-loop uses a monotonic fixed arrival plan and records late and
  saturated client drops separately. Closed-loop replaces a slot when a
  request completes; legacy waves remain the default. No retry or
  backfilled arrivals. Raw JSON preserves offers, dispatch and completion
  times, successful and refused work, driver drops, and the difference
  between the offered window and post-window drain.
- **Pilot** (16 offers, 8 per protocol, maximum 4 client operations in flight):

  | Mode | Offered / dispatched / successful | Known refusals / unexpected errors | Connect / GraphQL success P99 | Assessment |
  |---|---:|---:|---:|---|
  | Open, 1/s | 16 / 16 / 16 | 0 / 0 | 76.795 / 46.951 ms | 1.00 successful op/s; integration assertions passed |
  | Open, 2/s | 16 / 16 / 16 | 0 / 0 | 65.635 / 43.746 ms | 2.00 successful ops/s; integration assertions passed |
  | Open, 4/s | 16 / 16 / 15 | 0 / 1 (503) | 50.880 / 43.327 ms | 3.75 successful ops/s observed; run failed |
  | Open, 8/s | 16 / 16 / 7 | 0 / 9 (503) | 51.444 / 67.518 ms | 3.49 successful ops/s observed; run failed |
  | Closed, width 4 | 16 / 16 / 2 | 9 / 5 (403) | 73.602 / n/a | Run failed; short burst, not sustained throughput |

  These saw no driver drops. For the passing 1/s pilot, Gateway / Anchor
  CPU were 1,270 / 140 ms, sampled peak RSS 157,384,704 / 123,985,920 bytes.
  CPU excludes other processes. Success-only tail estimates at this
  sample size are maxima, and raw arrival traces are needed to measure
  delay before dispatch. Failed runs are diagnostic only. This is not a
  production saturation ceiling, optimization multiplier, or gate pass.

**Rejected production candidate: cache the Admission V2 INSERT statement.**
Local candidate `4471912a46c491d5ee5056c102e979ef2f9068c3` reused one
statement on the already exclusive SQLite connection. Complexity is
unchanged; it avoids preparing the same SQL per record, without moving
transaction, signature or identity checks. Three counterbalanced pairs
(A/B, B/A, A/B) used the same `bench/h1-admission-v2.mjs 512` driver,
real signed V1 migration, 511 durable V2 commits per run, and subsequent
signed replay and exact historical lookup assertions. It did not test a
seal boundary or network load. All passed component assertions. All three
baseline builds had the same Admission V2 output digest
`86b735a8ceb981b74ea02b0990711afc45c9f51fdcd350eedefc239b7b8be9ff`;
the baseline ledger-only change during pair 3 did not change the build.

| Metric across runs | Baseline median | Candidate median |
|---|---:|---:|
| Claim wall time, 511 records | 1,026.03 ms | 1,090.11 ms |
| Per-claim P50 | 1.765 ms | 1.754 ms |
| Per-claim P99 | 4.753 ms | 6.597 ms |
| Claim CPU (user + system) | 1,107.21 ms | 1,172.93 ms |
| Peak process RSS | 189,948 KiB | 190,812 KiB |

Candidate was faster in one of three paired wall results. These shared-host
samples do not isolate causality or establish a confidence interval. There
was no repeatable throughput gain; the candidate is not in this PR's
production source. No broader security equivalence or E2E speedup claim.

### H2.2 · Strict execution attribution

[Paired load, refusal evidence and component measurements](h22-strict-attribution.md).

### H2.3 traced baseline replay (Phase XXII)

- **Baseline:** `b6321dcfb3391d39947f04ca2d18ec126c760715` (clean production
  runtime, no candidate); lockfile SHA-256
  `3f8736b1c520ba925ea8b9237c4cebbdfbd01f42e83223ae0852362fbbbfe2da`.
  Trace enabled in the strict local fixture. Shared Linux x64 host,
  AMD EPYC 9V74, Node 24.22.3, OpenSSL 3.5.9, SQLite 3.54.1. All five
  profiles were launched serially; the cloud host was not reserved and
  short concurrent correctness checks may contend for resources.
- Command: `node bench/h2-strict-concurrent.mjs --mode open --rate 4 --concurrency 4 --samples 8 --trace --out open4.json`.
  Repeat for open rates 1, 2 and 8; use mode closed without rate for
  the width-four closed case. All offered jobs were dispatched; no
  driver drops. Each profile was a single 16-offer pilot.

| Profile | Success / offered | Expected refusal / unexpected error | Connect / GraphQL success P99 (ms) | Fixture result |
|---|---:|---:|---:|---|
| Open 1/s | 16 / 16 | 0 / 0 | 83.066 / 46.492 | Passed |
| Open 2/s | 16 / 16 | 0 / 0 | 66.958 / 73.683 | Passed |
| Open 4/s | 16 / 16 | 0 / 0 | 74.310 / 52.958 | Passed |
| Open 8/s | 7 / 16 | 0 / 9 | 63.780 / 46.277 | Failed (503) |
| Closed width 4 | 2 / 16 | 9 / 5 | 74.528 / 64.897 | Failed (429 and 403) |

The open 8/s trace associated 8 of 9 errors with the Anchor advance
budget (2 after durable local admission and 6 during reconciliation),
and 1 with the Admission role budget. The closed run reported 9
single-owner busy refusals (429); the 5 responses at 403 were
correlated to the Gateway proof budget. All five reported exact signed
floor and audit catch-up, but the failing fixtures did not pass all
assertions. No rate limits were raised or bypassed.

The clean 4/s observation differs from the earlier H2.2 4/s failure;
window alignment and short shared-host samples do not establish that
4/s is reliably sustainable. P99 is a sample maximum at these sizes.
The detailed samples retain distinct offer, timing, outcome and refusal
events. The run does not attribute all processes or storage/network
costs, test sustained/mixed-tenant profiles, or establish a production
capacity ceiling, speedup ratio or release gate.

### H2.4 · Current-main strict diagnostic (Phase XXIII)

- **Baseline:** `719e68310c512fa2cc44bf920af8e313623a5ccb`. SHA-256 of lockfile:
  `aa366d620bc9ae611277bf377c7ea4ecbd9a9280b2114e4d1cee6369d4f5ab81`.
  Shared Linux x64 host, AMD EPYC 9V74, Node 24.22.3, OpenSSL 3.5.9,
  SQLite 3.54.1. No candidate or security-policy change.
- One traced strict fixture per profile, 2 warm-ups and 8 measured offers
  per protocol. Same command as H2.3; run order: open 2, 4, 8, closed 4,
  open 1. No production traffic. The host was not reserved and unrelated
  checks could contend for resources.

| Profile | Success / offered | Expected refusal / unexpected error | Connect / GraphQL success P99 (ms) | Fixture result |
|---|---:|---:|---:|---|
| Open 1/s | 16 / 16 | 0 / 0 | 50.635 / 46.272 | Passed |
| Open 2/s | 16 / 16 | 0 / 0 | 54.993 / 103.086 | Passed |
| Open 4/s | 14 / 16 | 0 / 2 | 47.67 / 48.774 | Failed |
| Open 8/s | 7 / 16 | 0 / 9 | 74.854 / 63.787 | Failed |
| Closed width 4 | 1 / 16 | 10 / 5 | 56.741 / n/a | Failed |

All 80 offers reached the driver dispatch with zero drops; this does not
mean all were admitted or produced an upstream side effect. Exact anchor
floor and audit catch-up were verified in all five profiles. Open 4/s and
8/s returned 503s, including traced Anchor advance rate limiting. Closed
width four returned documented busy refusals (429) and unexpected proof
budget responses (403). No budget was raised or bypassed.

The H2.4 queue candidate remains outside the Gateway production route,
so this is not a before/after comparison. With at most eight successes
per protocol, P99 is a sample maximum, not a population tail estimate.
No sustained capacity, performance gain, or dedicated-hardware gate
is claimed.

## Phase XXV: H2.5 strict route comparison

[Raw paired runs and method](h25-original-route.md): two matched pairs at 2 offers/s succeeded on both routes. The original path failed one exploratory 4 offers/s fixture; no throughput improvement or capacity qualification is established.

## Phase XXVI: Original-route confirmation diagnostics

[Correlated timings and raw traces](h26-original-diagnostics.md): at 4 offers/s,
two traced A1 runs each observed one durably consumed original without
activation after Anchor write-budget refusal. No budgets or dispatch policy
changed. The four-mode H2.6 comparison is still pending.


## 18.2.0 live original group

The strict local comparison includes offered load, successful operations, refusals, observed upstream effects and exact final-floor verification at 2 and 8 offers/s and at closed width four. The traced probe separately measures Gateway waits, local commits and independent confirmations. [Paired runs and raw data](live-original-group.md)

## Gateway original group pacing

Two 80-offer paced trials completed 50 and 53 operations, with 30 and 27 explicit busy refusals. The alternating fixed-window controls completed four operations each. The 8 offers/s target and closed-width-four qualification remain open. [Raw traces and protocol](paced-original-groups.md)

## Phase XXVII reserved original groups

The paired shared-host strict workload used Node 24, one Gateway, one tenant and alternating real Connect and GraphQL upstream calls. Each run offered 32 operations. Baseline `0c995aee` and candidate `7d0c8bc2` used the same batch limit, credential verification and independent write budgets. A is the baseline. B enables both independent reservations and bounded Gateway waiting. [Raw runs](data/phase27-originals/)

| Profile and order | A completed / offered | B completed / offered | A / B busy refusals | A / B unexpected | A / B driver drops |
|---|---:|---:|---:|---:|---:|
| Open 2/s, AB | 32/32 | 32/32 | 0 / 0 | 0 / 0 | 0 / 0 |
| Open 8/s, AB | 25/32 | 31/32 | 7 / 0 | 0 / 0 | 0 / 1 |
| Open 8/s, BA | 26/32 | 32/32 | 6 / 0 | 0 / 0 | 0 / 0 |
| Closed width 4, AB | 1/32 | 5/32 | 10 / 7 | 21 / 20 | 0 / 0 |

All eight reports observed the exact Anchor floor. Their counted upstream effects matched successes. At 8/s the candidate completed seven successful operations per second inside both four-second offer windows. The remaining successes finished during drain. All 20 closed-loop candidate 403 responses correlated with the existing proof budget. Both closed-loop benchmark assertions failed and the reports retain those failures. These small samples cannot qualify sustained throughput, multi-tenant fairness or P99.9.

Reproduce each side from its recorded revision with Node 24 and the lockfile. Set `SIGILRAIL_ANCHORED_BENCH_RESERVE=1` for the candidate. Use `node bench/h2-strict-concurrent.mjs --mode open --rate 8 --concurrency 4 --samples 16 --admission group --trace --out ./run.json`. For closed-loop use `--mode closed` and omit the rate. Each invocation requires a new output file.

The follow-up at `a9dc093` counts all four original slots together. While one singleton owns the floor, three requests can wait. A full two-original batch still admits at most two waiters. The first closed-width-four run and a separate repeat both completed 32/32 with 16 Connect and 16 GraphQL effects, zero refusals, zero drops and an exact independently confirmed floor. Open 2/s completed 32/32. Open 8/s completed 30/32, with two offers dropped by the driver and no server refusals. The raw files are `singleton-closed` and `final-*` in the same data directory. These runs used the original challenge budget and existing final authorization. They exercise one tenant and one Gateway.

### OMNIGATE SDK HTTP and Universal Key preview

Source baseline: [611e446](https://github.com/HarrisonCN/sigilrail/tree/611e446488ade796d7bbfb1788f66180efffd070).
The SDK projection and key issuer use the original Model Hub outbound budget.
No new end-to-end throughput or savings claim. An isolated dual-adapter
browser/SDK run verifies actual dispatch counts, not load or tail latency.
The unmodified Node 24.24.0 linux-x64 cold-start gate passed (five subprocesses
per profile, key issuer disabled by default). Opt-in call costs include two
bounded authenticated SQLite snapshot reads and the existing Gateway
rate/admission handling. An enabled/disabled paired runtime comparison with
matched policy and history is still necessary before production adoption.

## Feature module cost diagnostic, current schema

The [old report](https://github.com/HarrisonCN/sigilrail/actions/runs/49121820461/job/151104632576)
on `6e5685ad0ee9200c77fb9d7661c062475f469000` passed without a baseline:
the loader rejected schema v11. This is a measurement repair, not a speedup.
[Per-round samples](data/module-costs-schema-current.json) use that same build
and lockfile (SHA-256 `a3b41e5585924180ca18f5a1d3dea68b131f09bfb9f47ba030caa5a8db314f9f`),
with candidate `scripts/module-costs.mjs` SHA-256
`07ebbf0fc5134c357784bda35d040f2c30e8e3434e34cb2d7515690ca474203f`.
The historical 13.8 report is unchanged.

Reproduce with Node 24, `npm ci --ignore-scripts`, `npm run build`,
`node --test scripts/module-costs.test.mjs`, then
`node scripts/module-costs.mjs --calls 300 --rounds 3 --json module-costs.json`.
For a single section add `--module genai-otel`. Each pair uses fresh processes
in fixed order (empty baseline, then one configured section). Each leg warms
60 calls and times 300 sequential API-key REST echo calls to a local Streamable
HTTP fixture. The first unmeasured call verifies hook entry; the original hook
is restored before timing. A default hook may do little work. No model inference.

The shared Linux x64 host exposed nine logical CPUs (AMD EPYC 9V74, Node
24.24.0). Of 46 modules, 19 hooks produced three pairs each; 17 modules have
no declared hook, nine need settings, and `offline` would probe an external
address. All 34,200 timed calls returned HTTP 200; each leg recorded 300
upstream calls. Across the 57 baseline legs, median p50 was 1.409 ms
(sample SD 0.080) and median p99 4.663 ms (SD 1.502; range 3.419–10.309).
Medians of module legs minus their matched baseline medians, e.g.
`genai-otel` +0.134 ms p50 / +1.597 ms p99, include client and upstream
work. Heap growth is GC-sensitive. Physical CPU ownership, concurrent host
load and scheduling are uncontrolled. This is neither a throughput test nor
fixed-hardware qualification; negative differences do not establish savings.
