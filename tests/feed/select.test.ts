import { describe, expect, it } from 'vitest';
import {
  checkPage,
  DEFAULT_RULES,
  selectPage,
  type Candidate,
  type RecentCard,
} from '../../src/feed/select.ts';
import { REALISTIC, syntheticCandidates, weightsOf, type SyntheticSource } from './synthetic.ts';

const toRecent = (c: Candidate): RecentCard => ({
  id: c.id,
  sourceId: c.sourceId,
  format: c.format,
  era: c.era,
  region: c.region,
  subject: c.subject,
  creator: c.creator,
});

function run(sources: SyntheticSource[], seed: number, pages = 1, rules = {}, poolSeed = seed) {
  let pool = syntheticCandidates(sources, poolSeed);
  const recent: RecentCard[] = [];
  const out: ReturnType<typeof selectPage>[] = [];
  for (let page = 0; page < pages; page++) {
    const picks = selectPage(pool, {
      pageSize: 20,
      seed,
      page,
      weights: weightsOf(sources),
      recent: [...recent],
      startIndex: page * 20,
      rules,
    });
    out.push(picks);
    recent.push(...picks.map((p) => toRecent(p.candidate)));
    const used = new Set(picks.map((p) => p.candidate.id));
    pool = pool.filter((c) => !used.has(c.id));
  }
  return out;
}

describe('hard constraints hold whenever the pool allows them (property test)', () => {
  it('across 150 random pools and seeds, 3 consecutive pages each', () => {
    for (let seed = 1; seed <= 150; seed++) {
      // Satisfiable pools: 8–14 sources (20 slots ÷ cap of 3 needs ≥ 7), each with ≥ 12 items
      // (enough for 3 per page over 3 pages); random weights and sizes up to 400.
      const n = 8 + (seed % 7);
      const sources: SyntheticSource[] = Array.from({ length: n }, (_, i) => ({
        id: `s${i}`,
        weight: 0.02 + ((seed * (i + 3)) % 23) / 100,
        size: 12 + ((seed * 7919 * (i + 1)) % 389),
      }));
      const pages = run(sources, seed, 3);
      let prev: RecentCard | undefined;
      for (const picks of pages) {
        expect(picks).toHaveLength(20);
        const cards = picks.map((p) => toRecent(p.candidate));
        expect(checkPage(cards, prev), `seed ${seed}`).toEqual([]);
        expect(
          picks.every((p) => p.relaxed.length === 0 || p.relaxed.every((r) => r === 'wildcard')),
        ).toBe(true);
        prev = cards.at(-1);
      }
    }
  });

  it('holds on a realistic pool where most sources are single-format', () => {
    for (let seed = 1; seed <= 50; seed++) {
      let prev: RecentCard | undefined;
      for (const picks of run(REALISTIC, seed, 5)) {
        const cards = picks.map((p) => toRecent(p.candidate));
        expect(checkPage(cards, prev), `seed ${seed}`).toEqual([]);
        prev = cards.at(-1);
      }
    }
  });
});

describe('graceful relaxation when the pool cannot satisfy the rules', () => {
  it('a single-source pool still fills the page, marking source spacing as relaxed', () => {
    const [picks] = run([{ id: 'only', weight: 1, size: 50 }], 3);
    expect(picks).toHaveLength(20);
    expect(picks!.slice(1).every((p) => p.relaxed.includes('source-spacing'))).toBe(true);
  });

  it('too few sources for the per-page cap: the page fills and the relaxation is recorded', () => {
    const [picks] = run(
      Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, weight: 1, size: 30 })),
      9,
    );
    expect(picks).toHaveLength(20);
    expect(
      picks!.filter((p) => p.relaxed.includes('source-spacing')).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('a pool with only two formats fills the page, marking the page mix as relaxed', () => {
    const [picks] = run(
      Array.from({ length: 8 }, (_, i) => ({
        id: `s${i}`,
        weight: 1,
        size: 30,
        formats: ['image', 'audio'],
      })),
      5,
    );
    expect(picks).toHaveLength(20);
    expect(picks!.some((p) => p.relaxed.includes('page-mix'))).toBe(true);
  });

  it('returns fewer cards when the pool runs out, and nothing for an empty pool', () => {
    expect(
      run(
        [
          { id: 'a', weight: 1, size: 4 },
          { id: 'b', weight: 1, size: 3 },
        ],
        1,
      )[0],
    ).toHaveLength(7);
    expect(
      selectPage([], { pageSize: 20, seed: 1, page: 0, weights: {}, recent: [], startIndex: 0 }),
    ).toEqual([]);
  });
});

describe('determinism', () => {
  it('same pool + seed + page → identical page, regardless of input order', () => {
    const pool = syntheticCandidates(REALISTIC, 9);
    const opts = {
      pageSize: 20,
      seed: 42,
      page: 0,
      weights: weightsOf(REALISTIC),
      recent: [],
      startIndex: 0,
    };
    const a = selectPage(pool, opts).map((p) => p.candidate.id);
    const b = selectPage([...pool].reverse(), opts).map((p) => p.candidate.id);
    expect(b).toEqual(a);
  });

  it('different seeds → different pages', () => {
    const pool = syntheticCandidates(REALISTIC, 9);
    const first = (seed: number) =>
      selectPage(pool, {
        pageSize: 20,
        seed,
        page: 0,
        weights: weightsOf(REALISTIC),
        recent: [],
        startIndex: 0,
      })
        .map((p) => p.candidate.id)
        .join(',');
    const pages = new Set(Array.from({ length: 20 }, (_, i) => first(i + 1)));
    expect(pages.size).toBe(20);
  });
});

describe('source weight, not source size, governs share', () => {
  it('a 100:1 size imbalance with equal weights gives roughly equal shares', () => {
    const sources: SyntheticSource[] = [
      { id: 'huge', weight: 1, size: 2000 },
      { id: 'tiny', weight: 1, size: 20 },
    ];
    let tiny = 0;
    let total = 0;
    for (let seed = 1; seed <= 40; seed++) {
      // Isolate the weighting: no adjacency rule, no per-page cap.
      const [picks] = run(sources, seed, 1, {
        noAdjacentSource: false,
        maxPerSourcePerPage: 100,
        minFormatsPerPage: 0,
        minErasPerPage: 0,
        wildcardEvery: 0,
      });
      tiny += picks!.filter((p) => p.candidate.sourceId === 'tiny').length;
      total += picks!.length;
    }
    expect(tiny / total).toBeGreaterThan(0.4);
    expect(tiny / total).toBeLessThan(0.6);
  });

  it('a 3:1 weight ratio gives roughly a 3:1 share', () => {
    const sources: SyntheticSource[] = [
      { id: 'heavy', weight: 3, size: 500 },
      { id: 'light', weight: 1, size: 500 },
    ];
    let heavy = 0;
    let total = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const [picks] = run(sources, seed, 1, {
        noAdjacentSource: false,
        maxPerSourcePerPage: 100,
        minFormatsPerPage: 0,
        minErasPerPage: 0,
        wildcardEvery: 0,
      });
      heavy += picks!.filter((p) => p.candidate.sourceId === 'heavy').length;
      total += picks!.length;
    }
    // Recency damping pulls it a little toward even; anything clearly above 2:1 is right.
    expect(heavy / total).toBeGreaterThan(0.62);
    expect(heavy / total).toBeLessThan(0.85);
  });

  it('with default rules, no source exceeds the per-page cap even with a dominant weight', () => {
    const [picks] = run([{ id: 'big', weight: 10, size: 500 }, ...REALISTIC.slice(1)], 7);
    expect(picks!.filter((p) => p.candidate.sourceId === 'big').length).toBeLessThanOrEqual(
      DEFAULT_RULES.maxPerSourcePerPage,
    );
  });
});

describe('wildcards, creators, resurfacing', () => {
  it('every 8th card is a wildcard aimed at the least-represented subject or region', () => {
    const pages = run(REALISTIC, 11, 2);
    const all = pages.flat();
    for (const idx of [7, 15, 23, 31, 39]) expect(all[idx]!.reason).toMatch(/^wildcard-/);
    const history = all.slice(0, 7).map((p) => p.candidate.subject);
    const chosen = all[7]!.candidate.subject;
    const countOf = (s: string) => history.filter((h) => h === s).length;
    expect(countOf(chosen)).toBe(0); // with 8 subjects and 7 prior cards, an unseen one exists
  });

  it('avoids repeating a creator within a page when alternatives exist', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const sources: SyntheticSource[] = [
        {
          id: 'prolific',
          weight: 3,
          size: 200,
          creators: [
            'Diego Delso',
            'Basile Morin',
            ...Array.from({ length: 40 }, (_, i) => `c${i}`),
          ],
        },
        ...REALISTIC.slice(1, 8),
      ];
      const [picks] = run(sources, seed);
      const creators = picks!.map((p) => p.candidate.creator);
      expect(creators.filter((c) => c === 'Diego Delso').length).toBeLessThanOrEqual(1);
    }
  });

  it('prefers items that have rarely been shown (resurfacing)', () => {
    const pool = syntheticCandidates([{ id: 'a', weight: 1, size: 200 }], 4).map((c, i) => ({
      ...c,
      quality: 5,
      timesServed: i % 2 === 0 ? 0 : 40,
    }));
    const picks = selectPage(pool, {
      pageSize: 20,
      seed: 4,
      page: 0,
      weights: { a: 1 },
      recent: [],
      startIndex: 0,
      rules: { noAdjacentSource: false, maxPerSourcePerPage: 100 },
    });
    expect(picks.filter((p) => p.candidate.timesServed === 0).length).toBeGreaterThanOrEqual(15);
  });

  it('does not place the same source first on a page as last on the previous page', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const pool = syntheticCandidates(REALISTIC, seed);
      const recent: RecentCard[] = [
        {
          id: -1,
          sourceId: 'commons',
          format: 'image',
          era: 'unknown',
          region: 'unknown',
          subject: 'unknown',
          creator: null,
        },
      ];
      const [first] = selectPage(pool, {
        pageSize: 20,
        seed,
        page: 1,
        weights: weightsOf(REALISTIC),
        recent,
        startIndex: 20,
      });
      expect(first!.candidate.sourceId).not.toBe('commons');
    }
  });
});
