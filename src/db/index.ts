import Database from 'better-sqlite3';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ROOT_DIR } from '../config.ts';
import { syncSources } from './sources.ts';

export type DB = Database.Database;

const MIGRATIONS_DIR = join(ROOT_DIR, 'migrations');

/** Open (creating if needed) the database, apply pending migrations and sync source definitions. */
export function openDatabase(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  registerFunctions(db);
  migrate(db);
  syncSources(db);
  return db;
}

/** 32-bit integer hash (murmur3 finaliser) of (id, salt): a well-mixed, seedable random order. */
export function rankHash(id: number, salt: number): number {
  let h = (Math.imul(id, 0x9e3779b1) ^ salt) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

function registerFunctions(db: DB): void {
  // ORDER BY rank_hash(id, salt) gives each feed session its own shuffled slice of a collection.
  db.function('rank_hash', { deterministic: true }, (id: unknown, salt: unknown) =>
    rankHash(Number(id), Number(salt)),
  );
}

/** Apply numbered .sql files from /migrations that have not run yet. Returns names applied. */
export function migrate(db: DB): string[] {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`);
  const applied = new Set(
    db.prepare('SELECT name FROM schema_migrations').pluck().all() as string[],
  );
  const pending = readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d+_.+\.sql$/.test(f))
    .sort()
    .filter((f) => !applied.has(f));
  for (const file of pending) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    db.transaction(() => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (name) VALUES (?)').run(file);
    })();
  }
  return pending;
}
