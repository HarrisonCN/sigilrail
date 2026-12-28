# MCP conformance suite (5.1)

`mcp-gateway conformance <url>` runs black-box checks against any Streamable HTTP MCP endpoint — the gateway's own
`/mcp`, or an upstream server you are about to put behind it:

```bash
npx @winstonsayno/mcp-gateway conformance http://127.0.0.1:8080/mcp -H "Authorization: Bearer $KEY"
npx @winstonsayno/mcp-gateway conformance https://mcp.example.com/mcp --only initialize,tools-list --json
```

Exit code 1 when any check fails. Checks:

| id | What it verifies |
|----|------------------|
| `initialize` | `initialize` at the newest revision returns `protocolVersion`, `serverInfo`, `capabilities` |
| `version-negotiation` | every revision the gateway speaks is accepted; an unknown one is answered with a supported revision |
| `parse-error` / `invalid-request` | malformed JSON → `-32700`; non-JSON-RPC body → `-32600` |
| `ping` / `method-not-found` | `ping` → `{}`; unknown method → `-32601` |
| `notification-202` | notifications are acknowledged with HTTP 202 |
| `tools-list` / `unknown-tool` | tools carry `name` + `inputSchema`; an unknown tool is an error |
| `bad-protocol-header` | an unsupported `MCP-Protocol-Version` header → 400 |
| `unknown-session` | an unknown `Mcp-Session-Id` → 404 |

## Self-test over the admin API

Operators can run the suite against the running gateway: `POST /api/v1/admin/conformance/run` (body
`{ "only": ["initialize"] }` optional; the caller's `Authorization` / `X-Api-Key` is forwarded). `GET
/api/v1/admin/conformance/checks` lists the checks.

## Feature modules

5.1 also introduces **feature modules**: self-contained admin capabilities mounted under `/api/v1/admin/<id>`.
`GET /api/v1/admin/features` lists the modules this gateway runs (id, version introduced, summary, path). Library
users can add their own with `registerFeature({ id, since, summary, mount(router, ctx) })` before starting a gateway.

## Check a caller's exact local tool catalog

For local compatibility profiles, use `check-mcp-tools` to compare what one
AI client credential sees with the tool names you intended to expose. Provide
that credential as `SIGILRAIL_MCP_CLIENT_KEY` for this invocation through your
local secret mechanism. Do not pass keys as CLI arguments.

```bash
sigilrail check-mcp-tools http://127.0.0.1:4071/mcp --expect unity__unity-cli-status unreal__list_toolsets
```

Use `--expect-empty` instead to require no exposed tools. For a profile intended
to expose only tools, add `--expect-tools-only` to either expectation so the
same authenticated caller also checks resource, resource-template and prompt
directory emptiness.

```bash
sigilrail check-mcp-tools http://127.0.0.1:4071/mcp --expect unity__unity-cli-status unreal__list_toolsets --expect-tools-only
```

With this flag, JSON adds `nonemptyCatalogs` (an empty array on a successful
tools-only check). One valid nonempty page suffices to report a mismatch; an
empty page with a continuation, a missing capability, or a malformed response
cannot prove emptiness.
No non-tool identifiers or contents are printed. The check is point-in-time
discovery of those directories, not a proof of later resource read or prompt
invocation authorization.

The command accepts only an explicit `http://127.0.0.1:<port>/mcp` and follows no redirects. By default it
creates one [Streamable HTTP session](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management),
reads the bounded, paginated [tool catalog](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#listing-tools),
and attempts to close that session.

For a Gateway running [MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning),
including a modern-only deployment, use the explicit stateless option:

```bash
sigilrail check-mcp-tools http://127.0.0.1:4071/mcp --stateless --expect unity__unity-cli-status unreal__list_toolsets --expect-tools-only
```

This checks `server/discover` and sends metadata on each bounded list request
instead of opening a session. It never falls back to a legacy handshake or
another revision; a recognized version refusal reports `unsupported-protocol`.
The same pagination, exact list comparison, and aggregate response limits
apply in both modes. Neither calls tools, reads resources or prompts,
or requires an operator key.

Exit **0** means an exact match; **2** means a completed listing differed;
**1** means the check failed or could not complete. JSON reports only requested
names that are missing and a count of extra tools, not their names or schemas.
A partial or invalid catalog never passes. If the gateway changes the
visible catalog during pagination, the check reports `catalog-changed`;
run it again against the new first page. This checks discovery at that
moment, not how the gateway would authorize an invocation later. A missing
tool may reflect an unavailable or changed upstream, a naming change, or the
caller's restricted scope. Do not widen a key just to make a check pass.
