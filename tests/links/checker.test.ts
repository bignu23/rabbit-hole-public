import { createApp } from '../../src/server/app.ts';
import { describe, expect, it } from 'vitest';
import { healthyRecheckMs, LinkChecker, LINK_MAX_AGE_MS } from '../../src/links/checker.ts';
import { HttpClient } from '../../src/http/client.ts';
import { buildCheckedFeedPage } from '../../src/feed/service.ts';
import { memoryDb } from '../helpers.ts';
import { insertSyntheticItems } from '../feed/synthetic.ts';

function setup(handler: (url: string, method: string) => Response | Promise<Response>) {
  const db = memoryDb();
  insertSyntheticItems(db, [{ id: 'links', weight: 1, size: 30, formats: ['article'] }]);
  const calls: { url: string; method: string }[] = [];
  const sleeps: number[] = [];
  let now = Date.parse('2026-11-11T00:00:00Z');
  const http = new HttpClient({
    userAgent: 'RabbitHole/test',
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetchImpl: (async (input, init) => {
      const url = String(input),
        method = init?.method ?? 'GET';
      calls.push({ url, method });
      expect(new Headers(init?.headers).get('user-agent')).toBe('RabbitHole/test');
      return handler(url, method);
    }) as typeof fetch,
  });
  const checker = new LinkChecker(db, http, () => now);
  return {
    db,
    checker,
    calls,
    sleeps,
    advance: (ms: number) => {
      now += ms;
    },
  };
}
const robots = (url: string) => url.endsWith('/robots.txt');
const response = (status: number) => new Response(null, { status });

describe('link health', () => {
  it.each([404, 410])(
    'withdraws HTTP %s before serving and replaces dead picks',
    async (status) => {
      const { db, checker } = setup((url) =>
        robots(url) ? response(404) : response(url.endsWith('/1') ? status : 200),
      );
      const first = db.prepare('SELECT id,url FROM items ORDER BY id LIMIT 1').get() as {
        id: number;
        url: string;
      };
      db.prepare('UPDATE items SET url = ? WHERE id = ?').run('https://links.example/1', first.id);
      await checker.check(first.id);
      const page = await buildCheckedFeedPage(db, checker);
      expect(page.items).toHaveLength(20);
      expect(page.items.some((i) => i.id === first.id)).toBe(false);
      expect(db.prepare('SELECT status FROM items WHERE id = ?').pluck().get(first.id)).toBe(
        'dead',
      );
      expect(db.prepare('SELECT times_served FROM items WHERE id = ?').pluck().get(first.id)).toBe(
        0,
      );
    },
  );
  it('checks newly selected picks and excludes all confirmed dead links', async () => {
    const { db, checker } = setup((url) => (robots(url) ? response(404) : response(410)));
    const page = await buildCheckedFeedPage(db, checker);
    expect(page.items).toEqual([]);
    expect(page.exhausted).toBe(true);
    expect(db.prepare("SELECT count(*) FROM items WHERE status = 'dead'").pluck().get()).toBe(30);
    expect(db.prepare('SELECT sum(times_served) FROM items').pluck().get()).toBe(0);
  });
  it.each([403, 429, 500, 503])(
    'keeps HTTP %s active, backs off and retries later',
    async (status) => {
      const { db, checker, calls, advance } = setup((url) =>
        robots(url) ? response(404) : response(status),
      );
      await checker.check(1);
      expect(db.prepare('SELECT status FROM items WHERE id=1').pluck().get()).toBe('active');
      const n = calls.length;
      await checker.check(1);
      expect(calls).toHaveLength(n);
      advance(86400000);
      await checker.check(1);
      expect(db.prepare('SELECT link_failures FROM items WHERE id=1').pluck().get()).toBe(2);
      expect(calls.filter((c) => !robots(c.url)).every((c) => c.method === 'HEAD')).toBe(true);
    },
  );
  it('honours Retry-After beyond the default retry period', async () => {
    const { checker, calls, advance } = setup((url) =>
      robots(url)
        ? response(404)
        : new Response(null, { status: 429, headers: { 'retry-after': '172800' } }),
    );
    await checker.check(1);
    const n = calls.length;
    advance(86400000);
    await checker.check(1);
    expect(calls).toHaveLength(n);
    advance(86400000);
    await checker.check(1);
    expect(calls.length).toBeGreaterThan(n);
  });
  it('does not mark a network failure as dead', async () => {
    const { db, checker } = setup((url) => {
      if (robots(url)) return response(404);
      throw new Error('network down');
    });
    expect(await checker.check(1)).toMatchObject({
      dead: false,
      status: null,
      error: 'network down',
    });
    expect(db.prepare('SELECT status FROM items WHERE id=1').pluck().get()).toBe('active');
  });
  it('uses GET only when HEAD is unsupported and cancels the response body', async () => {
    let cancelled = false;
    const { checker, calls } = setup((url, method) =>
      robots(url)
        ? response(404)
        : method === 'HEAD'
          ? response(405)
          : new Response(
              new ReadableStream({
                cancel() {
                  cancelled = true;
                },
              }),
              { status: 200 },
            ),
    );
    expect(await checker.check(1)).toMatchObject({ status: 200, dead: false });
    expect(calls.filter((c) => !robots(c.url)).map((c) => c.method)).toEqual(['HEAD', 'GET']);
    expect(cancelled).toBe(true);
  });
  it('checks robots at redirects and respects Crawl-delay', async () => {
    const { checker, calls, sleeps } = setup((url) => {
      if (url === 'https://other.example/robots.txt')
        return new Response('User-agent: *\nDisallow: /');
      if (robots(url)) return new Response('User-agent: *\nCrawl-delay: 3');
      return new Response(null, {
        status: 302,
        headers: { location: 'https://other.example/private' },
      });
    });
    expect(await checker.check(1)).toMatchObject({
      dead: false,
      status: null,
      error: 'disallowed by robots.txt',
    });
    expect(calls.some((c) => c.url === 'https://other.example/private')).toBe(false);
    expect(sleeps.some((ms) => ms >= 3000)).toBe(true);
  });
  it('bounds redirect loops', async () => {
    const { checker, calls } = setup((url) =>
      robots(url)
        ? response(404)
        : new Response(null, { status: 301, headers: { location: '/loop' } }),
    );
    expect(await checker.check(1)).toMatchObject({
      dead: false,
      status: null,
      error: 'redirect limit or missing location',
    });
    expect(calls.filter((c) => !robots(c.url))).toHaveLength(6);
  });
  it('rechecks healthy links after 30 days and rotates the background sample', async () => {
    const { checker, calls, advance } = setup((url) => response(robots(url) ? 404 : 200));
    expect((await checker.tick(2)).map((r) => r.id).sort()).toEqual([1, 2]);
    expect((await checker.tick(2)).map((r) => r.id).sort()).toEqual([3, 4]);
    const n = calls.length;
    await checker.check(1);
    expect(calls).toHaveLength(n);
    advance(LINK_MAX_AGE_MS);
    await checker.check(1);
    expect(calls.length).toBeGreaterThan(n);
  });
  it('coalesces simultaneous checks for the same item', async () => {
    const { checker, calls } = setup((url) => response(robots(url) ? 404 : 200));
    await Promise.all([checker.check(1), checker.check(1)]);
    expect(calls.filter((c) => !robots(c.url))).toHaveLength(1);
  });
});

it('the feed API checks links before returning a page', async () => {
  const { db, checker } = setup((url) => (robots(url) ? response(404) : response(410)));
  const app = createApp(
    db,
    { adminPassword: undefined, isProduction: false },
    { linkChecker: checker },
  );
  const result = await app.request('/api/feed');
  expect(result.status).toBe(200);
  expect((await result.json()).items).toEqual([]);
  expect(db.prepare("SELECT count(*) FROM items WHERE status='dead'").pluck().get()).toBe(30);
});
it('does not check withdrawn items or revive them', async () => {
  const { db, checker, calls } = setup(() => response(200));
  db.prepare("UPDATE items SET status='withdrawn' WHERE id=1").run();
  expect(await checker.check(1)).toMatchObject({ dead: true });
  expect(calls).toHaveLength(0);
});

describe('healthyRecheckMs', () => {
  it('re-checks short-lived 4chan threads daily and everything else after 30 days (D2)', () => {
    expect(healthyRecheckMs('https://boards.4chan.org/his/thread/1')).toBe(86_400_000);
    expect(healthyRecheckMs('https://example.org/a')).toBe(LINK_MAX_AGE_MS);
    expect(healthyRecheckMs('not a url')).toBe(LINK_MAX_AGE_MS);
  });
});
