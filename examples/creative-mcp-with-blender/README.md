# Opt-in local Blender scene inventory

This Linux example adds a fixed Blender inventory tool alongside Unity CLI
status and Unreal toolset inventory at `http://127.0.0.1:4071/mcp`. Use it in
place of the [two-editor profile](../creative-mcp-inventory/README.md).
The existing caller key still sees just Unity and Unreal. A separate key
adds `blender__get_scene_inventory`, which returns Blender version, the
active scene's total object count and counts by object type. It takes no
arguments and returns no filenames, object names, geometry, texts or images.

The gateway starts a repository-owned stdio adapter. On each call the
adapter reads the operator's one configured .blend file, makes a private
temporary snapshot and runs a fixed reader in an already installed,
headless Blender. It uses factory settings, auto-execution disabled,
offline mode, one worker thread, a 32 MiB input ceiling, a 10,000-object
ceiling and a five-second Blender timeout. It never writes the configured
scene. Missing or invalid input, timeout, or invalid results return an
unavailable error, not a previous result. This checks a saved scene, not
an open editor or an unsaved change.

## Local setup

1. Use a built Sigilrail source checkout with its locked dependencies and a
   verified Blender executable. This adapter was validated on Linux with
   **Blender 4.3.2**. Set `SIGILRAIL_BLENDER_EXECUTABLE` to its absolute
   path and `SIGILRAIL_BLENDER_SCENE` to a trusted, self-contained, private
   sample .blend file's absolute path. Keep the fixture path under operator
   control, not on a shared or client-writable directory.
2. Keep the original `SIGILRAIL_CREATIVE_INVENTORY_KEY_DIGEST`. Provision
   a different random caller key and give its `sha256:<hex>` digest to
   the local process through `SIGILRAIL_CREATIVE_BLENDER_KEY_DIGEST`.
   Use `node dist/cli.js hash-key` with that key on standard input.
   Keep the original caller keys out of YAML and logs; do not use the global
   `MCP_GATEWAY_API_KEYS` override. Prepare the existing
   [Unity and Unreal connections](../creative-mcp-inventory/README.md#connect-locally)
   separately.

   ```bash
   node dist/cli.js validate --strict -c examples/creative-mcp-with-blender/mcp-gateway.yml
   node dist/cli.js start -c examples/creative-mcp-with-blender/mcp-gateway.yml
   ```

3. Use the same local MCP address with the new key and call
   `blender__get_scene_inventory` with `{}`. Do not add a generic script
   operation or turn off the Blender safety flags.

Keep the gateway on loopback. Blender offline mode is an application
setting, not a kernel network or filesystem sandbox. Use **only a trusted
self-contained sample**, not a download, personal project, or a file
with linked assets. Blender can begin loading links before the reader
rejects them. The adapter does not authorize file reads beyond the sample,
but it cannot sandbox Blender's native parser or local processes.
This is not the [Blender Lab MCP](https://www.blender.org/lab/mcp-server/)
or the [community Blender MCP](https://github.com/ahujasid/mcp-for-blender),
and it does not install or qualify either add-on.

## Verification

The default unit/integration suite checks the shipped profile, credential
separation and generic unavailable response. With
`SIGILRAIL_TEST_BLENDER` set to the absolute path of an already installed
Blender executable, the optional test creates a disposable synthetic scene
and verifies the real Blender + Sigilrail MCP path, the unchanged file
contents and rejection after the scene goes away. Other upstreams use
controlled protocol fixtures. No account, external service, or real
project is part of the test.
