import { describe, expect, it } from 'vitest';
import { syncSources } from '../../src/db/sources.ts';
import {
  AUTO_PAUSE_AFTER_FAILURES,
  processDraft,
  runIngestion,
} from '../../src/ingest/pipeline.ts';
import type { ItemDraft, SourceAdapter, SourceRecord } from '../../src/ingest/types.ts';
import { fakeHttp, json, loadCommonsFixture, memoryDb, seededRandom } from '../helpers.ts';

const fixtures = ['featured-kerala', 'valued-lithograph', 'featured-random'].map(
  loadCommonsFixture,
);

/** Fake Commons endpoint: serves the three recorded responses in rotation. */
function commonsHttp() {
  return fakeHttp((_url, n) => json(fixtures[(n - 1) % fixtures.length]!.body));
}

function count(db: ReturnType<typeof memoryDb>, sql: string): number {
  return db.prepare(sql).pluck().get() as number;
}

describe('runIngestion with the Wikimedia Commons adapter', () => {
  it('stores real items with all pipeline fields populated', async () => {
    const db = memoryDb();
    const { http } = commonsHttp();
    const s = await runIngestion(db, 'wikimedia-commons', {
      http,
      random: seededRandom(),
      maxCandidates: 60,
    });
    expect(s.status).toBe('success');
    expect(s.fetched).toBe(60);
    expect(s.accepted + s.rejected + s.duplicates).toBe(60);
    expect(s.accepted).toBeGreaterThan(30);
    expect(count(db, 'SELECT COUNT(*) FROM items')).toBe(s.accepted);

    const item = db
      .prepare("SELECT * FROM items WHERE title = 'First flight3' OR title LIKE 'First flight%'")
      .get() as any;
    expect(item).toMatchObject({
      source_id: 'wikimedia-commons',
      format: 'image',
      date_display: '17 Dec 1903',
      era_bucket: '1900-1949',
      license_code: 'PD',
      allow_thumbnail: 1,
    });
    expect(item.thumb_url).not.toMatch(/utm_/);
    expect(JSON.parse(item.quality_reasons).length).toBeGreaterThan(0);

    const run = db.prepare('SELECT * FROM ingestion_runs WHERE id = ?').get(s.runId) as any;
    expect(run).toMatchObject({
      status: 'success',
      fetched: 60,
      accepted: s.accepted,
      rejected: s.rejected,
      duplicates: s.duplicates,
    });
    expect(run.finished_at).toBeTruthy();
    expect(count(db, 'SELECT COUNT(*) FROM rejections WHERE run_id = ' + s.runId)).toBe(
      s.rejected + s.duplicates,
    );
  });

  it('re-running over the same data adds zero new items (known files are skipped before the pipeline)', async () => {
    const db = memoryDb();
    await runIngestion(db, 'wikimedia-commons', {
      http: commonsHttp().http,
      random: seededRandom(),
      maxCandidates: 60,
    });
    const before = count(db, 'SELECT COUNT(*) FROM items');
    const second = await runIngestion(db, 'wikimedia-commons', {
      http: commonsHttp().http,
      random: seededRandom(),
      maxCandidates: 60,
    });
    expect(second.accepted).toBe(0);
    expect(second.fetched).toBe(0);
    expect(count(db, 'SELECT COUNT(*) FROM items')).toBe(before);
  });

  it('records duplicates that reach the pipeline (e.g. same URL from another source)', async () => {
    const db = memoryDb();
    await runIngestion(db, 'wikimedia-commons', {
      http: commonsHttp().http,
      random: seededRandom(),
      maxCandidates: 20,
    });
    const existing = db.prepare('SELECT id, url FROM items LIMIT 1').get() as {
      id: number;
      url: string;
    };
    const source = db.prepare("SELECT * FROM sources WHERE id = 'wellcome'").get() as SourceRecord;
    const runId = Number(
      db.prepare("INSERT INTO ingestion_runs (source_id) VALUES ('wellcome')").run()
        .lastInsertRowid,
    );
    const out = processDraft(db, source, runId, {
      externalId: 'w1',
      url: existing.url,
      format: 'image',
      title: 'Same file elsewhere',
    });
    expect(out).toMatchObject({ kind: 'duplicate', duplicateOf: existing.id, detail: 'same url' });
    expect(
      db
        .prepare("SELECT duplicate_of_item_id FROM rejections WHERE reason_code = 'duplicate'")
        .pluck()
        .get(),
    ).toBe(existing.id);
  });

  it('records a network failure as a failed run without throwing', async () => {
    const db = memoryDb();
    const { http } = fakeHttp(() => {
      throw new TypeError('getaddrinfo ENOTFOUND commons.wikimedia.org');
    });
    const s = await runIngestion(db, 'wikimedia-commons', { http, random: seededRandom() });
    expect(s.status).toBe('failed');
    expect(s.error).toMatch(/ENOTFOUND/);
    const run = db.prepare('SELECT * FROM ingestion_runs WHERE id = ?').get(s.runId) as any;
    expect(run.status).toBe('failed');
    expect(run.error_message).toMatch(/ENOTFOUND/);
    expect(JSON.parse(run.log).some((e: any) => e.event === 'network_retry')).toBe(true);
    expect(
      count(db, "SELECT consecutive_failures FROM sources WHERE id = 'wikimedia-commons'"),
    ).toBe(1);
  });

  it(`auto-pauses a source after ${AUTO_PAUSE_AFTER_FAILURES} consecutive failures and resets on success`, async () => {
    const db = memoryDb();
    const failing = fakeHttp(() => new Response('nope', { status: 403 })).http;
    for (let i = 0; i < AUTO_PAUSE_AFTER_FAILURES; i++) {
      await runIngestion(db, 'wikimedia-commons', { http: failing, random: seededRandom() });
    }
    const src = db
      .prepare("SELECT * FROM sources WHERE id = 'wikimedia-commons'")
      .get() as SourceRecord;
    expect(src.enabled).toBe(0);
    expect(src.disabled_reason).toMatch(/auto-paused/);
    await expect(runIngestion(db, 'wikimedia-commons', { http: failing })).rejects.toThrow(
      /disabled/,
    );

    db.prepare(
      "UPDATE sources SET enabled = 1, disabled_reason = NULL WHERE id = 'wikimedia-commons'",
    ).run();
    await runIngestion(db, 'wikimedia-commons', {
      http: commonsHttp().http,
      random: seededRandom(),
      maxCandidates: 20,
    });
    expect(
      count(db, "SELECT consecutive_failures FROM sources WHERE id = 'wikimedia-commons'"),
    ).toBe(0);
  });

  it('a broken adapter for one source does not affect another source', async () => {
    const db = memoryDb();
    syncSources(db, [
      {
        id: 'broken',
        name: 'Broken',
        homepageUrl: 'https://x.example',
        adapter: 'x',
        kind: 'archive',
        weight: 1,
        trustTier: 2,
        config: {},
      },
    ]);
    const throwing: SourceAdapter = {
      id: 'x',
      fetchBatch: async () => {
        throw new Error('schema changed upstream');
      },
      normalise: () => ({ rejected: true, reasonCode: 'never' }),
    };
    const bad = await runIngestion(db, 'broken', { http: commonsHttp().http, adapter: throwing });
    const good = await runIngestion(db, 'wikimedia-commons', {
      http: commonsHttp().http,
      random: seededRandom(),
      maxCandidates: 20,
    });
    expect(bad.status).toBe('failed');
    expect(good.status).toBe('success');
    expect(good.accepted).toBeGreaterThan(0);
  });

  it('an adapter whose normalise throws on one record only rejects that record', async () => {
    const db = memoryDb();
    syncSources(db, [
      {
        id: 'flaky',
        name: 'Flaky',
        homepageUrl: 'https://x.example',
        adapter: 'x',
        kind: 'archive',
        weight: 1,
        trustTier: 1,
        config: { minQuality: 0 },
      },
    ]);
    const adapter: SourceAdapter = {
      id: 'x',
      fetchBatch: async () => ({ raw: [1, 2], cursor: null }),
      normalise: (r) => {
        if (r === 1) throw new Error('boom');
        return {
          externalId: '2',
          url: 'https://x.example/2',
          format: 'article',
          title: 'A real title',
          excerpt: 'x'.repeat(100),
          dateText: '1901',
        };
      },
    };
    const s = await runIngestion(db, 'flaky', { http: commonsHttp().http, adapter });
    expect(s).toMatchObject({ status: 'success', accepted: 1, rejected: 1 });
    expect(
      db.prepare("SELECT reason_code FROM rejections WHERE source_id = 'flaky'").pluck().get(),
    ).toBe('normalise_error');
  });
});

describe('processDraft stages', () => {
  function setup(config: Record<string, unknown> = { minQuality: 0 }) {
    const db = memoryDb();
    syncSources(db, [
      {
        id: 't',
        name: 'T',
        homepageUrl: 'https://t.example',
        adapter: 'x',
        kind: 'archive',
        weight: 1,
        trustTier: 2,
        config,
      },
    ]);
    const source = db.prepare("SELECT * FROM sources WHERE id = 't'").get() as SourceRecord;
    const runId = Number(
      db.prepare("INSERT INTO ingestion_runs (source_id) VALUES ('t')").run().lastInsertRowid,
    );
    return { db, source, runId };
  }
  const draft = (over: Partial<ItemDraft> = {}): ItemDraft => ({
    externalId: '1',
    url: 'https://t.example/item/1?utm_source=feed',
    format: 'image',
    title: 'Stepwell at Abhaneri, Rajasthan',
    excerpt: 'A deep stepwell with thousands of steps.',
    dateText: 'c. 1890',
    thumbUrl: 'https://t.example/t.jpg',
    licenseCode: 'Public domain',
    ...over,
  });

  it('stores IA previews with unknown rights intact', () => {
    const { db, source, runId } = setup();
    source.adapter = 'internet-archive';
    const result = processDraft(
      db,
      source,
      runId,
      draft({
        format: 'document',
        externalId: 'archive-book',
        url: 'https://archive.org/details/archive-book',
        licenseCode: null,
        licenseUrl: null,
        rightsNote: 'Rights unknown',
        excerpt: 'A historical book describing the gardens and architecture of Rajasthan. '.repeat(
          2,
        ),
      }),
    );
    expect(result.kind).toBe('accepted');
    expect(
      db.prepare('SELECT thumb_url, allow_thumbnail, license_code, rights_note FROM items').get(),
    ).toEqual({
      thumb_url: 'https://archive.org/services/img/archive-book',
      allow_thumbnail: 1,
      license_code: null,
      rights_note: 'Rights unknown',
    });
  });

  it('shows YouTube API thumbnails (D11) but not thumbnails from other hosts', () => {
    const { db, source, runId } = setup();
    source.adapter = 'youtube';
    processDraft(
      db,
      source,
      runId,
      draft({ licenseCode: null, thumbUrl: 'https://i.ytimg.com/vi/a/hqdefault.jpg' }),
    );
    processDraft(
      db,
      source,
      runId,
      draft({
        externalId: '2',
        url: 'https://t.example/2',
        title: 'Second stepwell, Rajasthan',
        format: 'video',
        licenseCode: null,
        thumbUrl: 'https://evil.example/t.jpg',
      }),
    );
    expect(
      db.prepare('SELECT external_id, allow_thumbnail, license_code FROM items ORDER BY id').all(),
    ).toEqual([
      { external_id: '1', allow_thumbnail: 1, license_code: null },
      { external_id: '2', allow_thumbnail: 0, license_code: null },
    ]);
  });

  it('accepts and enriches a valid draft', () => {
    const { db, source, runId } = setup();
    const out = processDraft(db, source, runId, draft());
    expect(out.kind).toBe('accepted');
    const row = db.prepare('SELECT * FROM items').get() as any;
    expect(row).toMatchObject({
      url: 'https://t.example/item/1',
      date_display: 'c. 1890',
      era_bucket: '1800-1899',
      region: 'south-asia',
      subject_bucket: 'architecture',
      license_code: 'PD',
      allow_thumbnail: 1,
      thumb_url: 'https://t.example/t.jpg',
    });
  });

  it('uses an adapter-supplied date label for an inferred era, keeping the parsed range', () => {
    const { db, source, runId } = setup();
    processDraft(
      db,
      source,
      runId,
      draft({ dateText: 'c. 1900–1960', dateDisplay: '78 rpm era, c. 1900–1960' }),
    );
    expect(
      db
        .prepare('SELECT date_start, date_end, date_precision, date_display, era_bucket FROM items')
        .get(),
    ).toEqual({
      date_start: '1900',
      date_end: '1960',
      date_precision: 'range',
      date_display: '78 rpm era, c. 1900–1960',
      era_bucket: '1900-1949',
    });
  });

  it.each([
    [{ title: '  ' }, 'missing_title'],
    [{ url: 'javascript:alert(1)' }, 'invalid_url'],
    [{ format: 'hologram' as any }, 'invalid_format'],
    [{ externalId: '' }, 'missing_external_id'],
    [{ title: 'Nude study' }, 'unsafe_sexual'],
  ])('rejects %j as %s', (over, reason) => {
    const { db, source, runId } = setup();
    expect(processDraft(db, source, runId, draft(over))).toMatchObject({
      kind: 'rejected',
      reasonCode: reason,
    });
    expect(db.prepare('SELECT reason_code FROM rejections').pluck().get()).toBe(reason);
  });

  it('detects duplicates by URL variant and by title key', () => {
    const { db, source, runId } = setup();
    processDraft(db, source, runId, draft());
    expect(
      processDraft(
        db,
        source,
        runId,
        draft({ externalId: '2', url: 'http://www.t.example/item/1/' }),
      ),
    ).toMatchObject({ kind: 'duplicate', detail: 'same url' });
    expect(
      processDraft(
        db,
        source,
        runId,
        draft({
          externalId: '3',
          url: 'https://t.example/other',
          title: 'STEPWELL at Abhaneri — Rajasthan',
        }),
      ),
    ).toMatchObject({ kind: 'duplicate', detail: 'same title' });
  });

  it('rejects low quality below the source threshold with reasons', () => {
    const { db, source, runId } = setup({ minQuality: 3 });
    const out = processDraft(db, source, runId, draft({ title: 'IMG_2041', excerpt: null }));
    expect(out).toMatchObject({ kind: 'rejected', reasonCode: 'low_quality' });
    expect(db.prepare('SELECT detail FROM rejections').pluck().get()).toMatch(/generic_title -3/);
  });

  it('hides thumbnails when rights are unknown', () => {
    const { db, source, runId } = setup();
    processDraft(db, source, runId, draft({ licenseCode: null, format: 'article' }));
    expect(db.prepare('SELECT allow_thumbnail, thumb_url, license_code FROM items').get()).toEqual({
      allow_thumbnail: 0,
      thumb_url: null,
      license_code: null,
    });
  });
});

describe('series cap', () => {
  it('keeps at most 3 items sharing a title prefix per source', async () => {
    const { processDraft: pd, seriesPrefix } = await import('../../src/ingest/pipeline.ts');
    const db = memoryDb();
    syncSources(db, [
      {
        id: 's',
        name: 'S',
        homepageUrl: 'https://s.example',
        adapter: 'x',
        kind: 'museum',
        weight: 1,
        trustTier: 1,
        config: { minQuality: -10 },
      },
    ]);
    const source = db.prepare("SELECT * FROM sources WHERE id = 's'").get() as SourceRecord;
    const runId = Number(
      db.prepare("INSERT INTO ingestion_runs (source_id) VALUES ('s')").run().lastInsertRowid,
    );
    const outcomes = [1, 2, 3, 4, 5].map((n) =>
      pd(db, source, runId, {
        externalId: String(n),
        url: `https://s.example/${n}`,
        format: 'image',
        title: `Imperial Bacteriological Laboratory, Muktesar: view ${n}`,
      }),
    );
    expect(outcomes.map((o) => o.kind)).toEqual([
      'accepted',
      'accepted',
      'accepted',
      'rejected',
      'rejected',
    ]);
    expect(outcomes[3]).toMatchObject({ reasonCode: 'series_repetition' });
    expect(seriesPrefix('short|x|')).toBe('');
    // A different source may still have its own three.
    expect(seriesPrefix('imperial bacteriological laboratory muktesar view 1||')).toBe(
      'imperial bacteriological',
    );
  });

  it('stores community context', async () => {
    const db = memoryDb();
    syncSources(db, [
      {
        id: 'c',
        name: 'C',
        homepageUrl: 'https://c.example',
        adapter: 'x',
        kind: 'community',
        weight: 1,
        trustTier: 2,
        config: { minQuality: -5 },
      },
    ]);
    const source = db.prepare("SELECT * FROM sources WHERE id = 'c'").get() as SourceRecord;
    const runId = Number(
      db.prepare("INSERT INTO ingestion_runs (source_id) VALUES ('c')").run().lastInsertRowid,
    );
    processDraft(db, source, runId, {
      externalId: '1',
      url: 'https://c.example/1',
      format: 'article',
      title: 'A thing',
      communityContext: { community: 'HN', points: 5 },
    });
    expect(
      JSON.parse(db.prepare('SELECT community_context FROM items').pluck().get() as string),
    ).toEqual({ community: 'HN', points: 5 });
  });
});

describe('per-source title filter', () => {
  it('rejects titles matching blockedTitlePattern as off_topic', () => {
    const db = memoryDb();
    syncSources(db, [
      {
        id: 'k',
        name: 'K',
        homepageUrl: 'https://k.example',
        adapter: 'x',
        kind: 'indie-web',
        weight: 1,
        trustTier: 3,
        config: { minQuality: -10, blockedTitlePattern: '\\b(kubernetes|ai)\\b' },
      },
    ]);
    const source = db.prepare("SELECT * FROM sources WHERE id = 'k'").get() as SourceRecord;
    const runId = Number(
      db.prepare("INSERT INTO ingestion_runs (source_id) VALUES ('k')").run().lastInsertRowid,
    );
    const d = (title: string, n: number) => ({
      externalId: String(n),
      url: `https://k.example/${n}`,
      format: 'article' as const,
      title,
    });
    expect(processDraft(db, source, runId, d('Scaling Kubernetes in 2026', 1))).toMatchObject({
      kind: 'rejected',
      reasonCode: 'off_topic',
    });
    expect(processDraft(db, source, runId, d('AI made my goals easier', 2))).toMatchObject({
      reasonCode: 'off_topic',
    });
    expect(processDraft(db, source, runId, d('Double bevel plane iron', 3)).kind).toBe('accepted');
    expect(processDraft(db, source, runId, d('Air pollution in Delhi', 4)).kind).toBe('accepted'); // word boundary
  });
});
