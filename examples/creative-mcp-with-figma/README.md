# Opt-in Figma desktop metadata through the creative MCP endpoint

Use this configuration **instead of**, not alongside, the
[Unity and Unreal profile](../creative-mcp-inventory/README.md). It keeps the
same endpoint, `http://127.0.0.1:4071/mcp`. Figma is not enabled in the
original configuration. Adding this upstream does not extend an existing
caller key's access.

| Caller key | Tools visible and callable through the same endpoint |
| --- | --- |
| Existing `creative-inventory` | `unity__unity-cli-status`, `unreal__list_toolsets` |
| Separate `creative-figma-metadata` | `figma__get_metadata`, `unity__unity-cli-status`, `unreal__list_toolsets` |

## Use an authorized sample file

1. Set up your already installed Unity CLI and running Unreal Editor as
   described in the [base profile](../creative-mcp-inventory/README.md#connect-locally).
   Keep Unity's explicit status-only arguments. Use the absolute path to the
   trusted executable.
2. On the same machine, use a **non-sensitive sample Figma Design file** in
   your personally authorized Figma desktop session. Enable the
   [official desktop MCP in Dev Mode](https://developers.figma.com/docs/figma-mcp-server/local-server-installation/).
   Figma documents its local address as `http://127.0.0.1:3845/mcp` and
   requires a qualifying seat and plan. This profile does not use Figma's
   remote MCP, pass OAuth credentials, or change Figma settings.
3. Keep the existing digest environment variable and provision a **distinct**
   random key for Figma access. Use `node dist/cli.js hash-key` with that key
   on standard input and configure its digest as
   `SIGILRAIL_CREATIVE_FIGMA_KEY_DIGEST`; do not store the caller key in YAML.
   Only give the Figma-enabled key to the client authorized to see the sample
   metadata. Do not use the global `MCP_GATEWAY_API_KEYS` override.

   ```bash
   node dist/cli.js validate --strict -c examples/creative-mcp-with-figma/mcp-gateway.yml
   node dist/cli.js start -c examples/creative-mcp-with-figma/mcp-gateway.yml
   ```

4. Use the original Sigilrail endpoint in the local AI client with the desired
   credential. For the Figma-enabled caller, select a frame in the sample
   Figma file and ask for its outline through
   [`get_metadata`](https://developers.figma.com/docs/figma-mcp-server/tools-and-prompts/#get_metadata).
   Figma describes the response as a lightweight XML outline. Do not
   activate screenshots, design context, asset downloads, write tools, or
   a generic dispatcher to troubleshoot a missing tool.

## Limits

The allowlist is a **tool** restriction, not a Figma file, node or tenant
access policy. Sigilrail does not inspect selection intent, sanitize layer
names, or guarantee a particular file is selected. An AI client may send
returned metadata to its model provider. Use only a sample file containing
information you are prepared to share with that client. Keep both services
on loopback and do not tunnel them or place a public reverse proxy in front
of either. Other local processes can reach Figma directly, outside this
gateway's controls.

## Verification scope

`test/creative-mcp-inventory.test.ts` routes from the official TypeScript MCP
SDK through the real Gateway to three controlled upstreams, including an
independent HTTP fixture that returns a static sample XML outline. It proves
the old key still sees only Unity and Unreal; the new key sees all three
names in one MCP session. Other Figma tools, resources and prompts remain
inaccessible, and the MCP bearer is not sent to Figma. No Figma account,
actual desktop editor, private design, or vendor service is involved.
