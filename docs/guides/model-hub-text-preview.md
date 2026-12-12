# Model Hub text preview

This default-off preview allows an explicitly named local Sigilrail operator to run single-turn
text on an operator-configured OpenAI model using the official
[Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create).
It has no providers or model discovery until an operator configures exact model IDs. The
model list is **operator-configured**, not proof that a provider key can invoke those models.
The adapter accepts no upstream URL, organization/project headers, tools, images, streaming,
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
- `POST /api/v1/ai/inference` accepts exactly `{"provider":"openai","model":"<allowed-id>","input":"<plain text>"}`.
  Input is bounded to 8192 UTF-8 bytes and the JSON body to the lower of the gateway limit
  and 16 KiB, without compressed request bodies. The adapter caps decoded JSON response
  bytes at 256 KiB. It sends `store:false` as a provider parameter; this alone does not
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
signed execution evidence. Responses contain provider-reported usage when available, but
native usage does not yet enter the Token Intelligence ledger; there is no duplicate charging
or evidence of completed usage reconciliation. Streaming, true model discovery, multi-tenant
credential storage, Image Studio, additional providers and live paid-account tests are not
included. Tests use an isolated HTTP fixture and dedicated mock keys, not provider production
access.
