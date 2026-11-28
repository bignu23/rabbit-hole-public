import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT_DIR } from '../../src/config.ts';
import { openDatabase } from '../../src/db/index.ts';
import { bootstrapApp } from '../../src/server/bootstrap.ts';

const folders: string[] = [];
afterEach(() => {
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), 'rabbit-deployment-'));
  folders.push(d);
  return d;
};
describe('deployment guardrails', () => {
  it('only accepts authenticated, valid, content-only initial snapshots', async () => {
    const folder = dir(),
      source = join(folder, 'source.db'),
      seed = join(folder, 'incoming.db');
    const db = openDatabase(source);
    db.exec(
      "INSERT INTO items(source_id,external_id,url,canonical_url,url_hash,title_key,format,title) VALUES ('wikimedia-commons','test','https://example.test','https://example.test','hash','test','image','Synthetic test artwork')",
    );
    db.close();
    const app = bootstrapApp('test-only', seed);
    const headers = { Authorization: 'Basic ' + Buffer.from('admin:test-only').toString('base64') };
    expect((await app.request('/__setup/import', { method: 'PUT', body: 'invalid' })).status).toBe(
      401,
    );
    expect(
      (await app.request('/__setup/import', { method: 'PUT', headers, body: 'invalid' })).status,
    ).toBe(422);
    expect(existsSync(seed)).toBe(false);
    const bad = new Database(source);
    bad.exec("INSERT INTO visitors(id) VALUES ('private')");
    bad.close();
    expect(
      (await app.request('/__setup/import', { method: 'PUT', headers, body: readFileSync(source) }))
        .status,
    ).toBe(422);
    const clean = new Database(source);
    clean.exec('DELETE FROM visitors');
    clean.close();
    expect(
      (await app.request('/__setup/import', { method: 'PUT', headers, body: readFileSync(source) }))
        .status,
    ).toBe(201);
    expect(existsSync(seed)).toBe(true);
    expect(
      (await app.request('/__setup/import', { method: 'PUT', headers, body: 'other' })).status,
    ).toBe(409);
    expect((await app.request('/api/feed')).status).toBe(503);
  });
  it('content-only snapshot excludes visitors, sessions and private reviews without modifying the source', () => {
    const folder = dir(),
      source = join(folder, 'source.db'),
      target = join(folder, 'content.db');
    const db = openDatabase(source);
    db.exec(
      "INSERT INTO visitors(id) VALUES ('private-marker'); INSERT INTO review_samples(reviewer,pool_size,note) VALUES ('private reviewer',0,'private note')",
    );
    execFileSync(
      process.execPath,
      ['--import', 'tsx', 'src/cli/snapshot.ts', target, '--content-only'],
      { cwd: ROOT_DIR, env: { ...process.env, DATABASE_PATH: source } },
    );
    const copy = new Database(target, { readonly: true });
    for (const table of [
      'visitors',
      'saves',
      'interactions',
      'feed_sessions',
      'review_items',
      'review_samples',
      'rejections',
      'ingestion_runs',
    ])
      expect(copy.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(0);
    expect(db.prepare('SELECT count(*) FROM visitors').pluck().get()).toBe(1);
    copy.close();
    db.close();
  });
  it('snapshots committed WAL data and refuses to overwrite a backup', () => {
    const folder = dir(),
      source = join(folder, 'live.db'),
      target = join(folder, 'snapshot.db');
    const db = new Database(source);
    try {
      db.pragma('journal_mode=WAL');
      db.exec("CREATE TABLE proof(value TEXT); INSERT INTO proof VALUES ('committed WAL data')");
      const args = ['--import', 'tsx', 'src/cli/snapshot.ts', target];
      const env = { ...process.env, DATABASE_PATH: source };
      execFileSync(process.execPath, args, { cwd: ROOT_DIR, env });
      const snapshot = new Database(target, { readonly: true });
      expect(snapshot.prepare('SELECT value FROM proof').pluck().get()).toBe('committed WAL data');
      snapshot.close();
      const again = spawnSync(process.execPath, args, { cwd: ROOT_DIR, env, encoding: 'utf8' });
      expect(again.status).not.toBe(0);
      expect(again.stderr).toContain('destination already exists');
    } finally {
      db.close();
    }
  });
  it('refuses a production boot without admin protection or real seed data', () => {
    const folder = dir(),
      database = join(folder, 'new.db');
    const args = ['--import', 'tsx', 'src/cli/railway-start.ts'];
    const env = {
      ...process.env,
      NODE_ENV: 'production',
      DATABASE_PATH: database,
      ADMIN_PASSWORD: '',
      RAILWAY_SEED_PATH: join(folder, 'absent.db'),
    };
    const unprotected = spawnSync(process.execPath, args, { cwd: ROOT_DIR, env, encoding: 'utf8' });
    expect(unprotected.stderr).toContain('ADMIN_PASSWORD');
    const empty = spawnSync(process.execPath, args, {
      cwd: ROOT_DIR,
      env: { ...env, ADMIN_PASSWORD: 'test-only' },
      encoding: 'utf8',
    });
    expect(empty.stderr).toContain('refusing an empty feed');
    expect(existsSync(database)).toBe(false);
  });
});
