# Unity and Unreal inventory through one local MCP connection

Give an AI client one Sigilrail endpoint for two narrow operations:

| Exposed tool | Upstream connection | Returns |
| --- | --- | --- |
| `unity__unity-cli-status` | Official Unity CLI MCP over stdio | CLI connection status; it can explain why an Editor is not connected |
| `unreal__list_toolsets` | Unreal Editor 5.9 experimental MCP over local Streamable HTTP | Toolset names and descriptions, not permission to call their tools |

The example does not register either application's general dispatcher, run editor
scripts, read scenes, or automate project edits. It builds on the existing
Gateway; no vendor binary or add-on is installed or bundled.

## Connect locally

1. Use a built Sigilrail checkout with `toolsOnly` support. If Unity CLI is
   installed, verify it is the official executable and supports the documented
   [stdio MCP mode](https://docs.unity.com/en-us/unity-cli/release-notes/2026/june),
   [`--tools` selector](https://docs.unity.com/en-us/unity-cli/release-notes/2026/october)
   and [`unity-cli-status`](https://docs.unity.com/en-us/unity-cli/release-notes/2026/november).
   In your local YAML, use the absolute path to that executable for
   `servers[0].command`. Keep the exact selector. Do not add `--cli-tools`,
   `--tool-groups`, wildcards, a shell, or an installer. The process
   environment disables usage telemetry, crash reports, and automatic update
   checks using [Unity's documented controls](https://docs.unity.com/en-us/unity-cli/data-collection-privacy-controls/turn-off-data-collection).
   These settings do not enforce a network sandbox.
2. Confirm your separately running Unreal Editor 5.9
   [experimental MCP](https://dev.epicgames.com/documentation/unreal-engine/unreal-mcp-in-unreal-editor)
   is already enabled at `127.0.0.1:8000/mcp` with Tool Search on. If only using
   Unreal, use the [standalone example](../unreal-mcp-inventory/README.md)
   instead.
3. Generate a dedicated random client key. Pass it by standard input to
   `node dist/cli.js hash-key`; set `SIGILRAIL_CREATIVE_INVENTORY_KEY_DIGEST`
   to the resulting `sha256:<hex>` value in the gateway process. Keep the
   original key in the MCP client's credential storage and out of the YAML,
   command arguments and logs. Do not use the global `MCP_GATEWAY_API_KEYS`
   override, which replaces the named configuration.

   ```bash
   node dist/cli.js validate --strict -c examples/creative-mcp-inventory/mcp-gateway.yml
   node dist/cli.js start -c examples/creative-mcp-inventory/mcp-gateway.yml
   ```

4. Add only `http://127.0.0.1:4071/mcp` and that caller key as an
   Authorization bearer credential to your local AI client's MCP settings.
   List tools and call either inventory tool with `{}`. If a tool is
   missing, check its upstream's trusted executable or editor setting,
   version, and transport. Do not loosen the scope to troubleshoot.

The gateway uses separate per-server tool allowlists, an exact caller scope
and a default-deny policy. `toolsOnly` blocks upstream resources, prompts and
client callbacks. This is not access control for other local processes or an OS
sandbox. Trust the CLI binary and its runtime context; a status response can
contain local details. Keep both listeners on loopback. Do not expose them
through a tunnel, public listener or reverse proxy.

Before handing the endpoint to another client, use the
[read-only scoped catalog check](../../docs/guides/conformance.md#check-a-callers-exact-local-tool-catalog)
with that client's credential to detect missing or extra tool exposure.

## Verification scope

`test/creative-mcp-inventory.test.ts` loads this exact YAML and tests an official
TypeScript MCP SDK client, the real Gateway, a spawned stdio fixture and a
separate HTTP MCP fixture together. It checks both prefixed names and responses
within one session, excludes other tools, resources and prompts, and checks
that the upstreams do not get the gateway credential or digest. The fixtures
are independently authored, not vendor binaries. Unity/Unreal installations,
vendor authentication and actual editor or project operations are not
qualified by this test. Blender is not part of this profile.

To also read a Figma selection outline under a separate credential, use the
[opt-in Figma profile](../creative-mcp-with-figma/README.md) in place of this
configuration. It uses the same local endpoint and preserves the existing
Unity/Unreal-only key scope.

Use the [opt-in Blender profile](../creative-mcp-with-blender/README.md)
instead to add bounded Blender object counts under a different credential.

Use the [opt-in Godot profile](../creative-mcp-with-godot/README.md) instead
to check an installed Godot version under a separate credential.

Use the [combined local engine profile](../creative-mcp-with-local-engines/README.md)
when the same local AI client needs both Blender scene counts and the Godot version
alongside Unity and Unreal. The original two-editor credential keeps its original scope.
