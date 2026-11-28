import { describe, expect, it } from 'vitest';
import { runIngestion } from '../../src/ingest/pipeline.ts';
import { SOURCE_DEFINITIONS } from '../../src/sources/definitions.ts';
import {
  fixtureJson,
  fixtureText,
  json,
  loadCommonsFixture,
  memoryDb,
  routedHttp,
  seededRandom,
  text,
} from '../helpers.ts';

/**
 * M2 acceptance: breaking any single upstream leaves every other source ingesting normally.
 * All sources run against recorded fixtures; one host at a time is made to fail.
 */
// The YouTube adapter needs a key; the fake API ignores it.
process.env.YOUTUBE_API_KEY = 'test-key';

function routes(broken: string | null) {
  const fail = (host: string) => (broken && host.includes(broken) ? () => text('down', 503) : null);
  const r = (prefix: string, ok: (u: string) => Response): [string, (u: string) => Response] => [
    prefix,
    fail(prefix) ?? ok,
  ];
  const pdr = fixtureText('feeds/pdr.xml');
  return routedHttp([
    r('https://commons.wikimedia.org/', () => json(loadCommonsFixture('featured-random').body)),
    r('https://api.artic.edu/', () => json(fixtureJson('artic/artworks.json'))),
    r('https://archive.org/', (u) => {
      const q = new URL(u).searchParams.get('q') ?? '';
      const file = q.includes('georgeblood')
        ? '78rpm'
        : q.includes('aporee')
          ? 'aporee'
          : q.includes('adviews')
            ? 'adviews'
            : q.includes('prelinger')
              ? 'prelinger'
              : 'dli';
      return json(fixtureJson(`internet-archive/${file}.json`));
    }),
    r('https://api.wellcomecollection.org/', (u) =>
      new URL(u).searchParams.get('pageSize') === '1'
        ? json({ totalResults: 500 })
        : json(fixtureJson('wellcome/works-india.json')),
    ),
    r('https://hn.algolia.com/', () => json(fixtureJson('hacker-news/search.json'))),
    r('https://a.4cdn.org/', (u) =>
      u.endsWith('/archive.json')
        ? json(fixtureJson('4chan/archive-p.json'))
        : json({ posts: [fixtureJson<any[]>('4chan/ops-p.json')[0]] }),
    ),
    r('https://www.googleapis.com/', (u) =>
      u.includes('/playlistItems')
        ? json(fixtureJson('youtube/playlist-items.json'))
        : json(fixtureJson('youtube/videos.json')),
    ),
    // Every editorial feed/sitemap/page host gets the PDR feed / an empty sitemap / a simple page.
    [/\/robots\.txt$/, () => text('not found', 404)],
    [
      /sitemap|\.xml$|\/feed|rss|index\.xml|simplecast|smallweb/,
      (u) =>
        broken && u.includes(broken)
          ? text('down', 503)
          : /sitemap/.test(u)
            ? text('<urlset></urlset>')
            : u.endsWith('.txt')
              ? text('')
              : text(pdr),
    ],
    [
      /^https?:\/\//,
      () =>
        text(
          '<html><head><title>Page</title><meta name="description" content="A page about something."></head></html>',
        ),
    ],
  ]);
}

const ALL = SOURCE_DEFINITIONS.map((d) => d.id);

describe('source isolation', () => {
  it('with every upstream healthy, every source run succeeds', async () => {
    const db = memoryDb();
    db.prepare('UPDATE sources SET enabled=1').run(); // Exercise even access-blocked pilots offline.
    const { http } = routes(null);
    for (const id of ALL) {
      const s = await runIngestion(db, id, { http, random: seededRandom(), maxCandidates: 15 });
      expect(s.status, `${id}: ${s.error}`).toBe('success');
    }
  });

  it.each([
    [
      'archive.org',
      ['ia-78rpm', 'ia-adviews', 'ia-aporee', 'ia-digital-library-india', 'ia-prelinger'],
    ],
    ['wellcomecollection.org', ['wellcome']],
    ['hn.algolia.com', ['hacker-news']],
    ['a.4cdn.org', ['4chan']],
    // youtube-small reads its channel list from GitHub first (empty in this fixture set).
    ['googleapis.com', ['youtube-archives', 'youtube-bfi-india']],
    ['api.artic.edu', ['artic']],
    ['commons.wikimedia.org', ['wikimedia-commons']],
    ['publicdomainreview.org', ['public-domain-review']],
  ])(
    'when %s is down, only its sources fail',
    async (broken, expected) => {
      const db = memoryDb();
      db.prepare('UPDATE sources SET enabled=1').run();
      const { http } = routes(broken);
      const failed: string[] = [];
      for (const id of ALL) {
        const s = await runIngestion(db, id, { http, random: seededRandom(), maxCandidates: 15 });
        if (s.status === 'failed') failed.push(id);
      }
      expect(failed.sort()).toEqual([...expected].sort());
      // Every other source completed a run (fixtures are shared across editorial sources, so
      // later ones mostly record cross-source duplicates — which is itself correct behaviour).
      const ok = db
        .prepare(
          "SELECT COUNT(DISTINCT source_id) FROM ingestion_runs WHERE status IN ('success', 'partial')",
        )
        .pluck()
        .get();
      expect(ok).toBe(ALL.length - expected.length);
      expect(
        db
          .prepare(
            "SELECT COUNT(*) FROM rejections WHERE reason_code = 'duplicate' AND detail = 'same url'",
          )
          .pluck()
          .get(),
      ).toBeGreaterThan(0);
    },
    30_000,
  );
});
