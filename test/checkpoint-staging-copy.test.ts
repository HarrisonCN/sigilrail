import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { copyDetachedArchive } from '../src/security/execution-admission-archive.js';

it.skipIf(process.platform === 'win32')('copies an exact partial final chunk, refuses existing candidates and live SQLite sidecars', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'checkpoint-copy-'));
  try {
    const src = join(dir, 'retained'), dest = join(dir, 'candidate'), bytes = randomBytes(131073);
    writeFileSync(src, bytes, { mode: 0o600 });
    copyDetachedArchive(src, dest);
    expect(readFileSync(dest)).toEqual(bytes);
    expect(() => copyDetachedArchive(src, dest)).toThrow(/EEXIST/);
    writeFileSync(src + '-journal', '', { mode: 0o600 });
    expect(() => copyDetachedArchive(src, dest + '-next')).toThrow('sidecars');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
