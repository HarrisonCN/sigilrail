# Independent Admission State Checkpoints (Phase XXIV)

**Offline, opt-in.** These commands are separate from the Gateway and Admission service. They do not grant activation, change readiness, or enable startup replay to be skipped.

On a separate custodian host, stop the writer or use a correctly quiesced read-only snapshot and its required detached archives. Preserve the supported private POSIX path and generation metadata (successor state is path-bound). Use independently retained signed Migration and terminal receipts, archive pins and Reader profile, not values learned from the snapshot being checked. Custody of the checkpoint hybrid signing key and of the retained latest checkpoint pin must be separate from the writer. Both public-key components must differ from the Admission signing key. Keep the separately retained trust-policy version and authority key epoch with the pin.

```sh
sigilrail pq execution-admission issue-v2-checkpoint reader.json scopes.json terminal.json \
  --authority authority.json --policy-version 1 --catalog-digest "$RETAINED_CATALOG_SHA256" --database /private/admission.sqlite \
  --migration-receipt v1-terminal.json --archive-pins archives.json \
  --new-index /private/new-index.sqlite --signing-key authority-private.json --bootstrap
```

Use `--catalog-digest genesis` and omit `--archive-pins` for the original V2 generation. For an update, replace `--bootstrap` with `--previous` pointing to the previous checkpoint document and the independently retained pin, as `{ "document": ..., "pin": ... }`. The authority rebuilds the existing SQLite Patricia projection from the complete signed history in one source transaction; it never signs a supplied root. It confirms the predecessor receipt at its exact sequence and checks continuity of the generation and archive commitments. This slice does not perform an authority key or policy transition. Bootstrap is an explicit custodian action, not an automatic recovery fallback.

Store the returned signed document and publish the exact pin under independent monotonic custody only after verification. The issue command outputs JSON; it does not install or advance any external pin. Retrying after interruption requires a fresh index path: a committed but unpinned index is inert. Never recover by replacing a retained pin with one read from a candidate index or document.

```sh
sigilrail pq execution-admission verify-v2-checkpoint reader.json scopes.json terminal.json \
  --authority authority.json --policy-version 1 --checkpoint checkpoint.json \
  --checkpoint-pin retained-pin.json --catalog-digest genesis --max-age-ms 60000
```

For a physical successor, supply the independently selected canonical generation catalog digest instead of `genesis`. Verification requires an exact external pin, the selected receipt and migration, the authority and policy, a native dual signature, and a bounded age measured using a trusted clock. Freshness here is an offline age bound, not a live lease or revocation check. The verified index pin may be used for offline Patricia proofs only; non-membership is relative to that exact historical root and must not authorize new execution.

The cost of issuance remains a complete replay plus Patricia construction; verification authenticates the document, not availability of every index node. Missing or invalid nodes on a proof path fail closed. No startup or throughput improvement, expanded history capacity, or distributed consistency is claimed.
