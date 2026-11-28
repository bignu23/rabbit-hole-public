import type { DB } from '../db/index.ts';
import { HttpClient } from '../http/client.ts';
import { RobotsCache } from '../http/robots.ts';

const DAY = 86_400_000;
export const LINK_MAX_AGE_MS = 30 * DAY;
/** Hosts whose pages are deleted on a short schedule; healthy links there are re-checked sooner. */
const SHORT_LIVED_HOSTS: Record<string, number> = {
  // 4chan deletes archived threads after roughly one to two weeks (D2).
  'boards.4chan.org': DAY,
};
export function healthyRecheckMs(url: string): number {
  try {
    return SHORT_LIVED_HOSTS[new URL(url).hostname] ?? LINK_MAX_AGE_MS;
  } catch {
    return LINK_MAX_AGE_MS;
  }
}
export interface LinkResult {
  id: number;
  status: number | null;
  dead: boolean;
  error: string | null;
}
interface Row {
  id: number;
  url: string;
  status: string;
  last_checked_at: string | null;
  next_link_check_at: string | null;
  link_failures: number;
  link_status: number | null;
  link_error: string | null;
}

/** Only confirmed removal withdraws an item; every inconclusive result gets a retry. */
export class LinkChecker {
  private pending = new Map<number, Promise<LinkResult>>();
  private timer?: NodeJS.Timeout;
  private running = false;
  constructor(
    private db: DB,
    private http: HttpClient,
    private now = () => Date.now(),
  ) {}

  check(id: number): Promise<LinkResult> {
    const pending = this.pending.get(id);
    if (pending) return pending;
    const work = this.checkOne(id).finally(() => this.pending.delete(id));
    this.pending.set(id, work);
    return work;
  }

  private async checkOne(id: number): Promise<LinkResult> {
    const row = this.db.prepare('SELECT * FROM items WHERE id = ?').get(id) as Row | undefined;
    if (!row) return { id, status: null, dead: true, error: 'item missing' };
    const now = this.now();
    const due = row.next_link_check_at
      ? Date.parse(row.next_link_check_at)
      : row.last_checked_at
        ? Date.parse(row.last_checked_at) + LINK_MAX_AGE_MS
        : 0;
    if (row.status !== 'active' || due > now)
      return { id, status: row.link_status, dead: row.status !== 'active', error: row.link_error };
    let status: number | null = null;
    let error: string | null = null;
    let retryAfterMs = 0;
    const robots = new RobotsCache(this.http);
    try {
      let url = row.url;
      for (let hop = 0; hop <= 5; hop++) {
        const parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
          throw new Error('unsupported link URL');
        const permission = await robots.check(url);
        if (!permission.allowed)
          throw new Error(permission.reason ?? 'robots.txt disallows checking');
        const opts = { minIntervalMs: Math.max(1000, permission.crawlDelayMs), timeoutMs: 8000 };
        let response = await this.http.probe(url, 'HEAD', opts);
        // Some ordinary servers do not implement HEAD. Do not retry access blocks with GET.
        if (response.status === 405 || response.status === 501)
          response = await this.http.probe(url, 'GET', opts);
        status = response.status;
        retryAfterMs = response.retryAfterMs ?? 0;
        if ([301, 302, 303, 307, 308].includes(status)) {
          if (!response.location || hop === 5)
            throw new Error('redirect limit or missing location');
          url = new URL(response.location, url).href;
          status = null;
          continue;
        }
        if (status < 200 || status >= 300) error = `HTTP ${status}`;
        break;
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      status = null;
    }
    const dead = status === 404 || status === 410;
    const healthy = status !== null && status >= 200 && status < 300;
    const failures = healthy ? 0 : row.link_failures + 1;
    const retry = healthy
      ? healthyRecheckMs(row.url)
      : Math.max(retryAfterMs, Math.min(DAY * 2 ** Math.min(failures - 1, 3), 7 * DAY));
    this.db
      .prepare(
        `UPDATE items SET last_checked_at = ?, link_status = ?, link_error = ?, link_failures = ?, next_link_check_at = ?, status = CASE WHEN ? THEN 'dead' ELSE status END WHERE id = ?`,
      )
      .run(
        new Date(now).toISOString(),
        status,
        error,
        failures,
        new Date(now + retry).toISOString(),
        dead ? 1 : 0,
        id,
      );
    return { id, status, dead, error };
  }

  async checkMany(ids: number[]): Promise<LinkResult[]> {
    const results: LinkResult[] = [];
    const queue = [...new Set(ids)];
    await Promise.all(
      Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (queue.length) results.push(await this.check(queue.shift()!));
      }),
    );
    return results;
  }

  async tick(limit = 20): Promise<LinkResult[]> {
    if (this.running) return [];
    this.running = true;
    try {
      const now = this.now();
      const rows = this.db
        .prepare(
          `SELECT id FROM items WHERE status = 'active'
        AND COALESCE(next_link_check_at, datetime(last_checked_at, '+30 days'), '1970-01-01') <= ?
        ORDER BY COALESCE(last_checked_at, ''), id LIMIT ?`,
        )
        .all(new Date(now).toISOString(), limit) as { id: number }[];
      return await this.checkMany(rows.map((r) => r.id));
    } finally {
      this.running = false;
    }
  }

  start(onError: (error: unknown) => void = console.error) {
    if (this.timer) return;
    const run = () => {
      void this.tick().catch(onError);
    };
    run();
    this.timer = setInterval(run, 60_000);
    this.timer.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
