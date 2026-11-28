import { constants, copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import Database from 'better-sqlite3';
import { bootstrapApp } from '../server/bootstrap.ts';
import { loadConfig } from '../config.ts';

// Mount /data before starting. The packaged snapshot seeds an empty volume once only.
const config = loadConfig();
if (!config.isProduction || !config.adminPassword)
  throw new Error('Railway requires NODE_ENV=production and ADMIN_PASSWORD');
if (!existsSync(config.databasePath)) {
  const seed = process.env.RAILWAY_SEED_PATH || '/data/incoming.db';
  if (process.env.RAILWAY_WAIT_FOR_SEED === '1' && !existsSync(seed)) {
    // Railway's volume uploader requires a live service. No feed is served during setup.
    const setup = serve({
      hostname: config.host,
      port: config.port,
      fetch: bootstrapApp(config.adminPassword, seed).fetch,
    });
    console.log('Waiting for initial content snapshot on the persistent volume.');
    let ready = false;
    while (!ready) {
      await setTimeout(2000);
      if (!existsSync(seed)) continue;
      try {
        const probe = new Database(seed, { readonly: true, fileMustExist: true });
        try {
          ready =
            probe.pragma('integrity_check', { simple: true }) === 'ok' &&
            Number(
              probe.prepare("SELECT count(*) FROM items WHERE status='active'").pluck().get(),
            ) > 0;
        } finally {
          probe.close();
        }
      } catch {
        /* Upload is still in progress; don't read an incomplete snapshot. */
      }
    }
    await new Promise<void>((resolve, reject) =>
      setup.close((err) => (err ? reject(err) : resolve())),
    );
  }
  if (!existsSync(seed))
    throw new Error('No persistent database or seed snapshot; refusing an empty feed');
  mkdirSync(dirname(config.databasePath), { recursive: true });
  copyFileSync(seed, config.databasePath, constants.COPYFILE_EXCL);
  console.log('Initialized persistent database from the deployment snapshot.');
}
// The import snapshot contains API metadata too; don't retain an unmaintained second copy.
const incoming = process.env.RAILWAY_SEED_PATH || '/data/incoming.db';
if (existsSync(config.databasePath) && incoming !== config.databasePath)
  rmSync(incoming, { force: true });
await import('../server/main.ts');
