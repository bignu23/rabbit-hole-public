import { describe, expect, it } from 'vitest';
import { formatForLink, hackerNews, isBlockedDomain } from '../../src/adapters/hacker-news.ts';
import type { ItemDraft } from '../../src/ingest/types.ts';
import { ctxBase, fixtureJson, json, routedHttp, seededRandom, text } from '../helpers.ts';

const hits = fixtureJson('hacker-news/search.json').hits as any[];
const ctx = { config: {}, source: {} as any };

describe('hacker-news normalise', () => {
  it('links to the original page and keeps the thread as community context', () => {
    const hit = hits.find((h) => h.url)!;
    const d = hackerNews.normalise(
      {
        hit,
        meta: {
          title: null,
          description: 'A long description of the page.',
          image: null,
          siteName: 'Example',
          publishedTime: '2009-01-02',
          author: null,
          lang: 'en',
          type: null,
        },
      },
      ctx,
    ) as ItemDraft;
    expect(d.url).toBe(hit.url);
    expect(d.excerpt).toBe('A long description of the page.');
    expect(d.dateText).toBe('2009-01-02');
    expect(d.communityContext).toMatchObject({
      community: 'Hacker News',
      threadUrl: `https://news.ycombinator.com/item?id=${hit.objectID}`,
      points: hit.points,
    });
  });

  it('uses a year in the title as the original date', () => {
    const d = hackerNews.normalise(
      {
        hit: {
          ...hits[0],
          url: 'https://x.example/a',
          title: 'The Worst Mistake in the History of the Human Race (1987)',
        },
        meta: null,
      },
      ctx,
    ) as ItemDraft;
    expect(d.title).toBe('The Worst Mistake in the History of the Human Race');
    expect(d.dateText).toBe('1987');
  });

  it('rejects text-only posts', () => {
    expect(hackerNews.normalise({ hit: { ...hits[0], url: null }, meta: null }, ctx)).toMatchObject(
      { reasonCode: 'no_link' },
    );
  });

  it.each([
    ['Show HN: My tiny synth', 'https://synth.example/', 'website'],
    ['A paper', 'https://x.example/paper.pdf', 'document'],
    ['A repo', 'https://github.com/a/b', 'website'],
    ['An essay', 'https://x.example/essays/1', 'article'],
  ] as const)('formatForLink(%s)', (title, url, format) => {
    expect(formatForLink(title, url)).toBe(format);
  });

  it('matches blocked domains including subdomains', () => {
    expect(isBlockedDomain('https://www.nytimes.com/a', ['nytimes.com'])).toBe(true);
    expect(isBlockedDomain('https://cooking.nytimes.com/a', ['nytimes.com'])).toBe(true);
    expect(isBlockedDomain('https://notnytimes.com/a', ['nytimes.com'])).toBe(false);
  });
});

describe('hacker-news fetchBatch', () => {
  it('filters blocked domains/titles, fetches previews politely, and samples old windows', async () => {
    const page = [
      {
        objectID: '1',
        title: 'A forgotten map of Kerala',
        url: 'https://maps.example/kerala',
        points: 120,
        num_comments: 4,
        created_at: '2011-03-01T00:00:00Z',
        created_at_i: 1298937600,
      },
      {
        objectID: '2',
        title: 'Big newspaper story',
        url: 'https://www.nytimes.com/x',
        points: 500,
        num_comments: 9,
        created_at: '2011-03-01T00:00:00Z',
        created_at_i: 1298937600,
      },
      {
        objectID: '3',
        title: 'Google launches a thing',
        url: 'https://blog.example/g',
        points: 300,
        num_comments: 9,
        created_at: '2011-03-01T00:00:00Z',
        created_at_i: 1298937600,
      },
      {
        objectID: '4',
        title: 'Ask HN: what do you read?',
        url: null,
        points: 90,
        num_comments: 9,
        created_at: '2011-03-01T00:00:00Z',
        created_at_i: 1298937600,
      },
      {
        objectID: '5',
        title: 'Private garden',
        url: 'https://private.example/garden',
        points: 80,
        num_comments: 2,
        created_at: '2011-03-01T00:00:00Z',
        created_at_i: 1298937600,
      },
    ];
    const { http, urls } = routedHttp([
      ['https://hn.algolia.com/', () => json({ hits: page })],
      [
        'https://maps.example/kerala',
        () =>
          text(
            '<html><head><meta property="og:description" content="Hand-drawn survey map."></head></html>',
          ),
      ],
      ['https://private.example/robots.txt', () => text('User-agent: *\nDisallow: /\n')],
    ]);
    const res = await hackerNews.fetchBatch(
      {
        ...ctxBase(http),
        source: {} as any,
        config: {
          seeds: [],
          minPoints: 50,
          maxRequests: 1,
          blockedDomains: ['nytimes.com'],
          blockedTitlePattern: '\\bgoogle\\b',
        },
        maxCandidates: 60,
        contactConfigured: false,
        random: seededRandom(1),
        log: () => {},
      },
      null,
    );
    const ids = res.raw.map((r: any) => r.hit.objectID);
    expect(ids).toEqual(['1', '5']);
    expect((res.raw[0] as any).meta.description).toBe('Hand-drawn survey map.');
    expect((res.raw[1] as any).meta).toBeNull(); // robots.txt disallowed → no page fetch
    expect(urls).not.toContain('https://private.example/garden');
    const search = new URL(urls[0]!);
    expect(search.searchParams.get('numericFilters')).toMatch(/points>=50/);
    const from = Number(search.searchParams.get('numericFilters')!.match(/created_at_i>(\d+)/)![1]);
    expect(from).toBeLessThan(Date.UTC(new Date().getUTCFullYear(), 0, 1) / 1000);
  });
});
