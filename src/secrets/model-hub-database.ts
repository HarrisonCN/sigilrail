import { closeSync, constants, fsyncSync, lstatSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadSqlite, type SqliteDatabase } from '../monitor/audit.js';
import { databasePath, requireRollbackJournal } from '../security/durable-trust.js';

// This boundary owns physical persistence only. Key custody, authenticated
// schemas and transactions stay in their respective stores. No pluggable
// backend or caller-selected durability, locking, path or size policy.
const limits = { 'provider-vault': 128 * 1024, 'universal-keys': 192 * 1024 } as const;

export function openModelHubDatabase<T extends { clear(): void }>(
  purpose: keyof typeof limits,
  path: string,
  initialize: boolean,
  unavailable: () => Error,
  bind: (db: SqliteDatabase, check: () => void) => T,
): T {
  const limit = limits[purpose];
  const sqlite = loadSqlite();
  if (!sqlite) throw unavailable();
  const file = databasePath(path, initialize), identity = lstatSync(file);
  const check = () => {
    const current = lstatSync(databasePath(file, false));
    if (identity.ino !== current.ino || identity.dev !== current.dev || current.size > limit) throw unavailable();
  };
  check();
  const db = new sqlite.DatabaseSync(file);
  try {
    requireRollbackJournal(db);
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA; PRAGMA busy_timeout = 150; PRAGMA locking_mode = EXCLUSIVE');
    const pageSize = Number(db.prepare('PRAGMA page_size').all()[0]?.page_size);
    if (!Number.isSafeInteger(pageSize) || pageSize < 512 || pageSize > 65536) throw unavailable();
    db.exec('PRAGMA max_page_count = ' + Math.floor(limit / pageSize));
    // Bind synchronously: the store acquires the exclusive lock and checks
    // its authenticated contents before ownership can leave this function.
    const store = bind(db, check);
    if (initialize) {
      const directory = openSync(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
    return store;
  } catch {
    db.close();
    throw unavailable();
  }
}
