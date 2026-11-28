import { HttpError, type HttpClient } from './client.ts';

/**
 * robots.txt support (RFC 9309). Groups may list several User-agent lines; the most specific
 * matching group wins, falling back to `*`. Rules use longest-match, with Allow winning ties.
 * We identify as the product token "RabbitHole".
 */
export interface RobotsRules {
  allow: string[];
  disallow: string[];
  crawlDelaySeconds?: number;
}

export interface ParsedRobots {
  groups: { agents: string[]; rules: RobotsRules }[];
  sitemaps: string[];
}

export function parseRobots(text: string): ParsedRobots {
  const groups: ParsedRobots['groups'] = [];
  const sitemaps: string[] = [];
  let current: ParsedRobots['groups'][number] | null = null;
  let lastWasAgent = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: { allow: [], disallow: [] } };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (key === 'sitemap') {
      sitemaps.push(value);
      continue;
    }
    if (!current) continue;
    if (key === 'allow' && value) current.rules.allow.push(value);
    else if (key === 'disallow' && value) current.rules.disallow.push(value);
    else if (key === 'crawl-delay') {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) current.rules.crawlDelaySeconds = n;
    }
  }
  return { groups, sitemaps };
}

/** Rules for our token: merge every group naming us; else every `*` group; else none. */
export function rulesFor(robots: ParsedRobots, token: string): RobotsRules {
  const t = token.toLowerCase();
  const pick = (pred: (agent: string) => boolean) =>
    robots.groups.filter((g) => g.agents.some(pred));
  let groups = pick((a) => a !== '*' && t.startsWith(a));
  if (groups.length === 0) groups = pick((a) => a === '*');
  const merged: RobotsRules = { allow: [], disallow: [] };
  for (const g of groups) {
    merged.allow.push(...g.rules.allow);
    merged.disallow.push(...g.rules.disallow);
    if (g.rules.crawlDelaySeconds !== undefined) {
      merged.crawlDelaySeconds = Math.max(merged.crawlDelaySeconds ?? 0, g.rules.crawlDelaySeconds);
    }
  }
  return merged;
}

function patternToRegex(pattern: string): RegExp {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp('^' + body + (anchored ? '$' : ''));
}

export function isAllowed(rules: RobotsRules, pathWithQuery: string): boolean {
  let best: { len: number; allow: boolean } | null = null;
  const consider = (patterns: string[], allow: boolean) => {
    for (const p of patterns) {
      if (patternToRegex(p).test(pathWithQuery)) {
        const len = p.length;
        if (!best || len > best.len || (len === best.len && allow)) best = { len, allow };
      }
    }
  };
  consider(rules.disallow, false);
  consider(rules.allow, true);
  return best === null ? true : (best as { allow: boolean }).allow;
}

export interface RobotsDecision {
  allowed: boolean;
  crawlDelayMs: number;
  reason?: string;
}

/** Fetches and caches robots.txt per origin for the lifetime of the client/run. */
export class RobotsCache {
  private readonly cache = new Map<string, Promise<RobotsRules | 'disallow-all'>>();

  constructor(
    private readonly http: HttpClient,
    private readonly token = 'RabbitHole',
  ) {}

  private load(origin: string): Promise<RobotsRules | 'disallow-all'> {
    let entry = this.cache.get(origin);
    if (!entry) {
      entry = this.http
        .getText(`${origin}/robots.txt`, { retries: 1, headers: { accept: 'text/plain' } })
        .then((text) => rulesFor(parseRobots(text), this.token))
        .catch((err: unknown): RobotsRules | 'disallow-all' => {
          // RFC 9309: 4xx → no restrictions; 5xx/network → assume complete disallow.
          if (err instanceof HttpError && err.status >= 400 && err.status < 500) {
            return { allow: [], disallow: [] };
          }
          return 'disallow-all';
        });
      this.cache.set(origin, entry);
    }
    return entry;
  }

  async check(url: string): Promise<RobotsDecision> {
    const u = new URL(url);
    const rules = await this.load(u.origin);
    if (rules === 'disallow-all') {
      return { allowed: false, crawlDelayMs: 0, reason: 'robots.txt unavailable' };
    }
    const allowed = isAllowed(rules, u.pathname + u.search);
    return {
      allowed,
      crawlDelayMs: (rules.crawlDelaySeconds ?? 0) * 1000,
      reason: allowed ? undefined : 'disallowed by robots.txt',
    };
  }
}
