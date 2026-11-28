import { describe, expect, it } from 'vitest';
import { checkPage, type RecentCard } from '../../src/feed/select.ts';
import { buildFeedPage, loadCandidates, type FeedCard } from '../../src/feed/service.ts';
import { createApp } from '../../src/server/app.ts';
import { memoryDb } from '../helpers.ts';
import { insertSyntheticItems, REALISTIC, type SyntheticSource } from './synthetic.ts';

const recentOf = (c: FeedCard): RecentCard => ({
  id: c.id,
  sourceId: c.source.id,
  format: c.format,
  era: c.date.era,
  region: c.region,
  subject: c.subject,
  creator: c.creator,
});

function setup(sources: SyntheticSource[] = REALISTIC) {
  const db = memoryDb();
  insertSyntheticItems(db, sources);
  return db;
}

describe('feed sessions', () => {
  it('serves consecutive pages with no repeats and the hard rules holding across page boundaries', () => {
    const db = setup();
    let session: string | undefined;
    let prev: RecentCard | undefined;
    const seen = new Set<number>();
    for (let i = 0; i < 6; i++) {
      const page = buildFeedPage(db, { session, newSeed: () => 1234 });
      expect(page.page).toBe(i);
      expect(page.items).toHaveLength(20);
      session = page.session;
      for (const it of page.items) {
        expect(seen.has(it.id)).toBe(false);
        seen.add(it.id);
      }
      const cards = page.items.map(recentOf);
      expect(checkPage(cards, prev)).toEqual([]);
      prev = cards.at(-1);
    }
  });

  it('cards carry everything the UI needs, with honest nulls', () => {
    const db = setup();
    const card = buildFeedPage(db).items[0]!;
    expect(card).toMatchObject({
      id: expect.any(Number),
      source: {
        id: expect.any(String),
        name: expect.stringMatching(/^Source /),
        homepage: expect.stringMatching(/^https:/),
      },
      url: expect.stringMatching(/^https:/),
      title: expect.any(String),
      date: { era: expect.any(String) },
      pick: { reason: expect.any(String), relaxed: expect.any(Array) },
    });
    expect(card.thumbnail).toBeNull(); // synthetic items have no licensed thumbnails
  });

  it('shuffle starts a new session with a different page', () => {
    const db = setup();
    const a = buildFeedPage(db, { newSeed: () => 1 });
    const b = buildFeedPage(db, { session: a.session, shuffle: true, newSeed: () => 2 });
    expect(b.session).not.toBe(a.session);
    expect(b.page).toBe(0);
    expect(b.items.map((i) => i.id)).not.toEqual(a.items.map((i) => i.id));
  });

  it('an unknown session id starts a new session instead of failing', () => {
    const db = setup();
    const p = buildFeedPage(db, { session: 'does-not-exist-123' });
    expect(p.session).not.toBe('does-not-exist-123');
    expect(p.items).toHaveLength(20);
  });

  it('reports exhaustion honestly when the pool runs out', () => {
    const db = setup(Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, weight: 1, size: 4 })));
    const first = buildFeedPage(db);
    const second = buildFeedPage(db, { session: first.session });
    expect(first.exhausted).toBe(false);
    expect(second.items).toHaveLength(12);
    expect(second.exhausted).toBe(true);
    const third = buildFeedPage(db, { session: first.session });
    expect(third.items).toEqual([]);
    expect(third.exhausted).toBe(true);
  });

  it('counts exposure (times_served) except for previews', () => {
    const db = setup();
    const sum = () => db.prepare('SELECT SUM(times_served) FROM items').pluck().get() as number;
    buildFeedPage(db, { countExposure: false });
    expect(sum()).toBe(0);
    buildFeedPage(db);
    expect(sum()).toBe(20);
  });

  it("excludes a visitor's seen and dismissed items", () => {
    const db = setup();
    db.prepare("INSERT INTO visitors (id) VALUES ('v1')").run();
    const all = db
      .prepare("SELECT id FROM items WHERE source_id = 'commons'")
      .pluck()
      .all() as number[];
    const ins = db.prepare(
      "INSERT INTO interactions (visitor_id, item_id, kind) VALUES ('v1', ?, ?)",
    );
    all.forEach((id, i) => ins.run(id, i % 2 ? 'seen' : 'dismissed'));
    for (let i = 0; i < 3; i++) {
      const page = buildFeedPage(db, { visitorId: 'v1' });
      expect(page.items.some((it) => it.source.id === 'commons')).toBe(false);
    }
  });
});

describe('candidate loading is sized by weight, not by source size', () => {
  it('a source 100× larger gets no more candidates than an equally weighted small one', () => {
    const sources: SyntheticSource[] = [
      { id: 'huge', weight: 1, size: 2000 },
      { id: 'small', weight: 1, size: 20 },
      ...Array.from({ length: 8 }, (_, i) => ({ id: `o${i}`, weight: 1, size: 60 })),
    ];
    const db = setup(sources);
    const { candidates } = loadCandidates(db, 99, 0, [], null);
    const count = (id: string) => candidates.filter((c) => c.sourceId === id).length;
    // Equal weights → equal allowance (240 ÷ 10 sources = 24); size only matters when a source has
    // fewer items than its allowance (the small one has 20).
    expect(count('huge')).toBe(24);
    expect(count('small')).toBe(20);

    // And over real pages, the two get comparable shares.
    let session: string | undefined;
    const shares = { huge: 0, small: 0 };
    for (let i = 0; i < 4; i++) {
      const p = buildFeedPage(db, { session, newSeed: () => 7 });
      session = p.session;
      for (const it of p.items)
        if (it.source.id === 'huge' || it.source.id === 'small') shares[it.source.id]++;
    }
    expect(Math.abs(shares.huge - shares.small)).toBeLessThanOrEqual(4);
  });

  it('different sessions see different slices of the same collection', () => {
    const db = setup();
    const ids = (seed: number) =>
      new Set(
        loadCandidates(db, seed, 0, [], null)
          .candidates.filter((c) => c.sourceId === 'commons')
          .map((c) => c.id),
      );
    const a = ids(1);
    const b = ids(2);
    const overlap = [...a].filter((x) => b.has(x)).length;
    expect(overlap / a.size).toBeLessThan(0.3);
  });
});

describe('GET /api/feed', () => {
  it('returns a page, continues a session, and shuffles', async () => {
    const db = setup();
    const app = createApp(db, { adminPassword: undefined, isProduction: false });
    const r1 = await app.request('/api/feed');
    expect(r1.status).toBe(200);
    expect(r1.headers.get('cache-control')).toBe('no-store');
    const p1 = (await r1.json()) as { session: string; page: number; items: FeedCard[] };
    expect(p1.items).toHaveLength(20);
    const p2 = (await (await app.request(`/api/feed?session=${p1.session}`)).json()) as typeof p1;
    expect(p2.page).toBe(1);
    expect(p2.items.some((i) => p1.items.some((j) => j.id === i.id))).toBe(false);
    const p3 = (await (
      await app.request(`/api/feed?session=${p1.session}&shuffle=1`)
    ).json()) as typeof p1;
    expect(p3.session).not.toBe(p1.session);
    expect((await app.request('/api/feed?session=bad id!')).status).toBe(400);
  });

  it('admin feed preview renders pages and reports the rule check', async () => {
    const db = setup();
    const app = createApp(db, { adminPassword: undefined, isProduction: false });
    const html = await (await app.request('/admin/feed-preview?pages=2')).text();
    expect(html).toContain('Page 2');
    expect(html.match(/all hard rules hold/g)).toHaveLength(2);
    expect(db.prepare('SELECT SUM(times_served) FROM items').pluck().get()).toBe(0);
  });
});

it('loads current politics with a ranking penalty but keeps admission scores and eligibility', () => {
  const db = setup([{ id: 's', weight: 1, size: 2, formats: ['article'] }]);
  db.prepare(
    "UPDATE items SET title = 'The presidential election', date_start = ?, quality_score = 2",
  ).run(String(new Date().getUTCFullYear()));
  const { candidates } = loadCandidates(db, 1, 0, [], null);
  expect(candidates).toHaveLength(2);
  expect(candidates.every((c) => c.quality === 2 && c.rankingMultiplier === 0.5)).toBe(true);
  expect(buildFeedPage(db).items).toHaveLength(2);
  db.close();
});
