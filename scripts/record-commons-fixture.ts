/**
 * Record real Wikimedia Commons API responses as test fixtures.
 * Usage: npx tsx scripts/record-commons-fixture.ts <name> <pool category> [seed] [limit]
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSearchUrl } from '../src/adapters/wikimedia-commons.ts';
import { ROOT_DIR, loadConfig, userAgent } from '../src/config.ts';

const [name, pool, seed, limit] = process.argv.slice(2);
if (!name || !pool) throw new Error('usage: <name> <pool> [seed] [limit]');
const url = buildSearchUrl(
  {
    pools: [],
    seeds: [],
    seedProbability: 0,
    batchSize: Number(limit ?? 20),
    maxRequests: 1,
    thumbWidth: 800,
  },
  pool,
  seed && seed !== '-' ? seed : null,
);
const res = await fetch(url, { headers: { 'user-agent': userAgent(loadConfig()) } });
if (!res.ok) throw new Error(`HTTP ${res.status}`);
const body = await res.json();
const out = join(ROOT_DIR, 'tests/fixtures/wikimedia-commons', `${name}.json`);
writeFileSync(
  out,
  JSON.stringify(
    { recordedAt: new Date().toISOString(), url, pool, seed: seed ?? null, body },
    null,
    2,
  ),
);
console.log(`wrote ${out}: ${body.query?.pages?.length ?? 0} pages`);
