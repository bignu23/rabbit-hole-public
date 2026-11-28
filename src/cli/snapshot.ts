import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadConfig } from '../config.ts';

const target = process.argv[2];
if (!target) throw new Error('Usage: node --import tsx src/cli/snapshot.ts <new-backup.db>');
const path = resolve(target);
if (existsSync(path)) throw new Error('Snapshot destination already exists; choose a new filename');
mkdirSync(dirname(path), { recursive: true });
const db = new Database(loadConfig().databasePath, { readonly: true, fileMustExist: true });
try {
  await db.backup(path);
  const snapshot = new Database(path, { fileMustExist: true });
  try {
    if (process.argv.includes('--content-only')) {
      // Operate only on the snapshot, never the source database. VACUUM removes deleted bytes.
      snapshot.pragma('secure_delete = ON');
      snapshot.exec(`
        DELETE FROM saves; DELETE FROM interactions; DELETE FROM visitors;
        DELETE FROM feed_sessions; DELETE FROM review_items; DELETE FROM review_samples;
        DELETE FROM rejections;
        UPDATE items SET run_id=NULL, times_served=0;
        DELETE FROM ingestion_runs;
        VACUUM;
      `);
    }
    if (snapshot.pragma('integrity_check', { simple: true }) !== 'ok')
      throw new Error('Snapshot failed integrity check');
    console.log('Consistent SQLite snapshot created and integrity checked.');
  } finally {
    snapshot.close();
  }
} finally {
  db.close();
}
