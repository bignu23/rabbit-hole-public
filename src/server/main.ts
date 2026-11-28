import { LinkChecker } from '../links/checker.ts';
import { serve } from '@hono/node-server';
import { join } from 'node:path';
import { loadConfig, ROOT_DIR } from '../config.ts';
import { openDatabase } from '../db/index.ts';
import { createHttpClient } from '../http/factory.ts';
import { Scheduler } from '../ingest/scheduler.ts';
import { expireVisitors } from '../visitors/store.ts';
import { refreshYoutube, startYoutubeRefresh } from '../adapters/youtube-refresh.ts';
import { createApp } from './app.ts';

const config = loadConfig();
const db = openDatabase(config.databasePath);
// Privacy housekeeping: drop anonymous visitors (and their data) inactive for over a year.
const expired = expireVisitors(db);
if (expired > 0) console.log(`Expired ${expired} inactive anonymous visitor(s).`);
const http = createHttpClient({ ...config, httpCache: false });
// Erase expired API data (including restored snapshots) before opening the HTTP listener.
// No key here: the normal background job refreshes still-eligible data after startup.
await refreshYoutube(db, http);
const linkChecker = new LinkChecker(db, http);
const app = createApp(db, config, { webRoot: join(ROOT_DIR, 'dist', 'web'), linkChecker });
linkChecker.start();
// D11: refresh YouTube data within 25 days and remove anything older than 30, hourly.
const stopYoutubeRefresh = startYoutubeRefresh(db, http, config.youtubeApiKey);

let scheduler: Scheduler | null = null;
if (config.ingestSchedule) {
  scheduler = new Scheduler(db, {
    http,
    contactConfigured: Boolean(config.crawlerContact),
    onRun: (s) =>
      console.log(
        `[ingest] ${s.sourceId} run #${s.runId} ${s.status}: ${s.accepted} accepted, ${s.rejected} rejected, ${s.duplicates} dupes${s.error ? ` — ${s.error}` : ''}`,
      ),
    onError: (id, err) =>
      console.error(`[ingest] ${id}: ${err instanceof Error ? err.message : err}`),
  });
  scheduler.start();
  console.log('Ingestion scheduler running (INGEST_SCHEDULE=1).');
}

serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`Rabbit Hole listening on http://${info.address}:${info.port}`);
  console.log(`Admin: http://${info.address}:${info.port}/admin`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    scheduler?.stop();
    linkChecker.stop();
    stopYoutubeRefresh();
    db.close();
    process.exit(0);
  });
}
