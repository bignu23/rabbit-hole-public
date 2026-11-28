import { describe, expect, it } from 'vitest';
import { HttpClient, HttpError, parseRetryAfter } from '../../src/http/client.ts';
import { fakeHttp, json } from '../helpers.ts';

describe('HttpClient', () => {
  it('sends the User-Agent', async () => {
    let ua: string | null = null;
    const http = new HttpClient({
      userAgent: 'RabbitHole/9 (test)',
      fetchImpl: (async (_u: string, init?: RequestInit) => {
        ua = new Headers(init?.headers).get('user-agent');
        return json({ ok: 1 });
      }) as typeof fetch,
      sleep: async () => {},
    });
    await http.getJson('https://a.example/x');
    expect(ua).toBe('RabbitHole/9 (test)');
  });

  it('retries 429 honouring Retry-After, then succeeds', async () => {
    const { http, urls, sleeps } = fakeHttp((_u, n) =>
      n === 1 ? json({}, 429, { 'retry-after': '3' }) : json({ ok: true }),
    );
    await expect(http.getJson('https://a.example/x')).resolves.toEqual({ ok: true });
    expect(urls).toHaveLength(2);
    expect(sleeps).toContain(3000);
  });

  it('retries 5xx with backoff and gives up after the retry budget', async () => {
    const { http, urls } = fakeHttp(() => json({}, 503));
    await expect(http.getJson('https://a.example/x', { retries: 2 })).rejects.toThrow(HttpError);
    expect(urls).toHaveLength(3);
  });

  it('does not retry 403 (bot protection is reported, never bypassed)', async () => {
    const { http, urls } = fakeHttp(() => new Response('challenge', { status: 403 }));
    await expect(http.getText('https://a.example/x')).rejects.toMatchObject({ status: 403 });
    expect(urls).toHaveLength(1);
  });

  it('refuses Retry-After longer than the limit', async () => {
    const { http } = fakeHttp(() => json({}, 429, { 'retry-after': '3600' }));
    await expect(http.getJson('https://a.example/x')).rejects.toThrow(/exceeds limit/);
  });

  it('retries network errors', async () => {
    const { http, urls } = fakeHttp((_u, n) => {
      if (n === 1) throw new TypeError('fetch failed');
      return json({ ok: 1 });
    });
    await expect(http.getJson('https://a.example/x')).resolves.toEqual({ ok: 1 });
    expect(urls).toHaveLength(2);
  });

  it('spaces requests to the same host but not across hosts', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const http = new HttpClient({
      userAgent: 't',
      fetchImpl: (async () => json({})) as typeof fetch,
      now: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });
    await http.getJson('https://a.example/1', { minIntervalMs: 5000 });
    await http.getJson('https://a.example/2', { minIntervalMs: 5000 });
    await http.getJson('https://b.example/1', { minIntervalMs: 5000 });
    expect(sleeps).toEqual([5000]);
  });

  it('rejects invalid JSON with an HttpError', async () => {
    const { http } = fakeHttp(() => new Response('<html>', { status: 200 }));
    await expect(http.getJson('https://a.example/x')).rejects.toThrow(/Invalid JSON/);
  });
});

describe('HttpClient development cache', () => {
  it('never caches requests marked noCache (API data with retention limits)', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    let calls = 0;
    const http = new HttpClient({
      userAgent: 'test',
      cacheDir: mkdtempSync(join(tmpdir(), 'rh-cache-')),
      sleep: async () => {},
      fetchImpl: (async () => new Response(String(++calls))) as typeof fetch,
    });
    expect(await http.getText('https://a.example/x', { noCache: true })).toBe('1');
    expect(await http.getText('https://a.example/x', { noCache: true })).toBe('2');
    expect(await http.getText('https://a.example/y')).toBe('3');
    expect(await http.getText('https://a.example/y')).toBe('3');
  });
});

describe('parseRetryAfter', () => {
  it('parses seconds and HTTP dates', () => {
    expect(parseRetryAfter('5', 0)).toBe(5000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 0)).toBe(10_000);
    expect(parseRetryAfter(null, 0)).toBeUndefined();
    expect(parseRetryAfter('soon', 0)).toBeUndefined();
  });
});
