# Opt-in local Godot version check

Use this profile in place of the [two-editor inventory profile](../creative-mcp-inventory/README.md).
The endpoint stays at `http://127.0.0.1:4071/mcp`. The original key
keeps only Unity CLI status and Unreal toolset inventory. A separate key adds
`godot__get_godot_version`: no arguments, one engine version string,
no project discovery, project launch, scene editing or scripting.

This repository-owned tool invokes only Godot's
[documented `--version` option](https://docs.godotengine.org/en/stable/tutorials/editor/command_line_tutorial.html)
in a fresh local temporary directory, with a bounded runtime and output.
The name, empty arguments and plain-text version result match the
[public community tool contract](https://github.com/Coding-Solo/godot-mcp/blob/1209744fad78f3998f98c7394fd0f6ef50da5281/src/index.ts#L1226-L1250).
The profile neither needs nor validates that package and is not an official
Godot MCP server. It validates one local engine query, not all builds,
launching projects or other tools.

## Setup

1. Use a built Sigilrail source checkout with its locked dependencies,
   and point `SIGILRAIL_GODOT_EXECUTABLE` at the absolute path to a
   verified, already installed Godot binary. Do not supply a shell or
   a wrapper with a different behavior. The native test uses Godot 4.8
   on Linux. For the other connections, see the
   [base profile](../creative-mcp-inventory/README.md#connect-locally).
2. Keep the existing `SIGILRAIL_CREATIVE_INVENTORY_KEY_DIGEST` and give
   the Godot caller a **different** random key. Configure its digest in
   `SIGILRAIL_CREATIVE_GODOT_KEY_DIGEST`. The hash command
   `node dist/cli.js hash-key` reads the caller key from standard input.
   Keep the key out of configuration and command arguments, and do not use
   the `MCP_GATEWAY_API_KEYS` override.

   ```bash
   node dist/cli.js validate --strict -c examples/creative-mcp-with-godot/mcp-gateway.yml
   node dist/cli.js start -c examples/creative-mcp-with-godot/mcp-gateway.yml
   ```

3. Use the same local MCP address with the new key and call
   `godot__get_godot_version` with `{}`. Missing, timed-out, or unrecognized
   builds report “Godot version unavailable.” No earlier result is returned.

Keep the gateway on loopback. The adapter does not sandbox an executable;
the operator is responsible for selecting the trusted Godot binary.
The test uses the real Gateway and TypeScript MCP SDK with controlled
Unity/Unreal fixtures. Setting `SIGILRAIL_TEST_GODOT` to an absolute path
to Godot enables the native test with an already installed binary. No
project or credentials are required.
