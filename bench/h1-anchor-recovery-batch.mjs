/** Compare individual and grouped historical anchoring on a provisioned loopback fixture. */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [out, ...extra] = process.argv.slice(2);
if (!out || extra.length || out.startsWith('-')) {
  console.error('Usage: node bench/h1-anchor-recovery-batch.mjs OUTPUT_JSON');
  process.exitCode = 2;
} else {
  const { status, error } = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run',
    'test/execution-admission-recovery-anchor-xviii.test.ts', '-t', 'batch-experiment', '--reporter=dot'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: 'inherit',
    env: { ...process.env, SIGILRAIL_ANCHOR_BATCH_JSON: resolve(out) },
  });
  if (error) console.error('Could not launch the isolated anchor benchmark:', error.code);
  process.exitCode = status ?? 1;
}
