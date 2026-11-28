import type { HttpClient } from '../http/client.ts';
import type { RobotsCache } from '../http/robots.ts';
import { decodeEntities, stripHtml } from './stages/text.ts';

/**
 * Link-preview metadata from a page's <head>: the same fields a chat app shows when you paste
 * a link. We read only metadata the publisher provides for previews (Open Graph, meta
 * description, JSON-LD dates) — never the article body.
 */
export interface PageMeta {
  title: string | null;
  description: string | null;
  image: string | null;
  siteName: string | null;
  publishedTime: string | null;
  author: string | null;
  lang: string | null;
  type: string | null;
}

function metaContent(head: string, keys: string[]): string | null {
  for (const key of keys) {
    const k = key.replace(/[.*+?^${}()|[\]\\:]/g, '\\$&');
    const re1 = new RegExp(
      `<meta[^>]+(?:property|name|itemprop)=["']${k}["'][^>]*content=["']([^"']*)["']`,
      'i',
    );
    const re2 = new RegExp(
      `<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name|itemprop)=["']${k}["']`,
      'i',
    );
    const m = head.match(re1) ?? head.match(re2);
    if (m?.[1]?.trim()) return decodeEntities(m[1].trim());
  }
  return null;
}

function jsonLdDate(html: string): string | null {
  const m = html.match(/"datePublished"\s*:\s*"([^"]+)"/);
  return m?.[1] ?? null;
}

export function extractPageMeta(html: string, baseUrl: string): PageMeta {
  const headEnd = html.search(/<\/head>/i);
  const head = headEnd > 0 ? html.slice(0, headEnd) : html.slice(0, 100_000);
  const titleTag = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  let image = metaContent(head, ['og:image', 'og:image:url', 'twitter:image']);
  if (image) {
    try {
      image = new URL(image, baseUrl).toString();
    } catch {
      image = null;
    }
  }
  return {
    title:
      metaContent(head, ['og:title', 'twitter:title']) ?? (titleTag ? stripHtml(titleTag) : null),
    description: metaContent(head, ['og:description', 'description', 'twitter:description']),
    image,
    siteName: metaContent(head, ['og:site_name']),
    publishedTime:
      metaContent(head, [
        'article:published_time',
        'datePublished',
        'date',
        'dc.date',
        'DC.date.issued',
      ]) ?? jsonLdDate(html),
    author: metaContent(head, ['author', 'article:author']),
    lang: html.match(/<html[^>]*\slang=["']?([a-zA-Z-]+)/i)?.[1]?.toLowerCase() ?? null,
    type: metaContent(head, ['og:type']),
  };
}

export class RobotsDisallowedError extends Error {
  constructor(url: string, reason: string) {
    super(`${reason}: ${url}`);
    this.name = 'RobotsDisallowedError';
  }
}

/** Fetch a page's preview metadata, honouring robots.txt and any Crawl-delay. */
export async function fetchPageMeta(
  http: HttpClient,
  robots: RobotsCache,
  url: string,
  minIntervalMs = 1000,
): Promise<PageMeta> {
  const decision = await robots.check(url);
  if (!decision.allowed) throw new RobotsDisallowedError(url, decision.reason ?? 'disallowed');
  const html = await http.getText(url, {
    minIntervalMs: Math.max(minIntervalMs, decision.crawlDelayMs),
    retries: 1,
    headers: { accept: 'text/html,application/xhtml+xml' },
  });
  return extractPageMeta(html, url);
}
