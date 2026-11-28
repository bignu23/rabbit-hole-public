import { Hono } from 'hono';
import { basicAuth } from 'hono/basic-auth';
import { bodyLimit } from 'hono/body-limit';
import { writeFileSync, renameSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';

/** Exists only until the first real database is installed; not mounted in the normal app. */
export function bootstrapApp(password: string, seed: string) {
  const app = new Hono();
  app.get('/health', (c) => c.text('Waiting for initial content snapshot'));
  app.use('/__setup/import', basicAuth({ username: 'admin', password }));
  app.use('/__setup/import', bodyLimit({ maxSize: 16 * 1024 * 1024 }));
  app.put('/__setup/import', async (c) => {
    if (existsSync(seed)) return c.text('Snapshot already received', 409);
    mkdirSync(dirname(seed), { recursive: true });
    const temporary = seed + '.upload';
    try {
      writeFileSync(temporary, Buffer.from(await c.req.arrayBuffer()), { mode: 0o600 });
      const db = new Database(temporary, { readonly: true, fileMustExist: true });
      try {
        if (db.pragma('integrity_check', { simple: true }) !== 'ok') throw new Error();
        if (
          Number(db.prepare("SELECT count(*) FROM items WHERE status='active'").pluck().get()) < 1
        )
          throw new Error();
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
          if (Number(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()) !== 0)
            throw new Error();
      } finally {
        db.close();
      }
      renameSync(temporary, seed);
      return c.text('Content snapshot received', 201);
    } catch {
      rmSync(temporary, { force: true });
      return c.text('Invalid or non-content-only snapshot', 422);
    }
  });
  app.all('*', (c) => c.text('Initializing content pool', 503));
  return app;
}
