# Observing an independently pinned catalog

An operator can expose one externally selected, signed Admission generation on the existing local TLS witness. This optional endpoint lets a reader verify that a live witness has just observed the same publication the reader selected. It grants no authority to claim, activate, rotate, revoke or dispatch.

Add the optional `catalogObservation` object to the protected witness configuration. Supply the catalog `authority` (identity, key ID, key version and public key), `admissionKey` (hybrid public key), `retained` (exact generation sequence and approval digest), and `approvalFile` (absolute path to the owner-only signed approval JSON). Use the existing generation approval workflow to authenticate the source evidence before selecting this pin. Configure independent Admission, catalog and witness signing keys. The new route is disabled when the object is absent.

On the reader, provision a protected file containing the existing `roots` and read `endpoint` fields plus `selection` with the independently supplied `authority`, `admissionKey` and `retained`. Run the following in a shell.

```sh
sigilrail pq witness observe-catalog ./catalog-reader.json --json
```

The reader generates a fresh 32-byte nonce. The authenticated POST to `/v2/catalog/observe` uses pinned TLS 1.3, the existing absolute transport deadline and the shared observation budget of four per service window. The witness reads the bounded protected approval file for each request and verifies the native Ed25519 and ML-DSA-65 approval against the configured exact pin. Its separate hybrid signature binds the nonce, witness roots, reader selection, observation time and ten-second expiry. The reader verifies both documents, the nonce and the time bound. A response signed in the reader's future fails closed. Removing or replacing the selected approval file causes a refusal until the exact signed publication is available again.

## Trust boundary

The observation is about a specified generation. A fresh observation of that generation cannot prove that a newer generation or a revocation was never issued elsewhere. Each side provisions its pin independently. A reader retaining the newer pin rejects an older or same-sequence conflicting approval. A coordinated rollback of both configurations still requires external custody to detect. There is no online successor election, independently durable latest-generation register, signed revocation stream, or dispatch-time fencing in this change. A reader must never learn its required pin from this endpoint.

The integration test runs the real CLI against the TLS witness and independently signs two conflicting catalog approvals. It checks wrong credentials, wrong challenge, expiry, an altered witness signature, exact-pin disagreement and replacement of the approval file between requests.

For a single custodian that persists and serializes signed successors, see the [catalog register](catalog-register.md).
