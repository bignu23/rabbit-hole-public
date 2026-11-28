import { describe, expect, it } from 'vitest';
import { buildFeedPage } from '../../src/feed/service.ts';
import { memoryDb } from '../helpers.ts';
import { insertSyntheticItems, type SyntheticSource } from './synthetic.ts';

/** M3 acceptance: p95 feed response < 150 ms with a 50k-item pool (measured in-process). */
describe('feed performance', () => {
  it('p95 page build under 150 ms with 50,000 items across 22 sources', () => {
    const sources: SyntheticSource[] = Array.from({ length: 22 }, (_, i) => ({
      id: `src${i}`,
      weight: 0.01 + (i % 5) * 0.03,
      size: i === 0 ? 15_000 : Math.round(35_000 / 21),
    }));
    const db = memoryDb();
    insertSyntheticItems(db, sources);
    expect(db.prepare('SELECT COUNT(*) FROM items').pluck().get()).toBeGreaterThanOrEqual(50_000);

    const times: number[] = [];
    let session: string | undefined;
    for (let i = 0; i < 60; i++) {
      if (i % 6 === 0) session = undefined; // mix of new sessions and deep scrolls
      const t = performance.now();
      const page = buildFeedPage(db, { session });
      times.push(performance.now() - t);
      session = page.session;
      expect(page.items).toHaveLength(20);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.floor(times.length * 0.95)]!;
    console.log(
      `feed page build over 50k items: median ${times[30]!.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`,
    );
    expect(p95).toBeLessThan(150);
  }, 60_000);
});
