import type { DB } from '../../src/db/index.ts';
import { syncSources } from '../../src/db/sources.ts';
import { prng, type Candidate } from '../../src/feed/select.ts';

export const FORMATS = ['image', 'article', 'document', 'video', 'audio', 'website'];
export const ERAS = [
  'pre-1800',
  '1800-1899',
  '1900-1949',
  '1950-1999',
  '2000-2019',
  '2020+',
  'unknown',
];
export const REGIONS = [
  'europe',
  'south-asia',
  'east-asia',
  'sub-saharan-africa',
  'latin-america',
  'oceania',
  'unknown',
];
export const SUBJECTS = [
  'art',
  'nature',
  'history',
  'science',
  'music-sound',
  'maps-places',
  'food',
  'unknown',
];

export interface SyntheticSource {
  id: string;
  weight: number;
  size: number;
  /** Restrict this source to these formats (default: any). */
  formats?: string[];
  creators?: string[];
}

/** A reproducible random candidate pool. */
export function syntheticCandidates(sources: SyntheticSource[], seed = 1): Candidate[] {
  const r = prng(seed);
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  const out: Candidate[] = [];
  let id = 1;
  for (const s of sources) {
    for (let i = 0; i < s.size; i++) {
      out.push({
        id: id++,
        sourceId: s.id,
        format: pick(s.formats ?? FORMATS),
        era: pick(ERAS),
        region: pick(REGIONS),
        subject: pick(SUBJECTS),
        creator: s.creators ? pick(s.creators) : `creator-${Math.floor(r() * 10_000)}`,
        quality: Math.floor(r() * 10),
        timesServed: 0,
      });
    }
  }
  return out;
}

export const weightsOf = (sources: SyntheticSource[]) =>
  Object.fromEntries(sources.map((s) => [s.id, s.weight]));

/** Insert synthetic items into a database (bulk, in one transaction). */
export function insertSyntheticItems(db: DB, sources: SyntheticSource[], seed = 1): void {
  db.prepare('UPDATE sources SET enabled = 0').run();
  syncSources(
    db,
    sources.map((s) => ({
      id: s.id,
      name: `Source ${s.id}`,
      homepageUrl: `https://${s.id}.example/`,
      adapter: 'x',
      kind: 'archive' as const,
      weight: s.weight,
      trustTier: 2 as const,
      config: {},
    })),
  );
  db.prepare(`UPDATE sources SET enabled = 1 WHERE id IN (SELECT value FROM json_each(?))`).run(
    JSON.stringify(sources.map((s) => s.id)),
  );
  const run = Number(
    db
      .prepare(`INSERT INTO ingestion_runs (source_id, status) VALUES (?, 'success')`)
      .run(sources[0]!.id).lastInsertRowid,
  );
  const insert = db.prepare(
    `INSERT INTO items (source_id, external_id, url, canonical_url, url_hash, title_key, format, title, creator, era_bucket, region, subject_bucket, quality_score, run_id, date_display)
     VALUES (@source, @ext, @url, @url, @hash, @key, @format, @title, @creator, @era, @region, @subject, @quality, @run, @date)`,
  );
  const candidates = syntheticCandidates(sources, seed);
  db.transaction(() => {
    for (const c of candidates) {
      insert.run({
        source: c.sourceId,
        ext: String(c.id),
        url: `https://${c.sourceId}.example/${c.id}`,
        hash: `h${c.id}`,
        key: `k${c.id}`,
        format: c.format,
        title: `Item ${c.id} from ${c.sourceId}`,
        creator: c.creator,
        era: c.era,
        region: c.region,
        subject: c.subject,
        quality: c.quality,
        run,
        date: c.era === 'unknown' ? null : c.era,
      });
    }
  })();
}

/** A realistic mix: 12 sources, varied weights and sizes, some single-format. */
export const REALISTIC: SyntheticSource[] = [
  { id: 'commons', weight: 0.25, size: 900, formats: ['image'] },
  { id: 'wellcome', weight: 0.15, size: 500, formats: ['image'] },
  { id: 'dli', weight: 0.09, size: 450, formats: ['document'] },
  { id: 'rpm78', weight: 0.06, size: 340, formats: ['audio'] },
  { id: 'aporee', weight: 0.05, size: 330, formats: ['audio'] },
  { id: 'prelinger', weight: 0.05, size: 220, formats: ['video'] },
  { id: 'hn', weight: 0.1, size: 130, formats: ['article', 'website', 'document'] },
  { id: 'pdr', weight: 0.035, size: 120, formats: ['article'] },
  { id: 'kagi', weight: 0.03, size: 130, formats: ['article'] },
  { id: 'iot', weight: 0.02, size: 90, formats: ['audio'] },
  { id: 'himal', weight: 0.025, size: 50, formats: ['article'] },
  { id: 'aeon', weight: 0.02, size: 45, formats: ['article', 'video'] },
];
