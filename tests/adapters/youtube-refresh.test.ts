import { describe, expect, it } from 'vitest';
import {
  MAX_AGE_MS,
  REFRESH_AFTER_MS,
  REMOVED_TITLE,
  refreshYoutube,
} from '../../src/adapters/youtube-refresh.ts';
import { youtube } from '../../src/adapters/youtube.ts';
import { syncSources } from '../../src/db/sources.ts';
import { HttpClient } from '../../src/http/client.ts';
import { processDraft } from '../../src/ingest/pipeline.ts';
import type { ItemDraft, SourceRecord } from '../../src/ingest/types.ts';
import { fixtureJson, memoryDb } from '../helpers.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-11T12:00:00Z');
const video = (fixtureJson('youtube/videos.json').items as any[]).find(
  (v) => v.contentDetails.duration !== 'PT34S',
)!;

function setup() {
  const db = memoryDb();
  syncSources(db, [
    {
      id: 'yt',
      name: 'YouTube test',
      homepageUrl: 'https://www.youtube.com/',
      adapter: 'youtube',
      kind: 'archive',
      weight: 1,
      trustTier: 2,
      config: { archive: true, minQuality: 0 },
    },
  ]);
  const source = db.prepare("SELECT * FROM sources WHERE id = 'yt'").get() as SourceRecord;
  const runId = Number(
    db.prepare("INSERT INTO ingestion_runs (source_id) VALUES ('yt')").run().lastInsertRowid,
  );
  const add = (id: string, ageDays: number) => {
    const draft = youtube.normalise(
      {
        video: { ...video, id, snippet: { ...video.snippet, title: `Film ${id} (1937)` } },
        channel: { id: 'UC' },
      },
      { config: { archive: true }, source },
    ) as ItemDraft;
    const out = processDraft(db, source, runId, draft);
    expect(out.kind).toBe('accepted');
    const itemId = db
      .prepare('SELECT id FROM items WHERE external_id = ?')
      .pluck()
      .get(id) as number;
    db.prepare('UPDATE items SET created_at = ? WHERE id = ?').run(
      new Date(NOW - ageDays * DAY).toISOString(),
      itemId,
    );
    return itemId;
  };
  return { db, add };
}

/** API returning `known` ids with a changed title; anything else is absent (deleted). */
function api(known: string[], calls: string[] = []) {
  return new HttpClient({
    userAgent: 'test',
    sleep: async () => {},
    fetchImpl: (async (input: string) => {
      calls.push(String(input));
      const ids = new URL(String(input)).searchParams.get('id')!.split(',');
      const items = ids
        .filter((id) => known.includes(id))
        .map((id) => ({ ...video, id, snippet: { ...video.snippet, title: 'Renamed (1937)' } }));
      return new Response(JSON.stringify({ items }), { status: 200 });
    }) as typeof fetch,
  });
}

const item = (db: ReturnType<typeof memoryDb>, id: number) =>
  db.prepare('SELECT * FROM items WHERE id = ?').get(id) as any;

describe('YouTube 30-day refresh (D11)', () => {
  it('refreshes items older than 25 days and leaves younger ones alone', async () => {
    const { db, add } = setup();
    const fresh = add('fresh000001', 10);
    const due = add('due00000001', 26);
    const calls: string[] = [];
    const s = await refreshYoutube(db, api(['due00000001'], calls), { key: 'k', now: NOW });
    expect(s).toMatchObject({ refreshed: 1, removed: 0, expired: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('id=due00000001');
    expect(item(db, due)).toMatchObject({
      title: 'Renamed',
      status: 'active',
      source_refreshed_at: new Date(NOW).toISOString(),
    });
    expect(item(db, fresh).source_refreshed_at).toBeNull();
    expect(REFRESH_AFTER_MS).toBeLessThan(MAX_AGE_MS);
  });

  it('removes the API data of videos that are gone or no longer allowed', async () => {
    const { db, add } = setup();
    const gone = add('gone0000001', 26);
    db.prepare("INSERT INTO review_samples (id, reviewer, pool_size) VALUES (1, 'r', 1)").run();
    db.prepare(
      `INSERT INTO review_items (sample_id, position, item_id, snapshot, interesting)
       VALUES (1, 1, ?, json_object('title', 'Old title', 'excerpt', 'x', 'thumbnail', 'y', 'era', '1900-1949', 'region', 'europe'), 1)`,
    ).run(gone);
    const s = await refreshYoutube(db, api([]), { key: 'k', now: NOW });
    expect(s).toMatchObject({ refreshed: 0, removed: 1 });
    expect(item(db, gone)).toMatchObject({
      status: 'withdrawn',
      title: REMOVED_TITLE,
      excerpt: null,
      creator: null,
      thumb_url: null,
      date_display: null,
      external_id: 'gone0000001',
    });
    const snap = JSON.parse(
      db.prepare('SELECT snapshot FROM review_items WHERE item_id = ?').pluck().get(gone) as string,
    );
    // Ratings and derived buckets stay so past metrics are stable; copied text and images go.
    expect(snap).toMatchObject({
      title: REMOVED_TITLE,
      excerpt: null,
      thumbnail: null,
      era: '1900-1949',
    });
    expect(db.prepare('SELECT interesting FROM review_items').pluck().get()).toBe(1);
  });

  it('removes anything unrefreshed after 30 days, even without a key or API', async () => {
    const { db, add } = setup();
    const young = add('young000001', 20);
    const old = add('old00000001', 31);
    const s = await refreshYoutube(db, api([]), { now: NOW });
    expect(s).toMatchObject({ refreshed: 0, removed: 0, expired: 1 });
    expect(item(db, old).title).toBe(REMOVED_TITLE);
    expect(item(db, young).status).toBe('active');
    // Already-removed items are not processed again.
    expect((await refreshYoutube(db, api([]), { now: NOW })).expired).toBe(0);
  });

  it('keeps items when the API fails, until the 30-day backstop', async () => {
    const { db, add } = setup();
    const due = add('due00000002', 27);
    const failing = new HttpClient({
      userAgent: 'test',
      sleep: async () => {},
      defaultRetries: 0,
      fetchImpl: (async () => new Response('quota', { status: 403 })) as typeof fetch,
    });
    const s = await refreshYoutube(db, failing, { key: 'k', now: NOW });
    expect(s.errors).toHaveLength(1);
    expect(item(db, due).status).toBe('active');
    const later = await refreshYoutube(db, failing, { key: 'k', now: NOW + 4 * DAY });
    expect(later.expired).toBe(1);
    expect(item(db, due).title).toBe(REMOVED_TITLE);
  });
});
