import { describe, expect, it } from 'vitest';
import { cleanSummary, feed, type FeedRaw } from '../../src/adapters/feed.ts';
import { parseFeed } from '../../src/ingest/feeds.ts';
import { SOURCE_DEFINITIONS } from '../../src/sources/definitions.ts';
import type { ItemDraft } from '../../src/ingest/types.ts';
import { ctxBase, fixtureText, routedHttp, seededRandom, text } from '../helpers.ts';

const baseCtx = (http: any, config: Record<string, unknown>, known: string[] = []) => ({
  ...ctxBase(http, known),
  source: {} as any,
  config,
  maxCandidates: 200,
  contactConfigured: false,
  random: seededRandom(4),
  log: () => {},
});

describe('feed normalise', () => {
  it('Psyche back catalogue fetches Guides and normalises recorded publisher metadata', async () => {
    const source = SOURCE_DEFINITIONS.find((s) => s.id === 'psyche')!;
    const url = 'https://psyche.co/guides/how-to-enter-a-state-of-flow';
    const { http } = routedHttp([
      [/\/robots\.txt$/, () => text('', 404)],
      [
        String(source.config.feedUrl),
        () => text('<rss><channel><title>Psyche</title></channel></rss>'),
      ],
      [
        String(source.config.sitemapUrl),
        () =>
          text(
            `<urlset><url><loc>${url}</loc></url><url><loc>https://psyche.co/about</loc></url></urlset>`,
          ),
      ],
      [url, () => text(fixtureText('pages/psyche-guide.html'))],
    ]);
    const result = await feed.fetchBatch(baseCtx(http, source.config), null);
    const page = result.raw.find((r: any) => r.kind === 'page');
    expect(page).toBeTruthy();
    const draft = feed.normalise(page, { source: {} as any, config: source.config }) as ItemDraft;
    expect(draft).toMatchObject({
      title: 'How to enter a state of flow',
      format: 'article',
      // This head-only fixture supplies no date; never substitute the sitemap's modification date.
      dateText: null,
      url,
    });
    expect(draft.excerpt).toContain('sweet immersion');
    expect(result.raw).toHaveLength(1);
  });
  it('podcast entries become playable audio items', () => {
    const f = parseFeed(fixtureText('feeds/in-our-time.xml'));
    const d = feed.normalise(
      {
        kind: 'entry',
        entry: f.entries[0]!,
        feedTitle: f.title,
        feedUrl: 'https://x',
      } satisfies FeedRaw,
      { config: {}, source: {} as any },
    ) as ItemDraft;
    expect(d.format).toBe('audio');
    expect(d.mediaUrl).toMatch(/\.mp3$/);
    expect(d.durationS).toBeGreaterThan(600);
  });

  it('applies titleSuffix, siteName stripping and formatRules to sitemap pages', () => {
    const d = feed.normalise(
      {
        kind: 'page',
        url: 'https://aeon.co/videos/a-film',
        meta: {
          title: 'A film | Aeon Videos',
          description: 'd',
          image: null,
          siteName: null,
          publishedTime: '2015-08-10',
          author: null,
          lang: 'en',
          type: null,
        },
      },
      {
        config: {
          titleSuffix: ' [|] Aeon.*$',
          formatRules: [{ pattern: '/videos/', format: 'video' }],
        },
        source: {} as any,
      },
    ) as ItemDraft;
    expect(d).toMatchObject({
      title: 'A film',
      format: 'video',
      externalId: 'https://aeon.co/videos/a-film',
      dateText: '2015-08-10',
    });
  });

  it('turns fetch errors into rejections', () => {
    expect(
      feed.normalise(
        {
          kind: 'error',
          url: 'https://x.example/a',
          reasonCode: 'robots_disallowed',
          detail: 'no',
        },
        { config: {}, source: {} as any },
      ),
    ).toMatchObject({
      rejected: true,
      reasonCode: 'robots_disallowed',
    });
  });

  it('cleans Drupal-style summary boilerplate', () => {
    expect(
      cleanSummary('Gwalior dharmendra Mon, 03/09/2026 - 22:16 Gwalior is a city.', 'Gwalior'),
    ).toBe('Gwalior is a city.');
    expect(cleanSummary('<p>Good text.</p><p>The post X appeared first on Y.</p>', 'T')).toBe(
      'Good text.',
    );
    expect(cleanSummary(null, 'x')).toBeNull();
  });
});

describe('feed fetchBatch', () => {
  it('reads the feed, then samples unseen sitemap pages respecting robots.txt', async () => {
    const { http, urls } = routedHttp([
      [
        'https://mag.example/robots.txt',
        () => text('User-agent: *\nDisallow: /private/\nCrawl-delay: 2\n'),
      ],
      [
        'https://mag.example/feed',
        () =>
          text(
            fixtureText('feeds/pdr.xml').replaceAll(
              'https://publicdomainreview.org',
              'https://mag.example',
            ),
          ),
      ],
      [
        'https://mag.example/sitemap.xml',
        () =>
          text(
            '<sitemapindex><sitemap><loc>https://mag.example/sitemap-tags.xml</loc></sitemap><sitemap><loc>https://mag.example/sitemap-posts.xml</loc></sitemap></sitemapindex>',
          ),
      ],
      [
        'https://mag.example/sitemap-posts.xml',
        () =>
          text(
            `<urlset>${['essay/old-one', 'essay/old-two', 'essay/seen', 'private/x', 'about']
              .map((p) => `<url><loc>https://mag.example/${p}</loc></url>`)
              .join('')}</urlset>`,
          ),
      ],
      [
        /https:\/\/mag\.example\/essay\//,
        (u) =>
          text(
            `<html><head><title>${u.split('/').pop()} – Mag</title><meta name="description" content="About ${u}"></head></html>`,
          ),
      ],
    ]);
    const res = await feed.fetchBatch(
      baseCtx(
        http,
        {
          feedUrl: 'https://mag.example/feed',
          sitemapUrl: 'https://mag.example/sitemap.xml',
          childSitemapPattern: 'posts',
          sitemapUrlPattern: '/(essay|private)/',
          sitemapPagesPerRun: 10,
        },
        ['https://mag.example/essay/seen'],
      ),
      null,
    );
    const pages = res.raw
      .filter((r: any) => r.kind === 'page')
      .map((r: any) => r.url)
      .sort();
    const errors = res.raw.filter((r: any) => r.kind === 'error');
    expect(res.raw.filter((r: any) => r.kind === 'entry')).toHaveLength(5);
    expect(pages).toEqual([
      'https://mag.example/essay/old-one',
      'https://mag.example/essay/old-two',
    ]);
    expect(errors).toEqual([
      expect.objectContaining({
        url: 'https://mag.example/private/x',
        reasonCode: 'robots_disallowed',
      }),
    ]);
    expect(urls).not.toContain('https://mag.example/sitemap-tags.xml');
    expect(urls).not.toContain('https://mag.example/private/x');
    expect((res.cursor as any).childSitemaps).toHaveLength(2);
  });

  it('a dead blog in a feed list becomes a rejection, not a failed run', async () => {
    const { http } = routedHttp([
      [
        'https://list.example/smallweb.txt',
        () => text('https://ok.example/feed\nhttps://dead.example/feed\nnot a url\n'),
      ],
      ['https://ok.example/feed', () => text(fixtureText('feeds/pdr.xml'))],
      ['https://dead.example/feed', () => text('gone', 410)],
    ]);
    const res = await feed.fetchBatch(
      baseCtx(http, {
        feedListUrl: 'https://list.example/smallweb.txt',
        feedsPerRun: 5,
        entriesPerFeed: 2,
      }),
      null,
    );
    expect(res.raw.filter((r: any) => r.kind === 'entry')).toHaveLength(2);
    expect(res.raw.filter((r: any) => r.kind === 'error')).toEqual([
      expect.objectContaining({ url: 'https://dead.example/feed', reasonCode: 'feed_failed' }),
    ]);
  });
});

describe('shared links', () => {
  it('rejects entries whose link is shared by several entries (landing pages)', async () => {
    const items = ['A', 'B', 'C', 'D']
      .map(
        (t) =>
          `<item><title>${t}</title><link>https://host.example/</link><guid>${t}</guid></item>`,
      )
      .join('');
    const { http } = routedHttp([
      [
        'https://pod.example/feed',
        () =>
          text(
            `<rss><channel><title>Pod</title>${items}<item><title>E</title><link>https://pod.example/e</link></item></channel></rss>`,
          ),
      ],
    ]);
    const res = await feed.fetchBatch(baseCtx(http, { feedUrl: 'https://pod.example/feed' }), null);
    expect(
      res.raw.filter((r: any) => r.kind === 'error' && r.reasonCode === 'shared_link'),
    ).toHaveLength(4);
    expect(res.raw.filter((r: any) => r.kind === 'entry')).toHaveLength(1);
  });
});

describe('flat sitemaps', () => {
  it('re-reads a flat urlset sitemap on every run (regression: cached as "no children")', async () => {
    const { http } = routedHttp([
      [
        'https://flat.example/sitemap.xml',
        () =>
          text(
            '<urlset><url><loc>https://flat.example/essays/a</loc></url><url><loc>https://flat.example/essays/b</loc></url></urlset>',
          ),
      ],
      [
        /https:\/\/flat\.example\/essays\//,
        () => text('<html><head><title>T</title></head></html>'),
      ],
    ]);
    const config = { sitemapUrl: 'https://flat.example/sitemap.xml', sitemapPagesPerRun: 1 };
    const first = await feed.fetchBatch(baseCtx(http, config), null);
    const second = await feed.fetchBatch(
      baseCtx(http, config, [(first.raw[0] as any).url]),
      first.cursor,
    );
    expect(first.raw).toHaveLength(1);
    expect(second.raw).toHaveLength(1);
    expect((second.raw[0] as any).url).not.toBe((first.raw[0] as any).url);
  });
});

describe('relative feed links', () => {
  it('resolves relative entry links against the feed URL', () => {
    const d = feed.normalise(
      {
        kind: 'entry',
        entry: {
          title: 'Dev diary',
          link: '/2020/dev-diary-002/',
          guid: null,
          summary: null,
          published: null,
          author: null,
          categories: [],
          enclosure: null,
          durationS: null,
          image: null,
        },
        feedTitle: 'Blog',
        feedUrl: 'https://blog.example/feed.xml',
      },
      { config: {}, source: {} as any },
    ) as ItemDraft;
    expect(d.url).toBe('https://blog.example/2020/dev-diary-002/');
  });
});

describe('excluded URLs', () => {
  it('rejects entries matching excludeUrlPattern (shop and fundraising posts)', () => {
    const entry = {
      title: 'Last Order Dates for Christmas',
      link: 'https://publicdomainreview.org/blog/2025/11/last-order-dates',
      guid: null,
      summary: null,
      published: null,
      author: null,
      categories: [],
      enclosure: null,
      durationS: null,
      image: null,
    };
    expect(
      feed.normalise(
        {
          kind: 'entry',
          entry,
          feedTitle: 'PDR',
          feedUrl: 'https://publicdomainreview.org/rss.xml',
        },
        { config: { excludeUrlPattern: '/(blog|product|shop)/' }, source: {} as any },
      ),
    ).toMatchObject({
      rejected: true,
      reasonCode: 'excluded_url',
    });
  });
});
