import { describe, expect, it } from 'vitest';
import { scoreQuality, type QualityInput } from '../../src/ingest/stages/quality.ts';

const base: QualityInput = {
  format: 'image',
  title: 'Theyyam of Kerala',
  excerpt: null,
  hasDate: false,
  licenceKnown: false,
  thumbUrl: 'https://example.org/t.jpg',
  trustTier: 2,
  signals: {},
};
const reasons = (i: Partial<QualityInput>) =>
  Object.fromEntries(scoreQuality({ ...base, ...i }).reasons);

describe('quality rules', () => {
  it('large_image: +2 for ≥1000px short side, −2 under 400px', () => {
    expect(reasons({ signals: { originalWidth: 3000, originalHeight: 2000 } }).large_image).toBe(2);
    expect(reasons({ signals: { originalWidth: 300, originalHeight: 200 } }).large_image).toBe(-2);
    expect(
      reasons({ format: 'article', signals: { originalWidth: 3000, originalHeight: 2000 } })
        .large_image,
    ).toBeUndefined();
  });
  it('no_thumbnail: −3 for images without one', () => {
    expect(reasons({ thumbUrl: null }).no_thumbnail).toBe(-3);
  });
  it('has_excerpt: +1 for ≥80 chars, −1 for none', () => {
    expect(reasons({ excerpt: 'x'.repeat(80) }).has_excerpt).toBe(1);
    expect(reasons({ excerpt: null }).has_excerpt).toBe(-1);
    expect(reasons({ excerpt: 'short' }).has_excerpt).toBeUndefined();
  });
  it('has_date and licence_known: +1 each', () => {
    expect(reasons({ hasDate: true }).has_date).toBe(1);
    expect(reasons({ licenceKnown: true }).licence_known).toBe(1);
  });
  it('trust_tier: +2 for tier 1, −1 for tier 3', () => {
    expect(reasons({ trustTier: 1 }).trust_tier).toBe(2);
    expect(reasons({ trustTier: 3 }).trust_tier).toBe(-1);
    expect(reasons({ trustTier: 2 }).trust_tier).toBeUndefined();
  });
  it('curated_selection: +2', () => {
    expect(reasons({ signals: { curated: true } }).curated_selection).toBe(2);
  });
  it.each([
    'Untitled',
    'IMG_2041',
    'DSC 0042',
    'Photograph',
    'Box 3, folder 12',
    'Plate 4',
    '1234',
  ])('generic_title: −3 for "%s"', (title) => {
    expect(reasons({ title }).generic_title).toBe(-3);
  });
  it.each(['Theyyam of Kerala 3', 'Great cormorant landing', 'The 1903 first flight'])(
    'generic_title does not fire for "%s"',
    (title) => {
      expect(reasons({ title }).generic_title).toBeUndefined();
    },
  );
  it.each(["You won't believe this temple", 'Top 10 bridges', 'AMAZING SUNSET OVER THE SEA'])(
    'clickbait: −2 for "%s"',
    (title) => {
      expect(reasons({ title }).clickbait).toBe(-2);
    },
  );
  it('has_discussion: +1 for ≥ 20 comments', () => {
    expect(reasons({ signals: { comments: 25 } }).has_discussion).toBe(1);
    expect(reasons({ signals: { comments: 3 } }).has_discussion).toBeUndefined();
  });
  it('sums points into a score', () => {
    const r = scoreQuality({
      ...base,
      excerpt: 'x'.repeat(100),
      hasDate: true,
      licenceKnown: true,
      trustTier: 1,
      signals: { curated: true, originalWidth: 4000, originalHeight: 3000 },
    });
    expect(r.score).toBe(2 + 1 + 1 + 1 + 2 + 2);
  });
});
