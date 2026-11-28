import { describe, expect, it } from 'vitest';
import {
  buildSearchUrl,
  chooseDateText,
  cleanCreator,
  cleanTitle,
  subjectCategories,
  wikimediaCommons,
} from '../../src/adapters/wikimedia-commons.ts';
import { isRejection, type ItemDraft } from '../../src/ingest/types.ts';
import { ctxBase, fakeHttp, json, loadCommonsFixture, seededRandom } from '../helpers.ts';

const ctx = { config: {}, source: {} as any };
const FIXTURE_NAMES = ['featured-kerala', 'valued-lithograph', 'featured-random'];

describe('wikimedia-commons normalise (recorded real responses)', () => {
  for (const name of FIXTURE_NAMES) {
    it(`normalises every record in ${name} into a well-formed draft`, () => {
      const fx = loadCommonsFixture(name);
      const pages = fx.body.query.pages as unknown[];
      expect(pages.length).toBeGreaterThan(0);
      for (const page of pages) {
        const r = wikimediaCommons.normalise({ page, pool: fx.pool, seed: fx.seed }, ctx);
        if (isRejection(r)) {
          expect(r.reasonCode).toBe('unsupported_media');
          continue;
        }
        expect(r.externalId).toMatch(/^\d+$/);
        expect(r.url).toMatch(/^https:\/\/commons\.wikimedia\.org\/wiki\/File:/);
        expect(r.format).toBe('image');
        expect(r.title.length).toBeGreaterThan(0);
        expect(r.title).not.toMatch(/QS:|^File:|\.(jpe?g|png|tiff?)$/i);
        expect(r.thumbUrl).toMatch(/^https:\/\//);
        expect(r.licenseCode).toBeTruthy();
        expect(r.signals?.curated).toBe(true);
      }
    });
  }

  it('extracts the expected fields from a known record', () => {
    const fx = loadCommonsFixture('featured-kerala');
    const page = fx.body.query.pages.find((p: any) => p.title.includes('Theyyam of Kerala 3'));
    const r = wikimediaCommons.normalise({ page, pool: fx.pool, seed: 'Kerala' }, ctx) as ItemDraft;
    expect(r.title).toBe('Theyyam of Kerala 3');
    expect(r.creator).toBe('Shagil Kannur');
    expect(r.licenseCode).toBe('CC BY-SA 4.0');
    expect(r.subjects).toEqual([
      'January 2020 India photographs',
      'Rituals',
      'Theyyam at Muzhappilangad Porkkali Kavu',
    ]);
  });

  it('rejects malformed payloads without throwing', () => {
    for (const page of [
      null,
      {},
      { pageid: 'x' },
      { pageid: 1, title: 'File:A.jpg' },
      { pageid: 1, title: 'File:A.jpg', imageinfo: [] },
    ]) {
      const r = wikimediaCommons.normalise({ page, pool: 'Quality images', seed: null }, ctx);
      expect(isRejection(r)).toBe(true);
      if (isRejection(r)) expect(r.reasonCode).toBe('invalid_payload');
    }
  });

  it('rejects non-image media', () => {
    const r = wikimediaCommons.normalise(
      {
        page: {
          pageid: 5,
          title: 'File:Song.ogg',
          imageinfo: [
            {
              descriptionurl: 'https://commons.wikimedia.org/wiki/File:Song.ogg',
              mime: 'audio/ogg',
            },
          ],
        },
        pool: 'Quality images',
        seed: null,
      },
      ctx,
    );
    expect(r).toMatchObject({ rejected: true, reasonCode: 'unsupported_media' });
  });
});

describe('Commons helpers', () => {
  it.each([
    ['Prokofieff (i.e. Prokofiev) LCCN2014708419 Crop 2', 'Prokofieff (i.e. Prokofiev)'],
    ['Western Bowerbird 0A2A0436', 'Western Bowerbird'],
    ['Boulevard Montmartre, Spring title QS:P1476,en:"Boulevard"', 'Boulevard Montmartre, Spring'],
    [
      'Cesena - Biblioteca Malatestiana - 2025-09-09 22-03-05 001',
      'Cesena - Biblioteca Malatestiana',
    ],
    ['French: Enfants de mariniers label QS:Lfr,"Enfants de mariniers"', 'Enfants de mariniers'],
    ['Theyyam of Kerala 3', 'Theyyam of Kerala 3'],
    ['Apollo 11', 'Apollo 11'],
    ['Find the range of your patriotism2', 'Find the range of your patriotism'],
    [
      'Real Monasterio de San Juan de la Peña, Huesca, España, 2023-01-05, DD 66-68 HDR',
      'Real Monasterio de San Juan de la Peña, Huesca, España',
    ],
    ['Cementera, Yura, Perú, 2015-08-01, DD 129-131 HDR', 'Cementera, Yura, Perú'],
    ['Theyyam of Kerala 3', 'Theyyam of Kerala 3'],
  ])('cleanTitle(%s)', (input, expected) => {
    expect(cleanTitle(input)).toBe(expected);
  });

  it('prefers a year in the title over a photo capture date', () => {
    expect(chooseDateText('Taken on 16 June 2018', "L'omnibus (1895) - Pierre Bonnard")).toBe(
      '1895',
    );
    expect(chooseDateText('Taken on 7 May 2022', 'Caprice - Goya 1818-1819 - Musée')).toBe(
      '1818-1819',
    );
    expect(chooseDateText('15 January 2020 (according to Exif data)', 'Theyyam of Kerala 3')).toBe(
      '15 January 2020 (according to Exif data)',
    );
    expect(chooseDateText('c. 1890', 'Something 1700')).toBe('c. 1890');
  });

  it('cleans creator boilerplate', () => {
    expect(cleanCreator('Myself – <a href="#">Herby</a> talk thyme')).toBe('Herby talk thyme');
    expect(cleanCreator('Own work')).toBeNull();
    expect(cleanCreator('Unknown author')).toBeNull();
    expect(cleanCreator('<a>Charles J. Sharp</a>')).toBe('Charles J. Sharp');
  });

  it('drops provenance and housekeeping categories', () => {
    expect(
      subjectCategories([
        { title: 'Category:1897 in Paris' },
        {
          title:
            'Category:Google Art Project works in private collection (formerly in the Israel Museum, Jerusalem)',
        },
        { title: 'Category:Collection of Max Silberberg' },
        { title: 'Category:Taken with Canon EOS 5D' },
        { title: 'Category:Theyyam' },
      ]),
    ).toEqual(['1897 in Paris', 'Theyyam']);
  });

  it('builds a random-sorted, pool-restricted search URL', () => {
    const url = new URL(
      buildSearchUrl(
        {
          pools: [],
          seeds: [],
          seedProbability: 0,
          batchSize: 50,
          maxRequests: 1,
          thumbWidth: 800,
        },
        'Quality images',
        'kolam',
      ),
    );
    expect(url.searchParams.get('gsrsearch')).toBe('incategory:"Quality_images" kolam');
    expect(url.searchParams.get('gsrsort')).toBe('random');
    expect(url.searchParams.get('gsrnamespace')).toBe('6');
  });
});

describe('wikimedia-commons fetchBatch', () => {
  const config = {
    pools: [{ category: 'Featured pictures on Wikimedia Commons', weight: 1 }],
    seeds: ['Kerala', 'lithograph', 'kolam'],
    seedProbability: 1,
    batchSize: 20,
    maxRequests: 5,
    minIntervalMs: 0,
  };

  it('stops at maxCandidates, de-duplicates page ids and avoids recently used seeds', async () => {
    const fx = loadCommonsFixture('featured-kerala');
    const { http, urls } = fakeHttp(() => json(fx.body));
    const result = await wikimediaCommons.fetchBatch(
      {
        ...ctxBase(http),
        source: {} as any,
        config,
        maxCandidates: 30,
        contactConfigured: true,
        random: seededRandom(1),
        log: () => {},
      },
      { recentSeeds: ['Kerala', 'kolam'], requestsTotal: 0 },
    );
    // Same 20 pages each time → only 20 unique, so it keeps asking until maxRequests.
    expect(result.raw).toHaveLength(20);
    expect(urls).toHaveLength(5);
    expect(new URL(urls[0]!).searchParams.get('gsrsearch')).toContain('lithograph');
    expect((result.cursor as any).requestsTotal).toBe(5);
  });

  it('throws on an API error body so the run is recorded as failed', async () => {
    const { http } = fakeHttp(() => json({ error: { info: 'bad request' } }));
    await expect(
      wikimediaCommons.fetchBatch(
        {
          ...ctxBase(http),
          source: {} as any,
          config,
          maxCandidates: 10,
          contactConfigured: true,
          random: seededRandom(),
          log: () => {},
        },
        null,
      ),
    ).rejects.toThrow(/bad request/);
  });
});

describe('historical pools', () => {
  it('adds the pool filter to the search query', () => {
    const url = new URL(
      buildSearchUrl(
        {
          pools: [],
          seeds: [],
          seedProbability: 0,
          batchSize: 50,
          maxRequests: 1,
          thumbWidth: 800,
        },
        {
          category: 'Featured pictures on Wikimedia Commons',
          weight: 1,
          filter: 'hastemplate:"PD-Art"',
        },
        'India',
      ),
    );
    expect(url.searchParams.get('gsrsearch')).toBe(
      'incategory:"Featured_pictures_on_Wikimedia_Commons" hastemplate:"PD-Art" India',
    );
  });

  it('respects a per-pool seed probability of zero', async () => {
    const fx = loadCommonsFixture('featured-random');
    const { http, urls } = fakeHttp(() => json(fx.body));
    await wikimediaCommons.fetchBatch(
      {
        ...ctxBase(http),
        source: {} as any,
        config: {
          pools: [
            {
              category: 'Featured pictures on Wikimedia Commons',
              weight: 1,
              filter: 'hastemplate:"PD-old"',
              seedProbability: 0,
            },
          ],
          seeds: ['Kerala'],
          seedProbability: 1,
          batchSize: 20,
          maxRequests: 2,
          minIntervalMs: 0,
        },
        maxCandidates: 100,
        contactConfigured: true,
        random: seededRandom(3),
        log: () => {},
      },
      null,
    );
    for (const u of urls)
      expect(new URL(u).searchParams.get('gsrsearch')).toBe(
        'incategory:"Featured_pictures_on_Wikimedia_Commons" hastemplate:"PD-old"',
      );
  });
});
