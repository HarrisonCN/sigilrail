// Fixed, local Blender reader; the tool accepts no path or code from callers.
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const reader = fileURLToPath(new URL('./read-scene.py', import.meta.url));
const run = promisify(execFile);
const maxSceneBytes = 32 * 1024 * 1024;
const prefix = 'SIGILRAIL_BLENDER_INVENTORY_V1 ';
const [executable, source, unexpected] = process.argv.slice(2);
if (unexpected !== undefined || !executable || !source || !isAbsolute(executable) ||
    !isAbsolute(source) || extname(source).toLowerCase() !== '.blend') {
  process.stderr.write('Blender inventory requires an absolute executable and an approved .blend path.\n');
  process.exit(2);
}

async function makeSnapshot(target) {
  // One bounded read from the opened descriptor; do not pass the source path
  // to Blender or accept a directory, device, FIFO, or final-component symlink.
  const input = await open(source, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = await input.stat({ bigint: true });
    if (!before.isFile() || before.size < 1n || before.size > BigInt(maxSceneBytes)) {
      throw new Error('Invalid scene input');
    }
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await input.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('Scene changed during read');
      offset += bytesRead;
    }
    const after = await input.stat({ bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new Error('Scene changed during read');
    }
    await writeFile(target, bytes, { mode: 0o400, flag: 'wx' });
  } finally {
    await input.close();
  }
}

function readProjection(stdout) {
  const results = stdout.split(/\r?\n/).filter(line => line.startsWith(prefix));
  if (results.length !== 1) throw new Error('Missing or ambiguous inventory');
  const data = JSON.parse(results[0].slice(prefix.length));
  const types = Object.entries(data?.objectTypes ?? {});
  const integers = n => Number.isSafeInteger(n) && n >= 0 && n <= 10_000;
  if (!Array.isArray(data?.blenderVersion) || data.blenderVersion.length !== 3 ||
      !data.blenderVersion.every(integers) || !integers(data.objectCount) ||
      !data.objectTypes || Array.isArray(data.objectTypes) || typeof data.objectTypes !== 'object' ||
      types.length > 64 || types.some(([name, count]) => !/^[A-Z][A-Z_]{1,39}$/.test(name) ||
        !integers(count) || count === 0) || types.reduce((sum, [, count]) => sum + count, 0) !== data.objectCount) {
    throw new Error('Invalid inventory');
  }
  return { blenderVersion: data.blenderVersion, objectCount: data.objectCount, objectTypes: Object.fromEntries(types) };
}

async function inventory() {
  const temp = await mkdtemp(join(tmpdir(), 'sigilrail-blender-'));
  try {
    const snapshot = join(temp, 'scene.blend');
    await makeSnapshot(snapshot);
    const { stdout } = await run(executable, [
      '--background', '--factory-startup', '--disable-autoexec', '--offline-mode',
      '--threads', '1', '--python-exit-code', '2', snapshot, '--python', reader,
    ], {
      cwd: temp,
      env: { HOME: temp, TMPDIR: temp, LANG: 'C.UTF-8', PATH: '/usr/bin:/bin' },
      shell: false,
      timeout: 5000,
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024,
    });
    return readProjection(stdout);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const unavailable = () => ({ isError: true, content: [{ type: 'text', text: 'Blender inventory unavailable.' }] });
const server = new McpServer({ name: 'sigilrail-blender-inventory', version: '1.0.0' });
let busy = false;
server.registerTool('get_scene_inventory', {
  description: 'Read only Blender version and object counts by type for the approved snapshot.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: z.object({}).strict(),
}, async () => {
  if (busy) return unavailable();
  busy = true;
  try {
    const result = await inventory();
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch {
    // Blender diagnostics can include private paths. Do not return or log them here.
    return unavailable();
  } finally {
    busy = false;
  }
});
await server.connect(new StdioServerTransport());
