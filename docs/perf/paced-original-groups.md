# Adaptive original group pacing

The opt-in Gateway group collector extends its collection window when it observes closely spaced arrivals. While holding one floor owner, it accounts for acknowledged batches for one second before sending another. Remote rate limits, per-original authorization, signed activation and the final floor check stay in force. The local estimate cannot reserve capacity on an independent peer or account for another Gateway.

## Paired 8 offers/s comparison

Each fresh run warms with two operations per protocol, then alternates 40 Connect and 40 GraphQL offers over ten seconds with a client concurrency cap of four. The four fully traced runs use fixed, paced, paced, fixed order on the same shared host. Durations use successful operations. Exact floor compares the retained state to the independent Anchor.

| Raw run | Succeeded / offered | Busy | Unexpected | Driver drops | Effects (Connect / GraphQL) | Local commits / confirmations | Exact floor | Success/s inside window | P50 / P99 end-to-end (ms) |
|---|---:|---:|---:|---:|---:|---:|---|---:|---:|
| [paired/fixed-1](data/paced-original-groups/paired-fixed-1.json.gz) | 4/80 | 2 | 74 | 0 | 2 / 2 | 5 / 4 | yes | 0.40 | 176.9 / 258.5 |
| [paired/paced-1](data/paced-original-groups/paired-paced-1.json.gz) | 50/80 | 30 | 0 | 0 | 23 / 27 | 38 / 38 | yes | 5.00 | 194.3 / 390.5 |
| [paired/paced-2](data/paced-original-groups/paired-paced-2.json.gz) | 53/80 | 27 | 0 | 0 | 29 / 24 | 39 / 39 | yes | 5.10 | 197.1 / 393.9 |
| [paired/fixed-2](data/paced-original-groups/paired-fixed-2.json.gz) | 4/80 | 0 | 76 | 0 | 2 / 2 | 5 / 4 | yes | 0.40 | 108.8 / 127.7 |

The paced runs completed 50 and 53 of the 80 offered operations. All other paced offers received an explicit busy refusal. Neither run served the offered load in full. Resource use, per-protocol percentiles, refusal categories, draining and per-request timing are in the raw files. The small successful baseline samples do not establish comparative tail latency.

## Exploratory runs

These separate 32-offer probes used the same tracing and warmup. The run name specifies open-loop offers per second or closed concurrency four. Adaptive changes only the collection window. Paced adds the local acknowledgement budget. Closed mode has no fixed offer window.

| Raw run | Succeeded / offered | Busy | Unexpected | Driver drops | Effects (Connect / GraphQL) | Local commits / confirmations | Exact floor | Success/s inside window | P50 / P99 end-to-end (ms) |
|---|---:|---:|---:|---:|---:|---:|---|---:|---:|
| [adaptive/2-a](data/paced-original-groups/adaptive-2-a.json.gz) | 32/32 | 0 | 0 | 0 | 16 / 16 | 32 / 32 | yes | 2.00 | 50.9 / 81.4 |
| [adaptive/8-a](data/paced-original-groups/adaptive-8-a.json.gz) | 7/32 | 0 | 25 | 0 | 4 / 3 | 4 / 4 | yes | 1.75 | 84.1 / 207.3 |
| [adaptive/8-b](data/paced-original-groups/adaptive-8-b.json.gz) | 7/32 | 0 | 25 | 0 | 4 / 3 | 4 / 4 | yes | 1.75 | 75.7 / 191.8 |
| [adaptive/closed-a](data/paced-original-groups/adaptive-closed-a.json.gz) | 1/32 | 10 | 21 | 0 | 1 / 0 | 1 / 1 | yes | — | 115.0 / 115.0 |
| [paced/2-a](data/paced-original-groups/paced-2-a.json.gz) | 32/32 | 0 | 0 | 0 | 16 / 16 | 32 / 32 | yes | 2.00 | 48.5 / 76.9 |
| [paced/8-a](data/paced-original-groups/paced-8-a.json.gz) | 24/32 | 8 | 0 | 0 | 15 / 9 | 16 / 16 | yes | 6.00 | 190.1 / 285.3 |
| [paced/8-b](data/paced-original-groups/paced-8-b.json.gz) | 23/32 | 9 | 0 | 0 | 10 / 13 | 16 / 16 | yes | 5.25 | 193.1 / 444.6 |
| [paced/closed-a](data/paced-original-groups/paced-closed-a.json.gz) | 2/32 | 9 | 21 | 0 | 2 / 0 | 2 / 2 | yes | — | 100.2 / 166.3 |

Closed concurrency four still produced challenge and authorization refusals. The group path remains experimental. A bounded way to collect the next pair and independent pre-commit budget reservations need separate correctness and fault tests.

## Reproduction

Use Node 24.22.3 and the checked-in lockfile. The shared host reported an Intel Xeon Platinum 8370C, nine available logical CPUs and Linux 6.18.64. Each raw report records the local commit. The following remote revisions have identical Git trees to the corresponding runs.

| Runs | Remote source |
|---|---|
| Paired fixed | [d4a60a7](https://github.com/HarrisonCN/sigilrail/commit/d4a60a76a45da1393c117fc423bf3590c8ef908b) |
| Paired paced | [32b2a81](https://github.com/HarrisonCN/sigilrail/commit/32b2a81a067a5921f660f7af0fa7dafe9b60cb4d) |
| Exploratory adaptive | [19262d5](https://github.com/HarrisonCN/sigilrail/commit/19262d511452780947b81c3b0537a31028a0b9b9) |
| Exploratory paced | [1a017a6](https://github.com/HarrisonCN/sigilrail/commit/1a017a685f8911703a335953619c235f18343ec7) |

```sh
node bench/h2-strict-concurrent.mjs --mode open --rate 8 --concurrency 4 --samples 40 --admission group --trace --out ./run.json
```

Use a fresh output file on each invocation. For exploratory runs set 16 samples per protocol and select the rate, or use closed mode without a rate. The [fixed-window report](live-original-group.md) includes additional untraced controls.
