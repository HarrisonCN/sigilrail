# Historical recovery anchor batches

The isolated fixture uses a real Anchor subprocess, separate credentials, pinned TLS 1.3, SQLite, native hybrid signatures and the original signed Admission V2 receipts. It restores the same provisioned Anchor baseline between trials, sends eight consecutive historical receipts, and verifies the exact signed floor after a process restart. The two comparison pairs alternate order. Both use a 275 ms minimum spacing between API call starts, respecting the existing budget for at most four advance requests per second. The batch sends one request and the individual path sends eight.

```sh
node bench/h1-anchor-recovery-batch.mjs RAW_OUTPUT.json
```

| Pair | Individual / group paced wall time | Individual / group sum of request RTTs |
|---|---:|---:|
| 1 | 1,934.13 / 27.72 ms | 94.82 / 27.41 ms |
| 2 | 1,935.99 / 25.28 ms | 116.33 / 25.09 ms |

The paced wall-time difference includes the benchmark's scheduling interval. This is a shared-host component experiment on Node 24.22.3, with eight receipts per trial and no active execution. It does not qualify live writer throughput or group commit latency.

The regression suite also submits a batch with a valid first receipt followed by a duplicate and checks that the independent floor did not move. The existing transport tests cover wrong bearer use, skipped predecessor, exact retry, restart and stale-copy refusal. A network fault after a commit can obscure acknowledgement. The anchor may then report the batch as historical, which is not an Activation.

A live group-commit proposal still needs separate per-request original activation and cancellation semantics. Every activated entry must be independently confirmed after the exact local durable commit. A failed, cancelled or uncertain original operation cannot be activated by recovery. Retain the current production live pipeline until that behavior and its performance are verified.
