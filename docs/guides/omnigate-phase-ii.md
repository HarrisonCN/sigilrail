# OMNIGATE Phase II: opt-in SDK text inference

This increment projects the existing Model Hub text invocation through two SDK
POST routes. It does not replace the MCP-to-OpenAI bridge, the native Model Hub
API, or the trusted workload execution core. Source baseline: [611e446](https://github.com/HarrisonCN/sigilrail/tree/611e446488ade796d7bbfb1788f66180efffd070).
Release target: 18.2.0; this is not a release or production qualification.

## Enable and call

Configure the [Model Hub](model-hub-text-preview.md) in a dedicated gateway with
`host: 127.0.0.1`, named API-key callers and exact per-provider model allowlists.
Add these fields to the existing `modelHub` object:

```yaml
openaiCompatibleCatalog: true
openaiCompatibleInference: true
```

This opt-in requires the default MCP and legacy OpenAI bridge mount paths.
Same-origin checks, named caller checks, exact model allowlists, existing rate
and REST admission limits still apply. The adapter serves only the exact
configured `provider/model-id` alias. Unavailable aliases are not auto-routed
to another provider. Current authorization and the selected credential are
checked before dispatch. Unsupported governance configurations (such as
strict runtime trust, multi-tenant identity, DLP, cost or policy controls,
or Redis mode) fail closed rather than taking an alternate execution path.
The scope does not include HTTPS proxies, remote use or tenant support.

Use a Sigilrail Gateway key, not an upstream provider credential. For example:

```python
import os
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:4000/v1",
                api_key=os.environ["SIGILRAIL_GATEWAY_KEY"], max_retries=0)
print(client.responses.create(model=os.environ["SIGILRAIL_MODEL_ALIAS"],
                              input="Hello Sigilrail").output_text)
```

All configured text providers accept one plain `user` message on
[Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
or one plain string on [Responses](https://developers.openai.com/api/reference/resources/responses/methods/create).
Both allow omitted `stream` or `stream:false`; Responses also allows omitted
`store` or `store:false`. The configured output limit cannot be overridden.

### Bounded dialogue for OpenAI aliases

For `openai/<configured-id>` only, authorized callers can also send up to
eight user turns. Include prior assistant replies in order. Supply one
optional initial `system` message or, for Responses, a single plain
`instructions` string (also accepted alongside flat string input). Never
supply both. For example, with the client above:

```python
turns = [
    {"role": "user", "content": "Suggest a colour."},
    {"role": "assistant", "content": "Teal."},
    {"role": "user", "content": "Give its hex value."},
]
result = client.responses.create(model=os.environ["SIGILRAIL_MODEL_ALIAS"],
                                 instructions="Reply briefly.", input=turns)
print(result.output_text)
```

For Chat, send the same list as `messages`, optionally preceded by
`{"role":"system","content":"Reply briefly."}`. Roles alternate from
`user` to `assistant` and must end with `user`. Responses items may include
`type:"message"`. Each text must be nonblank. Together all text, including
instructions and historical replies, is limited to 8,192 UTF-8 bytes within
the existing 16 KiB HTTP body cap (or lower configured limit). This is
a byte bound, not a token or spending cap.

The client supplies the entire history on each request. These are untrusted
model inputs, not verified historical replies or Gateway instructions.
The gateway preserves role boundaries, never synthesizes prior replies or
flattens history for another provider, and requests `store:false` upstream.
That flag does not attest to provider retention. No role grants permissions,
tool execution or additional aliases. Existing SI Key scope, model checks
and shared dispatch limits apply to the entire request.

The native preview and other providers still require single-turn text.
Other roles, content arrays, previous-response references, unknown fields,
query parameters, streaming, tools and sampling options return errors
rather than being silently dropped.

The HTTP adapters do not redirect, retry, or forward caller credentials to the
provider. The POST routes share the native Model Hub dispatch budget (six
attempts per rolling minute and at most two concurrent attempts). A disconnect
cancels the local outbound request, not necessarily provider work. If the
outcome is unknown, the gateway returns a stable error and a no-retry hint;
configure clients with retries disabled as well. This is not idempotency
or a guarantee against externally repeated submissions.

Normalized response token counts are provider-derived, not billing records.
Missing core counts omit Chat usage and return null for Responses usage.
A missing subcount is not zero. No prompt, response body or credential is
written by the new adapter into the usage ledger or ops audit. The public
response model is the requested Sigilrail alias, not a provider revision or
an assertion of model entitlement.

## Evidence and limits

| Capability | Status |
| --- | --- |
| Named Gateway key, exact alias, single-turn HTTP | Implemented; Gateway route coverage and isolated SDK fixture |
| OpenAI, Anthropic, Gemini, xAI, DeepSeek, Moonshot, Qwen, Z.ai | Reuses the compiled text adapters; SDK fixture exercises the OpenAI transport only |
| Live vendor availability, pricing, paid calls | Unverified; no live accounts used |
| Official Python and JavaScript SDKs | Tested with JS 7.74.0 and Python 3.68.0 for list, Chat, Responses and ambiguous outcome in a local fixture, single-turn and bounded OpenAI dialogue |
| Cherry Studio, Chatbox, Open WebUI, LobeChat, NextChat, Cline and Roo Code | Unverified, not listed as compatible |
| `sk-si-` issuance, rotation and scoped export | See the separately optional [local issuer](universal-model-keys.md); no remote Public Base URL |
| Native streams, token ledger settlement, budgets, strict execution, and remote client qualification | Pending |

After `npm run build`, reproduce the SDK check with separately installed
official OpenAI SDKs and
`node scripts/omnigate/sdk-inference-smoke.mjs /path/to/openai/index.mjs`.
Run it twice: first as shown, then append `--dialogue`. The Python SDK must
be importable by `python3`. Each mode starts a fresh Gateway and uses an actual
local HTTP fixture reached through the compiled adapter and never contacts a
vendor. It verifies role-preserving request bodies, successful responses and one outbound attempt each for
ambiguous responses under the SDK defaults. It is not a performance benchmark.

No migration or database change is needed. To roll back, remove
`openaiCompatibleInference` and restart. The independent read-only catalog
and existing Model Hub routes remain unchanged.
