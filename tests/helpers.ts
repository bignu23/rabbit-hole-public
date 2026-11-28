import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from '../src/db/index.ts';
import { HttpClient } from '../src/http/client.ts';
import { RobotsCache } from '../src/http/robots.ts';

export const FIXTURES = join(import.meta.dirname, 'fixtures');

export function loadCommonsFixture(name: string): {
  url: string;
  pool: string;
  seed: string | null;
  body: any;
} {
  return JSON.parse(readFileSync(join(FIXTURES, 'wikimedia-commons', `${name}.json`), 'utf8'));
}

export function memoryDb() {
  return openDatabase(':memory:');
}

/** A deterministic PRNG so sampling choices are reproducible in tests. */
export function seededRandom(seed = 42): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Handler = (url: string, call: number) => Response | Promise<Response>;

/** HttpClient with a fake fetch, no real sleeping, and a record of requested URLs. */
export function fakeHttp(handler: Handler) {
  const urls: string[] = [];
  const sleeps: number[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    return handler(url, urls.length);
  }) as typeof fetch;
  const http = new HttpClient({
    userAgent: 'RabbitHole/test',
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { http, urls, sleeps };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** The infrastructure part of an AdapterContext, for adapter unit tests. */
export function ctxBase(http: HttpClient, known: string[] = []) {
  return {
    http,
    robots: new RobotsCache(http),
    knownExternalIds: (ids: string[]) => new Set(ids.filter((id) => known.includes(id))),
  };
}

export function fixtureText(path: string): string {
  return readFileSync(join(FIXTURES, path), 'utf8');
}

export function fixtureJson<T = any>(path: string): T {
  return JSON.parse(fixtureText(path)) as T;
}

/** Route fake requests by URL prefix; robots.txt is 404 (allow all) unless routed. */
export function routedHttp(routes: [RegExp | string, (url: string) => Response][]) {
  return fakeHttp((url) => {
    for (const [match, respond] of routes) {
      if (typeof match === 'string' ? url.startsWith(match) : match.test(url)) return respond(url);
    }
    if (url.endsWith('/robots.txt')) return new Response('not found', { status: 404 });
    return new Response(`no route for ${url}`, { status: 599 });
  });
}

export const text = (body: string, status = 200) => new Response(body, { status });
