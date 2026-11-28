import { describe, expect, it } from 'vitest';
import {
  cleanIaTitle,
  describeCatalogueRecord,
  internetArchive,
  parseCoverage,
  type IaPool,
} from '../../src/adapters/internet-archive.ts';
import { isRejection, type ItemDraft } from '../../src/ingest/types.ts';
import { ctxBase, fakeHttp, fixtureJson, json, seededRandom } from '../helpers.ts';

const ctx = { config: {}, source: {} as any };
const docs = (f: string) => fixtureJson(`internet-archive/${f}`).response.docs as any[];
const pool = (over: Partial<IaPool> = {}): IaPool => ({ query: 'q', weight: 1, ...over });

describe('internet-archive normalise (recorded real responses)', () => {
  it.each([
    ['dli.json', 'document'],
    ['78rpm.json', 'audio'],
    ['aporee.json', 'audio'],
    ['prelinger.json', 'video'],
    ['adviews.json', 'video'],
  ] as const)('%s → well-formed %s drafts', (file, format) => {
    for (const doc of docs(file)) {
      const r = internetArchive.normalise({ doc, pool: pool({ format }) }, ctx);
      expect(isRejection(r)).toBe(false);
      const d = r as ItemDraft;
      expect(d.url).toBe(`https://archive.org/details/${encodeURIComponent(doc.identifier)}`);
      expect(d.format).toBe(format);
      expect(d.title.length).toBeGreaterThan(0);
      expect(d.title).not.toMatch(/^\[.*\]$/);
      expect(d.excerpt ?? '').not.toMatch(/dc\.[a-z]+\.|Digitized at \d+ revolutions/);
    }
  });

  it('aporee: region from coordinates, place in excerpt, open licence', () => {
    const doc = docs('aporee.json').find(
      (d) => /latitude=/.test(String(d.coverage)) && d.licenseurl,
    )!;
    const d = internetArchive.normalise({ doc, pool: pool({ format: 'audio' }) }, ctx) as ItemDraft;
    expect(d.region).toBeTruthy();
    expect(d.region).not.toBe('unknown');
    expect(d.excerpt).toMatch(/Recorded at /);
    expect(d.licenseCode).toBe(doc.licenseurl);
  });

  it('applies the minimum-downloads gate', () => {
    const doc = { ...docs('prelinger.json')[0], downloads: 10 };
    expect(
      internetArchive.normalise({ doc, pool: pool({ minDownloads: 100 }) }, ctx),
    ).toMatchObject({
      rejected: true,
      reasonCode: 'below_min_downloads',
    });
  });

  it('AdViews uses title decades, not 2010/2011 catalog dates, and preserves rights', () => {
    for (const doc of docs('adviews.json')) {
      const d = internetArchive.normalise(
        { doc, pool: pool({ format: 'video', adviewsTitleDates: true }) },
        ctx,
      ) as ItemDraft;
      expect(d.dateText).toMatch(/^19\d0–19\d9$/);
      expect(d.title).not.toMatch(/\(dmbb\d+\)/);
      expect(d.licenseUrl).toBeNull();
      expect(d.thumbUrl).toBe(`https://archive.org/services/img/${doc.identifier}`);
      if (String(doc.title).includes('1950s-1960s')) expect(d.dateText).toBe('1950–1969');
    }
  });

  it.each([
    ['Example, 1964 (dmbb123)', '1964'],
    ['Example, 1970s-1980s (dmbb123)', '1970–1989'],
    ['Example (dmbb123)', null],
    ['Example, 1980s-1950s (dmbb123)', null],
  ])('AdViews date suffix %s → %s without inventing missing dates', (title, dateText) => {
    const doc = { ...docs('adviews.json')[0], title };
    const d = internetArchive.normalise(
      { doc, pool: pool({ adviewsTitleDates: true }) },
      ctx,
    ) as ItemDraft;
    expect(d.dateText).toBe(dateText);
    // Other IA collections retain their original metadata behavior.
    expect((internetArchive.normalise({ doc, pool: pool() }, ctx) as ItemDraft).dateText).toBe(
      doc.date,
    );
  });

  it('drops upload-artefact dates for historical pools', () => {
    const doc = {
      identifier: 'x',
      title: 'Home Movies: Vacation',
      date: `${new Date().getUTCFullYear()}-06-22T16:32:16Z`,
    };
    const d = internetArchive.normalise(
      { doc, pool: pool({ ignoreDatesWithinYears: 3 }) },
      ctx,
    ) as ItemDraft;
    expect(d.dateText).toBeNull();
  });

  it('labels undated 78s with the era implied by the medium, never overriding a real date', () => {
    const era = { dateText: 'c. 1900–1960', display: '78 rpm era, c. 1900–1960' };
    const doc = { ...docs('78rpm.json')[0], date: undefined, year: undefined };
    const d = internetArchive.normalise(
      { doc, pool: pool({ format: 'audio', undatedEra: era }) },
      ctx,
    ) as ItemDraft;
    expect(d.dateText).toBe('c. 1900–1960');
    expect(d.dateDisplay).toBe('78 rpm era, c. 1900–1960');
    const dated = internetArchive.normalise(
      { doc: { ...doc, date: '1931' }, pool: pool({ format: 'audio', undatedEra: era }) },
      ctx,
    ) as ItemDraft;
    expect(dated.dateText).toBe('1931');
    expect(dated.dateDisplay).toBeNull();
  });

  it('rejects malformed docs', () => {
    for (const doc of [null, {}, { identifier: '' }, { identifier: 5 }]) {
      expect(internetArchive.normalise({ doc, pool: pool() }, ctx)).toMatchObject({
        rejected: true,
        reasonCode: 'invalid_payload',
      });
    }
  });
});

describe('IA helpers', () => {
  it('turns DLI catalogue dumps into a short description', () => {
    const r = describeCatalogueRecord(
      'Book Source: Digital Library of India Item 2015.262726 dc.contributor.author: Kate Douglas Wiggin dc.date.citation: 1913 dc.description.totalpages: 383 dc.publisher: Grosset & Dunlap, New York dc.source.library: E. C. C. Allahabad dc.subject.classification: Literature dc.title: The Story',
    );
    expect(r.excerpt).toBe(
      'Subject: Literature · Publisher: Grosset & Dunlap, New York · 383 pages · Scanned from E. C. C. Allahabad.',
    );
    expect(r.subjects).toEqual(['Literature']);
  });

  it('turns ASI library records into a short description', () => {
    const r = describeCatalogueRecord(
      'Book from the Archaeological Survey of India Central Archaeological Library, New Delhi Book Number: 3730 Book Title: Track of man Book Author: Field, Henry Book Language: English Number of Pages: 468 Publisher: Doubleday and company; New York; 1953 Subject: Civilization; Social conditions; Ancient history Source URL: http://asi.nic.in/asi_books/3730.pdf Year: 1953',
    );
    expect(r.subjects).toEqual(['Civilization', 'Social conditions', 'Ancient history']);
    expect(r.excerpt).toMatch(
      /^From the Archaeological Survey of India Central Archaeological Library · Subjects: Civilization/,
    );
    expect(r.excerpt).toMatch(/468 pages/);
  });

  it('strips 78rpm digitisation notes and placeholder descriptions', () => {
    expect(
      describeCatalogueRecord(
        'Performer: X Writer: Y. Digitized at 78 revolutions per minute. Four stylii…',
      ).excerpt,
    ).toBe('Performer: X Writer: Y.');
    expect(describeCatalogueRecord('To come.').excerpt).toBeNull();
  });

  it.each([
    ['[Home Movies: Vacation #3]', 'Home Movies: Vacation #3'],
    ['ZIGEUNERWEISEN - 1. Teil', 'Zigeunerweisen - 1. Teil'],
    ['Story of Our Flag, The', 'The Story of Our Flag'],
    ['Trip to the Moon, A', 'A Trip to the Moon'],
    ['Uruguay', 'Uruguay'],
    [
      'Main Street pedestrian bridge crossing the Wabash River, Bluffton, IN 46714, USA - Main Street pedestrian bridge crossing the Wabash River, Bluffton, IN',
      'Main Street pedestrian bridge crossing the Wabash River, Bluffton, IN 46714, USA',
    ],
    ['Riehl, Köln, Deutschland - flock of sheep', 'Riehl, Köln, Deutschland - flock of sheep'],
  ])('cleanIaTitle(%s)', (input, expected) => {
    expect(cleanIaTitle(input)).toBe(expected);
  });

  it('parses aporee coverage and plain country coverage', () => {
    expect(
      parseCoverage([
        'datum=WGS84; latitude=22.08; longitude=121.56; elevation=4; name=Lanyu, Taiwan; date=2014;',
      ]),
    ).toEqual({
      place: 'Lanyu, Taiwan',
      lat: 22.08,
      lon: 121.56,
    });
    expect(parseCoverage(['Germany'])).toEqual({ place: 'Germany', lat: null, lon: null });
  });
});

describe('internet-archive fetchBatch', () => {
  it('learns pool size and then requests random pages; skips known ids', async () => {
    const body = fixtureJson('internet-archive/aporee.json');
    body.response.numFound = 80_000;
    const { http, urls } = fakeHttp(() => json(body));
    const known = [body.response.docs[0].identifier];
    const result = await internetArchive.fetchBatch(
      {
        ...ctxBase(http, known),
        source: {} as any,
        config: {
          pools: [{ query: 'collection:radio-aporee-maps', weight: 1 }],
          rows: 15,
          maxRequests: 3,
        },
        maxCandidates: 200,
        contactConfigured: false,
        random: seededRandom(7),
        log: () => {},
      },
      null,
    );
    const pages = urls.map((u) => Number(new URL(u).searchParams.get('page')));
    expect(pages[0]).toBe(1);
    expect(pages.slice(1).some((p) => p > 1)).toBe(true);
    expect((result.cursor as any).numFound['collection:radio-aporee-maps']).toBe(80_000);
    expect(result.raw).toHaveLength(body.response.docs.length - 1); // same fixture each time + one known
  });

  it('throws when the search service returns an error body', async () => {
    const { http } = fakeHttp(() => json({ error: 'bad query' }));
    await expect(
      internetArchive.fetchBatch(
        {
          ...ctxBase(http),
          source: {} as any,
          config: { pools: [pool()] },
          maxCandidates: 10,
          contactConfigured: false,
          random: seededRandom(),
          log: () => {},
        },
        null,
      ),
    ).rejects.toThrow(/bad query/);
  });
});
