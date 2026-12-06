# Phase XXI independent Admission generation approval

An offline catalog custodian can approve one exact path-bound Admission V2 generation with a separate native Ed25519 + ML-DSA-65 key. Approval binds the migration and Admission root, generation number, path digest, cutover receipt, exact archive content and manifest commitments, previous rotation, and the previous signed approval digest. It also binds the catalog authority identity and key version. Either shared signer component between Admission and catalog custody is rejected.

| Result | Verified fact |
|---|---|
| `Observed` | Read-only SQLite replay matched the retained admission receipt, signed archive prefix and path-bound cutover. |
| `MatchedExternalPin` | The existing offline API compared the catalog digest to an independent expected digest. |
| `SignatureVerified` and `matchedExternalPin: true` | The independently provisioned authority key verified both signatures, and the entire signed document matched the separately retained sequence and digest. |
| Freshness and execution authorization | Require external custody of the latest approved pin and a separate writer policy. This offline flow does not establish real-time currency. |

## Staging procedure

Run inspection and approval against a stopped, protected POSIX Admission V2 successor. Use the existing V2 reader profile, scope list, migration receipt, retained terminal receipt and complete archive pin list. Inspect and independently reconcile the catalog against the intended cutover before provisioning an expected digest. Hold the catalog key under separate custody. Provision `authority.json` with `authorityId`, `keyId`, `keyVersion`, and the hybrid `publicKey` from the custodian. All authority inputs are protected files.

```sh
sigilrail pq execution-admission inspect-v2-catalog SUCCESSOR READER SCOPES MIGRATION TERMINAL ARCHIVES --json
sigilrail pq execution-admission approve-v2-catalog SUCCESSOR READER SCOPES MIGRATION TERMINAL ARCHIVES --catalog-sha256 "$EXPECTED_DIGEST" --authority AUTHORITY --catalog-key PRIVATE_KEY --json
sigilrail pq execution-admission verify-v2-catalog SUCCESSOR READER SCOPES MIGRATION TERMINAL ARCHIVES --authority AUTHORITY --approval DOCUMENT --approval-pin RETAINED_PIN --json
```

The first approved physical successor has generation 1. For subsequent generations supply `--predecessor` pointing to a custodian-protected JSON object containing the previous `document`, its pinned `authority`, and independently retained `pin`. The output contains `document` and `pin` as separate values. Keep them in separate custody from the database, and advance the retained pin only after independent verification. Never recover the pin from the same backup as the database and approvals. If an approval is lost, recover the original bytes from custody. A different signed document at the retained sequence fails exact pin comparison.

A key transition uses the same authority identity and a strictly newer pinned key version for any replacement. Provision the new public key out of band and retain the prior key only for verifying retained predecessors. Revoke a compromised current key by removing its approval policy from the verifier and independently provisioning a replacement under incident response. There is no online key lifecycle or automated root replacement. A custodian who approves divergent successors can create split views if operators provision different floors. Cross-host agreement requires an independently administered append-only publication system and remains pending.

The commands perform no database migration or archive deletion. Existing offline catalog and storage formats are compatible. Runtime enforcement requires a separate opt-in policy. Run `npm exec -- vitest run test/execution-admission-repeatable-cutover-xix.test.ts` to verify actual migrated SQLite history, two physical cutovers, key replacement, exact approval pinning and rejection of missing signatures or truncated catalog prefixes.
