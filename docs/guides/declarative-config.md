# Declarative config: admin API, `mcp-gateway diff` and `apply`

Manage a running gateway from a config file in git: review the change, then apply it without a restart.

## Admin REST API

Operators only (an API key / token without server, tool or tenant restrictions). Read-only endpoints are always on;
changes need `controlPlane.configApi: true`.

```yaml
controlPlane:
  configApi: true
```

| Endpoint | Description |
|----------|-------------|
| `GET  /api/v1/admin/config` | Running config, secrets shown as `<redacted>` |
| `POST /api/v1/admin/config/validate` | `{ valid, errors? , deprecations? }` for a config body |
| `POST /api/v1/admin/config/diff` | `{ changes: [{ path, change, restart?, before?, after? }] }` |
| `PUT  /api/v1/admin/config[?dryRun=true]` | Validate, diff and hot-apply (needs `controlPlane.configApi`) |
| `POST /api/v1/admin/reload` | Re-read the config file (CLI-started gateways; needs `controlPlane.configApi`) |
| `GET  /api/v1/admin/deprecations` | Deprecated config keys and runtime usages (removed in 3.0) |

- A body is a full config (JSON). Values left as `<redacted>` keep the running value, so `GET` → edit → `PUT` works
  without ever sending secrets back.
- `port` and `host` always come from the running process. Changes to restart-only sections (`audit`, `store`,
  `observability`, `dashboard`, `health`, …) are listed with `restart: true` and take effect after a restart.
- `policy.files` in a body resolve against the running gateway's config directory (the CLI merges them locally).

## CLI

```bash
export MCP_GATEWAY_URL=https://gateway.internal:4000
export MCP_GATEWAY_ADMIN_KEY=...            # operator key

mcp-gateway diff  -c mcp-gateway.yml          # what would change (exit 3 when there are changes)
mcp-gateway diff  -c new.yml --against old.yml  # two files, no gateway needed
mcp-gateway apply -c mcp-gateway.yml --dry-run
mcp-gateway apply -c mcp-gateway.yml          # hot-apply
```

For remote `diff` and `apply`, the CLI validates both explicit `version: 13` and unversioned
files locally, merges policy files, then sends the admin API's schema v13 form for validation
by the Gateway. This does not migrate older files or change the on-disk configuration.

Output:

```
+ servers.github
~ rateLimit: {"windowSeconds":60,"limit":100} → {"windowSeconds":60,"limit":200}
~ audit (restart): …
```

`--json` prints machine-readable output for CI (e.g. post the diff on a pull request, apply on merge).

A refused `apply` still exits 1 and reports the HTTP status on stderr. The CLI uses fixed
diagnostics for recognized responses instead of printing remote error text. A Model Hub cost
policy rejection means no part of the edit was applied: update the deployment configuration
and restart the Gateway. A GitOps refusal requires the signed release workflow instead.
For an unrecognized response, check the running configuration before retrying.

For config directories with environment overlays, signed and approved releases and drift detection, see
[GitOps](gitops.md) (14.7).

## Editing the running configuration without overwriting newer changes

On Gateway instances, an operator's `GET /api/v1/admin/config` returns the
redacted, running configuration and an `ETag` identifying its process lifetime
and runtime generation. The Dashboard submits that exact tag in `If-Match` on
the preview and update. If another change or a process restart invalidates the
tag, the Gateway rejects the write with HTTP 412; the Dashboard retains the
draft and lets the operator explicitly discard it and load the current settings.
A syntax error in the precondition (including a wildcard) returns HTTP 400.

API callers can provide the same header when using `PUT /api/v1/admin/config`
or `POST /api/v1/admin/reload`. Existing clients that omit it retain their
unconditional behavior. Writer configuration, operator authorization,
and enforced GitOps precedence are unchanged. This check is local to a single
Gateway runtime; it does not coordinate replicas or make edits persistent.
The editor doesn't write deployment files. File watchers, restarts and
deployment tooling retain their existing configuration ownership.
