import type { DB } from '../db/index.ts';

/** Pool composition, used by the admin Stats page and by milestone acceptance checks. */
export interface PoolStats {
  active: number;
  bySource: { key: string; n: number; weight: number }[];
  byFormat: { key: string; n: number }[];
  byEra: { key: string; n: number }[];
  byRegion: { key: string; n: number }[];
  bySubject: { key: string; n: number }[];
  byLanguage: { key: string; n: number }[];
  pre1990: number;
  datedCount: number;
  knownRegion: number;
  northAmerica: number;
  sourcesWithItems: number;
  kinds: number;
}

const ERA_ORDER = [
  'pre-1800',
  '1800-1899',
  '1900-1949',
  '1950-1999',
  '2000-2019',
  '2020+',
  'unknown',
];

export function poolStats(db: DB): PoolStats {
  const count = (sql: string) => db.prepare(sql).pluck().get() as number;
  const group = (col: string, limit = 50) =>
    db
      .prepare(
        `SELECT COALESCE(${col}, 'unknown') AS key, COUNT(*) AS n FROM items WHERE status = 'active' GROUP BY 1 ORDER BY n DESC LIMIT ${limit}`,
      )
      .all() as { key: string; n: number }[];

  const byEra = group('era_bucket').sort(
    (a, b) => ERA_ORDER.indexOf(a.key) - ERA_ORDER.indexOf(b.key),
  );
  return {
    active: count("SELECT COUNT(*) FROM items WHERE status = 'active'"),
    bySource: db
      .prepare(
        `SELECT s.id AS key, s.weight AS weight, COUNT(i.id) AS n FROM sources s
         LEFT JOIN items i ON i.source_id = s.id AND i.status = 'active'
         GROUP BY s.id ORDER BY n DESC`,
      )
      .all() as { key: string; n: number; weight: number }[],
    byFormat: group('format'),
    byEra,
    byRegion: group('region'),
    bySubject: group('subject_bucket'),
    byLanguage: group('language', 12),
    pre1990: count(
      "SELECT COUNT(*) FROM items WHERE status = 'active' AND date_start IS NOT NULL AND CAST(substr(date_start, 1, 4) AS INTEGER) < 1990",
    ),
    datedCount: count(
      "SELECT COUNT(*) FROM items WHERE status = 'active' AND date_start IS NOT NULL",
    ),
    knownRegion: count(
      "SELECT COUNT(*) FROM items WHERE status = 'active' AND region != 'unknown'",
    ),
    northAmerica: count(
      "SELECT COUNT(*) FROM items WHERE status = 'active' AND region = 'north-america'",
    ),
    sourcesWithItems: count("SELECT COUNT(DISTINCT source_id) FROM items WHERE status = 'active'"),
    kinds: count(
      "SELECT COUNT(DISTINCT s.kind) FROM sources s WHERE EXISTS (SELECT 1 FROM items i WHERE i.source_id = s.id AND i.status = 'active')",
    ),
  };
}

export function pct(n: number, d: number): string {
  return d === 0 ? '—' : `${Math.round((n / d) * 100)}%`;
}
