/**
 * Server for Playwright tests: an in-memory database with synthetic items of every format, the
 * built UI (dist/web), and local test images/audio — so end-to-end tests never touch the network.
 * These items are test fixtures, never shown outside tests.
 */
import { serve } from '@hono/node-server';
import { join } from 'node:path';
import { ROOT_DIR } from '../src/config.ts';
import { openDatabase } from '../src/db/index.ts';
import { syncSources } from '../src/db/sources.ts';
import { createApp } from '../src/server/app.ts';

const PORT = Number(process.env.E2E_PORT ?? 4173);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const db = openDatabase(':memory:');
db.prepare('UPDATE sources SET enabled = 0').run();

const sources = [
  ['t-images', 'Test Images', 0.2, 'image'],
  ['t-museum', 'Test Museum', 0.15, 'image'],
  ['t-books', 'Test Library', 0.12, 'document'],
  ['t-films', 'Test Films', 0.1, 'video'],
  ['t-sounds', 'Test Sounds', 0.1, 'audio'],
  ['t-essays', 'Test Essays', 0.12, 'article'],
  ['t-forum', 'Test Forum', 0.1, 'website'],
  ['t-podcast', 'Test Podcast', 0.08, 'audio'],
] as const;
syncSources(
  db,
  sources.map(([id, name, weight]) => ({
    id,
    name,
    homepageUrl: `https://${id}.example/`,
    adapter: 'x',
    kind: 'archive' as const,
    weight,
    trustTier: 2 as const,
    config: {},
  })),
);
db.prepare(`UPDATE sources SET enabled = 1 WHERE id LIKE 't-%'`).run();
const run = Number(
  db.prepare(`INSERT INTO ingestion_runs (source_id, status) VALUES ('t-images', 'success')`).run()
    .lastInsertRowid,
);

const ERAS = [
  ['1650', 'pre-1800'],
  ['c. 1890', '1800-1899'],
  ['1923', '1900-1949'],
  ['1968', '1950-1999'],
  ['2009', '2000-2019'],
  ['2024', '2020+'],
];
const LANGS = ['en', 'te', 'hi', 'de', null];
const insert = db.prepare(`
  INSERT INTO items (source_id, external_id, url, canonical_url, url_hash, title_key, format, title, excerpt, creator,
    date_display, date_precision, era_bucket, region, subject_bucket, language, thumb_url, thumb_w, thumb_h, allow_thumbnail,
    media_url, duration_s, license_code, license_url, community_context, quality_score, run_id)
  VALUES (@source, @ext, @url, @url, @hash, @key, @format, @title, @excerpt, @creator, @date, 'year', @era, @region, @subject,
    @lang, @thumb, @tw, @th, @allow, @media, @dur, @lic, @licUrl, @community, 5, @run)`);
let n = 0;
db.transaction(() => {
  for (const [id, , , format] of sources) {
    for (let i = 0; i < 40; i++) {
      n++;
      const [date, era] = ERAS[n % ERAS.length]!;
      const hasThumb =
        format === 'image' ||
        (format === 'video' && i % 2 === 0) ||
        (id === 't-sounds' && i % 3 === 0);
      const broken = format === 'image' && i === 5; // exercises the image-failure fallback
      insert.run({
        source: id,
        ext: String(n),
        url: `https://${id}.example/items/${n}`,
        hash: `h${n}`,
        key: `k${n}`,
        format,
        title: `${format[0]!.toUpperCase()}${format.slice(1)} number ${n}: a curious thing from ${date}`,
        excerpt:
          i % 4 === 3
            ? null
            : `A short description of item ${n}, in the source's own words, long enough to wrap onto a second line on a phone.`,
        creator: i % 3 === 0 ? null : `Maker ${n % 17}`,
        date: i % 7 === 6 ? null : date,
        era: i % 7 === 6 ? 'unknown' : era,
        region: ['europe', 'south-asia', 'east-asia', 'sub-saharan-africa', 'unknown'][n % 5],
        subject: ['art', 'nature', 'history', 'music-sound', 'unknown'][n % 5],
        lang: LANGS[n % LANGS.length],
        thumb: hasThumb ? `${ORIGIN}/__e2e/img/${broken ? 'missing' : n}.svg` : null,
        tw: hasThumb && i % 2 === 0 ? 800 : null,
        th: hasThumb && i % 2 === 0 ? 600 : null,
        allow: hasThumb ? 1 : 0,
        media: format === 'audio' && i % 2 === 0 ? `${ORIGIN}/__e2e/audio.wav` : null,
        dur: format === 'audio' || format === 'video' ? 90 + n * 7 : null,
        lic: hasThumb ? 'CC BY-SA 4.0' : null,
        licUrl: hasThumb ? 'https://creativecommons.org/licenses/by-sa/4.0/' : null,
        community:
          id === 't-forum'
            ? JSON.stringify({
                community: 'Test Forum',
                threadUrl: `https://t-forum.example/thread/${n}`,
                comments: 120 + n,
              })
            : null,
        run,
      });
    }
  }
})();

const app = createApp(
  db,
  { adminPassword: undefined, isProduction: false },
  { webRoot: join(ROOT_DIR, 'dist', 'web') },
);
app.get('/__e2e/img/:name', (c) => {
  const name = c.req.param('name');
  if (name.startsWith('missing')) return c.text('not found', 404);
  const hue = (parseInt(name, 10) * 47) % 360;
  return c.body(
    `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="hsl(${hue} 45% 55%)"/><circle cx="400" cy="300" r="140" fill="hsl(${(hue + 120) % 360} 45% 70%)"/></svg>`,
    200,
    { 'content-type': 'image/svg+xml' },
  );
});
app.get('/__e2e/audio.wav', (c) => {
  // 30 seconds of silence, 8 kHz mono 8-bit PCM (long enough to still be playing during assertions).
  const samples = 8000 * 30;
  const buf = Buffer.alloc(44 + samples, 128);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(8000, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples, 40);
  return c.body(buf, 200, { 'content-type': 'audio/wav' });
});

serve({ fetch: app.fetch, port: PORT, hostname: '127.0.0.1' }, () =>
  console.log(`e2e server on ${ORIGIN} with ${n} items`),
);
