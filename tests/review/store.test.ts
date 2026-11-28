import { describe, expect, it } from 'vitest';
import {
  computeMetrics,
  createSample,
  defaultOutsideUs,
  getSample,
  rateItem,
  sampleCsv,
  setSampleNote,
  type Ratings,
  type Sample,
} from '../../src/review/store.ts';
import { memoryDb } from '../helpers.ts';
import { insertSyntheticItems, REALISTIC } from '../feed/synthetic.ts';

const NONE: Ratings = {
  interesting: false,
  unfamiliar: false,
  lowQuality: false,
  broken: false,
  repetitive: false,
  outsideUs: null,
  note: null,
};

function setup() {
  const db = memoryDb();
  insertSyntheticItems(db, REALISTIC);
  return db;
}

/** A sample built in memory, for precise metric checks. */
function fakeSample(
  n: number,
  over: (
    i: number,
  ) => Partial<Sample['items'][number]> & { snap?: Partial<Sample['items'][number]['snapshot']> },
): Sample {
  return {
    id: 1,
    reviewer: 't',
    createdAt: '2026-01-01T00:00:00Z',
    poolSize: 100,
    note: null,
    items: Array.from({ length: n }, (_, i) => {
      const o = over(i);
      return {
        position: i + 1,
        itemId: i + 1,
        snapshot: {
          title: `t${i}`,
          url: `https://x/${i}`,
          sourceId: `s${i % 6}`,
          sourceName: 'S',
          kind: ['archive', 'museum', 'editorial'][i % 3]!,
          format: ['image', 'article', 'audio', 'video'][i % 4]!,
          dateDisplay: null,
          dateStart: i % 2 ? '1900' : '2010',
          era: 'x',
          region: 'europe',
          excerpt: null,
          thumbnail: null,
          ...o.snap,
        },
        interesting: null,
        unfamiliar: null,
        lowQuality: null,
        broken: null,
        repetitive: null,
        outsideUs: null,
        note: null,
        ratedAt: null,
        ...o,
      };
    }),
  };
}

describe('createSample', () => {
  it('takes the first 50 cards of a fresh feed session, without counting exposure', () => {
    const db = setup();
    const id = createSample(db, '  Sample reviewer  ');
    const s = getSample(db, id)!;
    expect(s.reviewer).toBe('Sample reviewer');
    expect(s.items).toHaveLength(50);
    expect(s.items.map((i) => i.position)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    expect(new Set(s.items.map((i) => i.itemId)).size).toBe(50);
    expect(s.poolSize).toBe(
      db.prepare("SELECT COUNT(*) FROM items WHERE status='active'").pluck().get(),
    );
    expect(db.prepare('SELECT SUM(times_served) FROM items').pluck().get()).toBe(0);
    expect(s.items[0]!.snapshot).toMatchObject({
      title: expect.any(String),
      url: expect.stringMatching(/^https:/),
      kind: 'archive',
    });
  });

  it('keeps the snapshot even if the item changes later', () => {
    const db = setup();
    const s = getSample(db, createSample(db, 'r'))!;
    const first = s.items[0]!;
    db.prepare("UPDATE items SET title = 'changed', status = 'dead' WHERE id = ?").run(
      first.itemId,
    );
    expect(getSample(db, s.id)!.items[0]!.snapshot.title).toBe(first.snapshot.title);
  });

  it('refuses an empty reviewer name and an empty pool', () => {
    expect(() => createSample(setup(), '   ')).toThrow(/reviewer/);
    expect(() => createSample(memoryDb(), 'r')).toThrow(/empty/);
  });

  it('two samples are different feeds', () => {
    const db = setup();
    const a = getSample(db, createSample(db, 'r'))!.items.map((i) => i.itemId);
    const b = getSample(db, createSample(db, 'r'))!.items.map((i) => i.itemId);
    expect(a).not.toEqual(b);
  });
});

describe('ratings and notes', () => {
  it('stores ratings, notes and the outside-US override', () => {
    const db = setup();
    const s = getSample(db, createSample(db, 'r'))!;
    const item = s.items[3]!;
    expect(
      rateItem(db, s.id, item.itemId, {
        ...NONE,
        interesting: true,
        broken: true,
        outsideUs: false,
        note: '  odd  ',
      }),
    ).toBe(true);
    const r = getSample(db, s.id)!.items[3]!;
    expect(r).toMatchObject({
      interesting: true,
      unfamiliar: false,
      broken: true,
      outsideUs: false,
      note: 'odd',
    });
    expect(r.ratedAt).toBeTruthy();
    expect(rateItem(db, s.id, 999999, NONE)).toBe(false);
    expect(setSampleNote(db, s.id, 'Yes — I went down three rabbit holes.')).toBe(true);
    expect(getSample(db, s.id)!.note).toMatch(/three rabbit holes/);
  });
});

describe('computeMetrics (PRODUCT.md §9 targets)', () => {
  it('judgement metrics are pending until every item is rated, then met or missed at the threshold', () => {
    const half = computeMetrics(
      fakeSample(50, (i) => (i < 25 ? { ratedAt: 'x', interesting: true } : {})),
    );
    const interesting = half.metrics.find((m) => m.id === 'interesting')!;
    expect(half).toMatchObject({ size: 50, rated: 25, complete: false });
    expect(interesting).toMatchObject({
      status: 'pending',
      value: '100% (25/25)',
      detail: 'provisional: 25 of 50 rated',
    });

    const exact = computeMetrics(
      fakeSample(50, (i) => ({
        ratedAt: 'x',
        interesting: i < 25,
        unfamiliar: i < 19,
        lowQuality: i < 5,
        repetitive: i < 2,
        broken: false,
      })),
    );
    const by = Object.fromEntries(exact.metrics.map((m) => [m.id, m.status]));
    expect(by).toMatchObject({
      interesting: 'met',
      unfamiliar: 'missed',
      'low-quality': 'met',
      repetitive: 'met',
      'one-click': 'met',
    });

    const worse = computeMetrics(
      fakeSample(50, (i) => ({
        ratedAt: 'x',
        lowQuality: i < 5,
        broken: i === 49,
        repetitive: i < 3,
      })),
    );
    const w = Object.fromEntries(worse.metrics.map((m) => [m.id, m.status]));
    expect(w).toMatchObject({
      'low-quality': 'missed',
      repetitive: 'missed',
      'one-click': 'missed',
    });
  });

  it('counts sources, kinds, formats and pre-1990 from the sample itself', () => {
    const m = Object.fromEntries(
      computeMetrics(fakeSample(50, () => ({}))).metrics.map((x) => [x.id, x]),
    );
    expect(m.sources).toMatchObject({ value: '6 sources, 3 kinds', status: 'met' });
    expect(m.formats).toMatchObject({ value: '4', status: 'met' });
    expect(m['pre-1990']).toMatchObject({ value: '50% (25/50)', status: 'met' });
    const narrow = Object.fromEntries(
      computeMetrics(
        fakeSample(50, () => ({
          snap: { sourceId: 'one', kind: 'archive', format: 'image', dateStart: '2020' },
        })),
      ).metrics.map((x) => [x.id, x.status]),
    );
    expect(narrow).toMatchObject({ sources: 'missed', formats: 'missed', 'pre-1990': 'missed' });
  });

  it('outside-US uses the region default, reviewer overrides win, and unknowns are flagged', () => {
    expect([
      defaultOutsideUs('south-asia'),
      defaultOutsideUs('north-america'),
      defaultOutsideUs('unknown'),
    ]).toEqual([true, false, null]);
    const m = computeMetrics(
      fakeSample(10, (i) => ({
        snap: { region: i < 4 ? 'north-america' : i < 7 ? 'unknown' : 'europe' },
        outsideUs: i === 4 ? true : null,
      })),
    );
    const outside = m.metrics.find((x) => x.id === 'outside-us')!;
    expect(outside.value).toBe('40% (4/10)'); // 3 europe + 1 override
    expect(outside.status).toBe('pending'); // unknowns remain and the sample isn't complete
    expect(outside.detail).toMatch(/2 item\(s\) have no detected region/);
  });
});

describe('sampleCsv', () => {
  it('exports one escaped row per item with a header and metadata line', () => {
    const csv = sampleCsv(
      fakeSample(2, (i) => ({
        ratedAt: i === 0 ? 'x' : null,
        interesting: i === 0 ? true : null,
        note: i === 0 ? 'has "quotes", commas' : null,
        snap: { title: 'A, B' },
      })),
    );
    const lines = csv.trim().split('\n');
    expect(lines[0]).toMatch(/^# Rabbit Hole review sample 1/);
    expect(lines[1]).toMatch(/^position,item_id,title,source/);
    expect(lines[2]).toContain('"A, B"');
    expect(lines[2]).toContain('"has ""quotes"", commas"');
    expect(lines[2]).toContain(',yes,');
    expect(lines).toHaveLength(4);
  });
});
