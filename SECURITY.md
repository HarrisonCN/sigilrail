# Security Policy

Sigilrail (formerly mcp-gateway) sits between AI clients and MCP servers and handles authentication, rate limiting and tool-call routing, so security issues in it are taken seriously. Thank you for helping keep it and its users safe.

## Supported Versions

Security fixes are released for the **latest published version** on npm only. Please upgrade to the latest release before reporting, and confirm the issue still reproduces there.

| Version        | Supported |
| -------------- | --------- |
| Latest release | Yes       |
| Older releases | No        |

## Reporting a Vulnerability

**Please do not open a public issue, discussion or pull request for security problems.**

GitHub private vulnerability reporting is enabled for this repository.
Use the [private reporting form](https://github.com/HarrisonCN/sigilrail/security/advisories/new) or follow these steps:

1. Open this repository's **Security** tab.
2. Click **Report a vulnerability**.
3. Fill in the form. This creates a private advisory that only you and the maintainer can see.

Please include as much of the following as you can:

- The affected version (or commit) and your configuration, especially `auth.strategy`, rate-limit settings and `corsOrigins`
- A description of the issue and its impact
- Step-by-step instructions or a minimal proof of concept to reproduce it
- Any suggested fix, if you have one

## What to Expect

Sigilrail is maintained by an individual, so timelines are best effort:

- **Acknowledgement:** within 7 days of your report
- **Initial assessment:** within 14 days, including whether the issue is accepted and its severity
- **Fix and release:** as soon as practical, with a target of 90 days for confirmed issues
- **Disclosure:** once a fix is released, a GitHub Security Advisory is published (with a CVE where appropriate). Reporters are credited in the advisory unless they prefer to stay anonymous.

If you have not received a response within 7 days, please add a comment on your private advisory.

## Scope

In scope, for example:

- Bypassing API key or JWT authentication
- Bypassing or evading per-key or global rate limits
- Tool calls being routed to the wrong MCP server, or reaching tools the caller should not reach
- Leaking secrets, tokens or request data through logs, the request log API, metrics or the dashboard
- Unsafe defaults, including CORS behaviour
- Crashes or resource exhaustion in the gateway that an unauthenticated client can trigger

Out of scope:

- Vulnerabilities in the upstream MCP servers that the gateway connects to (please report those to their maintainers)
- Issues that only occur when a deployment is deliberately insecure, such as exposing `auth.strategy: none` to the public internet
- Vulnerabilities in third-party dependencies that are already publicly known, unless Sigilrail uses them in an exploitable way
- Social engineering, physical attacks, or attacks against other people's deployments

## Testing Guidelines

Please test only against your own local or self-hosted instances. Do not test against deployments you do not own or have explicit permission to test, and do not access, modify or delete other people's data.

## Recommendations for Deployers

- Always enable authentication (`auth.strategy` set to API key or JWT) when the gateway is reachable from outside your machine.
- Set `corsOrigins` to the exact origins you need rather than allowing all origins.
- Keep Sigilrail updated to the latest release.

## Security advisories

Published fixes below are historical reference, not a list of supported releases.
For current disclosure, see [GitHub Security Advisories](https://github.com/HarrisonCN/sigilrail/security/advisories).

| ID | Severity | Fixed in |
| --- | --- | --- |
| MGW-2026-001 | High | 13.1.0, 12.0.1, 10.9.2 |
| MGW-2026-002 | High | 13.1.0 |
| MGW-2026-003 | Medium | 13.1.0 |
| MGW-2026-004 | Medium | 13.1.0 |
| MGW-2026-005 | Medium | 13.1.1, 12.0.2, 10.9.3 |
| MGW-2026-006 | Low | 13.1.1 |
| MGW-2026-007 | High | 13.1.2, 12.0.3, 10.9.4 |
| MGW-2026-008 | Medium | 13.1.2, 12.0.3, 10.9.4 |
| MGW-2026-009 | High | 13.1.3, 12.0.4, 10.9.5 |
| MGW-2026-010 | Medium | 13.1.3, 12.0.4, 10.9.5 |
| MGW-2026-011 | Medium | 13.2.0, 12.0.5, 10.9.6 |
| MGW-2026-012 | Medium | 13.3.0, 12.0.6, 10.9.7 |
| MGW-2026-013 | High | 13.5.0, 12.0.8, 10.9.9 |
| MGW-2026-014 | Low | 13.7.0, 12.0.10, 10.9.11 |
| MGW-2026-015 | Medium | 14.2.0, 13.9.1, 12.0.11, 10.9.12 |
| MGW-2026-016 | Medium | 14.3.0, 13.9.2, 12.0.12, 10.9.13 |
| MGW-2026-017 | Low | 14.4.0, 13.9.3, 12.0.13, 10.9.14 |
| MGW-2026-018 | Low | 14.6.0, 13.9.4, 12.0.14, 10.9.15 |
| MGW-2026-019 | High | 14.7.0, 13.9.5, 12.0.15, 10.9.16 |

## Security assurance and operations

No independent third-party security audit is documented for Sigilrail.
Maintainer review and automated CI checks are not independent audits.

- [Threat model](docs/security/threat-model.md)
- [Incident response](docs/security/incident-response.md)
- [Supply chain integrity and verification](docs/security/supply-chain.md)
