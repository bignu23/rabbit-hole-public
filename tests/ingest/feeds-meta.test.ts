import { describe, expect, it } from 'vitest';
import { parseDuration, parseFeed, parseSitemap } from '../../src/ingest/feeds.ts';
import { extractPageMeta } from '../../src/ingest/page-meta.ts';
import { fixtureText } from '../helpers.ts';

describe('parseFeed (real feeds)', () => {
  it('Public Domain Review RSS', () => {
    const f = parseFeed(fixtureText('feeds/pdr.xml'));
    expect(f.entries).toHaveLength(5);
    for (const e of f.entries) {
      expect(e.title.length).toBeGreaterThan(3);
      expect(e.link).toMatch(/^https:\/\/publicdomainreview\.org\//);
      expect(e.published).toBeTruthy();
    }
  });

  it('In Our Time podcast: audio enclosures and durations', () => {
    const f = parseFeed(fixtureText('feeds/in-our-time.xml'));
    expect(f.title).toMatch(/In Our Time/);
    const e = f.entries[0]!;
    expect(e.enclosure?.type).toBe('audio/mpeg');
    expect(e.enclosure?.url).toMatch(/\.mp3$/);
    expect(e.durationS).toBeGreaterThan(600);
  });

  it('Atom feeds', () => {
    const f =
      parseFeed(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Blog</title>
      <entry><title>Hello &amp; welcome</title><link rel="alternate" href="https://blog.example/hello"/>
      <id>tag:1</id><published>2019-05-01T10:00:00Z</published><summary>First post</summary>
      <author><name>Ana</name></author><category term="notes"/></entry></feed>`);
    expect(f.entries[0]).toMatchObject({
      title: 'Hello & welcome',
      link: 'https://blog.example/hello',
      published: '2019-05-01T10:00:00Z',
      author: 'Ana',
      categories: ['notes'],
    });
  });

  it('rejects non-feeds', () => {
    expect(() => parseFeed('<html><body>hi</body></html>')).toThrow(/Not an RSS or Atom/);
  });

  it.each([
    ['3723', 3723],
    ['62:03', 3723],
    ['1:02:03', 3723],
    ['', null],
    ['abc', null],
  ])('parseDuration(%s)', (input, expected) => {
    expect(parseDuration(input)).toBe(expected);
  });
});

describe('parseSitemap', () => {
  it('reads a real sitemap index', () => {
    const s = parseSitemap(fixtureText('feeds/himal-sitemap-index.xml'));
    expect(s.sitemaps).toContain('https://www.himalmag.com/sitemap-posts.xml');
    expect(s.urls).toHaveLength(0);
  });
  it('reads a urlset', () => {
    const s = parseSitemap(
      '<urlset><url><loc>https://x.example/a</loc><lastmod>2020-01-01</lastmod></url><url><loc>https://x.example/b</loc></url></urlset>',
    );
    expect(s.urls).toEqual([
      { loc: 'https://x.example/a', lastmod: '2020-01-01' },
      { loc: 'https://x.example/b', lastmod: null },
    ]);
  });
});

describe('extractPageMeta (real page heads)', () => {
  it('Aeon essay', () => {
    const m = extractPageMeta(fixtureText('pages/aeon-essay.html'), 'https://aeon.co/essays/x');
    expect(m.title).toMatch(/deep ocean/i);
    expect(m.description?.length).toBeGreaterThan(40);
    expect(m.title).toBe(
      'How we can protect the vast living space of the deep ocean | Aeon Essays',
    );
    expect(m.type).toBe('article');
    expect(m.image).toMatch(/^https:\/\/images\.aeonmedia\.co\//);
  });
  it('Himal article', () => {
    const m = extractPageMeta(
      fixtureText('pages/himal-article.html'),
      'https://www.himalmag.com/longest-muddy-beach/',
    );
    expect(m.title).toMatch(/muddy beach/i);
    expect(m.description).toBeTruthy();
    expect(m.publishedTime).toMatch(/^2009/);
  });
  it('handles attribute order, entities, relative images and fallbacks', () => {
    const m = extractPageMeta(
      `<html lang="ta-IN"><head><title>Fallback &amp; title</title>
       <meta content="Desc &quot;quoted&quot;" name="description">
       <meta property="og:image" content="/img/a.jpg"></head><body>"datePublished": "1999-03-04"</body></html>`,
      'https://site.example/post/1',
    );
    expect(m).toMatchObject({
      title: 'Fallback & title',
      description: 'Desc "quoted"',
      image: 'https://site.example/img/a.jpg',
      lang: 'ta-in',
      publishedTime: '1999-03-04',
    });
  });
});

describe('feed quirks seen in the wild', () => {
  it('Atom entries without <link> use an http(s) <id>; xhtml content is flattened', () => {
    const f = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><title type="text">AIAC</title>
      <entry><id>https://africasacountry.com/2026/11/a-judicial-solution</id><title type="text">A judicial solution</title>
      <updated>2026-11-10T13:04:44Z</updated><content type="xhtml"><div xmlns=""><p>Venâncio Mondlane <a href="x">awaits</a> trial.</p></div></content></entry>
      <entry><id>tag:example,2020:1</id><title>No link</title></entry></feed>`);
    expect(f.entries[0]!.link).toBe('https://africasacountry.com/2026/11/a-judicial-solution');
    expect(f.entries[0]!.summary).toMatch(/Venâncio Mondlane\s+awaits\s+trial\./);
    expect(f.entries[1]!.link).toBeNull();
  });
});
