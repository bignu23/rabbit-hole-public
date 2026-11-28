import { parseFeed, parseSitemap, type FeedEntry } from '../ingest/feeds.ts';
import { fetchPageMeta, RobotsDisallowedError, type PageMeta } from '../ingest/page-meta.ts';
import { stripHtml } from '../ingest/stages/text.ts';
import { canonicalUrl, isHttpUrl } from '../ingest/stages/url.ts';
import type {
  AdapterContext,
  FetchResult,
  Format,
  NormaliseResult,
  SourceAdapter,
} from '../ingest/types.ts';

/**
 * Generic publication adapter: RSS/Atom feeds for recent items, sitemaps for the back catalogue.
 *
 * - `feedUrl`: the publication's feed (usually only the latest 10–20 entries).
 * - `sitemapUrl` + `sitemapUrlPattern`: each run picks a random child sitemap and a few
 *   article URLs we have not seen, and reads their link-preview metadata (title, description,
 *   date). This is how old essays resurface. Every page fetch honours robots.txt and Crawl-delay.
 * - `feedListUrl`: a list of many feeds (e.g. Kagi Small Web); each run samples a few of them.
 *
 * Only metadata is stored: title, the publisher's own short description, date and link.
 */

export interface FeedConfig {
  feedUrl?: string;
  feedListUrl?: string;
  feedsPerRun?: number;
  entriesPerFeed?: number;
  sitemapUrl?: string;
  sitemapUrlPattern?: string;
  sitemapPagesPerRun?: number;
  /** Default format for entries without an audio enclosure. */
  format?: Format;
  /** Regex removed from page titles, e.g. " \\| Aeon Essays$". */
  titleSuffix?: string;
  maxFeedEntries?: number;
  /** Shuffle feed entries before taking new ones (for feeds with a deep back catalogue). */
  sampleFeedEntries?: boolean;
  /** Regex choosing which child sitemaps hold content (e.g. "sitemap-posts"). */
  childSitemapPattern?: string;
  /** Entries/pages whose URL matches this are not items (e.g. a publication's shop or fundraising blog). */
  excludeUrlPattern?: string;
  /** Per-URL format overrides, e.g. [{ pattern: "/videos/", format: "video" }]. */
  formatRules?: { pattern: string; format: Format }[];
}

export type FeedRaw =
  | { kind: 'entry'; entry: FeedEntry; feedTitle: string | null; feedUrl: string }
  | { kind: 'page'; url: string; meta: PageMeta }
  | { kind: 'error'; url: string; reasonCode: string; detail: string };

interface FeedCursor {
  childSitemaps?: string[];
  childSitemapsFetchedAt?: string;
}

const SITEMAP_INDEX_TTL_MS = 7 * 24 * 3600 * 1000;

function shuffle<T>(items: T[], random: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** The id we use for any article URL: its canonical form. */
export function articleId(url: string): string {
  return canonicalUrl(url);
}

async function readFeed(
  ctx: AdapterContext,
  feedUrl: string,
): Promise<{ title: string | null; entries: FeedEntry[] }> {
  const decision = await ctx.robots.check(feedUrl);
  if (!decision.allowed) throw new RobotsDisallowedError(feedUrl, decision.reason ?? 'disallowed');
  const xml = await ctx.http.getText(feedUrl, {
    minIntervalMs: Math.max(1000, decision.crawlDelayMs),
    headers: { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' },
  });
  return parseFeed(xml);
}

async function sampleSitemap(
  ctx: AdapterContext,
  config: FeedConfig,
  cursor: FeedCursor,
  raw: FeedRaw[],
): Promise<void> {
  const rootUrl = config.sitemapUrl!;
  const pattern = config.sitemapUrlPattern ? new RegExp(config.sitemapUrlPattern) : null;
  const want = config.sitemapPagesPerRun ?? 10;

  const fetchSitemap = async (url: string) => {
    const decision = await ctx.robots.check(url);
    if (!decision.allowed) throw new RobotsDisallowedError(url, decision.reason ?? 'disallowed');
    return parseSitemap(
      await ctx.http.getText(url, { minIntervalMs: Math.max(1000, decision.crawlDelayMs) }),
    );
  };

  // Cache the list of child sitemaps in the cursor; refresh weekly.
  const stale =
    !cursor.childSitemaps ||
    !cursor.childSitemapsFetchedAt ||
    Date.now() - Date.parse(cursor.childSitemapsFetchedAt) > SITEMAP_INDEX_TTL_MS;
  let urls: { loc: string }[] = [];
  // A flat sitemap (a urlset, not an index) has no children to cache: read it every run.
  if (stale || (cursor.childSitemaps ?? []).length === 0) {
    const root = await fetchSitemap(rootUrl);
    cursor.childSitemaps = root.sitemaps;
    cursor.childSitemapsFetchedAt = new Date().toISOString();
    urls = root.urls;
  }
  const children = cursor.childSitemaps ?? [];
  if (children.length > 0) {
    // Prefer content sitemaps (posts/articles/essays) when the index mixes in tags, authors, etc.
    const wanted = config.childSitemapPattern ? new RegExp(config.childSitemapPattern) : null;
    const contentChildren = children.filter((c) =>
      wanted
        ? wanted.test(c)
        : !/(tag|author|categor|topic|page-sitemap|attachment|video|news|image)/i.test(c),
    );
    const pool = contentChildren.length > 0 ? contentChildren : children;
    const child = pool[Math.floor(ctx.random() * pool.length)]!;
    let parsed = await fetchSitemap(child);
    // Some sites nest indexes (index → index → urls); descend one more level at random.
    if (parsed.urls.length === 0 && parsed.sitemaps.length > 0) {
      const grandchild = parsed.sitemaps[Math.floor(ctx.random() * parsed.sitemaps.length)]!;
      parsed = await fetchSitemap(grandchild);
    }
    urls = parsed.urls;
    ctx.log('sitemap_child', { child, urls: urls.length });
  }

  const candidates = urls
    .map((u) => u.loc)
    .filter((loc) => isHttpUrl(loc) && (!pattern || pattern.test(loc)));
  const known = ctx.knownExternalIds(candidates.map(articleId));
  const fresh = shuffle(
    candidates.filter((c) => !known.has(articleId(c))),
    ctx.random,
  ).slice(0, want);

  for (const url of fresh) {
    try {
      const meta = await fetchPageMeta(ctx.http, ctx.robots, url);
      raw.push({ kind: 'page', url, meta });
    } catch (err) {
      const robots = err instanceof RobotsDisallowedError;
      raw.push({
        kind: 'error',
        url,
        reasonCode: robots ? 'robots_disallowed' : 'fetch_failed',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * Some CMS feeds (Drupal) prefix descriptions with the title, author and a timestamp:
 * "Gwalior dharmendra Mon, 03/09/2026 - 22:16 Gwalior is a city…". Strip that boilerplate.
 */
export function cleanSummary(summary: string | null, title: string): string | null {
  if (!summary) return null;
  let s = stripHtml(summary);
  if (title && s.toLowerCase().startsWith(title.toLowerCase())) s = s.slice(title.length).trim();
  s = s.replace(
    /^\S+\s+(Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+\d{2}\/\d{2}\/\d{4}\s+-\s+\d{2}:\d{2}\s*/,
    '',
  );
  s = s.replace(/\s*(The post .* appeared first on .*|Continue reading.*|Read more.*)$/i, '');
  return s.trim() || null;
}

export const feed: SourceAdapter = {
  id: 'feed',

  async fetchBatch(ctx: AdapterContext, cursorIn: unknown): Promise<FetchResult> {
    const config = ctx.config as FeedConfig;
    const cursor: FeedCursor =
      cursorIn && typeof cursorIn === 'object' ? { ...(cursorIn as FeedCursor) } : {};
    const raw: FeedRaw[] = [];

    if (config.feedUrl) {
      const parsed = await readFeed(ctx, config.feedUrl);
      const ordered = config.sampleFeedEntries
        ? shuffle(parsed.entries, ctx.random)
        : parsed.entries;
      const entries = ordered.slice(0, config.maxFeedEntries ?? 2000);
      const known = ctx.knownExternalIds(
        entries.map((e) => (e.link && isHttpUrl(e.link) ? articleId(e.link) : '')),
      );
      // A link shared by several entries is a landing page, not the item (e.g. a podcast whose
      // episodes all point at the host's homepage).
      const linkCounts = new Map<string, number>();
      for (const e of parsed.entries)
        if (e.link) linkCounts.set(e.link, (linkCounts.get(e.link) ?? 0) + 1);
      let added = 0;
      for (const entry of entries) {
        if (entry.link && (linkCounts.get(entry.link) ?? 0) > 2) {
          raw.push({
            kind: 'error',
            url: entry.link,
            reasonCode: 'shared_link',
            detail: `${linkCounts.get(entry.link)} entries share this link`,
          });
          if (++added >= ctx.maxCandidates) break;
          continue;
        }
        if (entry.link && isHttpUrl(entry.link) && known.has(articleId(entry.link))) continue;
        raw.push({ kind: 'entry', entry, feedTitle: parsed.title, feedUrl: config.feedUrl });
        if (++added >= ctx.maxCandidates) break;
      }
      ctx.log('feed', { url: config.feedUrl, entries: parsed.entries.length, new: added });
    }

    if (config.feedListUrl) {
      const listText = await ctx.http.getText(config.feedListUrl);
      const feeds = listText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => isHttpUrl(l));
      const picked = shuffle(feeds, ctx.random).slice(0, config.feedsPerRun ?? 10);
      for (const feedUrl of picked) {
        try {
          const parsed = await readFeed(ctx, feedUrl);
          const entries = shuffle(parsed.entries, ctx.random).slice(0, config.entriesPerFeed ?? 2);
          for (const entry of entries)
            raw.push({ kind: 'entry', entry, feedTitle: parsed.title, feedUrl });
        } catch (err) {
          // One dead blog must not fail the run.
          raw.push({
            kind: 'error',
            url: feedUrl,
            reasonCode: err instanceof RobotsDisallowedError ? 'robots_disallowed' : 'feed_failed',
            detail: err instanceof Error ? err.message : String(err),
          });
        }
      }
      ctx.log('feed_list', { feeds: feeds.length, sampled: picked.length });
    }

    const warnings: string[] = [];
    if (config.sitemapUrl && raw.length < ctx.maxCandidates) {
      try {
        await sampleSitemap(ctx, config, cursor, raw);
      } catch (err) {
        // The back catalogue failing must not throw away the feed's items; with no feed it's fatal.
        if (!config.feedUrl) throw err;
        warnings.push(`sitemap: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return { raw, cursor, warnings };
  },

  normalise(record: unknown, ctx): NormaliseResult {
    const config = ctx.config as FeedConfig;
    const r = record as FeedRaw;
    const suffix = config.titleSuffix ? new RegExp(config.titleSuffix) : null;
    const formatFor = (url: string, fallback: Format): Format =>
      config.formatRules?.find((r) => new RegExp(r.pattern).test(url))?.format ?? fallback;
    const tidyTitle = (t: string, siteName?: string | null) => {
      let title = suffix ? t.replace(suffix, '') : t;
      if (siteName) {
        const esc = siteName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        title = title.replace(new RegExp(`\\s+[|–—-]\\s+${esc}\\s*$`, 'i'), '');
      }
      return title.trim();
    };

    const excluded = config.excludeUrlPattern ? new RegExp(config.excludeUrlPattern) : null;
    const itemUrl = r?.kind === 'page' ? r.url : r?.kind === 'entry' ? r.entry.link : null;
    if (excluded && itemUrl && excluded.test(itemUrl)) {
      return {
        rejected: true,
        reasonCode: 'excluded_url',
        detail: config.excludeUrlPattern,
        url: itemUrl,
        title: r.kind === 'entry' ? r.entry.title : null,
      };
    }

    if (r?.kind === 'error') {
      return {
        rejected: true,
        reasonCode: r.reasonCode,
        detail: r.detail,
        url: r.url,
        externalId: articleId(r.url),
      };
    }

    if (r?.kind === 'page') {
      const title = tidyTitle(r.meta.title ?? '', r.meta.siteName);
      return {
        externalId: articleId(r.url),
        url: r.url,
        format: formatFor(r.url, config.format ?? 'article'),
        title,
        excerpt: r.meta.description,
        creator: r.meta.author,
        dateText: r.meta.publishedTime,
        publishedOnlineAt: r.meta.publishedTime,
        language: r.meta.lang,
        signals: { via: 'sitemap' },
      };
    }

    if (r?.kind === 'entry') {
      const e = { ...r.entry };
      // Some blogs publish relative links ("/2020/dev-diary-002/"); resolve against the feed URL.
      if (e.link && !isHttpUrl(e.link)) {
        try {
          e.link = new URL(e.link, r.feedUrl).toString();
        } catch {
          /* leave invalid */
        }
      }
      if (!e.link || !isHttpUrl(e.link)) {
        return {
          rejected: true,
          reasonCode: 'invalid_url',
          detail: String(e.link),
          title: e.title,
        };
      }
      const audio = e.enclosure && /^audio\//.test(e.enclosure.type ?? '') ? e.enclosure : null;
      const isList = Boolean(config.feedListUrl);
      return {
        externalId: articleId(e.link),
        url: e.link,
        format: audio ? 'audio' : formatFor(e.link, config.format ?? 'article'),
        title: tidyTitle(e.title, r.feedTitle),
        excerpt: cleanSummary(e.summary, e.title),
        // Blogs from a feed list: credit the blog itself, since the source is the list.
        creator: isList
          ? e.author
            ? `${e.author} · ${r.feedTitle ?? new URL(r.feedUrl).hostname}`
            : r.feedTitle
          : e.author,
        dateText: e.published,
        publishedOnlineAt: e.published,
        subjects: e.categories,
        mediaUrl: audio?.url ?? null,
        durationS: e.durationS,
        signals: { via: 'feed' },
      };
    }

    return { rejected: true, reasonCode: 'invalid_payload', detail: 'unknown record kind' };
  },
};
