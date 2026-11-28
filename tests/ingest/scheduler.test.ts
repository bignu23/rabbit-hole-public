import { describe, expect, it } from 'vitest';
import { syncSources } from '../../src/db/sources.ts';
import {
  dueSources,
  recoverInterruptedRuns,
  Scheduler,
  sourceSchedule,
} from '../../src/ingest/scheduler.ts';
import { memoryDb, fakeHttp, json } from '../helpers.ts';

function dbWith(sources: { id: string; intervalHours?: number }[]) {
  const db = memoryDb();
  db.prepare('UPDATE sources SET enabled = 0').run();
  syncSources(
    db,
    sources.map((s) => ({
      id: s.id,
      name: s.id,
      homepageUrl: 'https://x.example',
      adapter: 'x',
      kind: 'archive' as const,
      weight: 1,
      trustTier: 2 as const,
      config: s.intervalHours ? { intervalHours: s.intervalHours } : {},
    })),
  );
  return db;
}

const run = (db: any, sourceId: string, startedAt: string, status = 'success') =>
  db
    .prepare(
      'INSERT INTO ingestion_runs (source_id, started_at, finished_at, status) VALUES (?, ?, ?, ?)',
    )
    .run(sourceId, startedAt, startedAt, status);

describe('scheduling', () => {
  it('never-run sources are due; recently run ones wait for their interval', () => {
    const db = dbWith([{ id: 'a' }, { id: 'b', intervalHours: 2 }, { id: 'c' }]);
    run(db, 'b', '2026-01-01T10:00:00.000Z');
    run(db, 'c', '2026-01-01T10:00:00.000Z');
    const at = (iso: string) => dueSources(db, new Date(iso)).map((s) => s.id);
    expect(at('2026-01-01T11:00:00Z')).toEqual(['a']);
    expect(at('2026-01-01T12:30:00Z')).toEqual(['a', 'b']);
    expect(at('2026-01-01T22:30:00Z')).toEqual(['a', 'b', 'c']); // default 12 h
  });

  it('backs off exponentially after failures and ignores disabled sources', () => {
    const db = dbWith([{ id: 'a', intervalHours: 1 }, { id: 'off' }]);
    db.prepare("UPDATE sources SET enabled = 0 WHERE id = 'off'").run();
    run(db, 'a', '2026-01-01T00:00:00.000Z', 'failed');
    db.prepare("UPDATE sources SET consecutive_failures = 2 WHERE id = 'a'").run();
    expect(dueSources(db, new Date('2026-01-01T03:00:00Z')).map((s) => s.id)).toEqual([]);
    expect(dueSources(db, new Date('2026-01-01T04:00:00Z')).map((s) => s.id)).toEqual(['a']); // 1h × 2²
    expect(sourceSchedule(db).map((d) => d.source.id)).toEqual(['a']);
  });

  it('marks interrupted runs as failed', () => {
    const db = dbWith([{ id: 'a' }]);
    db.prepare("INSERT INTO ingestion_runs (source_id, status) VALUES ('a', 'running')").run();
    expect(recoverInterruptedRuns(db)).toBe(1);
    expect(db.prepare('SELECT status, error_message FROM ingestion_runs').get()).toMatchObject({
      status: 'failed',
      error_message: expect.stringMatching(/interrupted/),
    });
  });

  it('a tick runs every due source once, and overlapping ticks do nothing', async () => {
    const db = memoryDb();
    db.prepare(
      "UPDATE sources SET enabled = CASE WHEN id = 'wikimedia-commons' THEN 1 ELSE 0 END",
    ).run();
    db.prepare(
      "UPDATE sources SET config = json_set(config, '$.maxRequests', 1, '$.minIntervalMs', 0) WHERE id = 'wikimedia-commons'",
    ).run();
    const { http } = fakeHttp(() => json({ query: { pages: [] } }));
    const scheduler = new Scheduler(db, { http, contactConfigured: true });
    const [first, second] = await Promise.all([scheduler.tick(), scheduler.tick()]);
    expect(first!.map((r) => r.sourceId)).toEqual(['wikimedia-commons']);
    expect(second).toEqual([]);
    expect(await scheduler.tick()).toEqual([]); // not due again yet
  });
});
