import { loadConfig } from '../config.ts';
import { openDatabase } from '../db/index.ts';
import { createHttpClient } from '../http/factory.ts';
import { LinkChecker } from '../links/checker.ts';

const limit = Number(process.argv[2] ?? 20);
if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
  console.error('Usage: npm run check:links -- [count from 1 to 200]');
  process.exit(1);
}
const config = loadConfig();
const db = openDatabase(config.databasePath);
try {
  const checker = new LinkChecker(db, createHttpClient({ ...config, httpCache: false }));
  const results = await checker.tick(limit);
  for (const r of results)
    console.log(
      `#${r.id}: ${r.dead ? 'dead' : r.status === 200 ? 'reachable' : 'retained'} · ${r.status ?? 'unconfirmed'}${r.error ? ` · ${r.error}` : ''}`,
    );
  console.log(
    `Checked ${results.length} due links; ${results.filter((r) => r.dead).length} confirmed dead.`,
  );
} finally {
  db.close();
}
