# Feature Control Center — first increment

Open **Configuration → Feature Control** on a direct IPv4 loopback Gateway.
The page reports a bounded, server-owned feature inventory. Simple view shows
the main runtime controls; Advanced shows dependencies, configuration names,
locked security rows and unavailable features. Modes share one server revision.
The static demo cannot perform configuration writes.

## Inventory and controls

| Feature | Source and control |
| --- | --- |
| Prometheus metrics export | Live `monitor.prometheus` toggle; requires an explicit config API and API-key-protected metrics |
| Model Hub → SDK model catalog → SDK inference → Universal API Keys | Deployment configuration and startup requirements; reports deployment blocks but does not offer a write |
| Native streaming | No generic streaming switch |
| OpenAI Responses single-turn text stream | Deployment-only preview on configured OpenAI connections, requires SDK inference; see [limits](omnigate-phase-ii.md#single-turn-openai-responses-streaming-experimental) |
| Grok Responses single-turn text stream | Deployment-only preview on configured xAI connections, requires SDK inference; see [limits](omnigate-phase-ii.md#single-turn-grok-responses-streaming-experimental) |
| Authentication, authorization, strict admission and trusted audit evidence | Locked. A locked row is not a claim that the deployment has enabled or qualified that capability. |

The full module listing at `GET /api/v1/admin/features` is unchanged. The new
control namespace is mounted on startup for Model Hub, config-API and explicitly managed metrics deployments.
The dashboard page requires a valid operator principal, direct
`http://127.0.0.1:<port>` access and, in a browser, the same origin. Delegated
model keys cannot manage either API. The writable switch also refuses
distributed roles, tenant configurations, GitOps-enforced control and
unprotected metrics. No write can change an auth rule.

## API and operational behavior

- `GET /api/v1/admin/feature-control` lists control manifests, running revision,
  configured/effective state and blockers, without returning credential
  material or complete configuration.
- `GET /api/v1/admin/feature-control/feature/{id}` inspects a known feature.
- `POST /api/v1/admin/feature-control/preview` and `…/apply` accept only a
  strict JSON object with `feature: "prometheus-export"`, a boolean `enabled`
  and the current opaque `revision`. Preview is read-only. The Dashboard
  requires confirmation and leaves the switch at its prior state until
  the server returns the new state.
- The Gateway checks the expected generation again inside the existing reload
  lock. A stale revision yields HTTP 409, including after process restart.
  The existing reload transaction compensates on failure; a successful
  mutation records an ops event naming the operator and setting.
- By default this is a **runtime-only** switch. It does not write YAML, override a
  deployment manager, or persist a staging plan. The file watcher or a later
  full-config reload can replace it. To roll back a successful toggle, preview
  the previous value against a fresh revision and apply it; to persist a change,
  use the normal deployment configuration or explicitly opt in to managed storage below.

The Web UI uses the same Gateway auth as the operator APIs, and its keyboard and
393 px layout smoke verifies the actual authenticated `/metrics` endpoint before
and after confirmation. Cross-module bulk profiles, Provider onboarding/model
switches, native stream accounting, real vendor qualification and publication are not part of this implementation.
See [Universal API Keys](universal-model-keys.md) for the existing opt-in local
SDK credential workflow and compatible clients. Remote base URLs and unsafe
execution or billing toggles have not been opened.

## Optional durable Prometheus setting

By default the switch is still process-only. On a private local POSIX filesystem, an
operator may delegate just the conventional protected `/metrics` route by starting the
gateway with `--managed-metrics-store <absolute-path>`. Omit the **entire** `monitor`
section from the deployment configuration to delegate, including values supplied by
environment interpolation. An explicit `monitor` block takes precedence; the
dashboard does not rewrite it, YAML, environment variables, or any secret. Supported
deployments use literal IPv4 loopback, API-key authentication with
`auth.protect.metrics: true`, `controlPlane.configApi: true`, role `all`,
and no tenancy, federation, proxy trust, shared state store, or enforced GitOps.
The internal management metrics route is unchanged.

Provision a **unique** 32-byte canonical base64url integrity secret via the process's
`SIGILRAIL_MANAGED_METRICS_KEY` environment variable. Keep it separate from the
database. Initialize once in a canonical directory owned by the service user (0700):

```sh
sigilrail init-managed-metrics --store /absolute/private/managed-metrics.sqlite
sigilrail start --config gateway.yaml --managed-metrics-store /absolute/private/managed-metrics.sqlite
```

The existing control page distinguishes persisted values from deployment-owned
effective state and warns before a durable change. The authenticated API exposes
`GET /api/v1/admin/feature-control/history` with the latest 64 revisions (timestamps,
boolean values and store-specific pseudonyms). To undo a change, preview and apply the
inverse using a fresh revision. This records a new change rather than rewriting history.

The SQLite transaction verifies the exact previously committed authenticated snapshot
and writes the new bounded snapshot atomically (`synchronous=EXTRA`). A stale config
generation or store revision does not write. An interrupted or uncertain response
requires a fresh read: do not infer success from the response being lost. A missing,
corrupt, wrong-key or already-open store prevents startup when explicitly requested.
A failed integrity check or ambiguous write quarantines the live store until restart;
the delegated scrape fails closed. Reconnecting to an older, otherwise authentic
backup is **not** detected; this is not an independent rollback witness, a fleet-wide
control plane, or distributed fencing. The HMAC binds the path: do not move the
database or rotate its key by replacing either under a running process. No automatic
migration is performed. To revert to deployment ownership, restart without the CLI
flag; preserve the database and key if the setting may be needed later.

### Restore a retained revision in the Dashboard

For an explicitly delegated durable Prometheus setting, Feature Control lists
retained revisions with a value different from the effective setting. The
page shows the active and saved values separately when a deployment override
takes precedence. An override disables restore without erasing the saved value.
A process-only switch is labeled separately and has no saved history here.

Select a revision, preview the actual change, and confirm. When several
revisions are eligible, **Preview previous revision** selects the immediately
preceding revision only if the Gateway offered it. UTC timestamps are for
display, not ordering. The picker uses the operator snapshot, not the actor
history endpoint. Cancel makes no write; after a conflict refresh and preview
again before confirming. This creates a new revision;
it never rewinds the database, resets its history or alters deployment YAML.
Preview and apply both validate the active configuration revision and ownership.
Expired history, changed state, lost store health or a newly deployment-owned
setting blocks the operation. The history is capped at 64 entries; this is not
a whole-file backup/restore feature.

The same existing `/preview` and `/apply` endpoints accept
`{feature:"prometheus-export", revision, restoreRevision:0}` as an alternative
to a direct `enabled` change. They reject ambiguous requests containing both.
The snapshot includes eligible `managed.restorable` metadata only when enabled
for the current local operator. The established config audit event identifies
the restored revision; the durable store still records the new setting and
actor under the existing authenticated format.

This first ZERO-CONFIG slice is limited to the currently delegated setting.
First-run administrator provisioning, Windows durable storage, general field
ownership, secure backups, Provider and SI Key initialization, and browser
budget configuration are not enabled by this feature.
