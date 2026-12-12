# Token Intelligence: initial performance observation

Source base: `1ed11b4`; implementation and probe are included together in the draft PR. Node v24.24.0, AMD EPYC 9V74, Linux x64 shared cloud. Each run used a real Gateway with loopback HTTP and a stdio MCP peer, 60 warmup + 300 serial measured calls. No strict Admission or external model provider. Enabled runs each observed the predicted 360 tool calls. The comparison is observation **off** vs **memory** vs **SQLite**, not provider throughput or a production capacity test.

| Setting | Median of three P95 estimates | Median throughput | Individual throughput range |
| --- | ---: | ---: | ---: |
| Off | 6.96 ms | 355.4 ops/s | 199.7–455.1 ops/s |
| Memory | 4.27 ms | 684.2 ops/s | 588.5–946.3 ops/s |
| SQLite | 5.93 ms | 481.7 ops/s | 192.7–732.7 ops/s |

Other test processes competed for this shared host; individual results vary widely. The direction of these medians **does not demonstrate a speedup or less than 1% overhead**. Keep the feature opt-in. Repeat on an isolated host, with randomized pairs, warm and sustained load, multiple concurrency levels, queue-loss checks and analysis of noise before making any claim. [Raw timings and process snapshots](data/token-intelligence/initial-shared-cloud.json.gz) · [Probe](../../bench/token-intelligence.mjs).
