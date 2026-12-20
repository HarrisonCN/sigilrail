# Four creative tools through one local MCP connection

Use this opt-in Linux configuration instead of the
[two-editor profile](../creative-mcp-inventory/README.md) when one AI
client needs both local engine probes as well as Unity and Unreal.
Add **one** MCP address to the client: `http://127.0.0.1:4071/mcp`.
Give it the newly scoped bearer credential. A different, existing
two-editor credential can still use the same address without gaining
access to Blender or Godot.

| Exposed MCP tool | What it returns |
| --- | --- |
| `unity__unity-cli-status` | Unity CLI connection status via official stdio MCP. |
| `unreal__list_toolsets` | Toolset metadata from the local Unreal Editor 5.9 MCP. No general dispatcher is exposed. |
| `blender__get_scene_inventory` | Version and counts by object type for one approved saved .blend file. No names, geometry, screenshots or caller-selected paths. |
| `godot__get_godot_version` | The installed Godot engine version. No project is opened. |

## Set up the endpoint

1. Use a built Sigilrail source checkout with its locked dependencies.
   Keep the example directories together: this profile reuses the
   existing [Blender](../creative-mcp-with-blender/README.md) and
   [Godot](../creative-mcp-with-godot/README.md) adapters without copying
   them. Set `SIGILRAIL_BLENDER_EXECUTABLE` and
   `SIGILRAIL_GODOT_EXECUTABLE` to the absolute paths of approved,
   already installed binaries. Set `SIGILRAIL_BLENDER_SCENE` to the
   absolute path of an operator-owned, self-contained sample .blend file,
   not a download, personal project, or file with linked assets.
2. Follow the [Unity and Unreal setup](../creative-mcp-inventory/README.md#connect-locally).
   Keep the exact Unity tool selector and use the absolute path of its
   trusted executable. Unreal Tool Search must be enabled on the existing
   loopback server. This profile does not install or start either editor.
3. Keep the two-editor digest in `SIGILRAIL_CREATIVE_INVENTORY_KEY_DIGEST`.
   Generate a separate random key for the combined client and pass
   it by standard input to `node dist/cli.js hash-key`. Set
   `SIGILRAIL_CREATIVE_LOCAL_ENGINES_KEY_DIGEST` to its `sha256:<hex>`
   digest. Keep raw credentials out of YAML, arguments, and logs; do not
   set the global `MCP_GATEWAY_API_KEYS` override.

   ```bash
   node dist/cli.js validate --strict -c examples/creative-mcp-with-local-engines/mcp-gateway.yml
   node dist/cli.js start -c examples/creative-mcp-with-local-engines/mcp-gateway.yml
   ```

4. With the new bearer key in local client credential storage, list the
   four names above. Use `{}` when invoking a listed tool. The
   [read-only catalog check](../../docs/guides/conformance.md#check-a-callers-exact-local-tool-catalog)
   can verify the exact set with the client's key via
   `SIGILRAIL_MCP_CLIENT_KEY` without invoking tools.

The profile uses loopback, exact per-key and per-server allowlists,
and default-deny policy. It does not expose shell, scripts, editor
actions, resource reads or prompts. Do not expose it publicly. The local
engine adapters are not OS sandboxes; missing samples or engines do
not return earlier results. Figma desktop remains an independent
[opt-in profile](../creative-mcp-with-figma/README.md), not a tool this
key can call.

## Verification

The combined test uses the real Gateway and an official TypeScript MCP SDK
client. It checks the original two-tool scope and the exact four-tool scope
in separate authenticated sessions at the same endpoint. Linux native
verification uses Blender 4.3.2 on a generated scene and Godot 4.8, set via
`SIGILRAIL_TEST_BLENDER` and `SIGILRAIL_TEST_GODOT` respectively. Without
those binaries, CI checks the adapters' unavailable results. Unity and
Unreal are separately authored protocol fixtures, not editor, project,
vendor account or full SDK qualifications. The two local probes do not
install or certify any third-party MCP add-ons.
