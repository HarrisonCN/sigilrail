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

Report privately through GitHub:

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
