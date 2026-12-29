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
`store` or `store:false`. A non-streaming Responses caller may optionally
request a smaller `max_output_tokens` value; it cannot increase the effective
operator or issued-key ceiling.

### Request-specific Responses output limit

For an already authorized model on the non-streaming `/v1/responses` text
adapter, pass an integer `max_output_tokens` from 16 to 4096. This also applies
to the supported structured text dialogue subsets below. For example:

```python
result = client.responses.create(
    model=os.environ["SIGILRAIL_MODEL_ALIAS"],
    input="Give one concise answer.",
    max_output_tokens=32,
)
```

The Gateway validates the caller's number against the lower of the current
deployment ceiling and any issued SI Key ceiling at final authorized dispatch.
An above-policy request returns HTTP 400 with
`model_output_limit_exceeds_policy` before outbound submission, SI Key
provider-attempt accounting or a budget hold. Ordinary request rate limits
still apply. Invalid numbers return the ordinary
unsupported-request error. If the field is omitted, the previous configured
ceiling remains in force. A successful response echoes the explicit
`max_output_tokens` that was requested and sent.

The eight existing adapters translate the value using their unchanged native
output-limit parameter (`max_output_tokens`, `max_tokens`,
`max_completion_tokens`, or Gemini `generationConfig.maxOutputTokens`). The
setting is not a local tokenizer, a total input/output bound or a guarantee of
vendor metering: reasoning and billable-output semantics vary. In the strict
quoted OpenAI path, the single-attempt quote and authenticated USD, cumulative
Token and rolling-minute Token reservations still use the full deployment
bound, not the smaller caller request. Unknown outcomes and recovery rules
remain unchanged. Responses streaming and the native preview do not accept
this request option.

The controlled Gateway tests exercise all eight existing adapter fields;
separately installed official OpenAI JS and Python SDKs can be tested with
`node scripts/omnigate/sdk-anthropic-chat-smoke.mjs /path/to/openai/index.mjs --anthropic-responses-limit`
or `--gemini-responses-limit` (Python SDK importable by `python3`). No live
vendor account or billing qualification is implied.

### Request-specific Chat Completions output limit

For the existing non-streaming text subset of `/v1/chat/completions`, an
authorized client can also pass integer `max_tokens` (16–4096) for any of the
eight providers. The modern `max_completion_tokens` spelling is additionally
accepted for OpenAI and Moonshot/Kimi aliases, where the adapter has a
corresponding native output/completion control. Supply at most one spelling;
both together are rejected even when equal. The modern completion spelling
is not accepted on the other providers, where the corresponding completion
and reasoning-token semantics are not established. See the upstream
[OpenAI Chat reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/)
and [Kimi Chat reference](https://platform.kimi.ai/docs/api/chat).

```python
reply = client.chat.completions.create(
    model=os.environ["SIGILRAIL_MODEL_ALIAS"],
    messages=[{"role": "user", "content": "Give one concise answer."}],
    max_tokens=32,
)
```

The validated value takes the same immutable projection and final
authorization path as the Responses option above: it must be no greater
than either the current deployment or issued SI Key ceiling. Omitting both
fields preserves the previous default. Above-policy values return
`model_output_limit_exceeds_policy` before a provider attempt or reservation.
Invalid numbers, ambiguous fields and unsupported completion spellings use
the existing unsupported-request error. The Chat completion envelope and
usage reporting are unchanged; the value is sent using the provider's
existing native output parameter, not asserted as a local count, total
input/output cap or unified vendor bill. The strict quoted Responses-only
profile still rejects Chat, regardless of either field. All streaming
requests and native preview calls retain their prior parameter restrictions.

Controlled regression tests check native field mapping and persisted SI Key
limits, including a lower deployment ceiling after restart. For official
OpenAI SDK tests with isolated upstream fixtures, run the smoke script above
with `--anthropic-chat-limit` or `--gemini-chat-limit`. Both modes test
legacy `max_tokens` on that provider and `max_completion_tokens` on OpenAI
through the same scoped SI Key. These tests are not live-account tests.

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

For OpenAI Responses, a `user` item may use one to
eight ordered text parts, e.g.
```json
{"role":"user","type":"message","content":[{"type":"input_text","text":"Offer two colours."},{"type":"input_text","text":"Include their hex values."}]}
```
The adapter preserves these parts in order; their text shares the same total
UTF-8 budget with all other messages and instructions. Historical assistant
and system items remain string-only. This shape remains distinct from flat
input even if it is the only item, so it is refused by the strict
flat-text quote profile. Anthropic and Gemini accept the same typed form on
the non-streaming Responses subset described below. The native preview and
other providers do not accept this Responses shape. The OpenAI streaming
subset uses the same history bounds without a separate `instructions` field.
The non-streaming Chat text parts wire format is described below.

Other roles, images, files, tools, storage, previous-response references,
unknown fields, query parameters and sampling options return errors rather
than being silently dropped.

### Bounded Chat dialogue for Anthropic and Gemini aliases

With an authorized `anthropic/<configured-id>` alias, non-streaming Chat
Completions accepts the same bounded Chat history: an optional
first `system` message, then complete `user`/`assistant` pairs ending
in `user`. Sigilrail sends the leading text as Anthropic's separate `system`
field and preserves the remaining roles and order in `messages`, as documented
for [Anthropic Messages](https://platform.claude.com/docs/en/build-with-claude/working-with-messages#multiple-conversational-turns).
The same 8 KiB UTF-8 total limit and operator-set output cap apply. The
request is stateless in Sigilrail; no prompt or response text enters the
usage ledger. This does not claim what a provider retains.

An authorized `gemini/<configured-id>` alias accepts the same bounded
non-streaming Chat history. The existing pinned Gemini
[generateContent endpoint](https://aistudio.google.com/api-reference/generate-content/generate-content)
receives `user` and `model` roles in `contents`, with optional leading
system text in `systemInstruction`. The client resends the precise history;
this is not provider-side continuation. [Gemini Chat streaming](#bounded-gemini-chat-streaming-experimental)
is a separate opt-in. The non-streaming Responses subset below uses the same native projection.

### Ordered user text parts on non-streaming Chat

For already authorized OpenAI, Anthropic and Gemini aliases, the
[Chat Completions user content-parts format](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/)
is supported for text only. Each `user` message may be a nonblank string
or an ordered array of one to eight nonblank `{"type":"text","text":"..."}`
parts. Use the Chat spelling `text`, not Responses `input_text`.

```python
reply = client.chat.completions.create(
    model=os.environ["SIGILRAIL_MODEL_ALIAS"],
    messages=[
        {"role": "system", "content": "Reply briefly."},
        {"role": "user", "content": [
            {"type": "text", "text": "Suggest a colour. "},
            {"type": "text", "text": "保留文本边界。"},
        ]},
        {"role": "assistant", "content": "Teal."},
        {"role": "user", "content": [{"type": "text", "text": "Give its hex value."}]},
    ],
    max_tokens=32,
)
```

All existing history bounds apply: optional leading string-only system
message, string-only assistant turns, at most eight user turns, 8 KiB total
UTF-8 text across all messages and parts, and the existing 16 KiB HTTP
body cap (or lower operator limit). Whitespace and block order are preserved.
The Gateway translates the validated parts into OpenAI Responses
`input_text`, Anthropic Messages `text` blocks or Gemini
`contents.parts[].text` through the existing native text adapters. The
array is never flattened, including a one-part or one-turn request.

This is not multimodal or function-calling support. Images, files, audio,
custom cache controls, mixed types, extra fields and non-string assistant or
system content remain refused. Streaming Chat and other providers keep
their existing string-only input boundary. The request-specific output
ceiling, scope and rate/concurrency controls remain in effect; strict
quoted Responses-only governance still refuses Chat. No extra storage,
provider calls or retry paths are introduced.

Official OpenAI JS and Python SDK loopback qualification:
`node scripts/omnigate/sdk-anthropic-chat-smoke.mjs /path/to/openai/index.mjs --anthropic-chat-parts`
or `--gemini-chat-parts`. Both exercise Chat user text parts with a smaller
explicit output limit on the selected provider and OpenAI using one
persistent scoped SI Key. These are controlled HTTP fixtures, not live
provider account tests.

<a id="bounded-gemini-responses-dialogue"></a>

### Bounded Anthropic and Gemini Responses dialogue

An explicitly authorized `anthropic/<configured-id>` or `gemini/<configured-id>`
also accepts a non-streaming Responses request with a flat string and optional `instructions`, or a plain
array of alternating user/assistant text turns with an optional leading
system message **or** `instructions`. User messages may be plain strings or
one to eight ordered `input_text` parts. Assistant and system messages remain
string-only. For example:

```python
result = client.responses.create(
    model=os.environ["SIGILRAIL_MODEL_ALIAS"],
    instructions="Reply briefly.",
    input=[
        {"role": "user", "content": "Suggest a colour."},
        {"role": "assistant", "content": "Teal."},
        {"role": "user", "content": [
            {"type": "input_text", "text": "Give its hex value."},
            {"type": "input_text", "text": "Answer in uppercase."},
        ]},
    ],
    store=False,
)
print(result.output_text)
```

The caller resends the complete text history. Anthropic uses the same pinned
[Messages API](https://platform.claude.com/docs/en/api/messages/create) as Chat,
with exact `user`/`assistant` turns in `messages` and optional top-level
`system`. A typed user message maps to separate native `{type:"text",text:...}`
blocks in the original order; string messages remain strings. No API version
change or provider-side stored conversation is made.
The existing pinned Gemini
[GenerateContent method](https://aistudio.google.com/api-reference/generate-content/generate-content)
receives exact `user`/`model` turns and optional `systemInstruction`, mapping
each typed text block to a separate native `parts` entry. Both projections
preserve fragment text and order rather than concatenating it. All fragments,
historical answers and instructions share the same 8 KiB total UTF-8 budget
and at most eight user turns as the Chat subsets.
The Gateway's outer JSON body cap and existing per-key output, RPM, concurrency
and deployment restrictions remain. The `store:false` flag is accepted at the
compatibility surface; this does not assert provider-side retention settings.
Responses streaming for these two providers, typed assistant or system
content, stored-response IDs, tool calls and media are not included. Other providers' supported dialogue shapes are unchanged.

The local qualification tests each use a real encrypted Provider Vault, SI Key store,
Gateway and two loopback HTTP fixtures (Anthropic/OpenAI or Gemini/OpenAI).
They check string and multipart text history, exact credentials and aliases, known and missing usage, unknown transport outcomes
without retry, and denial after revocation and restart. This is not a live
provider account or billing qualification. To exercise the same Responses mode
with separately installed official OpenAI JavaScript and Python SDKs, use
`node scripts/omnigate/sdk-anthropic-chat-smoke.mjs /path/to/openai/index.mjs --gemini-responses-dialogue`
or `--anthropic-responses-dialogue` for string turns; use
`--gemini-responses-parts` or `--anthropic-responses-parts` for typed user
text blocks. The Python SDK must be importable by `python3`. These modes use only isolated
loopback fixtures.

An SI Key can use both native provider and OpenAI aliases if individually granted.
This does not change model grants, the loopback boundary, or the strict
quote profile, which still permits only its specified flat OpenAI
Responses request. [Anthropic Chat streaming](#bounded-anthropic-chat-streaming-experimental)
remains a separate opt-in. Tools, images and other non-text inputs are not enabled.

After building, run `node scripts/omnigate/sdk-anthropic-chat-smoke.mjs /path/to/openai/index.mjs`
with the official JS and Python SDKs installed separately. Add `--gemini-dialogue`
for Gemini instead of Anthropic. Each run validates one real
SI Key against two isolated loopback fixtures, exact native Chat history and
OpenAI text, one usage row per attempt, no replay after unknown outcomes,
limits, and revocation after restart. It makes no live provider calls.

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

<a id="single-turn-openai-responses-streaming-experimental"></a>

## OpenAI Responses streaming (experimental)

Add `openaiResponsesStreaming: true` **under `modelHub`**, alongside the two
opt-ins above and an existing authorized OpenAI connection, then restart.
Omission keeps streaming disabled. This enables a response format for current
authorized model callers, including scoped SI keys; it is not a new identity
or per-key grant. The Feature Control page reports the deployment state for
OpenAI connections. There is no generic streaming switch.

**Dashboard → Model Hub → Text playground:** on the direct local Gateway,
select an authorized OpenAI alias and choose **Stream once**. This sends one
potentially chargeable request using the current named Gateway credential.
It neither issues nor uses a delegated SI key. Ordinary **Send to provider**
stays non-streaming. The extra button requires a supported browser and a
positive per-row transport hint from the existing caller-only onboarding
projection. The hint is not a provider health, pricing or permission check.
The SDK route independently rechecks authorization at request time.

Text is provisional until the Gateway's matching completion **and** a clean
end of the HTTP body. The browser checks the attempt ID, model alias,
event sequence and final text. It reads at most 768 KiB of event data in
2,056 or fewer frames (64 KiB per frame) with at most 32 KiB of JSON-escaped
answer text. **Stop waiting**, leaving the view or changing accounts stops
local consumption. It cannot retract an upstream request. There is no
reconnection, retry or fallback. A broken response can leave partial text
and unknown usage even if the server has already observed an outcome.
The model alias is not evidence of the provider's actual model. This surface
uses the existing SDK usage observation; the browser adds no ledger entry.
The public demo never offers this operation.

Only `POST /v1/responses` accepts this strict subset: a configured
`openai/<model>`, `stream:true` and optional `store:false`. Send a nonblank
string or a caller-supplied text history: one optional leading `system`,
alternating `user`/`assistant` messages ending in `user`, and up to eight
user turns. System and assistant content are strings; each user message
may contain a string or 1–8 `input_text` parts. All texts including the
system message share the 8 KiB UTF-8 bound; the original JSON body and
output limits also apply. For example, a structured input is:

```json
[{"role":"user","content":[{"type":"input_text","text":"Name two colors."},{"type":"input_text","text":"Include their hex values."}]}]
```

This is [manually supplied stateless text history](https://developers.openai.com/api/docs/guides/conversation-state#manually-manage-conversation-state),
not a stored session or a replay of provider output items. It does not
accept top-level `instructions`, a previous response ID, assistant item
IDs or phases, encrypted reasoning, media, tools, query parameters,
Last-Event-ID or resume. The existing text-only output dialect is unchanged;
models that require provider item replay or additional events are not
qualified by this change. For example, with the local client above and
an authorized model (**this can incur a provider charge**):

```python
history = [
    {"role": "system", "content": "Answer briefly."},
    {"role": "user", "content": "Suggest a colour."},
    {"role": "assistant", "content": "Teal."},
    {"role": "user", "content": "What is its hex value?"},
]
stream = client.responses.create(model=os.environ["SIGILRAIL_MODEL_ALIAS"],
                                 input=history, stream=True, store=False)
completed = False
for event in stream:
    if event.type == "response.output_text.delta":
        print(event.delta, end="", flush=True)
    elif event.type == "response.completed":
        completed = True
if not completed:
    raise RuntimeError("Not confirmed; do not replay automatically")
```

The upstream is the same fixed HTTPS Responses endpoint, once, with
`stream:true`, `store:false`, the operator's output cap and original deadline
(including downstream waits). The [event subset](https://developers.openai.com/api/reference/resources/responses/streaming-events/)
requires a created response, optional in-progress event, one assistant
message, one output-text part, ordered deltas and matching done/completed
snapshots. IDs and indices must be consistent. Unexpected event types,
tools, reasoning items, refusals and unsupported shapes stop the preview.
Do not assume every OpenAI model complies. The Gateway emits its own IDs
and sequence numbers; it does not relay raw frames, caller headers,
provider metadata or instructions. Text is streamed **before** the full
answer is known. A suffix that might complete the provider credential is
held across deltas; exact echoes halt the stream. This is not content
moderation or general secret detection.

Before output, failures use normal HTTP errors. After a delta, expect
`error` or a broken stream on failure. SDKs may throw; a clean EOF or
`[DONE]` alone is not success. Disable automatic retries (`max_retries=0`
or `maxRetries:0`). Local cancellation is not proof of provider cancellation.
Scopes and rate limits govern dispatch, not retroactive cancellation of
previously submitted work.

The preview rejects more than 256 KiB of decoded provider body, 2,048
events, 64 KiB of event data, 32 KiB of JSON-escaped answer text or
768 KiB of downstream frames. It pauses provider reads at socket backpressure
instead of dropping deltas. A disconnect aborts the local exchange. An
enabled Token Intelligence ledger queues one observation per attempt.
A valid terminal event **and clean upstream EOF** are required for counts,
even for a reported failure or incomplete response. A timeout or disconnect
before EOF leaves counts unknown (null), even after a provisional terminal
event: a later frame could contradict it. A delivered stream error after
upstream truncation is an unknown outcome, not a client cancellation.
There are no per-delta counts or prices. SQLite retention
is optional; the existing bounded queue can drop observations and reports
drops. This is not a durable billing receipt or budget enforcement.

After building, `node scripts/omnigate/sdk-responses-stream-smoke.mjs /path/to/openai/index.mjs`
uses a local HTTP fixture, not a vendor. With JS 7.74.0 and Python 3.68.0
on PATH it verifies first-delta delivery before upstream completion, the
stream helper's final text and an explicit truncated-stream failure.

Append `--si-key` to exercise the same streaming calls from **real scoped
SI Keys** on supported private POSIX storage. The runner creates a fresh
encrypted Provider Vault and a separate SI Key store. It saves a throwaway
provider key via the manager's actual Gateway API, then issues distinct
one-model keys for the JS and Python SDKs. It checks catalog filtering,
ungranted-model refusal, concurrency and requests-per-minute refusal without
provider dispatch, and one durable usage event per admitted attempt. Revoked
keys remain unusable after restart. The run is a controlled fixture, not a
claim of vendor, third-party GUI client, Windows or remote compatibility. The
existing strict quote profile still refuses streaming; fixture Token
observations are not bills or monetary budget enforcement. Use
`--dialogue` (optionally with `--si-key`) to verify stateless multi-turn text.
Use `--text-parts` (with or without `--si-key`) to verify that both SDKs send
the exact same single turn and ordered parts, including non-ASCII text and
whitespace, through the real streaming adapter.

<a id="single-turn-anthropic-chat-streaming-experimental"></a>

## Bounded Anthropic Chat streaming (experimental)

With SDK catalog and inference enabled and the Anthropic provider configured,
explicitly add `anthropicChatStreaming: true` within `modelHub` and restart
the local Gateway. This switch is separate from OpenAI Responses streaming
and cannot be combined with the strict OpenAI quote profile. The deployment
must already authorize the exact Anthropic alias for the calling identity and
SI Key. This is a local preview; do not use it as a billing control.

Call `POST /v1/chat/completions` with the exact alias and `stream:true`.
Use a nonblank plain-string `user` message or resend the bounded alternating
`user` and `assistant` history ending in `user` (up to eight user turns).
One leading `system` message is optional; the total is at most 8 KiB UTF-8.
The [Messages API](https://platform.claude.com/docs/en/api/messages/create)
receives ordered `messages` and optional top-level `system`. Anthropic assistant
prefill, tool messages, tools, media, resumption and other providers are
not enabled by this flag. `stream_options:{"include_usage":true}` is optional.
The pinned upstream version, provider credential, output cap and timeout
are unchanged.

Sigilrail accepts one text block followed by a supported stop reason and
`message_stop`, then confirms clean EOF. It uses the official
[Anthropic streaming event sequence](https://platform.claude.com/docs/en/build-with-claude/streaming).
A successful response has Chat chunks with `finish_reason:stop`; the
`max_tokens` reason maps to `length`, not a complete answer. A valid
terminal emits `[DONE]`; truncated or unsupported streams do not.
After partial text, check for a terminal indication or a stream error;
never auto-retry a request that might have reached the provider. Local
cancellation closes the local upstream connection, not necessarily
provider work.

When requested, a separate final usage chunk reports normalized counts
only once a valid terminal is confirmed. Missing counts remain null,
not zero or the provider's preliminary start counts. The existing usage
ledger records at most one observation per dispatched attempt and can
drop observations under its bounded queue; it is not billing evidence.
The preview does not qualify every Anthropic model, vendor account or
non-text event shape.

Reproduce with the official JS/Python SDKs using the Anthropic Chat smoke
command above with `--anthropic-dialogue-stream` (or `--stream` for one
turn). Both use controlled loopback fixtures, not a live vendor.

<a id="single-turn-gemini-chat-streaming-experimental"></a>

## Bounded Gemini Chat streaming (experimental)

Enable `modelHub.geminiChatStreaming: true` on an existing Gemini SDK relay
and restart its local Gateway. The switch is independent of the Anthropic
and OpenAI switches. An exact alias must already be authorized, and the
strict OpenAI quote profile does not allow this mode.

Use a configured `gemini/<model-id>` alias and `stream:true` with a
single plain-string `user` message or the same bounded Chat history as in
the non-streaming Gemini endpoint. The caller resends the full alternating
`user` and `assistant` list ending in `user` (up to eight user turns), with
an optional first `system` message, under the same 8 KiB UTF-8 total budget.
Gemini uses
[its Developer API's streaming method](https://aistudio.google.com/api-reference/generate-content/stream-generate-content),
with the stored key in the provider header and the operator's output cap.
The local preview accepts one text candidate and requires `STOP` or
`MAX_TOKENS` plus clean EOF. It does not interpret unsupported non-text,
thought or continuation frames as text or success. Partial text may already
have reached the caller before a later terminal failure.

Set `stream_options:{"include_usage":true}` to receive the final
normalized usage chunk. It uses only the terminal frame, never sums
provisional usage, and does not infer a missing terminal total. Missing
counts remain null. The `MAX_TOKENS` finish maps to `length`, and an
unconfirmed outcome must not be replayed automatically. Canceling the
caller closes the local upstream connection, not necessarily provider work.
This mode has no remote, multimodal or live-vendor qualification and is not
a spending control. The same controlled SDK smoke command with
`--gemini-dialogue-stream` (or `--gemini-stream` for one turn) tests exact
ordered payload, streaming, an unconfirmed outcome, SI Key scope, persisted
Token usage and revocation without vendor calls.

<a id="single-turn-deepseek-chat-streaming-experimental"></a>

## DeepSeek Chat streaming (experimental)

Enable `modelHub.deepseekChatStreaming: true` on an existing DeepSeek SDK
relay and restart its local Gateway. The switch is independent of the other
streaming switches. The SI Key must already authorize the exact alias, and
the strict OpenAI quote profile does not allow this mode.

Send one plain-string `user` message with a configured
`deepseek/<model-id>` alias and `stream:true`. The Gateway uses the existing
[DeepSeek Chat endpoint](https://api-docs.deepseek.com/api/create-chat-completion/)
and operator output cap. It forwards answer text only. Provider reasoning,
tool data, raw errors and private metadata are never relayed or stored as
usage; the ledger uses numeric counts only.

For the exact configured `deepseek/deepseek-flash` and
`deepseek/deepseek-v4-pro` aliases, the same switch also accepts the bounded
plain-string Chat history: alternating `user` and `assistant` messages ending
in `user` (up to eight user turns), an optional leading `system` message, and
at most 8 KiB UTF-8 total. This path always sends the documented
`thinking:{"type":"disabled"}` option so it does not depend on the
provider's default or replay any private reasoning. A nonempty reasoning
chunk or contradictory final reasoning count prevents a confirmed result.
Caller-supplied thinking options, prior reasoning, tools and media are not
accepted. The original single-message request shape is unchanged.
Non-streaming DeepSeek still accepts flat text only.

The stream must deliver one supported `stop` or `length` chunk, then the
provider's `[DONE]` marker and clean EOF. `length` is an incomplete
answer. A bare terminal marker, an error event or a partial response does
not report successful completion. Canceling the caller closes the local
upstream connection; it does not prove that provider-side work stopped.

Use `stream_options:{"include_usage":true}` to receive a separate
normalized Chat usage chunk. The Gateway reads only the confirmed provider
terminal chunk and does not infer a missing terminal total. Unknown usage
stays null; a request with an unknown outcome is not automatically
retried. This preview does not qualify every vendor model or enable tool
execution, remote access or spending controls. Run the controlled SDK smoke
with `--deepseek-dialogue-stream` (or `--deepseek-stream` for one turn).
It verifies both SDKs, the exact outbound payload and an unfinished
stream, without vendor calls.

## Single-turn Kimi Chat streaming (experimental)

Enable `modelHub.moonshotChatStreaming: true` and restart the local Gateway.
Send one plain-string `user` message with `stream:true` to an already authorized
`moonshot/<model-id>` on `/v1/chat/completions`. The existing global
[Moonshot Chat endpoint](https://platform.kimi.ai/docs/api/chat) receives the
operator's `max_completion_tokens` and the existing Gateway-held credential.

The [Kimi stream protocol](https://platform.kimi.ai/docs/guide/utilize-the-streaming-output-feature-of-kimi-api)
separates the finish reason from the final count frame. Sigilrail requires
`stop` or `length`, then `[DONE]` and clean EOF. Only a separate, matching
empty-choices usage frame after the finish may supply counts. Counts in
earlier or choice-level frames are not added. No complete count is inferred
if the final usage frame or total is missing. Request
`stream_options:{"include_usage":true}` for normalized SDK-compatible usage.
Accepted cache read/write and reasoning counts are numeric ledger fields;
hidden reasoning content, tools and raw provider metadata are not forwarded
or stored. Partial visible text can precede a later failure. Cancellation
closes the local upstream connection, not necessarily supplier-side work.
No automatic retry. `length` is incomplete; if no answer was emitted, the
existing JSON incomplete response is used.

This opt-in retains the exact alias, SI Key, local-loopback and budget
boundaries. It does not enable remote use, tools, multimodal inputs, a
session, or live-vendor billing. The SDK smoke above with `--moonshot-stream`
uses Kimi and OpenAI fixtures on one real local SI Key, without vendor calls.

<a id="single-turn-qwen-chat-streaming-experimental"></a>

## Qwen Chat streaming (experimental)

Enable `modelHub.qwenChatStreaming: true`, then restart the local Gateway.
The request is one plain-string `user` message with `stream:true` on
`/v1/chat/completions`, using an exact, pre-authorized `qwen/<model-id>` alias.

The upstream remains the existing
[Singapore DashScope endpoint](https://www.alibabacloud.com/help/en/model-studio/singapore-regional-access-information).
This does not add other regions, workspace-specific credentials, or workspace
discovery. The Gateway supplies the existing Qwen credential and operator
`max_tokens`; neither endpoint nor cap is caller-controlled. Only the text
subset of [Qwen Chat streaming](https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions/)
is handled. Documented null compatibility fields carry no tool action.
Tool payloads, audio, non-text output, opaque reasoning or unsupported
finish reasons are not translated into success. Only answer text is relayed.

For `qwen/qwen-plus` and `qwen/qwen-plus-2025-12-01` only, the same switch
also accepts alternating plain-string `user` and `assistant` history ending
in `user`, with an optional first `system`. No separate turn count or 8 KiB
history-text cap applies to these Qwen dialogues. The full uncompressed JSON
body (including roles, syntax and escapes) still must fit within 16 KiB or
the operator's lower `security.maxBodyBytes` limit. Provider context limits
still apply. This uses the documented non-thinking option
`enable_thinking:false` on the same legacy Singapore DashScope endpoint.
The Gateway rejects prior reasoning content, client thinking overrides,
nonempty upstream reasoning chunks and contradictory reasoning counts
in the separate final usage frame. This does not change legacy one-turn
requests or qualify other Qwen models, workspace hosts or regional plans.
Non-streaming Qwen remains flat text only.

A supported `stop` or `length` finish, `[DONE]` and clean EOF are required.
`length` is incomplete. Only the separate matching final usage frame supplies
counts; missing totals stay null. Request `stream_options:{"include_usage":true}`
to return normalized usage. The Gateway never retries an unknown outcome;
local cancellation does not prove that provider-side work stopped.

This opt-in retains loopback, model scope, rate limits and the strict quote
boundary. It does not qualify every vendor model or imply live-provider
billing. The controlled SDK script above with `--qwen-dialogue-stream`
(or `--qwen-stream` for one turn) uses Qwen and OpenAI on one local SI Key
without vendor calls.

## Single-turn Z.ai Chat streaming (experimental)

Enable `modelHub.zaiChatStreaming: true`, then restart the local Gateway.
Send one plain-string `user` message with `stream:true` through
`/v1/chat/completions` using an exact pre-authorized `zai/<model-id>` alias.

The Gateway uses the existing [Z.ai general Chat API](https://docs.z.ai/api-reference/llm/chat-completion)
with the existing credential and operator `max_tokens`. It does not use or
configure a separate Coding Plan endpoint. As in the
[official streaming format](https://docs.z.ai/guides/capabilities/streaming),
the final choice frame carries both the finish reason and any reported usage.
The stream must deliver `stop` or `length`, `[DONE]`, and clean EOF. Only
answer text is relayed. No hidden reasoning, tool data, raw errors or private
metadata are returned or persisted as usage.

`length` is incomplete. Missing totals stay null; request
`stream_options:{"include_usage":true}` for normalized downstream counts.
This compatibility option is not sent to Z.ai. Cancellation and unknown
outcomes are never automatically retried; stopping the local connection does
not prove supplier work stopped. Existing loopback, authorization, rate and
strict quote boundaries are unchanged.

The controlled SDK script above with `--zai-stream` uses Z.ai and OpenAI
fixtures on one real local SI Key. It does not qualify live accounts, all
models, media, tooling, stored conversations or vendor billing.

## Single-turn Grok Responses streaming (experimental)

Enable `modelHub.xaiResponsesStreaming: true`, then restart the local Gateway.
Send a single flat text `input` with `stream:true` through `/v1/responses`
using an exact pre-authorized `xai/<model-id>` alias. This does not enable
streaming through Chat Completions, structured inputs, or continuation.

The Gateway uses the existing fixed xAI Responses upstream, sends
`store:false` and applies the operator's `max_output_tokens` (visible
answer, not a spending limit). The
[Grok SSE protocol](https://docs.grok.com/developers/model-capabilities/text/streaming)
may send a reasoning item before the answer. The Gateway ignores its
contents, and only relays the assistant's answer text. Reasoning summaries,
opaque reasoning data, tool requests and native provider IDs are neither
relayed nor recorded in the ledger.

An exact completed response and clean EOF are required; a Chat `[DONE]`
sentinel is not a valid Grok Responses ending. Missing counts remain null,
and unknown outcomes are not retried. Cancellation closes the local upstream
connection; it does not prove remote work stopped. Authorization, loopback,
rate limits and the strict quote boundary remain unchanged. The SDK smoke
with `--xai --si-key` uses protected loopback fixtures, not a vendor account.

## Evidence and limits

| Capability | Status |
| --- | --- |
| Named Gateway key, exact alias, single-turn HTTP | Implemented; Gateway route coverage and isolated SDK fixture |
| OpenAI, Anthropic, Gemini, xAI, DeepSeek, Moonshot, Qwen, Z.ai | Reuses the compiled text adapters; bounded local SDK Chat dialogue additionally exercises Anthropic and Gemini |
| Live vendor availability, pricing, paid calls | Unverified; no live accounts used |
| Official Python and JavaScript SDKs | Tested with JS 7.74.0 and Python 3.68.0 for list, Chat, Responses and ambiguous outcome in a local fixture, single-turn and bounded OpenAI dialogue |
| Cherry Studio, Chatbox, Open WebUI, LobeChat, NextChat, Cline and Roo Code | Unverified, not listed as compatible |
| `sk-si-` issuance, rotation and scoped export | See the separately optional [local issuer](universal-model-keys.md); no remote Public Base URL |
| OpenAI Responses stream | Single-turn text preview, controlled SDK and local Chromium fixtures only |
| Text playground | After building, run <code>node scripts/omnigate/playground-stream-smoke.mjs /path/to/playwright/index.mjs</code> with Chromium installed. Verifies visible text before final output, interruption, cancellation, timeout, account/navigation changes and one observation per attempt against a loopback fixture. |
| Anthropic Chat stream | Opt-in bounded plain-text dialogue; controlled SI Key, SDK and cancellation tests |
| Gemini Chat stream | Opt-in bounded plain-text dialogue; controlled SI Key, SDK, usage and cancellation tests |
| Gemini / Anthropic Responses dialogue | Bounded non-streaming text history with ordered user text parts; controlled SI Key, JS 7.74.0/Python 3.68.0 SDKs, exact role/usage and restart tests |
| DeepSeek Chat stream | Opt-in answer text; non-thinking dialogue for two exact aliases; controlled SI Key, SDK, usage, redaction and cancellation tests |
| Kimi Chat stream | Opt-in single-turn answer text preview; controlled SI Key, SDK, usage, redaction and cancellation tests |
| Qwen Chat stream | Opt-in Singapore endpoint preview; non-thinking dialogue for two exact aliases; controlled SI Key, SDK, usage and cancellation tests |
| Z.ai Chat stream | Opt-in single-turn general API preview; controlled SI Key, SDK, usage and cancellation tests |
| Grok Responses stream | Opt-in single-turn text preview; controlled SI Key, SDK, usage and cancellation tests |
| Other providers’ Chat streams, budget settlement, strict execution and remote client qualification | Pending |

After `npm run build`, reproduce the SDK check with separately installed
official OpenAI SDKs and
`node scripts/omnigate/sdk-inference-smoke.mjs /path/to/openai/index.mjs`.
Run it as shown, with `--dialogue`, or with `--text-parts` for the
ordered `input_text` form. The Python SDK must
be importable by `python3`. Each mode starts a fresh Gateway and uses an actual
local HTTP fixture reached through the compiled adapter and never contacts a
vendor. It verifies role-preserving request bodies, successful responses and one outbound attempt each for
ambiguous responses under the SDK defaults. It is not a performance benchmark.

No database migration is needed. Remove `openaiResponsesStreaming` and
restart to disable streaming. To disable SDK inference, first remove its
dependent SI key and streaming configuration, then remove
`openaiCompatibleInference` and restart. The independent read-only catalog
and existing Model Hub routes remain unchanged.
