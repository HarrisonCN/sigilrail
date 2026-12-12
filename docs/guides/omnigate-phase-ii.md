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

Use [Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
with one `user` message and a plain string, or [Responses](https://developers.openai.com/api/reference/resources/responses/methods/create)
with one plain input string. Both allow omitted `stream` or `stream:false`;
Responses also allows omitted `store` or `store:false`. Unknown fields,
query parameters, multi-turn input, streaming, system instructions, tool calls
and sampling options return errors rather than being dropped. The configured
provider output limit applies; callers cannot override it in this increment.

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
| Official Python and JavaScript SDKs | Tested with JS 7.74.0 and Python 3.68.0 for list, Chat, Responses and ambiguous outcome in the local fixture |
| Cherry Studio, Chatbox, Open WebUI, LobeChat, NextChat, Cline and Roo Code | Unverified, not listed as compatible |
| `sk-si-` issuance, rotation and scoped export | See the separately optional [local issuer](universal-model-keys.md); no remote Public Base URL |
| Native streams, token ledger settlement, budgets, strict execution, and remote client qualification | Pending |

After `npm run build`, reproduce the SDK check with separately installed
official OpenAI SDKs and
`node scripts/omnigate/sdk-inference-smoke.mjs /path/to/openai/index.mjs`.
The Python SDK must be importable by `python3`. This harness uses an actual
local HTTP fixture reached through the compiled adapter and never contacts a
vendor. It verifies successful responses and one outbound attempt each for
ambiguous responses under the SDK defaults. It is not a performance benchmark.

No migration or database change is needed. To roll back, remove
`openaiCompatibleInference` and restart. The independent read-only catalog
and existing Model Hub routes remain unchanged.
