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


For integrations that intentionally expose non-tool directories, add an exact
catalog expectation instead of `--expect-tools-only`:

```bash
sigilrail check-mcp-tools http://127.0.0.1:4071/mcp --expect editor__status --expect-catalog '{"resources":["scene://demo/overview"],"resourceTemplates":["scene://demo/asset/{id}"],"prompts":["editor__describe"]}'
```

This is a synthetic example: use the actual identifiers from your deployment.
`resources`, `resourceTemplates` and `prompts` are optional arrays of literal,
case-sensitive URI, URI-template and exposed prompt names respectively. Omit a
field to leave that directory unchecked; use `[]` to require an empty directory.
At least one field is required, with no more than 64 unique expected identifiers
in total (512 characters per identifier). Supply only non-sensitive identifiers
on the command line; never include private filesystem paths or secrets. The
command does not open or resolve any URI. It checks up to 20 pages and 2,048
entries per selected directory, sharing the existing 1 MiB response budget
and six-second request deadline across all discovery requests.

The `catalogs` result reports only `count`, `missingCount` and `unexpectedCount`
for each selected directory; even unexpected identifiers are never printed.
A same-size list with different identifiers is a mismatch. A directory that
changes during pagination fails with `catalog-changed` rather than returning
partial counts. Checks are sequential point-in-time directory observations,
not an atomic cross-directory snapshot or a grant to retrieve content. The
same behavior applies in stateless mode. Existing tool-only output is unchanged.


### Check the advertised tool contracts

When a creative application or other MCP server upgrades, a same-name tool
can change the parameters or the structured result it advertises.
Add `--expect-tool-schemas` to the exact tool list to compare the
[tool schema metadata](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
seen by the same authenticated caller, without invoking the tools:

```bash
sigilrail check-mcp-tools http://127.0.0.1:4071/mcp --expect editor__status --expect-tools-only --expect-tool-schemas '{"editor__status":{"inputSchema":{"type":"object","additionalProperties":false},"outputSchema":null}}'
```

This example is synthetic; it is not the declared contract of any real
editor. Use the reviewed, non-sensitive schemas for your deployment. The
option accepts a JSON object of at most 64 KiB, keyed only by names already
included in `--expect`. Supply at least one tool, and for each tool supply
`inputSchema`, `outputSchema`, or both. Input expectations are JSON objects
with `type: "object"`; output expectations are JSON objects, or `null` to
require that no output schema is advertised. Omit a field to leave it
unchecked. Names not in the map are checked only as tool names, as before.

The comparison uses parsed JSON values, including schema annotations and
reference strings: object member order does not matter; array order and
individual values do. This is intentionally a declared-contract comparison,
not a semantic JSON Schema compatibility proof, validation of invocation
arguments/results, or assertion that a tool is safe. The check neither
compiles schemas nor resolves `$ref` or any external URLs. Never pass
sensitive schema content or secrets on the command line.

The optional `schemaMismatches` output reports only requested names that
were actually visible and the fields that differ (`inputSchema` and/or
`outputSchema`); it never prints expected or actual schema bodies.
A missing tool remains in `missing`, not `schemaMismatches`; unrequested
tool names remain undisclosed. Schema mismatches return exit 2, and an
incomplete or invalid list returns exit 1 without partial comparison
results. All current page, entry, time and response-byte bounds still
apply. No extra tool invocation or catalog request is needed for schema
comparison. It can be combined with `--expect-tools-only` or
`--expect-catalog` and works for both the legacy handshake and explicit
[stateless revision](https://modelcontextprotocol.io/specification/2026-07-28/server/tools);
expect the schema as shaped for the chosen negotiated protocol, not an
upstream's unadapted schema.
