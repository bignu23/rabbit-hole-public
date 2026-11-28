import { XMLParser } from 'fast-xml-parser';
import { decodeEntities, stripHtml } from './stages/text.ts';

/** One entry from an RSS 2.0 or Atom feed, normalised. */
export interface FeedEntry {
  title: string;
  link: string | null;
  guid: string | null;
  summary: string | null;
  published: string | null;
  author: string | null;
  categories: string[];
  enclosure: { url: string; type: string | null; length: number | null } | null;
  durationS: number | null;
  image: string | null;
}

export interface ParsedFeed {
  title: string | null;
  entries: FeedEntry[];
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  removeNSPrefix: false,
  processEntities: true,
  htmlEntities: true,
  trimValues: true,
  // Keep Atom (x)html bodies as raw markup: parsing mixed content into objects loses word order.
  stopNodes: ['feed.entry.content', 'feed.entry.summary'],
  // Never expand external entities; fast-xml-parser does not fetch DTDs.
});

/** Raw (x)html from a stop node → plain text: drop CDATA markers, decode escaped markup, strip tags. */
function markupText(v: unknown): string | null {
  const raw = text(v);
  if (!raw) return null;
  return stripHtml(decodeEntities(raw.replace(/<!\[CDATA\[|\]\]>/g, ''))) || null;
}

function asArray<T>(v: T | T[] | undefined | null): T[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function text(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  if (typeof v === 'object' && '#text' in (v as Record<string, unknown>)) {
    return String((v as Record<string, unknown>)['#text']);
  }
  return null;
}

/** "1:02:03", "62:03", "3723" → seconds. */
export function parseDuration(v: unknown): number | null {
  const s = text(v)?.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  const parts = s.split(':').map(Number);
  if (parts.some((p) => !Number.isFinite(p))) return null;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

/** Flatten nested XHTML content (Atom type="xhtml") into plain text. */
function deepText(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  if (Array.isArray(v)) return v.map(deepText).filter(Boolean).join(' ') || null;
  if (typeof v === 'object') {
    const parts = Object.entries(v as Record<string, unknown>)
      .filter(([k]) => !k.startsWith('@_'))
      .map(([, child]) => deepText(child))
      .filter(Boolean);
    return parts.join(' ') || null;
  }
  return null;
}

function atomLink(links: unknown): string | null {
  const list = asArray(links as Record<string, string> | Record<string, string>[]);
  const alt = list.find((l) => !l['@_rel'] || l['@_rel'] === 'alternate') ?? list[0];
  return alt?.['@_href'] ?? null;
}

export function parseFeed(xml: string): ParsedFeed {
  const doc = parser.parse(xml) as Record<string, any>;

  if (doc.rss?.channel || doc['rdf:RDF']) {
    const channel = doc.rss?.channel ?? doc['rdf:RDF'].channel;
    const items = asArray(doc.rss?.channel?.item ?? doc['rdf:RDF']?.item);
    return {
      title: text(channel?.title),
      entries: items.map((it: Record<string, any>) => {
        const enc = asArray(it.enclosure)[0] as Record<string, string> | undefined;
        const media = asArray(it['media:thumbnail'] ?? it['media:content'])[0] as
          Record<string, string> | undefined;
        return {
          title: stripHtml(decodeEntities(text(it.title) ?? '')),
          link: text(it.link)?.trim() ?? null,
          guid: text(it.guid),
          summary: deepText(it.description) ?? deepText(it['content:encoded']),
          published: text(it.pubDate) ?? text(it['dc:date']),
          author: text(it['dc:creator']) ?? text(it.author) ?? text(it['itunes:author']),
          categories: asArray(it.category)
            .map((c) => text(c))
            .filter((c): c is string => !!c),
          enclosure: enc?.['@_url']
            ? {
                url: enc['@_url'],
                type: enc['@_type'] ?? null,
                length: enc['@_length'] ? Number(enc['@_length']) : null,
              }
            : null,
          durationS: parseDuration(it['itunes:duration']),
          image:
            (it['itunes:image'] as Record<string, string> | undefined)?.['@_href'] ??
            media?.['@_url'] ??
            null,
        };
      }),
    };
  }

  if (doc.feed) {
    const entries = asArray(doc.feed.entry);
    return {
      title: text(doc.feed.title),
      entries: entries.map((e: Record<string, any>) => ({
        title: stripHtml(decodeEntities(text(e.title) ?? '')),
        // Some Atom feeds omit <link> and use the article URL as the <id>.
        link: atomLink(e.link) ?? (/^https?:\/\//.test(text(e.id) ?? '') ? text(e.id) : null),
        guid: text(e.id),
        summary: markupText(e.summary) ?? markupText(e.content),
        published: text(e.published) ?? text(e.updated),
        author: text(asArray(e.author)[0]?.name),
        categories: asArray(e.category)
          .map((c: Record<string, string>) => c['@_term'] ?? null)
          .filter((c): c is string => !!c),
        enclosure: null,
        durationS: null,
        image: null,
      })),
    };
  }

  throw new Error('Not an RSS or Atom feed');
}

export interface ParsedSitemap {
  /** Child sitemaps (from a sitemap index). */
  sitemaps: string[];
  urls: { loc: string; lastmod: string | null }[];
}

export function parseSitemap(xml: string): ParsedSitemap {
  const doc = parser.parse(xml) as Record<string, any>;
  if ('sitemapindex' in doc) {
    return {
      sitemaps: asArray(doc.sitemapindex?.sitemap)
        .map((s: Record<string, unknown>) => text(s.loc))
        .filter((s): s is string => !!s),
      urls: [],
    };
  }
  if ('urlset' in doc) {
    return {
      sitemaps: [],
      urls: asArray(doc.urlset?.url)
        .map((u: Record<string, unknown>) => ({ loc: text(u.loc) ?? '', lastmod: text(u.lastmod) }))
        .filter((u) => u.loc),
    };
  }
  throw new Error('Not a sitemap');
}
