import { z } from 'zod';
import { parseDuration } from '../ingest/feeds.ts';
import { regionFromLatLon } from '../ingest/stages/geo.ts';
import { stripHtml } from '../ingest/stages/text.ts';
import type {
  AdapterContext,
  FetchResult,
  Format,
  NormaliseResult,
  SourceAdapter,
} from '../ingest/types.ts';

/**
 * Internet Archive adapter (advancedsearch.php, keyless).
 *
 * Each source row (one per collection) configures one or more *pools*: a Solr query plus
 * the format it yields. Every request uses `sort[]=random`, so runs sample the entire
 * collection — the 1848 Hindi book is as likely as anything uploaded last week.
 * Popularity (`downloads`) is used only as a minimum quality gate, never for ranking.
 *
 * Rights: IA makes no blanket claim. The pipeline permits IA's own book, film and audio
 * previews under owner decision D12, independently of the underlying work's licence.
 */

export interface IaPool {
  /** AdViews catalog dates are ingestion dates; use only its dated title suffix instead. */
  adviewsTitleDates?: boolean;
  query: string;
  weight: number;
  format?: Format;
  minDownloads?: number;
  /** Item dates in the last N years are upload artefacts for this pool (e.g. 1930s films dated 2026). */
  ignoreDatesWithinYears?: number;
  /**
   * For records with no date at all, a date range implied by the physical medium (owner decision
   * 2026-11-11: 78 rpm discs). Shown with an explicit label so it never reads as a recorded date.
   */
  undatedEra?: { dateText: string; display: string };
}

export interface IaConfig {
  pools: IaPool[];
  rows: number;
  maxRequests: number;
}

export const SEARCH_URL = 'https://archive.org/advancedsearch.php';
/** Keep paging shallow enough for the search service to answer quickly. */
const MAX_DEEP_RESULTS = 10_000;
const FIELDS = [
  'identifier',
  'title',
  'description',
  'creator',
  'date',
  'year',
  'mediatype',
  'subject',
  'language',
  'coverage',
  'licenseurl',
  'rights',
  'downloads',
  'runtime',
  'collection',
];

const strOrList = z.union([
  z.string(),
  z.number().transform(String),
  z.array(z.union([z.string(), z.number()]).transform(String)),
]);
const DocSchema = z.object({
  identifier: z.string().min(1),
  title: strOrList.optional(),
  description: strOrList.optional(),
  creator: strOrList.optional(),
  date: z.string().optional(),
  year: z.union([z.number(), z.string()]).optional(),
  mediatype: z.string().optional(),
  subject: strOrList.optional(),
  language: strOrList.optional(),
  coverage: strOrList.optional(),
  licenseurl: z.string().optional(),
  rights: strOrList.optional(),
  downloads: z.number().optional(),
  runtime: z.union([z.string(), z.number()]).optional(),
});

export interface IaRaw {
  doc: unknown;
  pool: IaPool;
}

const list = (v: string | string[] | undefined): string[] =>
  v === undefined ? [] : Array.isArray(v) ? v : [v];
const first = (v: string | string[] | undefined): string | undefined => list(v)[0];

const MEDIATYPE_FORMAT: Record<string, Format> = {
  texts: 'document',
  movies: 'video',
  audio: 'audio',
  etree: 'audio',
  image: 'image',
};

const IGNORED_SUBJECTS =
  /^(iiit|78rpm|field recording|aporee|radio aporee|home movies?|ephemeral films?)$/i;

export function buildSearchUrl(pool: IaPool, rows: number, page = 1): string {
  const params = new URLSearchParams({
    q: pool.query,
    rows: String(rows),
    output: 'json',
    page: String(page),
  });
  for (const f of FIELDS) params.append('fl[]', f);
  params.append('sort[]', 'random');
  return `${SEARCH_URL}?${params}`;
}

/** Turn Digital Library of India / ASI catalogue dumps into a short, honest description. */
export function describeCatalogueRecord(description: string): {
  excerpt: string | null;
  subjects: string[];
} {
  const text = stripHtml(description);
  if (/\bdc\.[a-z]+\./.test(text)) {
    const field = (name: string) =>
      text
        .match(new RegExp(`dc\\.${name.replace('.', '\\.')}:\\s*(.+?)(?=\\s+dc\\.|$)`))?.[1]
        ?.trim();
    const classification = field('subject.classification');
    const publisher = field('publisher');
    const pages = field('description.totalpages');
    const source = field('source.library');
    const parts = [
      classification && classification.toLowerCase() !== 'unknown'
        ? `Subject: ${classification}`
        : null,
      publisher && publisher.toLowerCase() !== 'unknown' ? `Publisher: ${publisher}` : null,
      pages && pages !== '0' ? `${pages} pages` : null,
      source ? `Scanned from ${source}` : null,
    ].filter(Boolean);
    return {
      excerpt: parts.length ? parts.join(' · ') + '.' : null,
      subjects: classification ? [classification] : [],
    };
  }
  if (/^Book from the Archaeological Survey of India/i.test(text)) {
    const NEXT =
      '(?=\\s+(?:Book Number|Book Title|Book Author|Book Language|Number of Pages|Publisher|Subject|Source URL|Year):|$)';
    const field = (name: string) => text.match(new RegExp(`${name}:\\s*(.+?)${NEXT}`))?.[1]?.trim();
    const subjects = (field('Subject') ?? '').split(/;\s*/).filter(Boolean);
    const publisher = field('Publisher');
    const pages = field('Number of Pages');
    const parts = [
      'From the Archaeological Survey of India Central Archaeological Library',
      subjects.length ? `Subjects: ${subjects.join(', ')}` : null,
      publisher ? `Publisher: ${publisher}` : null,
      pages ? `${pages} pages` : null,
    ].filter(Boolean);
    return { excerpt: parts.join(' · ') + '.', subjects };
  }
  // 78rpm transfers end with a long digitisation note; keep only the musical credits.
  const cleaned = text
    .replace(/\s*Digitized at \d+ revolutions per minute[\s\S]*$/i, '')
    .replace(/^(to come|n\/a|none|no description)\.?$/i, '')
    .trim();
  return { excerpt: cleaned || null, subjects: [] };
}

/** "[Home movies: Vacation #3]" → "Home movies: Vacation #3"; "ZIGEUNERWEISEN - 1. Teil" → sentence case. */
export function cleanIaTitle(title: string): string {
  let t = stripHtml(title)
    .replace(/^\[(.*)\]$/, '$1')
    .trim();
  // Library-style inverted articles: "Story of Our Flag, The" → "The Story of Our Flag".
  t = t.replace(/^(.+),\s+(The|A|An)$/, '$2 $1');
  // Field-recording titles are often "<place> - <description>" where the description repeats
  // the place: keep the longer half once.
  const halves = t.split(' - ');
  if (halves.length === 2) {
    const [a, b] = halves.map((h) => h.trim()) as [string, string];
    const norm = (x: string) =>
      x
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
    const na = norm(a);
    const nb = norm(b);
    if (nb.length > 8 && (na.startsWith(nb) || nb.startsWith(na) || na.includes(nb)))
      t = a.length >= b.length ? a : b;
  }
  // Shouting titles (common on 78rpm labels): recase words that are entirely uppercase,
  // but only when they make up most of the title, so acronyms in normal titles survive.
  const letters = t.replace(/[^\p{L}]/gu, '');
  const upper = letters.replace(/[^\p{Lu}]/gu, '');
  if (letters.length > 6 && upper.length / letters.length > 0.6) {
    t = t.replace(/\p{Lu}{2,}/gu, (w) => w[0] + w.slice(1).toLowerCase());
  }
  return t;
}

/** Parse aporee-style coverage: "datum=WGS84; latitude=51.35; longitude=7.11; name=…;" */
export function parseCoverage(coverage: string[]): {
  place: string | null;
  lat: number | null;
  lon: number | null;
} {
  const joined = coverage.join('; ');
  const lat = Number(joined.match(/latitude=(-?[\d.]+)/)?.[1]);
  const lon = Number(joined.match(/longitude=(-?[\d.]+)/)?.[1]);
  const name = joined.match(/name=([^;]+)/)?.[1]?.trim() ?? null;
  const isStructured = /latitude=/.test(joined);
  return {
    place: isStructured ? name : (coverage[0] ?? null),
    lat: Number.isFinite(lat) ? lat : null,
    lon: Number.isFinite(lon) ? lon : null,
  };
}

function rightsAllowsThumbnail(licenseurl: string | undefined, rights: string[]): string | null {
  if (licenseurl) return licenseurl;
  const r = rights.join(' ');
  if (/public domain|no known copyright|cc0/i.test(r)) return 'Public domain';
  return null;
}

function pickWeighted<T extends { weight: number }>(items: T[], random: () => number): T {
  const total = items.reduce((s, i) => s + i.weight, 0);
  let r = random() * total;
  for (const item of items) {
    r -= item.weight;
    if (r <= 0) return item;
  }
  return items[items.length - 1]!;
}

function readConfig(raw: Record<string, unknown>): IaConfig {
  return {
    pools: (raw.pools as IaPool[]) ?? [],
    rows: Number(raw.rows ?? 50),
    maxRequests: Number(raw.maxRequests ?? 5),
  };
}

export const internetArchive: SourceAdapter = {
  id: 'internet-archive',

  async fetchBatch(ctx: AdapterContext, cursorIn: unknown): Promise<FetchResult> {
    const config = readConfig(ctx.config);
    if (config.pools.length === 0)
      throw new Error('internet-archive source has no pools configured');
    // Remember each pool's size so later requests can jump to a random page. (Identical
    // `sort[]=random` URLs return identical results, so the page number is what varies.)
    const cursor = {
      numFound: {} as Record<string, number>,
      ...((cursorIn as object | null) ?? {}),
    };
    const raw: IaRaw[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < config.maxRequests && raw.length < ctx.maxCandidates; i++) {
      const pool = pickWeighted(config.pools, ctx.random);
      const poolSize = cursor.numFound[pool.query];
      const maxPage = poolSize
        ? Math.max(
            1,
            Math.min(
              Math.floor(poolSize / config.rows),
              Math.floor(MAX_DEEP_RESULTS / config.rows),
            ),
          )
        : 1;
      const page = 1 + Math.floor(ctx.random() * maxPage);
      const body = await ctx.http.getJson<{
        response?: { docs?: unknown[]; numFound?: number };
        error?: string;
      }>(buildSearchUrl(pool, config.rows, page), { minIntervalMs: 1500 });
      if (!body.response)
        throw new Error(`Internet Archive search error: ${body.error ?? 'no response'}`);
      if (typeof body.response.numFound === 'number')
        cursor.numFound[pool.query] = body.response.numFound;
      const docs = body.response.docs ?? [];
      ctx.log('ia_request', {
        query: pool.query,
        page,
        results: docs.length,
        numFound: body.response.numFound,
      });
      const ids = docs
        .map((d) => (d as { identifier?: string }).identifier)
        .filter((x): x is string => !!x);
      const known = ctx.knownExternalIds(ids);
      for (const doc of docs) {
        const id = (doc as { identifier?: string }).identifier;
        if (id && (seen.has(id) || known.has(id))) continue;
        if (id) seen.add(id);
        raw.push({ doc, pool });
        if (raw.length >= ctx.maxCandidates) break;
      }
    }
    return { raw, cursor };
  },

  normalise(record: unknown): NormaliseResult {
    const { doc, pool } = (record ?? {}) as Partial<IaRaw>;
    const parsed = DocSchema.safeParse(doc);
    if (!parsed.success || !pool) {
      return {
        rejected: true,
        reasonCode: 'invalid_payload',
        detail: parsed.success
          ? 'missing pool'
          : parsed.error.issues
              .slice(0, 3)
              .map((i) => `${i.path.join('.')}: ${i.message}`)
              .join('; '),
        externalId: (doc as { identifier?: string } | undefined)?.identifier ?? null,
      };
    }
    const d = parsed.data;
    const url = `https://archive.org/details/${encodeURIComponent(d.identifier)}`;
    if (pool.minDownloads !== undefined && (d.downloads ?? 0) < pool.minDownloads) {
      return {
        rejected: true,
        reasonCode: 'below_min_downloads',
        detail: `${d.downloads ?? 0} < ${pool.minDownloads}`,
        externalId: d.identifier,
        url,
        title: first(d.title) ?? null,
      };
    }
    const format = pool.format ?? MEDIATYPE_FORMAT[d.mediatype ?? ''] ?? 'document';
    const { excerpt, subjects: extraSubjects } = describeCatalogueRecord(
      list(d.description).join(' '),
    );

    let dateText: string | null = d.date ?? (d.year !== undefined ? String(d.year) : null);
    if (pool.adviewsTitleDates) {
      const match = (first(d.title) ?? '').match(
        /,\s*((?:19\d{2})(?:s)?)(?:\s*[-–]\s*((?:19\d{2})(?:s)?))?\s*\(dmbb\d+\)\s*$/i,
      );
      dateText = null;
      if (match) {
        const start = Number(match[1]!.slice(0, 4));
        const last = match[2] ?? match[1]!;
        const end = Number(last.slice(0, 4)) + (last.endsWith('s') ? 9 : 0);
        if (end >= start) dateText = start === end ? String(start) : `${start}–${end}`;
      }
    }
    if (dateText && pool.ignoreDatesWithinYears !== undefined) {
      const y = Number(dateText.slice(0, 4));
      if (y >= new Date().getUTCFullYear() - pool.ignoreDatesWithinYears) dateText = null;
    }
    const inferredEra = !dateText && pool.undatedEra ? pool.undatedEra : null;
    if (inferredEra) dateText = inferredEra.dateText;

    const coverage = parseCoverage(list(d.coverage));
    const latLonRegion =
      coverage.lat !== null && coverage.lon !== null
        ? regionFromLatLon(coverage.lat, coverage.lon)
        : null;
    const licence = rightsAllowsThumbnail(d.licenseurl, list(d.rights));
    const creators = list(d.creator).slice(0, 3);

    return {
      externalId: d.identifier,
      url,
      format,
      title: cleanIaTitle(
        pool.adviewsTitleDates
          ? (first(d.title) ?? d.identifier).replace(/\s*\(dmbb\d+\)\s*$/i, '')
          : (first(d.title) ?? d.identifier),
      ),
      excerpt:
        [excerpt, coverage.place && latLonRegion ? `Recorded at ${coverage.place}.` : null]
          .filter(Boolean)
          .join(' ') || null,
      creator: creators.length ? creators.join(', ') : null,
      dateText,
      dateDisplay: inferredEra?.display ?? null,
      region: latLonRegion,
      country: coverage.place && !latLonRegion ? coverage.place : null,
      language: first(d.language)?.toLowerCase() ?? null,
      subjects: [
        ...extraSubjects,
        ...list(d.subject),
        ...(coverage.place && !latLonRegion ? [coverage.place] : []),
      ]
        .map((s) => s.trim())
        .filter((s) => s && !IGNORED_SUBJECTS.test(s))
        .slice(0, 20),
      thumbUrl: `https://archive.org/services/img/${encodeURIComponent(d.identifier)}`,
      licenseCode: licence,
      licenseUrl: d.licenseurl ?? null,
      rightsNote: list(d.rights)[0]?.slice(0, 300) ?? null,
      durationS: d.runtime !== undefined ? parseDuration(String(d.runtime)) : null,
      signals: { downloads: d.downloads ?? 0 },
    };
  },
};
