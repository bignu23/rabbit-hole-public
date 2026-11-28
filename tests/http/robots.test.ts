import { describe, expect, it } from 'vitest';
import { isAllowed, parseRobots, RobotsCache, rulesFor } from '../../src/http/robots.ts';
import { fixtureText, routedHttp, text } from '../helpers.ts';

describe('robots.txt parsing (real files)', () => {
  it('aeon.co: general crawlers allowed, AI crawlers blocked, sitemaps read', () => {
    const robots = parseRobots(fixtureText('robots/aeon.txt'));
    const us = rulesFor(robots, 'RabbitHole');
    expect(
      isAllowed(us, '/essays/how-we-can-protect-the-vast-living-space-of-the-deep-ocean'),
    ).toBe(true);
    expect(isAllowed(us, '/api/things')).toBe(false);
    expect(isAllowed(us, '/search?q=x')).toBe(false);
    expect(isAllowed(rulesFor(robots, 'GPTBot'), '/essays/x')).toBe(false);
    expect(robots.sitemaps).toContain('https://assets.aeon.co/sitemaps/aeon/main.xml');
  });

  it('damninteresting.com: Crawl-delay applies to us, ClaudeBot fully blocked', () => {
    const robots = parseRobots(fixtureText('robots/damninteresting.txt'));
    const us = rulesFor(robots, 'RabbitHole');
    expect(us.crawlDelaySeconds).toBe(5);
    expect(isAllowed(us, '/the-skyhook/')).toBe(true);
    expect(isAllowed(us, '/wp-admin/x')).toBe(false);
    expect(isAllowed(rulesFor(robots, 'ClaudeBot'), '/the-skyhook/')).toBe(false);
  });
});

describe('rule matching', () => {
  const rules = (txt: string, ua = 'RabbitHole') => rulesFor(parseRobots(txt), ua);
  it('uses the most specific agent group over *', () => {
    const r = rules('User-agent: *\nDisallow: /\n\nUser-agent: RabbitHole\nAllow: /\n');
    expect(isAllowed(r, '/x')).toBe(true);
  });
  it('longest match wins; Allow wins ties', () => {
    const r = rules('User-agent: *\nDisallow: /a\nAllow: /a/b\nDisallow: /c\nAllow: /c\n');
    expect(isAllowed(r, '/a/x')).toBe(false);
    expect(isAllowed(r, '/a/b/c')).toBe(true);
    expect(isAllowed(r, '/c')).toBe(true);
  });
  it('supports * wildcards and $ anchors', () => {
    const r = rules('User-agent: *\nDisallow: /*.pdf$\nDisallow: /*/preview$\n');
    expect(isAllowed(r, '/files/a.pdf')).toBe(false);
    expect(isAllowed(r, '/files/a.pdf?x=1')).toBe(true);
    expect(isAllowed(r, '/post/preview')).toBe(false);
    expect(isAllowed(r, '/post/preview/more')).toBe(true);
  });
  it('empty Disallow allows everything; no groups allows everything', () => {
    expect(isAllowed(rules('User-agent: *\nDisallow:\n'), '/x')).toBe(true);
    expect(isAllowed(rules('# nothing here'), '/x')).toBe(true);
  });
  it('groups with several User-agent lines share rules', () => {
    const r = parseRobots('User-agent: GPTBot\nUser-agent: CCBot\nDisallow: /\n');
    expect(isAllowed(rulesFor(r, 'CCBot'), '/x')).toBe(false);
    expect(isAllowed(rulesFor(r, 'RabbitHole'), '/x')).toBe(true);
  });
});

describe('RobotsCache', () => {
  it('404 robots.txt → allowed; fetched once per origin', async () => {
    const { http, urls } = routedHttp([]);
    const cache = new RobotsCache(http);
    expect((await cache.check('https://a.example/x')).allowed).toBe(true);
    expect((await cache.check('https://a.example/y')).allowed).toBe(true);
    expect(urls.filter((u) => u.endsWith('robots.txt'))).toHaveLength(1);
  });
  it('5xx robots.txt → treated as disallow-all (RFC 9309)', async () => {
    const { http } = routedHttp([['https://b.example/robots.txt', () => text('oops', 503)]]);
    const d = await new RobotsCache(http).check('https://b.example/x');
    expect(d).toMatchObject({ allowed: false, reason: 'robots.txt unavailable' });
  });
  it('reports crawl delay in ms', async () => {
    const { http } = routedHttp([
      ['https://c.example/robots.txt', () => text('User-agent: *\nCrawl-delay: 10\n')],
    ]);
    expect((await new RobotsCache(http).check('https://c.example/x')).crawlDelayMs).toBe(10_000);
  });
});
