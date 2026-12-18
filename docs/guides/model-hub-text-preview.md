# Model Hub text preview

This default-off preview allows an explicitly named local Sigilrail operator to run single-turn
text on an exact operator-configured model. The same gateway endpoint and safety limits apply
to the eight adapters below. The model list is **operator-configured**, not discovery
or proof that a provider key can invoke those models.

| Provider ID | Native API | Verification |
| --- | --- | --- |
| `openai` | [OpenAI Responses](https://developers.openai.com/api/reference/resources/responses/methods/create) | Local HTTP contract, not live-tested |
| `anthropic` | [Anthropic Messages](https://platform.claude.com/docs/en/api/messages/create) | Local HTTP contract, not live-tested |
| `gemini` | [Gemini GenerateContent](https://ai.google.dev/api/generate-content) | Local HTTP contract, not live-tested |
| `xai` | [Grok global Responses](https://docs.grok.com/developers/rest-api-reference/inference/responses) | Local HTTP contract, not live-tested |
| `deepseek` | [DeepSeek Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/) | Local HTTP contract, not live-tested |
| `moonshot` | [Kimi international Chat Completions](https://platform.kimi.ai/docs/api/chat) | Local HTTP contract, not live-tested |
| `qwen` | [Alibaba Model Studio Singapore compatible Chat Completions](https://www.alibabacloud.com/help/en/model-studio/singapore-regional-access-information) | Local HTTP contract, not live-tested |
| `zai` | [Z.ai standard GLM Chat Completions](https://docs.z.ai/api-reference/llm/chat-completion) | Local HTTP contract, not live-tested |

Protocol reference review: 2026-12-12. Supported scope is single-turn, non-streaming text;
model availability and account entitlement are not verified. Each adapter sends only its own
credential to its compiled official HTTPS endpoint. Gemini expects a bare model ID, without
a `models/` prefix or any method or region suffix.

Grok uses the global Responses API and its visible-output cap is not a reasoning-token or
spend cap. DeepSeek, Kimi, Alibaba Model Studio and Z.ai use their documented JSON Chat
Completions dialects. Kimi requires the international API key/platform; Qwen selects the
pinned Singapore shared endpoint, not a workspace, Beijing, or a Coding Plan endpoint;
Z.ai selects the standard international platform, not the Coding Plan or a domestic
endpoint. Other regions or alternative endpoints are not selectable. Choose exact
text models compatible with the selected endpoint **and non-streaming requests**; voice,
image-only, region-only, thinking-mode stream-only and other special requirements are not
covered. Unknown provider counters remain null; cache and reasoning subtotals are not
added again, and reasoning content is never surfaced as a separate field.

The native non-streaming route accepts no upstream URL, organization/project headers, tools, images, streaming,
previous response ID or arbitrary provider options. It neither retries nor falls back.

## Configure

Use schema v13 and bind directly to `127.0.0.1`. Set both referenced secrets in the service
environment using your normal deployment secret mechanism. Do not place their values in YAML,
the UI, or a request body. Use a provider project and key scoped to this preview; provider-side
budget and permission restrictions remain the operator's responsibility.

```yaml
version: 13
host: 127.0.0.1
port: 3000
servers: []
auth:
  strategy: api-key
  apiKeys:
    - name: model-preview
      key: '${SIGILRAIL_GATEWAY_OPERATOR_KEY}'
modelHub:
  openai:
    apiKeyEnv: SIGILRAIL_PROVIDER_OPENAI_API_KEY
    clientIds: [key:model-preview]
    models: [gpt-4.1-mini] # Example only; verify this account's model entitlement before enabling.
    maxOutputTokens: 1024
    timeoutMs: 30000
```

All provider blocks use the same fields as `openai`; any one provider
can be configured alone. Use a distinct environment variable for each provider, enter the
exact model IDs from that account, and assign named Gateway clients per provider. The
Dashboard labels options by provider and model; an identical ID at two providers remains
two distinct options. The API filters its catalog by the signed-in Gateway identity.

Navigate to `http://127.0.0.1:3000` directly, not via a reverse proxy or a custom host alias.
The server requires the literal loopback host and local peer. An Origin, if present, must equal
the gateway's origin; browser cross-origin fetches cannot opt into the route through CORS.
The named **Gateway** key is the client's credential. Only the server reads the separate
`SIGILRAIL_PROVIDER_…` secret with the existing environment secret provider and injects it
into the single official HTTPS request. There is no API for creating, reading, storing or
changing provider keys. Key references and allowlists require a gateway restart to change;
the current Gateway auth, including key revocation, is checked immediately before dispatch.
Restart after changing the service's environment. Keep the provider variable private to the
gateway. Start, reload and catalog install reject configured MCP passthrough or direct MCP
references to this provider variable. This does not isolate a malicious process or trusted
operator with access to the gateway process environment; isolate untrusted stdio children.

This is not a parallel path for tenant-, workload-, plugin-, or policy-governed traffic.
The route refuses deployments with runtime trust (including strict workload and independent
Admission/Anchor), tenant workspaces or isolation settings, tool policy/policy engine,
approval flows, agent identity, DLP, sanitize/privacy, compliance, quotas, billed/cost/realtime
budgets, plugins, multi-node control plane, Redis coordination, or a trusted reverse proxy.
Scopes that restrict a named key are also denied and duplicate key names are refused.
Existing auth/lockout, rate limits, load admission and network controls remain in effect.
An attempt additionally has a process-local limit: at most two in flight and six dispatch
attempts in a rolling minute. The local limit is not a distributed spending budget.

## API

Requests authenticate with the Sigilrail Gateway Bearer key. Responses are not cacheable.

- `GET /api/v1/ai/models` lists the configured IDs with provider, text modality and `operator-configured` status.
  With `X-Sigilrail-Onboarding: 1` the caller also gets `catalog: "provider"` or
  `catalog: "manual"` on those same rows, without a provider request, credential
  source or credential status. For a current authorized issuer, a top-level
  `canPrepareKey: true` enables the [SI Key draft action](universal-model-keys.md#api-and-dashboard).
  This is a hint, not a grant. Both projections check current Gateway identity
  and model access again after the single rate-limit decision. The default
  response shape and SDK catalog are unchanged.
- `POST /api/v1/ai/inference` accepts exactly `{"provider":"openai","model":"<allowed-id>","input":"<plain text>"}`.
  Substitute an exact provider ID from the table in the same request shape.
  Input is bounded to 8192 UTF-8 bytes and the JSON body to the lower of the gateway limit
  and 16 KiB, without compressed request bodies. The adapter caps decoded JSON response
  bytes at 256 KiB. The OpenAI and xAI adapters send `store:false`; this alone does not
  override provider retention terms.
- Successful JSON includes status (`completed` or `incomplete`), server-generated attempt ID,
  requested model, provider-reported actual model if known, normalized assistant-visible text
  and token counts. Hidden reasoning content and raw provider payloads/errors are not returned.
  Count-only normalization reuses Token Intelligence semantics; absent counts are null.
- Model route failures before external submission, other than shared auth/overload responses, use `status: "not-dispatched"`.
  An explicit provider refusal/failed response uses `status: "failed"`.
  A lost, invalid, timed-out, redirected or otherwise ambiguous provider response uses
  `status: "unknown"` with an attempt ID; the provider may already have executed or billed it.
  Do not treat that status as safe to repeat automatically. The response is aborted after
  deadline or client disconnect; this does not prove remote cancellation.

The operational timeline records the attempt ID and outcome only, with no supplied prompts,
model responses, provider error bodies or key values. This is not durable or independently
signed execution evidence. Responses contain provider-reported usage when available.
Optional [Token Intelligence](token-intelligence.md) observations are not provider
billing or reconciliation. Streaming, multi-tenant credential storage, Image Studio
and live paid-account tests are not included. Tests use an isolated HTTP fixture
and dedicated test keys, not provider production access.

## Optional temporary credential manager

By default the Dashboard cannot manage provider keys and the existing environment-reference
installation is unchanged. For a local workspace with no durable credential store, an
operator can provision a **memory-only** slot for a provider. Set
`modelHub.credentialManagement.mode: memory`, assign separate named, unrestricted
Gateway credentials to `managerClientIds`, and set the provider slot's
`credentialSource: managed-memory` **in place of** `apiKeyEnv`:

```yaml
version: 13
host: 127.0.0.1
port: 3000
servers: []
auth:
  strategy: api-key
  apiKeys:
    - name: model-preview
      key: '${SIGILRAIL_GATEWAY_OPERATOR_KEY}'
    - name: model-key-manager
      key: '${SIGILRAIL_GATEWAY_KEY_MANAGER}'
modelHub:
  credentialManagement:
    mode: memory
    managerClientIds: [key:model-key-manager]
  openai:
    credentialSource: managed-memory
    clientIds: [key:model-preview]
    models: [gpt-4.1-mini] # Example; use an exact ID authorized for this account.
```

Use the [Dashboard sign-in guide](dashboard-runtime.md) if the local key dialog does not open.
Open the direct local Dashboard with the named **manager** Gateway key and select AI
Model Hub. The temporary credential panel can set, replace, or remove a provider key.
Switch back to the separate **caller** Gateway key to use the playground. A key manager
does not gain inference permission through this configuration and callers cannot
read or write the credential slots. Model Hub configuration changes require restart.

The manager sends sensitive data only in the local, authenticated JSON write. It must
not be exposed through a proxy or deployed for tenants. Existing unsupported gateway
modes are still denied. There is one fixed slot per configured provider and no dynamic
connection IDs. No database or browser storage receives a provider key. Process shutdown
clears slots; process memory, dumps, privileged host access and browser extensions are
outside this boundary. Do not rely on language-level secret zeroization. The panel
reports only whether a slot is configured, not whether the vendor recognizes the key.
Removing or rotating it affects new dispatch only; revoke the previous key at the vendor
if needed. It cannot recall an already submitted request.

Management endpoints (only available in the opted-in loopback mode):

- `GET /api/v1/ai/credentials`: returns configured slot statuses and opaque revisions.
  The Dashboard requests `X-Sigilrail-Onboarding: 1` for a per-slot `onboarding`
  hint. `catalog` is `provider` or `manual`; `siKey` is `issuer-sign-in`,
  `no-matching-issuer`, `not-enabled`, or `windows-unsupported`. This is a
  manager-only snapshot, not an issuer list, an entitlement, a store health
  check or an authorization. Refresh to recheck after an identity change.
  It does not contact a provider. The response is unchanged without the header.
- `PUT /api/v1/ai/credentials/:provider`: JSON `{secret, expectedRevision}`. Sets or
  rotates a slot. The response is only `{provider, configured, revision}`.
- `DELETE /api/v1/ai/credentials/:provider`: JSON `{expectedRevision}`. Removes a
  slot and returns the same status shape. A stale revision yields `409`; re-read rather
  than replaying a write. Revisions also change across process restart.

Durable encrypted storage, external secret backends for this manager, verification and
discovery are not included. No live vendor calls are needed to set or remove a slot.

## Optional encrypted local credential store

Use this opt-in mode only on a dedicated, direct-loopback, API-key-authenticated
Gateway on local POSIX storage. See the [platform compatibility boundary](model-hub-storage-platform.md)
for native Windows alternatives and qualification requirements. The existing named
manager/caller separation and the preview's restrictions still apply. The mode refuses enabled stdio peers or
the generic Secret Manager on that Gateway. It does not isolate hostile software
running as the same OS user, or a compromised Gateway, backup operator or host.

Create a private directory owned by the Gateway's OS user (0700); use a new
database filename within it. Inject one **dedicated, randomly generated, 32-byte
key as unpadded base64url** via your service manager's secret injection. Never put
the key value in this configuration, a repository, CLI arguments, shared
environment files or a backup alongside the database. Keep a separately protected
copy under your recovery policy. Use a unique configuration `storeId` and key
for this deployment. The following uses existing Gateway auth entries named
`model-caller` and `credential-manager`:

```yaml
modelHub:
  openai:
    credentialSource: managed-encrypted
    models: [your-exact-supported-model-id]
    clientIds: [key:model-caller]
  credentialManagement:
    mode: encrypted-local
    managerClientIds: [key:credential-manager]
    file: /srv/sigilrail-private/provider-keys.db
    storeId: c48be4f3-56b5-48f1-b33d-9742336ed58c # generate a new UUID for this deployment
    masterKeyEnv: SIGILRAIL_MODEL_VAULT_MAIN
    keyId: preview-vault
    keyVersion: 1
```

With the same configuration, OS user and secret injection, run
`sigilrail init-model-hub-vault --config /path/to/gateway.yaml` **once**.
It creates a new, empty store and never overwrites an existing file. Normal
startup does not create missing stores. The Dashboard's Provider keys card
and the existing `/api/v1/ai/credentials` API manage the selected slots.
Enter the provider keys again if moving from memory mode; the Gateway never
copies memory credentials to disk. Environment-backed slots can coexist, but
memory and encrypted management are mutually exclusive.

- The bounded SQLite file (128 KiB) uses an exclusive writer and a durable
  rollback journal. Updates atomically advance a slot revision and an
  authenticated seal over the complete set of rows. AES-256-GCM binds the
  store, compiled provider/default slot and key/credential versions; a
  separately derived key authenticates the entire record set. Incorrect keys,
  unexpected schemas, missing rows, and modified or isolated replayed rows
  refuse startup or dispatch. The managed secret is resolved synchronously
  after the final authorization check. Existing provider request budgets
  are unchanged. Encrypted mutations are also capped at 12 attempts per minute per Gateway. Each slot is limited to 99,999 credential changes in v1.
- Replace a provider credential with its current revision. On a conflict or
  uncertain response, refresh status rather than repeating the operation.
  Removal is a durable local change, not provider-side revocation or erasure
  of previously taken backups; it cannot cancel already submitted requests.
- Back up only the stopped Gateway's clean, encrypted database, with the
  non-secret settings needed to identify it. Keep the key separately. Restore
  only a known-current trusted backup while stopped, and revoke any exposed or
  superseded provider keys at the provider before resuming if the backup may be
  old. The default unpinned mode cannot distinguish an old valid whole-store
  snapshot from the current one. On an unexpected missing file or crash during initialization,
  investigate instead of automatically creating another vault.
- This slice supports one configured slot per provider, not multi-connection or
  multi-tenant custody. No automatic master-key rotation, cloud KMS custody,
  live credential validation, or forensic erasure is claimed. Changing the key
  or its version without a separate migration fails closed. Credential bytes
  in Gateway process memory are not guaranteed to be physically erased.

| Capability | Evidence |
| --- | --- |
| Local SQLite + encrypted slot CAS | Gateway and SQLite integration tests; no production qualification |
| Encrypted recovery after restart | Stored key and deletion verified through real Gateway routes with synthetic credentials |
| Per-provider calls | Pinned contract fixtures only; no verified live account or paid call |
| Exact offline checkpoint check | Optional read-only pinned Vault, described below |
| Online independent rollback authority, KMS, unattended master-key rotation | Not implemented |

### Optional external pin for an immutable credential checkpoint

After provisioning and verifying the expected Vault state, stop the Gateway.
Use the same identity, configuration and key injection to inspect it:

```bash
sigilrail inspect-model-hub-vault-pin --config /path/to/gateway.yaml
```

The command prints the 64-character hexadecimal pin of the authenticated
logical state. It never outputs credentials or initializes a store. It is an
inspection, not evidence that the file is current: take the pin only from a
checkpoint whose provenance and freshness the operator already verified.

Under `modelHub.credentialManagement`, set `checkpointPinEnv` to an environment
name such as `SIGILRAIL_VAULT_PIN_MAIN`. Supply the exact pin through a trusted
deployment channel that is **not** restored with the Vault backup. Keep the
pin reference, value, and startup configuration under independent custody
from the encrypted file. The pin is an integrity value, not a credential.

The Gateway refuses to start without a valid matching pin and rechecks the
authenticated state before returning any Vault credential. It refuses to
initialize the Vault in pinned mode. The normal manager status route remains
readable; provider credential replacement or removal returns HTTP 409
(`credential-checkpoint-read-only`). There is no self-repin or online
rotation while pinned. To change it, arrange a maintenance window, prepare
and verify the replacement checkpoint without serving gateway traffic,
then deploy its separately approved pin and restart. Never adopt the pin
of a restored file merely to make startup succeed.

This guards the read-only Gateway against restoring a **different valid
Vault snapshot** while the trusted expected pin is retained. It does not
detect joint rollback of the pin, configuration and database, apply to the
separate SI Key database, or establish an online/latest-head authority.

## Provider model discovery

A configured model allowlist is a Gateway authorization decision, not a supplier
catalog. For configured slots, the Dashboard **Model Hub → Provider keys**
section offers **Verify connection and list models** after saving a managed key.
It makes read-only metadata requests, never inference requests. Saving a key does
not verify it; a successful listing verifies access to that catalog, not model
inference, account balance, pricing or broader permissions.

| Provider | Catalog source |
| --- | --- |
| OpenAI | [List models](https://developers.openai.com/api/reference/resources/models/methods/list) |
| Anthropic | [List models](https://platform.claude.com/docs/en/api/models/list) |
| Gemini | [List models](https://aistudio.google.com/api-reference/models/list-models) |
| xAI | [Official REST contract, GET /v1/models](https://api.x.ai/docs/) |
| DeepSeek | [List models](https://api-docs.deepseek.com/api/list-models/) |
| Kimi | [List models](https://platform.kimi.ai/docs/api/list-models) |
| Qwen | Manual; the [Model Studio list API](https://help.aliyun.com/en/model-studio/list-models) may require a distinct region/workspace endpoint, not configured by this preview |
| Z.ai | Manual; no documented listing for the configured connection is integrated |

`POST /api/v1/ai/models/discovery/{provider}` (empty body, no query) refreshes
the observation. `GET` at the same path reads only the cached result. An
authorized named caller sees the exact intersection with that slot's configured
model allowlist. For a managed slot, its authorized credential manager can see
the bounded inventory and which IDs are configured, and may query
`?search=model-id&offset=0&limit=12` on GET. These endpoints are not available
to delegated SI Keys. **Provider keys** manages only managed slots. The fixed
eight-provider registry still has one configured slot per provider.

### Verify a saved credential after a change

In **Provider keys**, typing a replacement clears the previous catalog and
model selections. Save the new credential or clear the input before looking
up models. If another manager has replaced or removed the key, use **Refresh**
in the Provider keys section to reload the selected slot. Check the saved
status, then explicitly verify it again. A rejection applies to the credential
checked; saving a replacement never automatically tests it or retries a request.

For managed slots the Dashboard supplies the opaque revision from the
credential status in a single `X-Sigilrail-Credential-Revision` header on both
discovery methods, including cached pages. Only the authorized manager of
that slot may use it. A match adds `slotRevisionMatched: true` to a successful
response, not the revision or secret. An invalid UUID is rejected. A changed
or removed slot returns `409 discovery-context-changed` without using the
replacement credential. The Gateway rechecks pending provider results before
returning them. A revision-matched manager view of a listed or manual catalog
also includes a manager-specific, opaque `catalogViewId` for page continuity. This identifier
changes on a new snapshot, credential revision, Gateway config replacement,
runtime server generation change or restart. A harmless reload can preserve
a completed observation after the usual access and binding checks, never its
earlier view ID or an unfinished sync. The ID is not a credential, permission
or freshness proof.
Unpinned clients retain the original response shapes. For these clients too,
the Gateway rechecks authorization and the credential binding before returning
a provider rejection. If the binding changed while the request was in flight,
an otherwise authorized caller receives `409 discovery-context-changed`, not
a diagnosis of the new key. This does not pin the slot before dispatch.

The check covers the local slot at the time of the read. It cannot retract
a request already sent or detect later changes in an idle tab. A cached
observation is not live provider health, a distributed lease, or a grant.
Manual catalogs remain local listings, not verification of the credential.

### Check a selected model before sending a prompt

Sign in with the authorized **caller** Gateway key and select a configured model
in **Model Hub → Text playground**. Selecting a model does not contact a provider.

- **Check selected model** explicitly refreshes provider metadata for the chosen
  provider, using the existing request budget. Both environment and managed
  credentials work without adding a credential-source field to the catalog. The Dashboard
  compares only the exact authorized ID, never sends your prompt, and shows the
  time of that check. A missing match, especially in a partial list or an OpenAI
  listing without a completeness flag, is not proof of unavailability.
- **Check local listing** reads only the configured catalog for a manual adapter.
  It does not contact the provider or verify the credential.
- Neither check changes permissions or verifies inference or price. A result is
  a past observation, not a live connection guarantee. Changing the model or
  account clears it. **Send to provider** is a separate, potentially billable action.
- A configured OpenAI caller may also see [**Stream once**](omnigate-phase-ii.md#single-turn-openai-responses-streaming-experimental).
  This separate, potentially billable action uses the opt-in SDK response stream,
  not a mode change on the native inference endpoint. Stopping does not guarantee
  cancellation or prevent charges.

Snapshots expire after 60 seconds by default; per-provider
`discoveryCacheSeconds` accepts 5–300 seconds. A snapshot only applies to the
current credential, managed revision and configuration. It is not retained
after restart, or served after an explicit refresh fails. An empty successful
list is distinct from an unchecked or expired list. A manual slot shows
operator-configured IDs, with no outbound request or verification claim. Known
catalog failures are sanitized; `payment-required` is an HTTP status, not
verification of account balance.

Refreshes never follow redirects, forward provider messages, automatically
retry, or build a destination from request input. [Anthropic](https://platform.claude.com/docs/en/api/models/list)
uses `has_more` and the final returned ID as `after_id`;
[Gemini](https://aistudio.google.com/api-reference/models/list-models)
uses `nextPageToken` as a query value on the same endpoint. Both request up
to 100 rows per page. A sync reports `complete: true` only after a successful
terminal page with no suppressed IDs. Duplicate IDs do not inflate totals.
Completeness describes the listing, not a simultaneous snapshot of the account.
Provider capabilities, entitlement and pricing are not inferred. Neither a
partial nor complete result changes `GET /api/v1/ai/models`, SDK aliases, SI
Key grants or the dispatch authorization decision.

### Continuing a paged manager refresh (API)

A managed Gemini or Anthropic slot supports these explicit, local steps:

1. POST the existing discovery route with the saved credential revision header.
   If a bounded batch ended early, a `listed` response with `complete: false`
   may include a random `continuationId`. A pinned GET by the same manager
   can read it too. Local GET `offset` and `limit` never contact a provider.
2. To continue, POST again with the **same** manager credential and
   `X-Sigilrail-Credential-Revision`, adding
   `X-Sigilrail-Discovery-Continuation: <continuationId>`. No body or query.
   This ID is neither a vendor cursor nor a permission. A successful step
   replaces the view. Use only its latest continuation ID. Without that
   header a POST starts over. Callers and unpinned refreshes cannot resume.
3. A local `429 model-hub-capacity` before dispatch does not consume a step.
   Wait for capacity; the ID remains usable only while the original snapshot
   is current. A stale step, changed generation, credential replacement or
   wrong manager cannot resume the sync. A new refresh supersedes the old
   step. Sessions are memory-only and do not survive restart.
4. Cancel the in-flight HTTP request to stop fetching. On a vendor failure,
   repeated cursor, timeout or disconnect, do not replay a dispatched step.
   Check the current pinned GET before deciding whether to start again.
   A failed sync cannot publish a verified empty list. A pinned interrupted
   sync can report `complete: false` on a 502/504 error, with no usable rows.
   A partial listing without a continuation is not evidence of absence.

One POST uses at most four pages, five seconds (or the configured shorter
timeout), 256 KiB per response, and 768 KiB of decoded payload in total.
Each page consumes one **shared** outbound attempt (six per rolling minute,
including inference). Only one refresh can publish at a time. After a
disconnect, the aborting request still occupies a shared concurrency slot
until its transport settles. A sync has a hard ceiling of 24 pages, 3 MiB
and 2,048 **accepted** raw rows including duplicates. A full response budget
must remain before each new page. The page size stays fixed across a token
chain: one final page may be read, counted against the byte budget and
discarded in full if accepting it would overflow the row cap. A continuation
does not extend `discoveryCacheSeconds`: its clock starts at the **first** POST.
The 60-second default permits at most six pages, often fewer. More than six
needs a longer configured cache lifetime (up to 300 seconds), available
budget and explicit continuation after rollover. There is no background job.

The Gateway and browser checks use an isolated metadata HTTP fixture. They
verify credential isolation, saving, listing, search and pagination, denial of
an unconfigured model, and invalidation on rotation/removal. Live provider
accounts and paid inference are not used in that validation.

### From Provider keys to an SI Key

Open **Provider keys** as a credential manager. If prompted, use **Sign in as
provider manager** with the corresponding Gateway credential, not a provider key.
After saving, choose **Verify connection and list models**. This reads metadata
only; being listed does not establish inference access or pricing. Qwen and Z.ai
instead show **List configured models**: a local read, not credential verification.

The card checks whether the running Gateway has an SI Key store and an active,
unrestricted issuer matching the provider’s configured callers. If not, review the
reason and use **Sign in as model caller** with a separate authorized Gateway key
for the text playground. Switching accounts does not submit a prompt. Native
Windows still supports only temporary managed credentials, not durable SI Keys.
To change deployment settings, contact the operator; a restart is required.

For providers with an issuer, choose up to 16 configured models. **Selected
models across pages** shows the aliases you have checked, even after a search
with no matches. Remove individual aliases or clear the selection without
contacting the provider. A refresh, expired listing, failed read or change of
view clears the selection; pages without a view ID cannot retain it between
reads. Review the remaining aliases, then choose **Continue to SI Key**.
This makes one authorized, rate-limited GET of the local cached view, not
another provider request. A changed or unavailable view stops the handoff.

For a client preparing a multi-provider handoff, the manager-only
`POST /api/v1/ai/models/selection-check` accepts
`{"selections":[{"provider":"openai","revision":"<saved slot UUID>","viewId":"<catalog view UUID>","models":["<exact ID>"]}]}`.
The Gateway checks all selected models together against the manager's current,
revision-pinned catalog views and its configured model lists. It rejects the
whole request if any view or model no longer matches. The limit is 16 distinct
aliases across the configured providers, with one group per provider. The
check does not refresh catalogs, call inference, change permissions, or create
a key. A successful response is an observation, not an authorization or a
reservation; issuance still requires an authorized issuer with current scope.
In the Dashboard, use **Keep this provider’s selection** after selecting
configured models, then repeat for another provider. **Review all with SI Key
issuer** checks the whole selection together before asking you to sign in as
the issuer. A failed check clears the selection; no aliases from it are carried
over. You can still use **Continue to SI Key** for a single provider.
This local read cannot detect later changes or make issuance atomic with it.

For a **discovered-only** model, **Review authorization** reads a separate,
manager-only preview at `POST /api/v1/ai/models/authorization-preview` using
the same input shape and limits. It requires a complete current provider list
and a view pinned to the current manager credential, connection revision and
Gateway generation. Unlike the SI Key selection check, the preview can
describe a listed model that is not configured. It reports either `configured`
or `approval-required`, with provider entitlement `unknown`; none of these
states authorizes calls. Stale, partial, manual, or nonmatching views fail
closed. The preview sends no provider request, does not update configuration
or mint a key, and returns no approval or grant token. A separate deployment
policy decision is still required.

### Optional signed model policy proposal

To permit exporting review proposals, configure
`modelHub.authorizationProposalDeploymentId` to a deployment-specific UUIDv4
and restart. The authenticated manager sends the same selection shape to
`POST /api/v1/ai/models/authorization-proposal`. This is opt-in. Unlike
`selection-check`, every selected ID here must be listed in the complete,
current pinned provider view and absent from the existing static allowlist.
The response contains the exact `proposal` and `proposalDigest`: the deployment,
manager, configuration generation and, for each group, the provider, credential
revision, retained view, observed time, current policy hash and requested IDs.
It contains neither provider secrets nor credential verifiers.

A deployment operator reviews the proposal over a trusted channel and
independently retains the expected digest. Save the `proposal` object, not the
whole response, in `proposal.json`. On a separate trusted POSIX signing workstation, use
an authority descriptor containing `deploymentId`, `authorityId`, `keyId`,
`keyVersion` and `publicKey` (the `ed25519` PEM and `mldsa` ML-DSA-65 public
key object from the existing hybrid key tooling). Keep that authority
descriptor under separate custody and use a dedicated private signing key;
do not load it into the Gateway. The signing key file must be private.

```bash
sigilrail approve-model-policy-proposal --proposal proposal.json --expect-digest "$REVIEWED_DIGEST" --authority authority.json --signing-key private.hybrid.json > approval.json
sigilrail verify-model-policy-approval --proposal proposal.json --expect-digest "$REVIEWED_DIGEST" --authority authority.json --approval approval.json
```

Signatures cover the canonical proposal under a distinct native Ed25519 +
ML-DSA-65 signature domain. Signing refuses exports older than five minutes;
that age check does **not** prove the current catalog, deployment, or authority
head. This is detached review evidence only. No Gateway endpoint accepts it as
authorization, alters policy, or dispatches a model. Independent latest-head
and rollback protection, crash-safe apply and final authorization still need
to be qualified before any online grant path can be enabled.

Discovered-only models cannot be granted here. Provider credential managers
cannot call models under this Preview policy. Use **Sign in as key issuer** to
authenticate with a separate Gateway identity permitted to issue keys and call
those models. The same browser tab carries only the chosen aliases through that
sign-in, once and for at most 60 seconds. If any selected alias is unavailable to
the new identity, nothing is preselected. Issuance enforces the current grants again.

Set the existing expiry, RPM and concurrency limits, then create the key. Copy
the secret before dismissing it. **Use this loopback Gateway** can fill the local
Base URL on a directly accessed IPv4-loopback Dashboard. **Test model catalog**
does not dispatch inference. There is no spending cap, TPM enforcement, browser
storage initialization, or automatic grant of a discovered model in this flow.
Existing protected database provisioning remains required for durable use.

### Optional provider-declared catalog fields

A revision-pinned manager refresh of Gemini or Anthropic adds optional
`providerMetadata` to listed rows from that snapshot. The source is the same
authenticated model-list response, not an inference test, release registry,
price table, or assertion of account entitlement.

- [Google Model resource](https://aistudio.google.com/api-reference/models#Resource:Model):
  `gemini-model-list` reports the explicit `version` and
  `supportedGenerationMethods` fields. The version is an opaque
  identifier of up to 32 characters, not sortable evidence of the latest model. At most 12 method
  identifiers of up to 48 characters each are retained. Empty methods means none
  were listed, not that the model cannot be used. These are provider API
  methods; Sigilrail's text adapter capabilities remain separate.
- [Anthropic List Models](https://platform.claude.com/docs/en/api/models/list):
  `anthropic-model-list` reports only an explicit `active`, `deprecated`, or
  `retired` lifecycle. This preview keeps the existing `2023-06-01` API header;
  records where the endpoint does not return lifecycle remain unknown. No state
  or model family is inferred from names, model order, or dates. The endpoint
  query is unchanged, so this is not a historical registry of retired models.

Missing, invalid, filtered or conflicting duplicate fields are unknown. Detection
of an optional metadata disagreement does not invalidate an otherwise valid catalog
ID. No provider descriptions, arbitrary fields, secret, next-page token or embedded
metadata URL is projected. SDK, unpinned reads, inference and SI Key permission
checks do not consume these fields. A catalog may still be partial or expired.
