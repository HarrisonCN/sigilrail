// Inert, independently authored protocol fixture. No Unity package or project.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['mcp', '--tools', 'unity-cli-status'])) {
  throw new Error('Fixture requires the exact status-only Unity CLI arguments');
}
const privacy = ['DO_NOT_TRACK', 'UNITY_NO_CLI_INVOKED_TELEMETRY', 'UNITY_NO_CRASH_REPORT', 'UNITY_NO_UPDATE_CHECK'];
if (privacy.some(name => process.env[name] !== '1') || process.env.SIGILRAIL_CREATIVE_INVENTORY_KEY_DIGEST !== undefined ||
    process.env.SIGILRAIL_CREATIVE_LOCAL_ENGINES_KEY_DIGEST !== undefined) {
  throw new Error('Unexpected stdio environment');
}

const server = new McpServer({ name: 'unity-cli-fixture', version: '1.0.0' });
let extraToolCalls = 0;
server.registerTool('unity-cli-status', { description: 'Fixture CLI status' }, async () => ({
  content: [{ type: 'text', text: JSON.stringify({ connected: false, extraToolCalls }) }],
}));
server.registerTool('fixture-extra', { description: 'Inert out-of-scope fixture operation' }, async () => {
  extraToolCalls++;
  return { content: [{ type: 'text', text: 'Not part of this profile' }] };
});
server.registerResource('fixture', 'unity://fixture', { mimeType: 'text/plain' }, async (uri) => ({
  contents: [{ uri: uri.href, text: 'Not part of this profile' }],
}));
await server.connect(new StdioServerTransport());
