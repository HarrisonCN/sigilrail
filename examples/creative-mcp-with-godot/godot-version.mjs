// Fixed, local engine version query. Caller input never reaches the command line.
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const [executable] = process.argv.slice(2);
if (process.argv.length !== 3 || !executable || !isAbsolute(executable)) {
  process.stderr.write('Godot inventory requires the absolute path to the approved executable.\n');
  process.exit(2);
}
const run = promisify(execFile);

// Single documented command; use its own empty working directory and no
// inherited credentials or application configuration.
async function getVersion() {
  const temp = await mkdtemp(join(tmpdir(), 'sigilrail-godot-'));
  try {
    const { stdout } = await run(executable, ['--version'], {
      cwd: temp,
      env: { HOME: temp, TMPDIR: temp, XDG_CACHE_HOME: temp, XDG_CONFIG_HOME: temp, XDG_DATA_HOME: temp,
        PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
      shell: false,
      timeout: 3000,
      killSignal: 'SIGKILL',
      maxBuffer: 4096,
    });
    const text = stdout.trim();
    if (text.length > 96 || !/^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?\.(?:stable|alpha\d*|beta\d*|rc\d*|dev\d*)(?:\.[a-zA-Z0-9_-]+)+$/.test(text)) {
      throw new Error('Unrecognized Godot version');
    }
    return text;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const unavailable = () => ({ isError: true, content: [{ type: 'text', text: 'Godot version unavailable.' }] });
const server = new McpServer({ name: 'sigilrail-godot-version', version: '1.0.0' });
let busy = false;
server.registerTool('get_godot_version', {
  description: 'Read the configured Godot engine version; no project is opened.',
  inputSchema: z.object({}).strict(),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, async () => {
  if (busy) return unavailable();
  busy = true;
  try {
    return { content: [{ type: 'text', text: await getVersion() }] };
  } catch {
    // Diagnostic output can include executable or local paths.
    return unavailable();
  } finally {
    busy = false;
  }
});
await server.connect(new StdioServerTransport());
