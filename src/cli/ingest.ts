/**
 * Usage:
 *   npm run ingest -- <source-id> [--max=200]
 *   npm run ingest -- --all
 *   npm run ingest -- --list
 */
import { parseArgs } from 'node:util';
import { loadConfig } from '../config.ts';
import { openDatabase } from '../db/index.ts';
import { createHttpClient } from '../http/factory.ts';
import { runIngestion, type RunSummary } from '../ingest/pipeline.ts';
import { refreshYoutube } from '../adapters/youtube-refresh.ts';
import { dueSources, recoverInterruptedRuns } from '../ingest/scheduler.ts';
import type { SourceRecord } from '../ingest/types.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    all: { type: 'boolean', default: false },
    due: { type: 'boolean', default: false },
    list: { type: 'boolean', default: false },
    max: { type: 'string' },
    verbose: { type: 'boolean', short: 'v', default: false },
  },
});

const config = loadConfig();
const db = openDatabase(config.databasePath);
const sources = db.prepare('SELECT * FROM sources ORDER BY id').all() as SourceRecord[];

if (values.list || (!values.all && !values.due && positionals.length === 0)) {
  console.log('Sources:');
  for (const s of sources) {
    console.log(
      `  ${s.id.padEnd(24)} ${s.enabled ? 'enabled ' : 'disabled'} ${s.disabled_reason ?? ''}`,
    );
  }
  console.log(
    '\nRun: npm run ingest -- <source-id>   |   --all   |   --due (sources whose interval has elapsed)',
  );
  process.exit(0);
}

if (!config.crawlerContact) {
  console.warn(
    'Note: CRAWLER_CONTACT is not set in .env. Some sources (Wikimedia) throttle unidentified clients,\n' +
      'so this run will be deliberately slow (~1 request every 6.5 s).\n',
  );
}

const targets = values.all
  ? sources.filter((s) => s.enabled).map((s) => s.id)
  : values.due
    ? dueSources(db).map((s) => s.id)
    : positionals;
if (values.due) recoverInterruptedRuns(db);
const http = createHttpClient(config);
let failed = false;

for (const id of targets) {
  console.log(`→ ${id}`);
  let summary: RunSummary;
  try {
    summary = await runIngestion(db, id, {
      http,
      maxCandidates: values.max ? Number(values.max) : undefined,
      contactConfigured: Boolean(config.crawlerContact),
      onLog: (line) => {
        if (values.verbose || line.startsWith('run_failed')) console.log(`  ${line}`);
        else if (/^(commons|ia|wellcome|hn|4chan|youtube)_request|^sitemap_child|^feed/.test(line))
          process.stdout.write('.');
      },
    });
  } catch (err) {
    console.error(`  ✗ ${err instanceof Error ? err.message : err}`);
    failed = true;
    continue;
  }
  process.stdout.write('\n');
  const s = summary;
  console.log(
    `  ${s.status === 'success' ? '✓' : s.status === 'partial' ? '~' : '✗'} run #${s.runId}: ${s.requests} requests, ${s.fetched} fetched, ` +
      `${s.accepted} accepted, ${s.rejected} rejected, ${s.duplicates} duplicates` +
      (s.error ? `\n    ${s.status === 'partial' ? 'warning' : 'error'}: ${s.error}` : ''),
  );
  if (s.status === 'failed') failed = true;
}

// D11: every ingest (including cron `--due` runs) also keeps YouTube data within 30 days.
const yt = await refreshYoutube(db, http, { key: config.youtubeApiKey });
if (yt.refreshed || yt.removed || yt.expired || yt.errors.length)
  console.log(
    `YouTube 30-day refresh: ${yt.refreshed} refreshed, ${yt.removed} removed, ${yt.expired} expired` +
      (yt.errors.length ? ` (errors: ${yt.errors.join('; ')})` : ''),
  );

const total = db.prepare("SELECT COUNT(*) FROM items WHERE status = 'active'").pluck().get();
console.log(`\nActive items in pool: ${total}`);
db.close();
process.exit(failed ? 1 : 0);
