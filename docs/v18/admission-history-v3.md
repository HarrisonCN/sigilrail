# Phase XXVII · offline signed admission history V3

**Experimental.** Measure a 10,000-record authenticated history without changing V2 capacity, the live Admission writer, Anchor or any activation rule. This is a separate offline format. A record here cannot authorize or resume execution.

## Decision and trust boundary

Use a sequential signed continuation and full read-only replay before building a process-local exact lookup map. This measures the cost of retaining every original signature. It gives no succinct proof to a remote verifier. Memory and startup work grow with history length. There is no compaction, live append, automatic upgrade, independent publication service or key change in this experiment.

- In a private POSIX directory, supply a frozen V2 store, its trusted roots, scopes, migration commitment and exact terminal floor from outside the candidate. Keep the original and its archives. Use a fresh path for each build.
- In `src/security/admission-history-v3.ts`, staging replays the original store. A migration signature binds the stream, Admission root, V2 migration, terminal head, physical catalog commitment, prior entry commitment and segment size. The same pinned Admission identity signs the continuation. Only authorized offline inputs may reach this signer. It checks claim format, configured scope and uniqueness, and does not authenticate a live workload.
- Each receipt commits to the migration, sequence, predecessor and claim. Each manifest commits to an ordered array of envelope hashes, segment number, range, migration and predecessor manifest (initially the migration). Distinct V3 signing domains use the existing canonical document codec and native Ed25519 **and** ML-DSA-65. The first receipt follows the migration. Segments contain 256 records except for the final partial segment. Limits are 64 new segments, 8 KiB per row and 160 MiB per successor database.
- One exclusive rollback-journal transaction commits before staging returns a candidate pin. Retain the exact version, sequence, segment count and last manifest digest independently. Read-only replay requires that pin, the original inputs and every contiguous signed row. A local pin retained by this benchmark cannot detect simultaneous rollback or establish which of two valid forks was approved.
- On interruption or mismatch, quarantine the entire candidate including any journal. Do not repair it in place, reuse the path or derive a replacement pin from it. Check the original against its external floor before rebuilding under a fresh name. The old writer never switches to this format. Rollback of the experiment simply stops offline reads.

## Reproduction on Node 24 with native ML-DSA

```sh
node_modules/.bin/vitest run test/admission-history-v3.test.ts
node --import tsx bench/xxii-admission-state-index.mjs 1024 --custodian
node --import tsx bench/xxii-admission-state-index.mjs 2048 --custodian
node --import tsx bench/xxii-admission-state-index.mjs 10000 --offline-v3
```

The regression covers duplicate keys across formats, unauthorized scope, wrong key, wrong retained endpoint, removal, signature modification, unexpected schema and SIGKILL after the first segment before commit. It also checks the previous store byte for byte.

[Raw measurements](../perf/data/phase27-history/) include source commits. On one shared Linux host the 1,024 and 2,048 record V2 runs took 952 and 1,667 ms for the offline checkpoint workload. Those runs include a Patricia index and a separate signing identity. The different V3 workload used a 1,024-record prefix and 8,976 new records across 36 segments. Staging took 15.89 s, reopening and full verification 4.54 s, and 10,000 lookups plus an absence check with key hashing and assertions 23.8 ms. Peak process RSS was 275,576 KiB. Each run used a fresh fixture. These single observations cannot establish a speedup, online throughput or production capacity. Larger workloads, independent custody and a live transition require further protocol review.
