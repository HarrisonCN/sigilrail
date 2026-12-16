import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const fixture = resolve(__dirname, '../experiments/windows-model-storage/sqlite-standard-restart.mjs');
function run(cwd: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [fixture, '--sqlite-control-only', ...args], {
    cwd, maxBuffer: 8_192, encoding: 'utf8', timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  return result;
}

it('keeps the portable SQLite control distinct from Windows qualification', () => {
  const result = run(process.cwd());
  if (process.platform === 'win32') {
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
  } else {
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('clean restart passed; no Windows qualification.');
  }
});

it.skipIf(process.platform === 'win32')('does not silently consume stale journals or repeat a committed revision', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'sigilrail-standard-'));
  const dir = join(cwd, 'model-store');
  const db = join(dir, 'fixture.sqlite');
  try {
    mkdirSync(dir, { mode: 0o700 });
    expect(run(cwd, 'seed').status).toBe(0);
    const original = readFileSync(db);
    for (const suffix of ['-journal', '-wal', '-shm']) {
      writeFileSync(db + suffix, '', { flag: 'wx' });
      expect(run(cwd, 'advance').status).toBe(1);
      unlinkSync(db + suffix);
    }
    expect(run(cwd, 'repeat').status).toBe(1);
    expect(readFileSync(db)).toEqual(original);
    expect(run(cwd, 'advance').status).toBe(0);
    expect(run(cwd, 'advance').status).toBe(1);
    expect(run(cwd, 'verify').status).toBe(1);
    expect(run(cwd, 'repeat').status).toBe(0);
    expect(run(cwd, 'verify').status).toBe(0);
  } finally { rmSync(cwd, { force: true, recursive: true }); }
});

it.skipIf(process.platform === 'win32')('recovers all committed bytes after killing a live SQLite spill writer', () => {
  const journal = resolve(__dirname, '../experiments/windows-model-storage/sqlite-live-journal.mjs');
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', journal], {
    maxBuffer: 8_192, encoding: 'utf8', timeout: 45_000, killSignal: 'SIGKILL',
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stderr).toBe('');
  expect(result.stdout.trimEnd().split('\n').slice(-3)).toEqual([
    'SQLite rollback and close control passed (no NTFS or DPAPI qualification).',
    'Portable prepared journal: two commits, exclusive contention and fresh-process reads passed.',
    'Portable forced spill: interruption, read-only rollback refusal and exact recovery passed.',
  ]);
}, 50_000);
