# Model Hub capability matrix: Phase XXVIII.5

Source baseline: [9bfbe949](https://github.com/HarrisonCN/sigilrail/tree/9bfbe94992e81886a2f4e87873b2ec59f768a15b).
This matrix describes the credential and discovery candidates combined locally on that baseline, not a released version.

| Provider | Fixed preview contract | Implemented | Contract tested | Live tested | Production qualified |
| --- | --- | --- | --- | --- | --- |
| OpenAI | Responses, global | Text | Yes | Not verified | No |
| Anthropic | Messages, global | Text | Yes | Not verified | No |
| Gemini | Developer API GenerateContent, not Vertex | Text | Yes | Not verified | No |
| xAI | Responses, global | Text | Yes | Not verified | No |
| DeepSeek | Chat Completions | Text | Yes | Not verified | No |
| Moonshot | Kimi international Chat Completions | Text | Yes | Not verified | No |
| Qwen | Model Studio Singapore shared compatible Chat | Text | Yes | Not verified | No |
| Z.ai | International standard Chat, not Coding Plan | Text | Yes | Not verified | No |

Text is single-turn, non-streaming and explicitly allowlisted. Contract evidence
comes from isolated Gateway and HTTP fixtures, not a claim about vendor
entitlement, all models in a family, account credentials or billing.

| Feature | Status in this candidate |
| --- | --- |
| Environment reference and temporary managed slots | Implemented; existing behavior retained |
| Authenticated local persistence, one slot per provider | Experimental, default off; SQLite + Gateway restart contract-tested |
| Multi-connection selection, remote Vault/KMS and independent rollback authority | Unsupported in this candidate |
| Dynamic discovery | OpenAI environment-backed slots only; contract tested, not entitlement |
| Live streaming, multi-turn, image, model-generated tool execution | Not part of this candidate |
| Inline normalized usage | Contract tested; not a native-provider ledger write |
| Gate A / B / C for 18.2.0 | Pending; no prior waiver applies |

See the [preview and credential boundaries](model-hub-text-preview.md) and
[production release gates](../release-gates.md).
