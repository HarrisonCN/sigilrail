<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/readme-banner-dark.svg">
    <img alt="Sigilrail · Connect. Authorize. Verify." src="assets/brand/readme-banner-light.svg" width="880">
  </picture>
</p>

<h1 align="center">Sigilrail</h1>
<p align="center"><b>One gateway for AI agents and their tools.</b><br>
Route MCP traffic, control what each caller can do, and see what actually ran.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@winstonsayno/mcp-gateway"><img alt="npm stable version" src="https://img.shields.io/npm/v/@winstonsayno/mcp-gateway?label=npm&color=111827"></a>
  <a href="https://github.com/HarrisonCN/sigilrail/releases/latest"><img alt="GitHub release" src="https://img.shields.io/github/v/release/HarrisonCN/sigilrail?label=github&color=111827"></a>
  <a href="https://github.com/HarrisonCN/sigilrail/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/HarrisonCN/sigilrail/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/HarrisonCN/sigilrail/actions/workflows/codeql.yml"><img alt="CodeQL" src="https://github.com/HarrisonCN/sigilrail/actions/workflows/codeql.yml/badge.svg"></a>
  <img alt="Node.js 24 or newer" src="https://img.shields.io/badge/node-%E2%89%A524-0E8C76">
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-111827"></a>
</p>

<p align="center">
  <a href="#quick-start"><b>Quick start</b></a> · <a href="#architecture">Architecture</a> ·
  <a href="#post-quantum-security">Trust roadmap</a> · <a href="docs/README.md">Docs</a> ·
  <a href="https://harrisoncn.github.io/sigilrail/dashboard/">Dashboard demo</a> · <a href="SECURITY.md">Security</a><br>
  <sub>English · <a href="README.zh-CN.md">简体中文</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a></sub>
</p>

<br>

Sigilrail is an open-source gateway for the [Model Context Protocol](https://modelcontextprotocol.io/) (MCP).
Instead of giving every agent direct access to every server, expose one authenticated endpoint. Sigilrail
applies scopes, routes each tool call, rechecks permission against the final target, and records the outcome.
Use `/mcp` for MCP clients, `/api/v1` for applications, or the [A2A bridge](docs/guides/bridges.md) for agent-to-agent traffic.

<table>
  <tr>
    <td width="33%" valign="top">
      <h3>🔌 Connect</h3>
      One endpoint in front of MCP tools, resources and prompts from stdio, Streamable HTTP, legacy SSE and WebSocket upstreams.
    </td>
    <td width="33%" valign="top">
      <h3>🔐 Authorize</h3>
      API keys, JWT and OAuth resource-server flows, with scopes, tenant roles and rate limits. The final target is rechecked after rerouting.
    </td>
    <td width="33%" valign="top">
      <h3>🧾 Verify</h3>
      Health, Prometheus metrics, OpenTelemetry traces, audit metadata and a built-in dashboard show what actually ran.
    </td>
  </tr>
</table>

> [!NOTE]
> **Previously mcp-gateway.** The npm package, CLI, image, config filename and protocol identifiers keep their
> existing names. [Rename and compatibility guide](docs/migration/sigilrail.md).

**Observability:** The opt-in [Agent Token Intelligence](docs/guides/token-intelligence.md) card shows observed model token usage with provenance and missing-data indicators. It does not change billing.

Use the read-only [MCP catalog and tool-contract check](docs/guides/conformance.md#check-the-advertised-tool-contracts) to qualify an AI client’s expected tool names and declared schemas without calling tools.

## Quick start

The optional [Model Hub text preview](docs/guides/model-hub-text-preview.md) supports configured OpenAI, Anthropic, Gemini, Grok, DeepSeek, Kimi, Qwen, and GLM single-turn text on direct loopback. Provider protocol fixtures pass; live accounts are not qualified. An opt-in [encrypted local credential store](docs/guides/model-hub-text-preview.md#optional-encrypted-local-credential-store) keeps the existing provider slots across restart.

The optional [Feature Control Center](docs/guides/feature-control.md) previews protected local metrics changes and can retain the switch across restart when explicitly delegated by the operator.

[Dashboard sign-in and Windows troubleshooting](docs/guides/dashboard-runtime.md) covers the Gateway key, lockout, and safe CSP diagnostics.

[OMNIGATE SDK text inference](docs/guides/omnigate-phase-ii.md) offers named local callers non-streaming Chat Completions and Responses. OpenAI, Gemini and Anthropic support bounded non-streaming Chat and Responses dialogue subsets, including ordered user text parts on both non-streaming SDK formats. Non-streaming Responses and Chat Completions support caller-requested smaller output limits within the effective deployment and SI Key ceiling (see the guide for supported parameter names). [Provider-specific streaming previews](docs/guides/omnigate-phase-ii.md#evidence-and-limits) are enabled per provider and protocol, including OpenAI and Grok Responses. See [Universal API Keys](docs/guides/universal-model-keys.md) for model-scoped local credentials and a confirmed single-request Responses or Chat test with an optional lower output limit; export checked-model Python/TypeScript text examples without embedding the key, including from a saved SI Key after restart. Use [discovery-only setup](docs/guides/universal-model-keys.md#start-with-discovery-and-no-model-grants) before authorizing a model.


For a new local Gateway on supported POSIX storage, [local browser setup](docs/guides/local-browser-setup.md) can create the first administrator without editing a config file. For the two-role local model relay, the [browser setup option](docs/guides/universal-model-keys.md#set-up-a-new-local-relay-without-hand-editing-yaml) generates the two Gateway login keys without printing them. It still needs separate storage roots and exact model IDs.

**Requires Node.js 24+.** Run in a new directory. This first check proves the gateway is up without starting
an upstream. Keep the listener on loopback; configure authentication before exposing it to a network.

### Minimal configuration

**1.** Save as `mcp-gateway.yml`:

```yaml
version: 13
host: 127.0.0.1
port: 4000
servers: []
```

**2.** Validate the file and start the gateway:

```bash
npx --yes @winstonsayno/mcp-gateway validate -c mcp-gateway.yml
npx --yes @winstonsayno/mcp-gateway start -c mcp-gateway.yml
```

**3.** In a second terminal, check that it is up:

```bash
curl -fsS http://127.0.0.1:4000/api/v1/health
```

Then open [the local dashboard](http://127.0.0.1:4000/dashboard).

**Next:** to make your first real tool call, add a server from the [basic example](examples/basic/mcp-gateway.yml)
and connect a client using the [API reference](docs/api-reference.md) or the [client guides](#documentation).
Start with an upstream and directory you trust, not a filesystem-wide share.

## Architecture

<p align="center">
  <img src="assets/brand/architecture.svg" alt="MCP clients enter through Sigilrail. It authenticates and authorizes the caller, applies configured policy, routes the call and re-authorizes the final target before dispatch." width="880">
</p>

| Need | What Sigilrail does |
|---|---|
| **Connect tools** | Aggregates MCP tools, resources and prompts from stdio, Streamable HTTP, legacy SSE and WebSocket upstreams. |
| **Control access** | Supports API keys, JWT and OAuth resource-server flows, with scopes, tenant roles and rate limits. |
| **Govern a call** | Rechecks the final target after rerouting. Configured enforcement modules have explicit failure policies; tool description scanning is opt-in. |
| **Operate the gateway** | Exposes health, Prometheus metrics, OpenTelemetry traces, audit metadata and a built-in dashboard. |

<p align="center">
  <a href="https://harrisoncn.github.io/sigilrail/dashboard/"><b>Open the dashboard demo →</b></a><br>
  <sub>The online demo uses simulated traffic. It is not a live gateway.</sub>
</p>

## Supported versions

**[Sigilrail 18.1.0 stable](https://github.com/HarrisonCN/sigilrail/releases/tag/v18.1.0)** was initially released on GitHub on 2026-12-07. npm and GHCR availability were verified separately on 2026-12-09.

| Channel | Available release |
|---|---|
| **GitHub** | [18.1.0 stable, checksums and provenance](https://github.com/HarrisonCN/sigilrail/releases/tag/v18.1.0); download the tarball and run `npm install -g ./winstonsayno-sigilrail-18.1.0.tgz` for a local-file install. |
| **npm** | `npm install -g @winstonsayno/sigilrail@18.1.0` or install version 18.1.0 of the compatible `@winstonsayno/mcp-gateway` package. Both packages have `latest` set to 18.1.0 at readback. |
| **Container** | [18.1.0 under `ghcr.io/harrisoncn/mcp-gateway`](https://github.com/HarrisonCN/sigilrail/pkgs/container/mcp-gateway/1721636494?tag=18.1.0); pin a digest because aliases need not point to the same image. |
| **Maintained lines** | [Version and support policy](docs/versions.md) |

See the [dated distribution readback](docs/release-18.1.0-distribution.md) for hashes,
aliases, provenance limits and the original GitHub-only exception.

Version 17 was **Released by owner decision; external security review and dedicated-hardware soak not yet performed**.
See the [release gates](docs/release-gates.md) and [v17 migration guide](docs/migrating-to-v17.md).
For Docker, Helm, reverse proxies and deployment hardening, see the [deployment guide](docs/deployment.md).

18.1.0 includes the Phase XXI attribution work. Phase XXIII targets 18.2.0. The strict workload attribution records the Admission and Recovery Anchor costs under the existing security controls. [H2.2 measurements and architecture](docs/perf/h22-strict-attribution.md)

The 18.2.0 candidate can combine two separately authorized Connect or GraphQL originals into one durable Admission commit and one independent Anchor advance. It is opt-in. The lost-response test kills the Gateway before it receives the signed response and verifies that neither operation is dispatched after recovery. [Configuration and recovery](docs/v18/ordered-gateway-admission-xxv.md) · [Measured limits](docs/perf/live-original-group.md)

With local pacing, two 80-offer trials completed 50 and 53 operations at an offered rate of 8/s. The other requests received busy refusals. [Paired measurements](docs/perf/paced-original-groups.md)

## Post-quantum security

The direction is **verifiable trust per connection, per caller and per artifact**. A configured algorithm matters
only if the runtime can support it and the connection actually negotiated it. Sigilrail treats missing evidence as unknown.

| Stage | What is in scope |
|---|---|
| **Testable in 18.0** | Authenticated TLS 1.3 and hybrid key agreement for configured MCP upstreams; strict mode refuses unverified or non-hybrid negotiation. Live evidence expires when the observed socket closes or identity rotates. |
| **Experimental foundations** | Hybrid Ed25519 + ML-DSA signatures; scoped policy resolution; versioned in-memory public pins; offline v2 checkpoint verification with independent pins and optional external anchors. No universal runtime enforcement, distributed key rotation or audit-completeness claim. |
| **Next** | Qualify continuous audit anchoring and make key rotation and revocation consistent across replicas. Then extend reliable evidence one hop at a time to ingress, Redis, Federation, A2A and external services. |

> [!IMPORTANT]
> Hybrid TLS key agreement is not the same as post-quantum certificate authentication. The upstream policy does
> not verify client-to-gateway TLS through an external terminator. There has been **no independent third-party audit**;
> the 18.1.0 GitHub release received a [one-time production qualification exception](docs/release-gates.md#1810-github-only-maintainer-exception). None of the three gates passed, and the exception does not carry forward.

[Phase II design and limits](docs/v18/security-trust-phase2.md) · [PQ TLS configuration](docs/guides/pq-tls.md) ·
[PQ identity](docs/guides/pq-identity.md) · [Threat model](docs/security/threat-model.md)

<details>
<summary><b>Development milestones in source (experimental, opt-in)</b></summary>

<br>

Development source includes an experimental, independently operated hybrid witness. [Deployment, tests and recovery](docs/v18/security-distributed-trust-phase7.md)

An optional TLS witness can attest to an independently pinned Admission catalog. [Reader setup and trust limits](docs/v18/catalog-observation.md)

Phase VIII.1 adds opt-in runtime checks for directly authenticated REST and MCP tool calls. [Scope and limitations](docs/v18/security-runtime-enforcement-phase8.md)

R1.1 extracts a shared final dispatch boundary and adds a runnable non-MCP example. [Architecture and limits](docs/architecture/runtime-execution-r1.md)

### R1.4.3 development milestone

This is an experimental, opt-in runtime for configured loopback Connect JSON and selected GraphQL operations. It verifies hybrid Ed25519 + native ML-DSA-65 proofs and fresh, witnessed workload key status before dispatch.

- [Scoped enrollment and rotation](docs/v18/workload-registration-phase13.md): the Authority issues a short-lived challenge bound to the exact registration request. Tested rotation uses a controlled restart; witnessed revocation blocks the old key.
- [Execution correlation and recovery](docs/v18/workload-execution-evidence.md): signed operation IDs let the owner retrieve known status after losing a response without dispatching again. Status separates dispatch, transport, application, durability, and recorded checkpoint coverage.
- [Witnessed trust continuity](docs/v18/security-runtime-enforcement-phase8.md): replicas can catch up across bounded history gaps. Authorization stays suspended until the current head and a fresh Witness lease are verified.
- [Independent execution witness](docs/v18/execution-witness.md): an independently provisioned witness can sign a checkpoint. The opt-in startup guard can refuse a database that is missing or conflicts with the trusted witnessed prefix.

These paths have local integration coverage. They do not establish remote business outcomes, complete logs, cross-replica exactly-once execution, or hot rotation. The published release and independent audit gates above are unchanged.

</details>

## Documentation

| If you want to… | Start here |
|---|---|
| **Configure** servers, keys and scopes | [Configuration reference](docs/configuration.md) · [Examples](examples) |
| **Connect** a client or an application | [API reference](docs/api-reference.md) · [SDKs](clients) · [LLM tools example](examples/llm-tools) |
| **Run** a deployment | [Docker and Kubernetes](docs/deployment.md) · [Helm chart](deploy/helm/mcp-gateway/README.md) |
| **Secure** it and report a flaw | [Security policy](SECURITY.md) · [Private reporting](https://github.com/HarrisonCN/sigilrail/security/advisories/new) · [Supply chain](docs/security/supply-chain.md) |
| **Upgrade** or find upcoming work | [Roadmap](docs/ROADMAP.md) · [Changelog](CHANGELOG.md) · [Supported versions](docs/versions.md) |
| **Check** performance evidence | [Performance Ledger](docs/perf/ledger.md) |

## Contributing

Start with the [contribution guide](docs/CONTRIBUTING.md). Use a scoped key for ordinary clients and keep operator
access separate: operators can configure commands for stdio servers. Report vulnerabilities privately, not in public issues.

See the [Performance Ledger](docs/perf/ledger.md) for benchmark evidence and the performance review contract.

<br>

<p align="center"><sub><a href="LICENSE">MIT license</a> · HarrisonCN · <i>Connect. Authorize. Verify.</i></sub></p>

Phase XXVII adds an opt-in two-service capacity reservation for the strict Connect and GraphQL group path. [Configuration and recovery](docs/v18/admission-original-reservation.md)
