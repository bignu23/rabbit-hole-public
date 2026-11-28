import type { DB } from '../db/index.ts';
import { buildFeedPage } from '../feed/service.ts';

/**
 * Discovery-quality review (PRODUCT.md §9, requirement F20).
 *
 * A sample is the first 50 cards of a fresh feed session — exactly what a new visitor would
 * see — taken without counting as exposure. The reviewer rates each item; metrics are computed
 * against the approved targets (decision D7). Items store a snapshot of what was shown, so later
 * changes to the pool (re-cleaning, dead links) don't rewrite past evaluations.
 */

export const SAMPLE_SIZE = 50;

export interface ItemSnapshot {
  title: string;
  url: string;
  sourceId: string;
  sourceName: string;
  kind: string;
  format: string;
  dateDisplay: string | null;
  dateStart: string | null;
  era: string;
  region: string;
  excerpt: string | null;
  thumbnail: string | null;
}

export interface ReviewItem {
  position: number;
  itemId: number;
  snapshot: ItemSnapshot;
  interesting: boolean | null;
  unfamiliar: boolean | null;
  lowQuality: boolean | null;
  broken: boolean | null;
  repetitive: boolean | null;
  /** Reviewer's judgement; null means "use the region-based default". */
  outsideUs: boolean | null;
  note: string | null;
  ratedAt: string | null;
}

export interface Sample {
  id: number;
  reviewer: string;
  createdAt: string;
  poolSize: number;
  note: string | null;
  items: ReviewItem[];
}

export interface Ratings {
  interesting: boolean;
  unfamiliar: boolean;
  lowQuality: boolean;
  broken: boolean;
  repetitive: boolean;
  outsideUs: boolean | null;
  note: string | null;
}

/** Region-based default for "primarily about / from outside the US": unknown stays unknown. */
export function defaultOutsideUs(region: string): boolean | null {
  if (!region || region === 'unknown') return null;
  return region !== 'north-america';
}

export function createSample(db: DB, reviewer: string): number {
  const name = reviewer.trim().slice(0, 80);
  if (!name) throw new Error('reviewer name is required');

  // A fresh feed session, read without counting as exposure, until 50 cards.
  const ids: number[] = [];
  let session: string | undefined;
  for (let page = 0; page < 10 && ids.length < SAMPLE_SIZE; page++) {
    const p = buildFeedPage(db, { session, shuffle: page === 0, countExposure: false });
    session = p.session;
    for (const card of p.items)
      if (ids.length < SAMPLE_SIZE && !ids.includes(card.id)) ids.push(card.id);
    if (p.exhausted) break;
  }
  if (ids.length === 0) throw new Error('the feed is empty — ingest some content first');

  const rows = db
    .prepare(
      `SELECT i.id, i.title, i.url, i.format, i.date_display, i.date_start, i.era_bucket, i.region, i.excerpt,
              CASE WHEN i.allow_thumbnail = 1 THEN i.thumb_url END AS thumb, s.id AS source_id, s.name AS source_name, s.kind
       FROM items i JOIN sources s ON s.id = i.source_id WHERE i.id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(ids)) as Record<string, any>[];
  const byId = new Map(rows.map((r) => [r.id as number, r]));
  const poolSize = db
    .prepare("SELECT COUNT(*) FROM items WHERE status = 'active'")
    .pluck()
    .get() as number;

  return db.transaction(() => {
    const sampleId = Number(
      db
        .prepare('INSERT INTO review_samples (reviewer, pool_size) VALUES (?, ?)')
        .run(name, poolSize).lastInsertRowid,
    );
    const insert = db.prepare(
      'INSERT INTO review_items (sample_id, position, item_id, snapshot) VALUES (?, ?, ?, ?)',
    );
    ids.forEach((id, i) => {
      const r = byId.get(id)!;
      const snapshot: ItemSnapshot = {
        title: r.title,
        url: r.url,
        sourceId: r.source_id,
        sourceName: r.source_name,
        kind: r.kind,
        format: r.format,
        dateDisplay: r.date_display,
        dateStart: r.date_start,
        era: r.era_bucket,
        region: r.region,
        excerpt: r.excerpt,
        thumbnail: r.thumb ?? null,
      };
      insert.run(sampleId, i + 1, id, JSON.stringify(snapshot));
    });
    return sampleId;
  })();
}

const bool = (v: unknown): boolean | null => (v === null || v === undefined ? null : Boolean(v));

export function getSample(db: DB, id: number): Sample | null {
  const s = db.prepare('SELECT * FROM review_samples WHERE id = ?').get(id) as
    Record<string, any> | undefined;
  if (!s) return null;
  const items = (
    db
      .prepare('SELECT * FROM review_items WHERE sample_id = ? ORDER BY position')
      .all(id) as Record<string, any>[]
  ).map((r): ReviewItem => ({
    position: r.position,
    itemId: r.item_id,
    snapshot: JSON.parse(r.snapshot) as ItemSnapshot,
    interesting: bool(r.interesting),
    unfamiliar: bool(r.unfamiliar),
    lowQuality: bool(r.low_quality),
    broken: bool(r.broken),
    repetitive: bool(r.repetitive),
    outsideUs: bool(r.outside_us),
    note: r.note,
    ratedAt: r.rated_at,
  }));
  return {
    id: s.id,
    reviewer: s.reviewer,
    createdAt: s.created_at,
    poolSize: s.pool_size,
    note: s.note,
    items,
  };
}

export function rateItem(db: DB, sampleId: number, itemId: number, r: Ratings): boolean {
  const res = db
    .prepare(
      `UPDATE review_items SET interesting = ?, unfamiliar = ?, low_quality = ?, broken = ?, repetitive = ?,
         outside_us = ?, note = ?, rated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE sample_id = ? AND item_id = ?`,
    )
    .run(
      +r.interesting,
      +r.unfamiliar,
      +r.lowQuality,
      +r.broken,
      +r.repetitive,
      r.outsideUs === null ? null : +r.outsideUs,
      r.note?.trim().slice(0, 1000) || null,
      sampleId,
      itemId,
    );
  return res.changes === 1;
}

export function setSampleNote(db: DB, sampleId: number, note: string): boolean {
  return (
    db
      .prepare('UPDATE review_samples SET note = ? WHERE id = ?')
      .run(note.trim().slice(0, 4000) || null, sampleId).changes === 1
  );
}

export function deleteSample(db: DB, sampleId: number): void {
  db.transaction(() => {
    db.prepare('DELETE FROM review_items WHERE sample_id = ?').run(sampleId);
    db.prepare('DELETE FROM review_samples WHERE id = ?').run(sampleId);
  })();
}

/* ── Metrics against PRODUCT.md §9 (approved targets, D7) ── */

export type MetricStatus = 'met' | 'missed' | 'pending';

export interface Metric {
  id: string;
  label: string;
  target: string;
  value: string;
  status: MetricStatus;
  /** Explains provisional values (e.g. based on 12 of 50 rated). */
  detail?: string;
}

export interface SampleMetrics {
  size: number;
  rated: number;
  complete: boolean;
  metrics: Metric[];
}

const pct = (n: number, d: number) => (d === 0 ? '—' : `${Math.round((n / d) * 100)}%`);

export function computeMetrics(sample: Sample): SampleMetrics {
  const items = sample.items;
  const size = items.length;
  const rated = items.filter((i) => i.ratedAt);
  const complete = size > 0 && rated.length === size;
  const judged = (
    id: string,
    label: string,
    target: string,
    count: number,
    ok: (share: number) => boolean,
  ): Metric => {
    const share = rated.length ? count / rated.length : 0;
    return {
      id,
      label,
      target,
      value: rated.length ? `${pct(count, rated.length)} (${count}/${rated.length})` : '—',
      // Judgement metrics are only final once every item is rated.
      status: !complete ? 'pending' : ok(share) ? 'met' : 'missed',
      detail: complete ? undefined : `provisional: ${rated.length} of ${size} rated`,
    };
  };

  const sources = new Set(items.map((i) => i.snapshot.sourceId));
  const kinds = new Set(items.map((i) => i.snapshot.kind));
  const formats = new Set(items.map((i) => i.snapshot.format));
  const pre1990 = items.filter(
    (i) => i.snapshot.dateStart && Number(i.snapshot.dateStart.slice(0, 4)) < 1990,
  ).length;
  const outside = items.map((i) => i.outsideUs ?? defaultOutsideUs(i.snapshot.region));
  const outsideYes = outside.filter((v) => v === true).length;
  const outsideUnknown = outside.filter((v) => v === null).length;
  const badCount = rated.filter((i) => i.lowQuality || i.broken).length;
  const brokenCount = rated.filter((i) => i.broken).length;

  const metrics: Metric[] = [
    judged(
      'interesting',
      'Genuinely interesting',
      '≥ 50%',
      rated.filter((i) => i.interesting).length,
      (s) => s >= 0.5,
    ),
    judged(
      'unfamiliar',
      'Introduces an unfamiliar subject',
      '≥ 40%',
      rated.filter((i) => i.unfamiliar).length,
      (s) => s >= 0.4,
    ),
    judged('low-quality', 'Low quality, broken or spam', '≤ 10%', badCount, (s) => s <= 0.1),
    judged(
      'repetitive',
      'Repetitive (near-duplicate in the sample)',
      '≤ 4%',
      rated.filter((i) => i.repetitive).length,
      (s) => s <= 0.04,
    ),
    {
      id: 'sources',
      label: 'Distinct sources (and kinds)',
      target: '≥ 5 sources, ≥ 3 kinds',
      value: `${sources.size} sources, ${kinds.size} kinds`,
      status: sources.size >= 5 && kinds.size >= 3 ? 'met' : 'missed',
    },
    {
      id: 'formats',
      label: 'Formats',
      target: '≥ 4',
      value: String(formats.size),
      status: formats.size >= 4 ? 'met' : 'missed',
    },
    {
      id: 'pre-1990',
      label: 'Original date before 1990',
      target: '≥ 30%',
      value: `${pct(pre1990, size)} (${pre1990}/${size})`,
      status: size && pre1990 / size >= 0.3 ? 'met' : 'missed',
    },
    {
      id: 'outside-us',
      label: 'Primarily about / from outside the US',
      target: '≥ 50%',
      value: `${pct(outsideYes, size)} (${outsideYes}/${size})`,
      // Unknown regions count against the target until the reviewer decides them.
      status:
        size && outsideYes / size >= 0.5
          ? 'met'
          : outsideUnknown > 0 && !complete
            ? 'pending'
            : 'missed',
      detail: outsideUnknown
        ? `${outsideUnknown} item(s) have no detected region — set them while rating`
        : undefined,
    },
    {
      id: 'one-click',
      label: 'Original reachable in one click',
      target: '100%',
      value: rated.length
        ? `${pct(rated.length - brokenCount, rated.length)} (${rated.length - brokenCount}/${rated.length})`
        : '—',
      status: !complete ? 'pending' : brokenCount === 0 ? 'met' : 'missed',
      detail: complete ? undefined : `provisional: ${rated.length} of ${size} rated`,
    },
  ];
  return { size, rated: rated.length, complete, metrics };
}

export interface SampleSummary {
  id: number;
  reviewer: string;
  createdAt: string;
  size: number;
  rated: number;
  metrics: SampleMetrics;
}

export function listSamples(db: DB): SampleSummary[] {
  const ids = db
    .prepare('SELECT id FROM review_samples ORDER BY id DESC')
    .pluck()
    .all() as number[];
  return ids.map((id) => {
    const s = getSample(db, id)!;
    const m = computeMetrics(s);
    return {
      id,
      reviewer: s.reviewer,
      createdAt: s.createdAt,
      size: m.size,
      rated: m.rated,
      metrics: m,
    };
  });
}

/** CSV for sharing an evaluation with the team (one row per item, plus the sample note). */
export function sampleCsv(sample: Sample): string {
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const yn = (v: boolean | null) => (v === null ? '' : v ? 'yes' : 'no');
  const header = [
    'position',
    'item_id',
    'title',
    'source',
    'kind',
    'format',
    'date',
    'region',
    'url',
    'interesting',
    'unfamiliar',
    'low_quality',
    'broken',
    'repetitive',
    'outside_us',
    'note',
    'rated_at',
  ];
  const lines = sample.items.map((i) =>
    [
      i.position,
      i.itemId,
      i.snapshot.title,
      i.snapshot.sourceName,
      i.snapshot.kind,
      i.snapshot.format,
      i.snapshot.dateDisplay,
      i.snapshot.region,
      i.snapshot.url,
      yn(i.interesting),
      yn(i.unfamiliar),
      yn(i.lowQuality),
      yn(i.broken),
      yn(i.repetitive),
      yn(i.outsideUs ?? defaultOutsideUs(i.snapshot.region)),
      i.note,
      i.ratedAt,
    ]
      .map(esc)
      .join(','),
  );
  const meta = `# Rabbit Hole review sample ${sample.id} by ${sample.reviewer} at ${sample.createdAt}; note: ${sample.note ?? ''}`;
  return [esc(meta), header.join(','), ...lines].join('\n') + '\n';
}
