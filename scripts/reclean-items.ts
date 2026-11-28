/**
 * Maintenance after improving cleaning rules: re-applies title cleaning (Commons, Internet
 * Archive), language normalisation and excerpt clean-up to items stored before those rules
 * existed, re-detects regions for items still marked unknown, and applies a pool's inferred era
 * (`undatedEra`) to undated items. Safe to re-run.
 */
import { cleanIaTitle } from '../src/adapters/internet-archive.ts';
import { cleanTitle } from '../src/adapters/wikimedia-commons.ts';
import { stripCallToAction } from '../src/ingest/stages/text.ts';
import { loadConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/index.ts';
import { normaliseLanguage } from '../src/ingest/stages/language.ts';
import { detectRegion } from '../src/ingest/stages/geo.ts';
import { parseDate } from '../src/ingest/stages/dates.ts';
import { titleKey } from '../src/ingest/stages/url.ts';
import { syncSources } from '../src/db/sources.ts';
import { SOURCE_DEFINITIONS } from '../src/sources/definitions.ts';
import type { IaConfig } from '../src/adapters/internet-archive.ts';

const db = openDatabase(loadConfig().databasePath);
const rows = db.prepare('SELECT id, source_id, title, language, excerpt FROM items').all() as {
  id: number;
  source_id: string;
  title: string;
  language: string | null;
  excerpt: string | null;
}[];
const update = db.prepare('UPDATE items SET title = ?, language = ?, excerpt = ? WHERE id = ?');
let titles = 0;
let languages = 0;
let excerpts = 0;
db.transaction(() => {
  for (const r of rows) {
    const title =
      r.source_id === 'wikimedia-commons'
        ? cleanTitle(r.title) || r.title
        : r.source_id.startsWith('ia-')
          ? cleanIaTitle(r.title) || r.title
          : r.title;
    const language = normaliseLanguage(r.language);
    const excerpt = r.excerpt ? stripCallToAction(r.excerpt) || null : null;
    if (title !== r.title || language !== r.language || excerpt !== r.excerpt) {
      if (title !== r.title) titles++;
      if (language !== r.language) languages++;
      if (excerpt !== r.excerpt) excerpts++;
      update.run(title, language, excerpt, r.id);
    }
  }
})();
console.log(
  `re-cleaned ${titles} titles, ${languages} language values and ${excerpts} excerpts across ${rows.length} items`,
);

// D12: restore source-owned previews discarded by the old licence gate, without changing rights.
const previews = db
  .prepare(
    `
  UPDATE items SET thumb_url = 'https://archive.org/services/img/' || external_id, allow_thumbnail = 1
  WHERE source_id IN (SELECT id FROM sources WHERE adapter = 'internet-archive')
    AND format IN ('document', 'video', 'audio')
    AND external_id NOT GLOB '*[^a-zA-Z0-9_.-]*'
    AND url = 'https://archive.org/details/' || external_id
    AND (thumb_url IS NULL OR allow_thumbnail = 0)
`,
  )
  .run();
console.log(`enabled ${previews.changes} Internet Archive previews (rights unchanged)`);

// Regions: re-run detection (and the source default) for items still unknown. Never overrides a known region.
syncSources(db);
const defaults = new Map(
  (
    db.prepare('SELECT id, default_region FROM sources').all() as {
      id: string;
      default_region: string | null;
    }[]
  ).map((r) => [r.id, r.default_region]),
);
const unknown = db
  .prepare("SELECT id, source_id, title, excerpt, subjects FROM items WHERE region = 'unknown'")
  .all() as {
  id: number;
  source_id: string;
  title: string;
  excerpt: string | null;
  subjects: string;
}[];
const setRegion = db.prepare('UPDATE items SET region = ? WHERE id = ?');
let regions = 0;
db.transaction(() => {
  for (const r of unknown) {
    const detected = detectRegion({
      title: r.title,
      excerpt: r.excerpt,
      subjects: JSON.parse(r.subjects),
    });
    const region = detected !== 'unknown' ? detected : (defaults.get(r.source_id) ?? 'unknown');
    if (region !== 'unknown') {
      setRegion.run(region, r.id);
      regions++;
    }
  }
})();
console.log(`assigned regions to ${regions} of ${unknown.length} items with unknown region`);

// Inferred eras: undated items from pools that declare one (e.g. 78 rpm discs), labelled as such.
let eras = 0;
for (const def of SOURCE_DEFINITIONS) {
  if (def.adapter !== 'internet-archive') continue;
  const era = (def.config as unknown as IaConfig).pools.find((p) => p.undatedEra)?.undatedEra;
  if (!era) continue;
  const date = parseDate(era.dateText);
  const rows = db
    .prepare('SELECT id, title, creator FROM items WHERE source_id = ? AND date_start IS NULL')
    .all(def.id) as { id: number; title: string; creator: string | null }[];
  const set = db.prepare(
    `UPDATE items SET date_start = ?, date_end = ?, date_precision = ?, date_display = ?, era_bucket = ?, title_key = ?
     WHERE id = ?`,
  );
  db.transaction(() => {
    for (const r of rows) {
      set.run(
        date.start,
        date.end,
        date.precision,
        era.display,
        date.era,
        titleKey(r.title, r.creator, date.start),
        r.id,
      );
      eras++;
    }
  })();
}
console.log(`labelled ${eras} undated items with an inferred era`);
