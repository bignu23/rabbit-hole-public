import { z } from 'zod';
import { fetchPageMeta, type PageMeta } from '../ingest/page-meta.ts';
import { isHttpUrl } from '../ingest/stages/url.ts';
import type {
  AdapterContext,
  FetchResult,
  Format,
  NormaliseResult,
  SourceAdapter,
} from '../ingest/types.ts';

/**
 * Hacker News via the Algolia search API (keyless).
 *
 * HN is used as a *path to the independent web*: we take the linked page, not the thread,
 * and sample random time windows across HN's whole history (2007–) so old links resurface.
 * Points are a minimum quality gate only — never a ranking signal. Social media
 * and vendor blogs are filtered; recent news is down-weighted at feed selection (D5).
 */

export interface HnConfig {
  startYear: number;
  /** Most recent year to sample is (current year − this). */
  endYearsAgo: number;
  windowDays: number;
  minPoints: number;
  seeds: string[];
  seedProbability: number;
  hitsPerPage: number;
  maxRequests: number;
  /** Fetch link-preview metadata (description, date) for up to this many links per run. */
  metaPerRun: number;
  blockedDomains: string[];
  /** Titles matching this (case-insensitive) are skipped: product news, programming how-tos. */
  blockedTitlePattern?: string;
}

export const SEARCH_URL = 'https://hn.algolia.com/api/v1/search';

const HitSchema = z.object({
  objectID: z.string(),
  title: z.string().min(1),
  url: z.string().nullish(),
  points: z.number().nullish(),
  num_comments: z.number().nullish(),
  created_at: z.string(),
  created_at_i: z.number(),
});

export interface HnRaw {
  hit: unknown;
  meta: PageMeta | null;
}

function readConfig(raw: Record<string, unknown>): HnConfig {
  return {
    startYear: Number(raw.startYear ?? 2007),
    endYearsAgo: Number(raw.endYearsAgo ?? 1),
    windowDays: Number(raw.windowDays ?? 90),
    minPoints: Number(raw.minPoints ?? 50),
    seeds: (raw.seeds as string[]) ?? [],
    seedProbability: Number(raw.seedProbability ?? 0.7),
    hitsPerPage: Number(raw.hitsPerPage ?? 50),
    maxRequests: Number(raw.maxRequests ?? 4),
    metaPerRun: Number(raw.metaPerRun ?? 40),
    blockedDomains: (raw.blockedDomains as string[]) ?? [],
    blockedTitlePattern: raw.blockedTitlePattern as string | undefined,
  };
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function isBlockedDomain(url: string, blocked: string[]): boolean {
  const host = hostOf(url);
  return blocked.some((d) => host === d || host.endsWith('.' + d));
}

/** Show HN / site roots / repositories are websites; PDFs are documents; everything else articles. */
export function formatForLink(title: string, url: string): Format {
  if (/\.pdf($|\?)/i.test(url)) return 'document';
  if (/^show hn\b/i.test(title)) return 'website';
  try {
    const u = new URL(url);
    if (u.pathname === '/' || u.pathname === '') return 'website';
    if (
      /^(github\.com|gitlab\.com|codeberg\.org)$/.test(u.hostname) &&
      u.pathname.split('/').filter(Boolean).length <= 2
    ) {
      return 'website';
    }
  } catch {
    /* fall through */
  }
  return 'article';
}

export function buildSearchUrl(
  config: HnConfig,
  from: number,
  to: number,
  query: string | null,
): string {
  const params = new URLSearchParams({
    tags: 'story',
    numericFilters: `created_at_i>${from},created_at_i<${to},points>=${config.minPoints}`,
    hitsPerPage: String(config.hitsPerPage),
  });
  if (query) params.set('query', query);
  return `${SEARCH_URL}?${params}`;
}

export const hackerNews: SourceAdapter = {
  id: 'hacker-news',

  async fetchBatch(ctx: AdapterContext): Promise<FetchResult> {
    const config = readConfig(ctx.config);
    const start = Date.UTC(config.startYear, 0, 1) / 1000;
    const end = Date.UTC(new Date().getUTCFullYear() - config.endYearsAgo, 11, 31) / 1000;
    const blockedTitle = config.blockedTitlePattern
      ? new RegExp(config.blockedTitlePattern, 'i')
      : null;
    const hits: unknown[] = [];
    const seen = new Set<string>();

    for (let i = 0; i < config.maxRequests && hits.length < ctx.maxCandidates; i++) {
      const seeded = config.seeds.length > 0 && ctx.random() < config.seedProbability;
      const query = seeded ? config.seeds[Math.floor(ctx.random() * config.seeds.length)]! : null;
      // Seeded queries are rarer, so give them a wider window.
      const span = config.windowDays * 86400 * (seeded ? 8 : 1);
      const from = Math.floor(start + ctx.random() * Math.max(1, end - start - span));
      const body = await ctx.http.getJson<{ hits?: unknown[] }>(
        buildSearchUrl(config, from, from + span, query),
      );
      const page = body.hits ?? [];
      ctx.log('hn_request', {
        query,
        from: new Date(from * 1000).toISOString().slice(0, 10),
        results: page.length,
      });
      const known = ctx.knownExternalIds(
        page.map((h) => String((h as { objectID?: string }).objectID ?? '')),
      );
      for (const h of page) {
        const hit = h as { objectID?: string; url?: string | null; title?: string };
        if (!hit.objectID || seen.has(hit.objectID) || known.has(hit.objectID)) continue;
        if (!hit.url || !isHttpUrl(hit.url) || isBlockedDomain(hit.url, config.blockedDomains))
          continue;
        if (/^(ask|tell|launch) hn\b/i.test(hit.title ?? '')) continue;
        if (blockedTitle?.test(hit.title ?? '')) continue;
        seen.add(hit.objectID);
        hits.push(h);
        if (hits.length >= ctx.maxCandidates) break;
      }
    }

    // Link previews (description + original date), politely and only for a bounded number.
    const raw: HnRaw[] = [];
    for (const [i, hit] of hits.entries()) {
      let meta: PageMeta | null = null;
      if (i < config.metaPerRun) {
        try {
          meta = await fetchPageMeta(ctx.http, ctx.robots, (hit as { url: string }).url);
        } catch (err) {
          ctx.log('hn_meta_failed', {
            url: (hit as { url: string }).url,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      raw.push({ hit, meta });
    }
    return { raw, cursor: null };
  },

  normalise(record: unknown): NormaliseResult {
    const { hit, meta } = (record ?? {}) as Partial<HnRaw>;
    const parsed = HitSchema.safeParse(hit);
    if (!parsed.success || !parsed.data.url) {
      return {
        rejected: true,
        reasonCode: parsed.success ? 'no_link' : 'invalid_payload',
        detail: parsed.success
          ? 'text-only post'
          : parsed.error.issues
              .slice(0, 3)
              .map((i) => `${i.path.join('.')}: ${i.message}`)
              .join('; '),
        externalId: (hit as { objectID?: string } | undefined)?.objectID ?? null,
      };
    }
    const h = parsed.data;
    const url = h.url!;
    const title = h.title.replace(/^show hn:\s*/i, '');
    // "(1987)" in HN titles marks the original year of an old link.
    const titleYear = h.title.match(/\((\d{4})\)\s*$/)?.[1];
    return {
      externalId: h.objectID,
      url,
      format: formatForLink(h.title, url),
      title: title.replace(/\s*\(\d{4}\)\s*$/, ''),
      excerpt: meta?.description ?? null,
      creator: meta?.siteName ?? hostOf(url),
      dateText: titleYear ?? meta?.publishedTime ?? h.created_at,
      language: meta?.lang ?? null,
      communityContext: {
        community: 'Hacker News',
        threadUrl: `https://news.ycombinator.com/item?id=${h.objectID}`,
        points: h.points ?? 0,
        comments: h.num_comments ?? 0,
        postedAt: h.created_at,
      },
      signals: { points: h.points ?? 0, comments: h.num_comments ?? 0 },
    };
  },
};
