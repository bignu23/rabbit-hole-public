import { describe, expect, it } from 'vitest';
import { resizeIiif, splitWellcomeTitle, wellcome } from '../../src/adapters/wellcome.ts';
import { isRejection, type ItemDraft } from '../../src/ingest/types.ts';
import { ctxBase, fakeHttp, fixtureJson, json, seededRandom } from '../helpers.ts';

const ctx = { config: {}, source: {} as any };
const works = fixtureJson('wellcome/works-india.json').results as any[];

describe('wellcome normalise (recorded real response)', () => {
  it('produces image drafts with open licences and large IIIF thumbnails', () => {
    for (const work of works) {
      const r = wellcome.normalise({ work, query: 'India' }, ctx);
      expect(isRejection(r)).toBe(false);
      const d = r as ItemDraft;
      expect(d.url).toBe(`https://wellcomecollection.org/works/${work.id}`);
      expect(d.format).toBe('image');
      expect(d.thumbUrl).toMatch(/\/full\/!800,800\/0\/default\.jpg$/);
      expect(['Public domain', 'CC0', 'CC BY']).toContain(d.licenseCode);
      expect(d.title).not.toMatch(/\.\s*$/);
    }
  });

  it('rejects works without an image', () => {
    const work = { ...works[0], thumbnail: null };
    expect(wellcome.normalise({ work, query: 'x' }, ctx)).toMatchObject({
      rejected: true,
      reasonCode: 'no_image',
    });
  });

  it('rejects malformed works', () => {
    expect(wellcome.normalise({ work: { id: 'x' }, query: 'x' }, ctx)).toMatchObject({
      reasonCode: 'invalid_payload',
    });
  });
});

describe('Wellcome helpers', () => {
  it.each([
    [
      "India: a fishmonger's stall. Watercolour, 18--.",
      "India: a fishmonger's stall",
      'Watercolour, 18--.',
    ],
    [
      'A table with three skeletons surrounded by organic remains and other animals. Engraving by R. Scott after Captain T. Brown.',
      'A table with three skeletons surrounded by organic remains and other animals',
      'Engraving by R. Scott after Captain T. Brown.',
    ],
    ['St. Bartholomew. Line engraving.', 'St. Bartholomew', 'Line engraving.'],
    ['The dancing faun', 'The dancing faun', null],
  ])('splitWellcomeTitle(%s)', (input, title, rest) => {
    expect(splitWellcomeTitle(input)).toEqual({ title, rest });
  });

  it('resizes IIIF image URLs', () => {
    expect(resizeIiif('https://iiif.wellcomecollection.org/image/V1/full/300,/0/default.jpg')).toBe(
      'https://iiif.wellcomecollection.org/image/V1/full/!800,800/0/default.jpg',
    );
    expect(
      resizeIiif('https://iiif.wellcomecollection.org/thumbs/b1.jp2/full/!200,200/0/default.jpg'),
    ).toBe('https://iiif.wellcomecollection.org/thumbs/b1.jp2/full/!800,800/0/default.jpg');
  });
});

describe('wellcome fetchBatch', () => {
  it('probes the result count, then fetches a random page within the 10,000-result window', async () => {
    const { http, urls } = fakeHttp((url) => {
      const u = new URL(url);
      if (u.searchParams.get('pageSize') === '1')
        return json({ totalResults: 47_868, results: [] });
      return json({ results: works });
    });
    const result = await wellcome.fetchBatch(
      {
        ...ctxBase(http),
        source: {} as any,
        config: {
          seeds: ['India'],
          seedProbability: 1,
          pageSize: 50,
          maxRequests: 1,
          licences: ['pdm'],
        },
        maxCandidates: 100,
        contactConfigured: false,
        random: seededRandom(2),
        log: () => {},
      },
      null,
    );
    const page = Number(new URL(urls[1]!).searchParams.get('page'));
    expect(page).toBeGreaterThanOrEqual(1);
    expect(page).toBeLessThanOrEqual(200); // 10,000 / 50
    expect(new URL(urls[1]!).searchParams.get('query')).toBe('India');
    expect(new URL(urls[1]!).searchParams.get('items.locations.license')).toBe('pdm');
    expect(result.raw).toHaveLength(works.length);
  });
});
