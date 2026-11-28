import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  constructor(status: number, url: string, message?: string) {
    super(message ?? `HTTP ${status} for ${url}`);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
  }
}

export interface RequestOptions {
  /** Minimum gap between requests to the same host. Default: client default (1000 ms). */
  minIntervalMs?: number;
  timeoutMs?: number;
  retries?: number;
  headers?: Record<string, string>;
  /** Never read or write the development cache (e.g. API data with retention limits). */
  noCache?: boolean;
}

export interface HttpClientOptions {
  userAgent: string;
  fetchImpl?: typeof fetch;
  /** Directory for a development GET cache; disabled when undefined. */
  cacheDir?: string;
  defaultMinIntervalMs?: number;
  defaultTimeoutMs?: number;
  defaultRetries?: number;
  /** Longest Retry-After we are willing to wait inside one run. */
  maxRetryAfterMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onEvent?: (event: string, data: Record<string, unknown>) => void;
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * A deliberately polite HTTP client: identifies itself, spaces out requests per host,
 * honours Retry-After, retries transient failures with backoff, and times out.
 * It never attempts to get around bot protection: 403s and challenges are reported as errors.
 */
export class HttpClient {
  private readonly opts: Required<Omit<HttpClientOptions, 'cacheDir' | 'onEvent'>> &
    Pick<HttpClientOptions, 'cacheDir' | 'onEvent'>;
  private readonly nextAllowed = new Map<string, number>();
  private readonly lastReserved = new Map<string, number>();
  requestCount = 0;
  /** Extra event listener, swapped in by the pipeline so retries land in the run log. */
  listener: ((event: string, data: Record<string, unknown>) => void) | undefined;

  constructor(options: HttpClientOptions) {
    this.opts = {
      fetchImpl: globalThis.fetch.bind(globalThis),
      defaultMinIntervalMs: 1000,
      defaultTimeoutMs: 20_000,
      defaultRetries: 3,
      maxRetryAfterMs: 60_000,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: () => Date.now(),
      ...options,
    };
    if (this.opts.cacheDir) mkdirSync(this.opts.cacheDir, { recursive: true });
  }

  async getJson<T = unknown>(url: string, options: RequestOptions = {}): Promise<T> {
    const text = await this.getText(url, {
      ...options,
      headers: { accept: 'application/json', ...options.headers },
    });
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new HttpError(200, url, `Invalid JSON from ${url}`);
    }
  }

  async getText(url: string, options: RequestOptions = {}): Promise<string> {
    const cached = options.noCache ? undefined : this.readCache(url);
    if (cached !== undefined) return cached;

    const retries = options.retries ?? this.opts.defaultRetries;
    let attempt = 0;
    for (;;) {
      await this.waitForSlot(url, options.minIntervalMs ?? this.opts.defaultMinIntervalMs);
      this.requestCount++;
      let response: Response;
      try {
        response = await this.opts.fetchImpl(url, {
          headers: { 'user-agent': this.opts.userAgent, ...options.headers },
          signal: AbortSignal.timeout(options.timeoutMs ?? this.opts.defaultTimeoutMs),
          redirect: 'follow',
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (attempt < retries) {
          const delay = this.backoff(attempt++);
          this.emit('network_retry', { url, message, delayMs: delay });
          await this.opts.sleep(delay);
          continue;
        }
        throw new Error(`Network error for ${url}: ${message}`);
      }

      if (response.ok) {
        const body = await response.text();
        if (!options.noCache) this.writeCache(url, body);
        return body;
      }

      if (RETRYABLE_STATUS.has(response.status) && attempt < retries) {
        const retryAfter = parseRetryAfter(response.headers.get('retry-after'), this.opts.now());
        if (retryAfter !== undefined && retryAfter > this.opts.maxRetryAfterMs) {
          throw new HttpError(
            response.status,
            url,
            `HTTP ${response.status} for ${url}; Retry-After ${Math.round(retryAfter / 1000)}s exceeds limit`,
          );
        }
        const delay = retryAfter ?? this.backoff(attempt);
        attempt++;
        this.emit('http_retry', { url, status: response.status, delayMs: delay });
        await this.opts.sleep(delay);
        continue;
      }
      throw new HttpError(response.status, url);
    }
  }

  /** Uncached, headers-only probe. Caller handles redirects so each hop can check robots. */
  async probe(
    url: string,
    method: 'HEAD' | 'GET',
    options: RequestOptions = {},
  ): Promise<{ status: number; location: string | null; retryAfterMs: number | undefined }> {
    await this.waitForSlot(url, options.minIntervalMs ?? this.opts.defaultMinIntervalMs);
    this.requestCount++;
    const response = await this.opts.fetchImpl(url, {
      method,
      redirect: 'manual',
      headers: { 'user-agent': this.opts.userAgent, ...options.headers },
      signal: AbortSignal.timeout(options.timeoutMs ?? this.opts.defaultTimeoutMs),
    });
    const result = {
      status: response.status,
      location: response.headers.get('location'),
      retryAfterMs: parseRetryAfter(response.headers.get('retry-after'), this.opts.now()),
    };
    if (result.retryAfterMs !== undefined) {
      const host = new URL(url).host;
      this.nextAllowed.set(
        host,
        Math.max(this.nextAllowed.get(host) ?? 0, this.opts.now() + result.retryAfterMs),
      );
    }
    await response.body?.cancel();
    return result;
  }

  private backoff(attempt: number): number {
    return Math.min(1000 * 2 ** attempt, 30_000);
  }

  private async waitForSlot(url: string, minIntervalMs: number): Promise<void> {
    const host = new URL(url).host;
    const now = this.opts.now();
    const allowedAt = this.nextAllowed.get(host) ?? 0;
    if (allowedAt - now > this.opts.maxRetryAfterMs) {
      throw new HttpError(429, url, 'Host is cooling down; retry later');
    }
    const last = this.lastReserved.get(host);
    const slot = Math.max(now, allowedAt, last === undefined ? 0 : last + minIntervalMs);
    const wait = Math.max(0, slot - now);
    this.lastReserved.set(host, slot);
    this.nextAllowed.set(host, slot + minIntervalMs);
    if (wait > 0) await this.opts.sleep(wait);
  }

  private emit(event: string, data: Record<string, unknown>): void {
    this.opts.onEvent?.(event, data);
    this.listener?.(event, data);
  }

  private cachePath(url: string): string | undefined {
    if (!this.opts.cacheDir) return undefined;
    return join(this.opts.cacheDir, createHash('sha256').update(url).digest('hex') + '.txt');
  }

  private readCache(url: string): string | undefined {
    const path = this.cachePath(url);
    return path && existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  }

  private writeCache(url: string, body: string): void {
    const path = this.cachePath(url);
    if (path) writeFileSync(path, body);
  }
}

/** Parse a Retry-After header (seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}
