# Local Unreal MCP toolset inventory through Sigilrail

Use one Sigilrail MCP connection to ask an already running **Unreal Editor
5.9** instance which toolsets it exposes. This is a local discovery profile,
not an editor controller or scene-reading qualification. The existing
gateway authenticates the client and only forwards the documented
`list_toolsets` tool. It does not expose Unreal's general `call_tool`
dispatcher, other toolset calls, scripts, editors' state changes, or shell
commands. No editor binary, add-on or third-party source ships with this
example.

## Set up an existing local editor

1. On the machine running Sigilrail, confirm the editor's experimental
   [Unreal MCP](https://dev.epicgames.com/documentation/unreal-engine/unreal-mcp-in-unreal-editor)
   is already enabled and listening on its documented loopback address.
   This example expects **Enable Tool Search** to remain on, because that
   mode provides `list_toolsets`. There is no need to enable all toolsets.
   If your editor has a different loopback port or path, edit only its
   upstream URL in your local example.
2. Run this as a dedicated loopback gateway. Generate a strong random
   caller key and keep it in your MCP client's secret storage. Pass it to
   `node dist/cli.js hash-key` over standard input, not as a command-line
   argument. Set the resulting `sha256:<hex>` value as
   `SIGILRAIL_UNREAL_INVENTORY_KEY_DIGEST` in the gateway's local process
   environment or service configuration. The gateway needs only the digest;
   never put the original into the YAML. Do not use the global
   `MCP_GATEWAY_API_KEYS` override, which replaces the named configuration.
3. From an already built Sigilrail source checkout, validate and start:

   ```bash
   node dist/cli.js validate -c examples/unreal-mcp-inventory/mcp-gateway.yml
   node dist/cli.js start -c examples/unreal-mcp-inventory/mcp-gateway.yml
   ```
4. Give your local MCP client **only** `http://127.0.0.1:4070/mcp` and an
   Authorization bearer credential referencing the original caller key. Its tool
   catalog should contain `unreal__list_toolsets`. Invoke it with `{}` to
   get the editor's toolset names and descriptions. If it is absent, check
   the editor instance, plugin, port and Tool Search setting rather than
   broadening the filter. A toolset appearing in the result does not give
   the client permission to invoke any of its tools.

The profile applies exact upstream tool exposure, named caller scope and
a default-deny tool policy. The separate `toolsOnly: true` upstream mode
omits resource and prompt discovery and disables non-tool forwarding and
upstream-requested client callbacks. It does not rely on a tool-provided
annotation or instruction. Use a build that supports `toolsOnly`; do not
remove it to make an older binary accept the example. Do not expose either
port over a public listener, tunnel or unauthenticated proxy. A process on the same host that can independently reach the editor's
own endpoint is outside Sigilrail's protection; do not treat localhost as
an OS-level sandbox.

## What was verified

`test/unreal-mcp-inventory.test.ts` loads this exact YAML and runs the real
Gateway and official TypeScript MCP SDK over local HTTP. Its independently
written Unreal wire-contract fixture offers the documented metadata tool and
an inert stand-in for the generic dispatcher. Only the prefixed inventory
tool is visible and callable; the dispatcher is refused, resources and
prompts are not listed, and an explicit resource read is blocked before
forwarding, including through REST. This does **not** certify a live
Unreal installation, UEFN, older UE versions, or editor tool execution.
Unreal ships separately under [Epic's terms](https://www.unrealengine.com/eula/unreal).

## Other editor paths under evaluation

- **Blender:** [Blender Lab MCP](https://www.blender.org/lab/mcp-server/) is
  [GPL-3.0-or-later](https://projects.blender.org/lab/blender_mcp/src/commit/5181fa06d5c601e910eb680a0012d20d1203b8d5/mcp/manifest.json);
  the cited 1.0.2 manifest uses a local process. The official integration
  requires Blender 5.1+ and a separate add-on/server, and warns that it can
  execute model-generated Python without guarding local data.
  For older releases, the GitHub [community MCP for Blender
  2.6.7](https://github.com/ahujasid/mcp-for-blender/tree/4cae3ff6fd797c89a04a954a27f837d7dbcebc78)
  uses a local stdio server with its own add-on. Its package is GPL-3.0-or-later
  and includes general code execution. It is a candidate for an isolated
  scene-metadata check only, not a recommended installer or a verified
  compatibility claim. Neither Blender server is configured here.
- **Unity:** [Unity's current documentation](https://docs.unity.com/en-us/unity-cli/replace-mcp-server-unity-cli)
  replaces the older Editor assistant MCP with Unity CLI MCP Mode. Unity
  documents the CLI's [stdio connection](https://docs.unity.com/en-us/unity-cli/release-notes/2026/june).
  The [combined Unity and Unreal profile](../creative-mcp-inventory/README.md)
  limits this path to CLI status. Its fixture tests do not qualify a live
  Unity installation. Version-specific community alternatives need separate
  source, license and read-only testing before activation.
