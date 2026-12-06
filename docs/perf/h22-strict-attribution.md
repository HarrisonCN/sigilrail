# H2.2 strict execution attribution

The opt-in `--trace` runner uses the existing Connect and non-idempotent GraphQL paths, the real Admission V2 and independently pinned Recovery Anchor, and the continuous Execution Witness. It passes a random 128-bit diagnostic ID through the Gateway challenge and call, then over the authenticated loopback Admission and Anchor channels. The ID carries no authorization. While no in-process collector is subscribed, Gateway ignores the diagnostic header and the trust clients do not forward it. The fixture buffers at most 8,192 events in each traced process and reports dropped events. It emits fixed phase and result names, numeric codes and timing. It excludes payloads, trusted identities, credentials, SQL text, operation IDs and key material.

```sh
node bench/h2-strict-concurrent.mjs --mode open --rate 2 --concurrency 4 --samples 8 --out open2.json
node bench/h2-strict-concurrent.mjs --mode open --rate 8 --concurrency 4 --samples 8 --trace --out trace-open8.json
node bench/h2-strict-concurrent.mjs --mode closed --concurrency 4 --samples 8 --trace --out trace-closed4.json
```

The runner writes raw observations before asserting qualification. Nonzero exit is meaningful and retains the failed sample. The existing no-retry, effect-count, exact independent floor and audit invariants remain. Raw JSON has local preparation and scheduling times as well as dispatch results. Compare matching `diagnosticId` fields across the per-process buffers. Phase durations overlap. Additive totals would double-count the client RTT and work inside the server.

## What the real trace observed

Measured source `a410f7d15bf96069e338f0ff44a10558a8c7e921`; shared Linux x64, Node 24.22.3, OpenSSL 3.5.9, SQLite 3.54.1. All three profiles had 16 offers and 16 dispatches. No trace drops occurred.

| Profile | Success | Refusals | Origin observed |
|---|---:|---|---|
| Open 4/s | 15 | 1 × 503 | Anchor advance rate limit after the Admission durable commit. |
| Open 8/s | 7 | 9 × 503 | All nine hit Anchor's advance budget in this run. Two after the new commit and seven in pre-claim reconciliation. An earlier instrumented run hit eight Anchor limits and one Admission claim-rate limit. |
| Closed width 4 | 2 | 9 × 429, 5 × 403 | Local single-owner Admission contention and the shared workload proof budget. The proof budget affected both challenge issuance and call proof verification. |

All three reported the exact independent floor and audit catch-up, and all three failed the runner's existing unexpected-error assertion. They are diagnostic profiles. In particular, a Gateway 503 with an unknown outcome is not evidence that the remote operation dispatched. If a durable Admission record was already created, later catch-up can anchor it for recovery but can never manufacture the original live Activation. Preserve that distinction for clients and operators.

### Phase measurements

Successful requests from the final traced open 4/s profile. Reported latencies are medians per span, so one request may contribute more than one sample.

| Phase | Observed median |
|---|---:|
| Client TLS connect to pinned Admission | 2.478 ms |
| Gateway proof authentication / proof signature check | 0.684 / 0.504 ms |
| Capability resolution / authorization check | 0.004 / 0.107 ms |
| Gateway scheduler wait before preparing dispatch | 0.095 ms |
| Gateway local execution intent | 2.823 ms |
| Admission historical deduplication | 0.164 ms |
| Admission Receipt signing | 2.111 ms |
| Admission SQLite BEGIN / write / commit | 0.021 / 0.148 / 1.249 ms |
| Anchor head / advance full request RTT | 5.283 / 7.010 ms |
| Anchor native receipt verification / commit / floor attestation | 0.651 / 1.333 / 1.476 ms |
| Admission Activation attestation | 3.083 ms |
| Gateway verified Admission floor installation | 2.307 ms |
| Upstream dispatch to response headers | 2.079 ms |
| Gateway local terminal evidence | 1.844 ms |

Gateway / Admission / Anchor / Execution Witness process CPU over the window was 480 / 330 / 150 / 170 ms. Sampled peak RSS was 157,581,312 / 140,103,680 / 125,366,272 / 138,895,360 bytes. Gateway / Admission / Anchor loop delay P99 was 18.006 / 15.319 / 14.860 ms with 10 ms sampler resolution. Per-stage CPU is sampled around synchronous functions using inclusive process CPU. TLS/connect and database-call wall time include multiple costs. This profile cannot isolate kernel scheduling, allocator costs, lock waits, storage I/O or fsync latency. Asynchronous Witness publishing is a separate checkpoint-range process. We verify its coverage and measure its process resources; a per-request Witness span would misattribute work shared across requests. P99.9 is unsupported by this sample size.

## Decisions for the next implementation

- Keep per-claim owner exclusivity, rate limits and authorization rechecks. The measured refusals occurred at explicit limits. Enlarging a worker pool alone cannot address the Anchor write budget.
- Keep recovery batching separate from Activation. A useful live group-commit proposal needs an exact independently confirmed receipt for each new original request and must permanently refuse to activate an ambiguous, cancelled or recovered claim. The Admission durable commit precedes the Anchor durable commit. This cycle does not qualify a production batch pipeline.
- Keep the existing Node/OpenSSL execution provider. At open 4/s, capability lookup and scheduler wait are small next to the independently durable path. This evidence does not justify a separate Rust/C/WASM backend, an ABI, or an extra native dependency. The independent re-use probe below remains experimental.
- Retain the current exact authenticated replay and frozen-generation model while evaluating an authenticated immutable segment index. The index must prove absence against a complete independently pinned segment set. Requiring a proof only for hits would permit omitted consumed operations to become new claims. A sparse tree or Merkle mountain range alone would not satisfy that requirement without a verified owner-key map. Bound hot state and compare proof size and replay on real signed data before changing formats.

The existing shared execution contract is in `src/runtime/execution.ts`. Workload proof and policy supply its principal and capabilities, the scheduler enforces the resource budget, Admission provides a one-time independently confirmed opportunity, and the final dispatch boundary binds the exact target and current generation. Connect and GraphQL retain their transport codecs. A separate executor must implement the same sequence and preserve cancellation and no-replay semantics. Cross-host writer fencing and partition recovery depend on an external ownership protocol and remain pending.

## Same-host paired comparison

Baseline `ffe46df713fad39a8f321561b8da8a13d1882647`, candidate `a410f7d15bf96069e338f0ff44a10558a8c7e921`, trace collection disabled on both. Each run offered 16 calls at 2/s with width at most 4, using the same dependency lock, hardware, runtime and security controls. Run order was baseline/candidate, then candidate/baseline. All four runs completed 16/16 and passed the independent floor, audit and dispatch effect checks.

| Pair | Baseline / candidate success P50 | Baseline / candidate Gateway CPU | Baseline / candidate sampled peak RSS |
|---|---:|---:|---:|
| 1 | 53.444 / 54.420 ms | 810 / 730 ms | 160,620,544 / 176,136,192 bytes |
| 2 | 55.147 / 51.501 ms | 620 / 670 ms | 181,858,304 / 174,141,440 bytes |

The separate traced 2/s run also completed 16/16 and met all trace and workload assertions. Its successful-operation P50 was 51.069 ms. The two pairs differ in direction and were run on shared infrastructure. They support no speedup or overhead estimate with a meaningful confidence interval.

## Signed history and native component probes

`npm run build` then `node bench/h1-admission-v2.mjs 1024 2048` exercised exact historical lookup, full hybrid replay and durable signed commits. The 2,048 case also exercised the fourth seal. Neither case changed existing limits.

| Signed receipts | SQLite bytes | Peak process RSS | Reopen and verify P50 | Exact lookup P50 | Claim P50 |
|---:|---:|---:|---:|---:|---:|
| 1,024 | 5,619,712 | 252,472 KiB | 503.058 ms | 0.026 ms | 2.924 ms |
| 2,048 | 11,227,136 | 350,952 KiB | 873.792 ms | 0.025 ms | 2.896 ms |

The measurements indicate startup replay and resident state growth deserve attention before read latency. The next 10,000, 100,000 and 1,000,000 cases require an authenticated successor format that preserves exact admission deduplication through compaction. These sizes remain unqualified.

The existing isolated native key re-use probe, `node bench/h1-native-key-reuse.mjs`, ran five paired rounds of 320 operations and six differential cases with the Node/OpenSSL hybrid provider. For the fixed public key and valid dual signature, per-operation median across rounds was 0.373 → 0.304 ms. The probe holds parsed public keys only. A single-key component measurement provides no evidence of improved live throughput or correct invalidation during key rotation. Retain the current provider in production. The existing recovery-anchor parsed-key experiment and prior SQLite statement-reuse decision are recorded in the ledger. [Performance ledger](ledger.md)
