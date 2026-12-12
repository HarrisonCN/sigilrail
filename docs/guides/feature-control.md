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
| Native streaming | Unavailable on the SDK inference surface; no switch |
| Authentication, authorization, strict admission and trusted audit evidence | Locked. A locked row is not a claim that the deployment has enabled or qualified that capability. |

The full module listing at `GET /api/v1/admin/features` is unchanged. The new
control namespace is mounted on startup for Model Hub and config-API deployments.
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
- This is a **runtime-only** switch. It does not write YAML, override a
  deployment manager, or persist a staging plan. The file watcher or a later
  full-config reload can replace it. To roll back a successful toggle, preview
  the previous value against a fresh revision and apply it; to persist a change,
  use the deployment's normal configuration source.

The Web UI uses the same Gateway auth as the operator APIs, and its keyboard and
393 px layout smoke verifies the actual authenticated `/metrics` endpoint before
and after confirmation. The following are not part of this first increment:
durable edit history, cross-module bulk profiles, Provider onboarding/model
switches, native stream accounting, real vendor qualification or publication.
See [Universal API Keys](universal-model-keys.md) for the existing opt-in local
SDK credential workflow and compatible clients. Remote base URLs and unsafe
execution or billing toggles have not been opened.
