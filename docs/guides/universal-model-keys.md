# Universal API Keys (local preview)

The optional Model Hub issuer creates `sk-si-` bearer credentials with 256 random
bits. They are **model credentials**, not Gateway administrator, MCP, A2A,
workload, Agent, tenant or project credentials. They work only on the four
SDK model routes, under the active named issuer's current authorization.
A Gateway login credential is still required to manage its delegated keys.

## Set up a new local relay without hand-editing YAML

On supported private POSIX storage, prepare two **independent** random 32-byte
roots encoded as unpadded Base64URL. Keep the two roots in separate protected
custody, apart from the database backup. Do not put their values in the config,
browser, shell commands or command arguments. Use the same roots for
initialization and every subsequent start.

For a **foreground local relay**, use `--prompt-roots` to give the roots to
the running process at a private interactive terminal. Paste one root at each
explicit prompt. Input is not echoed, the CLI does not export either root to
the environment, and neither root is sent to the browser. The process opens the
two stores with native key objects; this is not a new secret store and does not
replace your backups. Do not use a terminal that records input. Press Ctrl+C
to cancel before setup or startup. The usual supervised/non-interactive path is
still supported: omit `--prompt-roots` and inject the roots separately as
`SIGILRAIL_MODEL_VAULT_LOCAL_RELAY` and `SIGILRAIL_UNIVERSAL_KEYS_LOCAL_RELAY`.
Do not mix the two modes; prompted mode refuses inherited root variables.

From a private terminal, choose a **new directory** and one or more exact
`provider/model` aliases for your accounts. Repeat `--model` for additional
models (up to 16 distinct aliases in total). These IDs are placeholders:

```sh
sigilrail setup-model-relay --browser --prompt-roots --directory "$HOME/.sigilrail-model-relay" --model gemini/your-exact-gemini-id --model openai/your-exact-openai-id
```

If port 4000 is already in use, add `--port 4080` (or another free port from
1024 to 65535) to the setup command. The new configuration and any reviewed
candidate retain that port. Use the Dashboard address printed after setup and
replace port 4000 in the SDK Base URL examples below. The temporary setup page
still has its own one-time URL. Setup only records the port; the Gateway binds
it at startup. No existing listener or configuration is changed.

Open the literal loopback URL from that terminal. Use the one-time code within
five minutes. The browser generates two independent Gateway keys. Save them
separately before confirming the model scope from the original terminal. The
page shows only the count, not the model IDs. A successful submission initializes
both stores and removes the raw keys from the page.
The terminal does not print either key. If the result is uncertain, keep both
keys and check the original terminal and directory rather than replacing them.
Do not expose or proxy the setup listener.

Setup initializes both authenticated SQLite stores and writes a loopback-only
configuration for exactly those text models, with one credential slot per
provider. It does not overwrite an existing directory, change another Gateway,
contact a provider, or start a process automatically. Only the Gateway key
verifiers and the root variable names are stored in the config. Omit
`--browser` to use the original private-terminal display instead.

After setup reports success, start the Gateway with the same two storage roots:

```sh
sigilrail start --prompt-roots --config "$HOME/.sigilrail-model-relay/gateway.json"
```

1. Open the Dashboard address printed at setup (default `http://127.0.0.1:4000/dashboard`). Sign in as **Provider manager** and
   save each vendor API key in its own slot under **Model Hub → Provider keys**.
   **Provider setup** lists the configured slots and which have a saved key.
   Select a provider there to edit its slot. Switching slots clears any unsaved
   key entry; it does not request anything from a provider. The keys go into the
   encrypted vault, not into the config. A saved key is not proof of provider access.
   For providers with catalog discovery, **Save and verify connection** is an explicit
   shortcut: it saves the key, then lists models using the acknowledged credential
   revision. Plain **Save or replace key** (including Enter in the key field) does
   not contact the provider. If the save is not confirmed, refresh the slot before
   trying again; the shortcut does not automatically retry or run verification.
   A successful listing does not run inference or authorize any model.
   Use **Verify connection and list models** where supported; it does not grant
   model-inference permissions.
2. Sign in as **SI Key issuer**. In **Universal API Keys**, explicitly choose
   one or more allowed aliases, set the key limits, and create the `sk-si-` key.
   One SI Key can cover two vendors only if you select an alias from each. The manager cannot
   mint keys or run models.
3. Choose **Use this loopback Gateway**, test the model catalog, and optionally
   **Send test request** with the new key. In an application, use the listed
   `provider/model` alias with `http://127.0.0.1:4000/v1` and send only the
   `sk-si-` bearer to the Gateway. The Gateway uses the vault's provider
   credential for the provider call. The test or application request may incur
   provider charges; local limits are not spending caps.

This command does not migrate an existing deployment or qualify native Windows
storage. See [storage compatibility](model-hub-storage-platform.md) before
choosing the host. A restart is not required for normal vendor key entry or SI
Key issuance after the first configuration and launch.

### Start with discovery and no model grants

If you do not know the exact provider model IDs yet, create a discovery-only
slot instead of entering a provisional model name:

```sh
sigilrail setup-model-relay --browser --prompt-roots --directory "$HOME/.sigilrail-model-relay" --discover-provider gemini anthropic
```

The existing dynamic directories are supported for OpenAI, Anthropic, Gemini,
xAI, DeepSeek and Moonshot. You may combine `--discover-provider` with
`--model` for **different** providers. Qwen and Z.ai do not have a dynamic
directory in this preview. In every discovery-only slot, the generated config
sets `discoveryOnly: true`, `models: []` and `clientIds: []`.

Start the Gateway as above, sign in as the Provider manager, save the vendor
key, then choose **Verify connection and list models**. Listing and the
authorization preview do not test inference, verify model entitlement, or
grant access. Neither the issuer nor an existing SI Key can call or receive a
new grant for a discovery-only model.

### Review an exact authorization without editing the original config

The **deployment operator**, not the browser credential manager, chooses the
exact model IDs. For an unmodified private `gateway.json` generated by
`setup-model-relay`, preview the resulting authorization offline. On the
Dashboard, **Review authorization** in a complete discovery-only catalog shows
the exact preview command for the reviewed model. Use **Copy review command**
for the preview-only template, or **Copy interactive terminal command** to include
`--interactive` for the deployment operator. Neither button runs the command,
uses a credential, or grants access. Use the actual path to `gateway.json` in
the private terminal. If clipboard access is unavailable, the selected version
is left in the read-only text field for manual copy.

To review several models together, use **Keep model for joint review** on each
preview, even across discovery-only providers, and then **Recheck all collected
models**. The Dashboard holds at most 16 aliases in the current page and
requires every catalog view and credential revision to match before displaying
one command for the entire exact selection. Expiry or a conflicting credential/catalog clears the
whole collection. The deployment CLI separately validates the resulting total
allowlist, including existing aliases.

```sh
sigilrail review-model-relay-authorization --config "$HOME/.sigilrail-model-relay/gateway.json" --model gemini/your-reviewed-exact-id
```

Check `addedAliases`, `preservedAliases`, and the caller `key:model-issuer`.
In a private interactive terminal, add `--interactive` to the preview command
to review and stage in one session, without copying the digest into a second
command. The CLI shows the exact review first. Only typing `STAGE` and pressing
Enter stages it; Enter alone or Ctrl+C cancels. The source and proposal are
checked again against the displayed digest. This creates a candidate only;
it does not apply or restart anything.

For scripts or a separately reviewed digest, repeat with the same model
arguments and `--write-candidate` followed by the exact `reviewDigest` from
the preview. Do not combine the two options:

```sh
sigilrail review-model-relay-authorization --config "$HOME/.sigilrail-model-relay/gateway.json" --model gemini/your-reviewed-exact-id --write-candidate "$REVIEW_DIGEST"
```

This writes only a new private `gateway.authorized.json` beside the original.
The SHA-256 review digest detects changes to the source file or proposed
model list between steps. It is not a signature, an entitlement check, an
independently authenticated policy head, or a rollback mechanism. The command
does not check the provider directory, need storage roots, open either store,
contact providers, or hot-reload the Gateway. It refuses to modify a custom
configuration or overwrite an existing candidate.

Stop the original Gateway. Pass the original `gateway.json` and the same review
digest to explicitly start the checked candidate with the same storage roots:

```sh
sigilrail start --prompt-roots --config "$HOME/.sigilrail-model-relay/gateway.json" --reviewed-model-relay "$REVIEW_DIGEST"
```

By default, startup finds the fixed sibling `gateway.authorized.json` and
requires both files to match the digest and the exact allowed change. It
refuses missing, changed, or nonprivate files rather than falling back to an
unreviewed configuration. If either file changes, perform a fresh review
and stage a new candidate before starting. The running process uses the
verified snapshot; watchers, SIGHUP, and admin configuration reload cannot
replace it. Normal Provider Key and SI Key operations still work. You can
choose a different local port or log level with the corresponding CLI flag;
unset `MCP_GATEWAY_*` configuration override variables in this mode.

Sign in as SI Key issuer and create a scoped key. The saved vendor credential
need not be re-entered. Existing authorized aliases, named principals, and
both stores are preserved. Other discovery providers remain discovery-only,
and unselected models stay denied. The manual option to start an operator
configuration without a review digest is unchanged and does not provide
these startup checks.

#### Prepare a second candidate without replacing the first

If `gateway.authorized.json` is already staged, select the second fixed slot
with `--candidate-slot next` during both review and startup. This only creates
`gateway.authorized.next.json`; neither slot can overwrite an existing file.
There is no automatic selection, fallback, or change to a running Gateway.

```sh
sigilrail review-model-relay-authorization --config "$HOME/.sigilrail-model-relay/gateway.json" --model gemini/your-reviewed-exact-id anthropic/another-reviewed-exact-id --candidate-slot next --interactive
sigilrail start --prompt-roots --config "$HOME/.sigilrail-model-relay/gateway.json" --reviewed-model-relay "$NEXT_REVIEW_DIGEST" --candidate-slot next
```

Use the review digest displayed for the **next** slot. It cannot be used with
the primary slot, even if the candidates contain identical models. Every
review starts from the original installer configuration, so list **all** the
additional aliases you intend to use: models added only in another candidate
are not silently inherited. The two slots do not prove freshness or make it
safe to resume a policy you have retired.

For a customized relay, retain the manual deployment path: stop the Gateway,
remove `discoveryOnly` only from the reviewed slot, set `models` to the exact
approved IDs, and set `clientIds` to the approved named callers. Leave
`credentialSource: "managed-encrypted"`, both store identities/files, and
both Gateway identities unchanged. Validate and restart. Neither path adds
a browser policy write, automatic promotion, or native Windows storage.

## Offline HTTPS address and certificate preflight

SI Key inference and export remain **direct-loopback only**. This command checks
an explicitly planned HTTPS address and the public certificate file before a
separate remote deployment review. It does not configure a listener, change the
Gateway, follow forwarded headers, contact the planned host, use a bearer token
or authorize a remote client.

```sh
sigilrail check-model-relay-https --config "$HOME/.sigilrail-model-relay/gateway.json" --public-base-url https://relay.example.net/v1 --leaf-cert /path/to/leaf.pem
```

Use one public PEM leaf certificate, not a private key or full chain. The command
requires a canonical HTTPS DNS URL ending in `/v1`, checks the leaf's DNS subject
alternative name and validity window, and prints its SHA-256 fingerprint.
Supply `--expected-fingerprint` to require an exact previously obtained
fingerprint. A matching leaf does **not** establish DNS, public reachability,
trusted CA chain, installation at a listener, client authorization, or secure
proxy behavior. Continue using the loopback Base URL for clients; do not copy
this planned address into an SI Key export.

### Optional loopback-only TLS check

To check a TLS terminator you have already started and authorized on
`127.0.0.1`, add both flags below. The destination is always the specified
IPv4 loopback port; the planned URL supplies only the hostname for SNI and
normal certificate identity verification. Its address and port are never used
to connect.

```sh
sigilrail check-model-relay-https --config "$HOME/.sigilrail-model-relay/gateway.json" --public-base-url https://relay.example.net/v1 --leaf-cert /path/to/leaf.pem --loopback-tls-port 8443 --ca-cert /path/to/trusted-ca.pem
```

The check uses TLS 1.3, the explicitly supplied public CA, the standard CA
chain and hostname checks, and the exact offline leaf fingerprint. It does not
read a private key, send HTTP or bearer credentials, follow routing metadata,
or retry. A successful handshake proves only what that local listener served.
Public DNS, internet reachability, HTTP proxy behavior and authorization are
still untested. SI Key remote access remains disabled.

## Enable on an existing local deployment

Set up the [local SDK inference routes](omnigate-phase-ii.md) and provider
secret sources first. The gateway must bind to literal `127.0.0.1` and use the
default MCP and OpenAI bridge mounts. Choose a uniquely named caller listed in
one or more provider `clientIds` allowlists. Add this object under `modelHub`:

```yaml
universalKeys:
  file: /path/to/private/sigilrail-model-keys.sqlite
  storeId: d66f34a2-153b-4516-8a17-4ec63b18af49
  integrityKeyEnv: SIGILRAIL_UNIVERSAL_KEYS_MAIN
  issuerClientIds:
    - key:my-model-caller
```

Generate your own store UUID and inject a separate, 32-byte random,
unpadded Base64URL secret into that environment variable. Use a private
directory (0700) and an explicitly provisioned store; the CLI creates the file
with private permissions and refuses an existing file. Do not put that secret
in configuration, a provider field or an MCP environment.

```sh
sigilrail init-universal-model-keys --config /path/to/sigilrail.yml
```

Then start the gateway with the same configuration. The integrity key and
database are required at each restart. No stdio peers, generic secret providers
or non-local/unsupported governance modes are allowed by this preview.
To remove it, omit `universalKeys` and restart. Keep the database private until
the retention decision is made; removing the option does not delete files.

## Check an existing SI Key without another model call

In the direct `127.0.0.1` Dashboard, sign in as the authorized SI Key issuer
and open **Model Hub → Universal API Keys → Check an existing SI Key**. Paste
a key that you saved earlier, including after a Gateway restart or browser
reload, and explicitly choose **Check saved key catalog**. The password input
is cleared before the request; this independent form sends the supplied key
only to the current origin's `GET /v1/models`. It does not retrieve the key
from storage, rotate, mint, change the next issuance draft, or run inference.
Only returned model aliases and a local status drive this independent view.
After a successful non-empty catalog check, select a returned alias and one
of the four Python/TypeScript Responses or Chat Completions formats under
**Use a checked model in your application**. The SDK sample uses the actual
checked local `/v1` Base URL and selected alias, never the next issuance draft
or an unchecked model. Copying it is local-only and does not retrieve or
retain the supplied bearer, issue a key or run inference. Run the sample in
your own SDK environment with the saved key in `SIGILRAIL_SI_KEY`; the
sample has a 16-token text output limit, no retry or redirect, and may
incur charges when run. A strict quoted deployment may refuse Chat.
The Gateway independently checks the current permissions and limits.
Clear the check when done; starting a new check, leaving the view, hiding
the page, refreshing key management or changing Dashboard identity discards
the previous aliases and SDK examples. A refused or empty check leaves no
example. Any pending check is aborted when the view is cleared.
The key is never put into browser storage or an export template. A successful
catalog remains a point-in-time observation, not a provider entitlement or
billing confirmation. The form is unavailable in demos and on non-loopback
origins. Use the CLI below when you prefer keeping your SI Key outside the browser.

After saving the one-time value in your own credential store, you can check the
same SI Key after closing the Dashboard or restarting the Gateway. Provide
`SIGILRAIL_SI_KEY` via your private process environment, not as a command
argument or in the Gateway config. Run against your own known local Gateway:

```sh
sigilrail check-si-key http://127.0.0.1:4000/v1 --expect gemini/your-exact-model openai/your-exact-model
```

This sends one direct `GET /v1/models` with that bearer to the explicit
`127.0.0.1` address, without using an HTTP proxy, following redirects,
issuing a new key, or making a provider request. With no `--expect`, it reports
the visible aliases. With `--expect`, the result must match exactly, including
absence of extra aliases. A successful result exits 0; an empty or different
catalog exits 2; rejected authentication, an invalid reply, or an unreachable
Gateway exits 1 with a short reason. The key itself is never printed, and the
command refuses to send it if Node HTTP debug logging is enabled.
The result is a snapshot of the Gateway catalog, not proof of provider access,
remaining quota, future dispatch or a billing quote.

## API and Dashboard

Already signed in with an issuer's Gateway key? In **Model Hub → Text playground**,
choose a configured model and press **Prepare SI Key for model**. The Dashboard
opens a fresh draft, rechecks issuer access and selects only that exact
`provider/model` alias if still allowed. If the selection is no longer available,
nothing is preselected, even if another provider has the same model ID. Check
the limits and press **Create API key** to issue it.

Preparation passes no prompt, requires no provider request or sign-in handoff,
and never creates a key by itself. A catalog match is not required and is not
evidence of permission. The Gateway checks the issuer and model grants again
when creating the key. A model caller without issuance permission cannot
use this action.

In **Model Hub → Universal API Keys**, choose model aliases, expiry, RPM and
concurrency, optionally give it a name and a note, then create the key. Notes are not secret storage. It is returned only on creation or rotation.
The page keeps this key in temporary view state for at most 60 seconds, clears it
on exit, and does not set it as a Dashboard login key or store it in browser
storage. Copying it explicitly writes to your clipboard. If a submission outcome
is uncertain, refresh the list rather than repeating the request blindly.

| Method and path | Request and result |
| --- | --- |
| `POST /api/v1/ai/keys` | `models` (1–16 distinct authorized aliases), `ttlSeconds` (60–86400), `rpm` (1–6), `concurrency` (1–2), optional `name` (64 UTF-16 code units), `note` (200) and `maxOutputTokens` (integer 16–4096). Returns 201 with `key` metadata and one-time `apiKey`. |
| `GET /api/v1/ai/keys` | Metadata only, scoped to the current issuer. Includes process-local attempt count, last dispatch time and known provider-reported token samples. |
| `GET /api/v1/ai/keys/quote-policy` | No body or query. For a current issuer with model access only: versioned quote status and types of required reservations, never ledger amounts, provider usage or dispatch approval. |
| `POST /api/v1/ai/keys/:id/rotate` | No body. Atomically invalidates the old bearer, preserves permissions, expiry, pause status, metadata and process-local limits, and returns a new bearer once. |
| `POST /api/v1/ai/keys/:id/pause` / `…/:id/resume` | No body. Returns 204 for the requested state. Pause rejects new authentication, including model lists. Resume requires the original issuer binding, a live key and all aliases still authorized. Previously dispatched work may still complete. |
| `DELETE /api/v1/ai/keys/:id` | No body. Revokes the named issuer's key; 204 if removed. Does not stop already submitted provider work. |

### Optional output ceiling per key

Set **Output token limit per request** when issuing an SI Key in the Dashboard,
or set `maxOutputTokens` in the issuance API. The text request sent to the
provider uses the lower of this value and the deployment's current provider
output ceiling. Omitting it leaves the deployment ceiling in force. Rotation,
pause/resume and process restart preserve the stored value. A runtime that
does not understand capped key records refuses to open that stored state.
For non-streaming Responses requests, an authorized caller may supply an
explicit `max_output_tokens` (integer 16–4096) at or below both ceilings. The
Gateway refuses larger values rather than silently increasing or dropping the
requested limit. See [request-specific Responses output limit](omnigate-phase-ii.md#request-specific-responses-output-limit)
for SDK examples and exact error behavior. Non-streaming Chat Completions
also accepts `max_tokens`, or for OpenAI and Moonshot/Kimi,
`max_completion_tokens`, at or below both ceilings. See the
[Chat output-limit subset](omnigate-phase-ii.md#request-specific-chat-completions-output-limit).
Streaming retains the existing deployment and SI Key limits.

This is a provider request setting for text output, not a local tokenizer,
a maximum bill, a total input-plus-output limit or a per-minute allowance.
Neither the key ceiling nor a smaller request-specific ceiling reduces the
existing conservative deployment-level money or Token reservations.

### Read-only effective scope preview

In **Model Hub → Universal API Keys → Your keys**, select **Check current model
scope** on a key. The panel distinguishes the original grant from aliases still
in the current deployer's scope. For a capped key, it also compares each
eligible alias's deployment and effective output limits. It never enables
a model or runs inference.
Refresh the key list before rechecking a missing or unavailable result. On older
Gateways, the ordinary key list still works; it is not shown as verified scope.

For direct API access, send `X-Sigilrail-Scope-Preview: 1` on a bodyless `GET /api/v1/ai/keys`
using the issuing Gateway credential. Without this header the normal key list
is unchanged. The opt-in response instead contains `scopePreview`, one entry per
retained issuance matching both the current issuer identity and its credential
binding. A different credential with the same name cannot preview those rows.

- `id`, `keyState` (active, paused, expired or not-yet-valid) and `issuedCount`
  describe the original grant. Expiration takes precedence over pause.
- `outsideScopeCount` counts exact issued aliases absent from the issuer's
  current deployment scope, independent of the key's own lifetime and pause.
- `effectiveAliases` lists the intersection in issuance order for active keys;
  all other states yield an empty array. An active key may have no aliases left.
- `outputTokenLimits` is present only for capped keys with effective aliases.
  In the same order as `effectiveAliases`, each row pairs the `alias` with the
  configured `deploymentMaximum` and the `effectiveMaximum` that the Gateway
  would send under this snapshot. Neither number is a total Token or spending limit.

This is not a grant, a reservation, or a test of provider credentials, availability
or entitlement. No provider is contacted. Later requests independently check
current access, limits and credentials. Removed or pruned rows are not history.

Exports for Base URL, JSON, YAML, .env, cURL, Python, TypeScript and selected
configured model aliases use placeholders, never a provider credential or full
delegated key. The URL must explicitly match the current loopback deployment;
the app does not infer a public URL from browser origin, Docker internals or
Host headers. The **Test model catalog** control uses the one-time key for a
read-only auth check. It makes no provider request or entitlement claim.

The existing **Python SDK** and **TypeScript SDK** formats remain catalog-only.
For a runnable text sample, choose **Python Responses**, **Python Chat
Completions**, **TypeScript Responses** or **TypeScript Chat Completions**.
A model alias is inserted only from the selected model in the one-time key's
last successful catalog check while that view is current; otherwise the sample
uses a model placeholder rather than a draft or unchecked issued alias.
The Base URL follows the same explicit loopback rule. Install the official
SDK in your application environment and provide your saved SI Key in its
private process environment as `SIGILRAIL_SI_KEY`. No key is placed into the
sample. Copying is local-only; running a sample sends a non-streaming request
with a fixed test prompt and explicit 16-token output limit, with SDK retries
and HTTP redirects disabled. The Gateway rechecks authorization and limits.
Running may incur charges; the output limit is not a bill cap or a reduced
budget reservation. A strict Responses-only quoted deployment can refuse Chat.
Nothing runs automatically. The example runs outside the Dashboard as an
ordinary external client, subject to all Gateway limits; it does not change the
Dashboard's single confirmed test allowance.


Before issuing a key, choose **Check Gateway quote policy** for a local,
point-in-time check. An authenticated issuer only sees the policy for a model
they are currently allowed to use. The strict deployment reports the permitted
plain-text, non-streaming Responses path, whether the conservative quote fits
the single-request USD cap, and which deployment-wide reservations will be
required. It does not read balances, resolve provider credentials, reserve or
change budget, create a key, or contact a provider. The same calculation uses
the deployment output ceiling even if the draft key requests a lower ceiling.
A quote inside the single-request cap does not imply enough remaining balance,
provider acceptance, or a later dispatch. Ledger amounts remain available only
to the separately configured budget observer.

With the one-time SI Key still visible, select a Model ID returned by that
catalog check. Choose **Test API** to match your application: **Responses**
(the default) or **Chat Completions**. Optionally enter **Output token limit
for this test** (a whole
number from 16 to 4096, no higher than the issued key's limit if present).
Leave it blank to use the Gateway's current effective maximum. This field is
independent of the next key's issuance settings and does not change the stored
key. The selected model's current deployment limit is checked by the Gateway,
not assumed from the catalog. Choose **Send test request**; the confirmation
identifies the exact endpoint, model, fixed prompt and any explicit limit.
After you confirm, the browser sends “Reply with the word OK only.” to the same
loopback Gateway's `POST /v1/responses` or `POST /v1/chat/completions`, using
this SI Key, never a provider key. The Gateway still applies the current
issuer/model policy, API enablement, credentials and limits.

An explicit limit is sent as `max_output_tokens` on Responses or `max_tokens`
on Chat; it does not lower conservative budget reservations. The browser
requires a completed Responses envelope with a matching explicit limit, or
a completed Chat envelope for the selected alias with one assistant text
choice. Chat's envelope does not echo the requested output limit, which is
validated by the Gateway before dispatch; neither envelope verifies a provider
bill. A deployment requiring the quoted Responses-only policy refuses Chat
before dispatch. The browser does not automatically switch protocols if a
request is refused, fails or has an unknown outcome.

The optional test can incur provider charges and is sent only once per
displayed secret, shared across both API choices. Closing the page or losing
the response does not prove that the provider stopped or did not charge.
No retries are sent automatically.

When the local Gateway explicitly rejects the test before dispatch, the
Dashboard distinguishes an output request above the current authorized
maximum, a credential problem, SI Key rate or restart protection, a local
quote limit, and money or token reservation limits. It does not silently
retry an over-policy or unconfirmed request with the default ceiling. Only
the opt-in quoted deployment path has these budget checks; the lifetime
amount allowance is not a provider bill. A missing or unrecognized response
still leaves the provider outcome unknown.

The protocol choice returns to Responses, and the optional test limit and
response excerpt are cleared when the one-time secret or its catalog is
discarded, including on refresh or Base URL changes. Refreshing the catalog
does not renew the single test allowance.

While the one-time key is visible, the Export Center uses **that key’s** issued
aliases, not edits to the next grant. Choose **Use this loopback Gateway** and
then **Test model catalog**. Select a Model ID from the key’s latest successful
`GET /v1/models` response and use **Copy Model ID** or the JSON/YAML template.
The successful catalog test compares the exact issued aliases with the
returned list. If permissions have narrowed, the panel lists the missing
issued aliases separately and offers only returned aliases for export and test
requests. If the Gateway refuses the catalog entirely, no model is confirmed.
For recognized local error responses, the Dashboard distinguishes a refused SI
Key (without guessing whether it expired, paused or was revoked), denied model
scope, Gateway rate limiting, unavailable local catalog configuration, and
unavailable key or rate-limit state. Unrecognized errors remain unconfirmed;
no provider is checked and no automatic retry is sent.
This snapshot is not a live authorization. A failed test, refresh after testing
or Base URL edit discards both the tested list and its comparison. Clear the
secret to return the templates to the draft selection. Neither the test nor
copying an ID calls a provider.

### Authorization and storage

- Activation requires both the stored grant and the issuer's current named
  Gateway identity, credential digest binding, model allowlist and expiry.
  The caller may not use a delegated key on management, native Model Hub or
  other Gateway routes. Changing a parent key invalidates the prior delegations.
- SHA-256 verifiers are irreversible; the high entropy prevents offline search.
  A separately provisioned HMAC authenticates the bounded SQLite snapshot and
  parent binding. The file has a single private POSIX writer and durable local
  transactions. In default mode it detects alteration, not restoration of a
  whole previously valid snapshot with the same integrity key. Do not restore
  old SQLite snapshots into service; reinitialize under separate custody and
  reissue keys after an uncertain restore.
- Existing authenticated snapshots open without rewriting or reissuing keys.
  Optional metadata and pause state are written in the same authenticated transaction
  as key changes. Older binaries fail closed on snapshots containing these fields.
  Do not restore an older, active snapshot as a downgrade workaround: it could
  discard a pause or revocation; reissue under fresh store custody instead.
- Up to eight keys per issuer and 64 active keys total; the Dashboard does not
  add providers or widen permissions. Child RPM/concurrency are in-process and
  **additional** to issuer/global limits. They are not TPM, cost budgets, or
  distributed enforcement. The clock must be trustworthy.
- The process-local key usage display sums only known normalized provider
  token samples. It counts missing usage separately, does not include pending
  calls in those totals, and resets at restart. There is no cost calculation or
  persistent Token Intelligence ledger settlement.
- **Last 24h usage** reads [Token Intelligence](token-intelligence.md) on
  demand as the signed-in issuer, not with the delegated secret. The time
  window is a filter, not a retention guarantee. Only retained attempts for
  that issuance count; rotating starts a separate history for the new ID.
  SQLite observations can survive a restart, in-memory ones cannot.
  Filtered counts can be incomplete or unavailable and are not an invoice.

### Optional RPM restart protection

Set `modelHub.universalKeys.restartRpmSafetyHold: true` on the local private
SI Key store and restart the Gateway. The setting is off by default. After
acquiring exclusive store ownership, the new Gateway refuses otherwise
eligible SI Key inference for one full 60-second monotonic window with HTTP
429 `model_api_key_rpm_recovery` and a `Retry-After` value in seconds.
Named Gateway credentials are not subject to this SI Key wait. Catalog reads,
key issuance, and revocation remain available, but even newly issued or
rotated SI Keys wait before inference. A boot-time hold cannot be shortened
by a wall-clock change or runtime config removal.

No provider request, usage record or budget reservation is created by a
hold refusal. After the wait the existing RPM and concurrency limits apply.
Live rotation continues carrying any active work and current-window marks;
pause and revoke semantics are unchanged. This protects the same exclusive
local store across restarts without a database migration, not by persisting
exact RPM history. It does not cover coordinated snapshot rollback, multiple
stores or provider-side processing already accepted. Disabling the setting
at a later startup restores the default in-process-only behavior. Do not
retry an ambiguous provider outcome just because a restart window expired.

For an actual minute-long local fixture, run
`SIGILRAIL_SI_REAL_TIME_TEST=1 ./node_modules/.bin/vitest run test/model-si-rpm-restart.test.ts`
from the repository on supported POSIX storage. The fixture never contacts a provider.

### Optional deployment-held authorization epoch

Set `modelHub.universalKeys.authorizationEpochEnv` to an environment name such
as `SIGILRAIL_MODEL_KEY_EPOCH_MAIN`. Supply a fresh lowercase UUIDv4 from a
protected deployment channel that is **not** restored with the SQLite backup.
This is a nonsecret authorization namespace; custody must protect its
integrity, currentness and non-reuse. Missing or invalid values refuse startup.

The first opt-in and each intentional epoch change retire all keys from
previous epochs, including legacy keys. Use an approved maintenance window,
set a fresh value and restart once to switch epochs. Keep that value stable
across routine restarts; **never reuse a retired epoch**. The store does not
re-adopt or display retired grants, and new keys must be issued under the
current policy.
Changes to the environment during a running process refuse new SI Key
authorization rather than switching epoch silently. Normal pause, resume,
rotation and emergency per-key revocation still work in the active epoch.

If the database alone is restored to an earlier epoch, the independently
retained current epoch refuses prior keys; a restore can still lose newer keys.
Rollback within the **same** epoch or rollback of the database together with
its deployment authority is not detected. Do not omit the setting or switch
back to an older binary to recover an old grant. This is not a remote epoch
service, continuous external revocation log, or multi-instance coordination.

### Integration evidence

The 393 px Dashboard harness uses real browser HTTP, Gateway, private SQLite
and two HTTP fixtures linked through the compiled OpenAI and Anthropic adapters.
It verifies creation, allowed model catalog, a shared delegated key across both
adapters, redacted export, pause/resume, atomic rotation and revocation. No real account or
paid request was used. It also tests Python SDK 3.68.0 and JavaScript SDK 7.74.0 with the same delegated
key. Reproduce after `npm run build` with `node scripts/omnigate/universal-keys-smoke.mjs
/path/to/playwright-core/index.mjs /path/to/chromium /path/to/openai/index.mjs`
and make the Python SDK importable by `python3`.

| Clients or deployment | Verified status |
| --- | --- |
| Custom REST on loopback | Tested with delegated bearer on catalogue and both adapter paths |
| Official Python and JavaScript SDKs | Scoped key tested in local dual-adapter fixture; Python Chat and JS Responses |
| Cherry Studio, Chatbox, Open WebUI, LobeChat, NextChat, Cline, Roo Code | Not tested; no uniform paste string or compatibility claimed |
| LAN, proxy, Docker ingress, VPS, HTTPS domain | Not enabled by this feature; deployment guardrails preserved |
| Streaming, embedding, media, Agent/workflow, tenant/project and monetary budgets | Pending; unsupported options fail closed |
