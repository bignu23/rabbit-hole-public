import { z } from 'zod';
import { stripHtml } from '../ingest/stages/text.ts';
import type {
  AdapterContext,
  FetchResult,
  NormaliseResult,
  SourceAdapter,
} from '../ingest/types.ts';

/**
 * Wikimedia Commons adapter.
 *
 * Sampling: each request picks a curated pool (Featured / Valued / Quality images) and,
 * most of the time, a seed term from a deliberately global vocabulary, then asks CirrusSearch
 * for a *random* ordering of matching files. This reaches the whole collection, old and new,
 * instead of the latest uploads. See docs/PLAN.md §3.3.
 *
 * API etiquette: identified User-Agent; without a contact configured Wikimedia allows only
 * ~10 requests/min, so we space requests accordingly.
 */

export interface CommonsPool {
  category: string;
  weight: number;
  /** Extra CirrusSearch terms, e.g. 'hastemplate:"PD-Art"' to target old public-domain works. */
  filter?: string;
  /** Overrides the global seed probability (small pools need fewer seeded queries). */
  seedProbability?: number;
}

export interface CommonsConfig {
  pools: CommonsPool[];
  seeds: string[];
  /** Probability a request uses a seed term (otherwise pure random within the pool). */
  seedProbability: number;
  batchSize: number;
  maxRequests: number;
  thumbWidth: number;
}

export const API_URL = 'https://commons.wikimedia.org/w/api.php';
const ALLOWED_MIME = new Set([
  'image/jpeg',
  'image/png',
  'image/tiff',
  'image/gif',
  'image/webp',
  'image/svg+xml',
]);
const RECENT_SEED_MEMORY = 40;

const MetaValue = z
  .object({ value: z.union([z.string(), z.number()]).transform(String) })
  .partial();

const PageSchema = z.object({
  pageid: z.number(),
  title: z.string(),
  imageinfo: z
    .array(
      z.object({
        url: z.string().optional(),
        descriptionurl: z.string(),
        thumburl: z.string().optional(),
        thumbwidth: z.number().optional(),
        thumbheight: z.number().optional(),
        width: z.number().optional(),
        height: z.number().optional(),
        mime: z.string().optional(),
        extmetadata: z.record(z.string(), MetaValue).optional(),
      }),
    )
    .min(1),
  categories: z.array(z.object({ title: z.string() })).optional(),
});

/** What fetchBatch stores per record: the API page plus how we sampled it. */
export interface CommonsRaw {
  page: unknown;
  pool: string;
  seed: string | null;
}

interface CommonsCursor {
  recentSeeds: string[];
  requestsTotal: number;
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

export function buildSearchUrl(
  config: CommonsConfig,
  pool: string | CommonsPool,
  seed: string | null,
): string {
  const p = typeof pool === 'string' ? { category: pool, weight: 1 } : pool;
  const search = [`incategory:"${p.category.replace(/ /g, '_')}"`, p.filter, seed]
    .filter(Boolean)
    .join(' ');
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    formatversion: '2',
    generator: 'search',
    gsrnamespace: '6',
    gsrsearch: search,
    gsrsort: 'random',
    gsrlimit: String(config.batchSize),
    prop: 'imageinfo|categories',
    clshow: '!hidden',
    cllimit: 'max',
    iiprop: 'url|size|mime|extmetadata',
    iiurlwidth: String(config.thumbWidth),
    iiextmetadatalanguage: 'en',
    iiextmetadatafilter:
      'ObjectName|ImageDescription|DateTimeOriginal|Artist|Credit|LicenseShortName|LicenseUrl|AttributionRequired|UsageTerms',
  });
  return `${API_URL}?${params}`;
}

function readConfig(raw: Record<string, unknown>): CommonsConfig {
  return {
    pools: (raw.pools as CommonsPool[]) ?? [
      { category: 'Featured pictures on Wikimedia Commons', weight: 1 },
    ],
    seeds: (raw.seeds as string[]) ?? [],
    seedProbability: Number(raw.seedProbability ?? 0.75),
    batchSize: Number(raw.batchSize ?? 50),
    maxRequests: Number(raw.maxRequests ?? 8),
    thumbWidth: Number(raw.thumbWidth ?? 800),
  };
}

/** Commons file titles → readable titles: "File:Theyyam_of_Kerala_3.jpg" → "Theyyam of Kerala 3". */
export function titleFromFileName(fileTitle: string): string {
  return fileTitle
    .replace(/^File:/i, '')
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/_/g, ' ')
    .trim();
}

/**
 * Tidy Commons titles: drop Wikidata template residue ("title QS:P1476,…"), Library of Congress
 * call numbers, trailing crop/edit markers and camera serials ("0A2A0436", "IMG 1234").
 */
const LANGUAGE_PREFIX =
  /^(English|French|Français|German|Deutsch|Spanish|Español|Italian|Italiano|Dutch|Nederlands|Portuguese|Português|Polish|Polski|Russian|Swedish|Svenska|Catalan|Català|Czech|Hungarian|Finnish|Japanese|Chinese|Hindi|Bengali|Tamil|Malayalam|Indonesian|Turkish|Arabic|Persian):\s+/i;

export function cleanTitle(title: string): string {
  let t = title
    .replace(/\s*(title|label) QS:\S.*$/i, '')
    .replace(LANGUAGE_PREFIX, '')
    .replace(/\bLCCN\s?\d{6,}\b/g, '')
    .replace(/\s*\((cropped|crop|edit|edited)\)\s*$/i, '');
  for (let i = 0; i < 3; i++) {
    t = t
      .replace(/[\s,_-]+\d{4}-\d{2}-\d{2}([ _-]\d{2}[-:.]\d{2}([-:.]\d{2})?)?([ _-]\d+)?\s*$/, '')
      .replace(/[\s,_-]+(crop|cropped|edit|edited)(\s*\d+)?\s*$/i, '')
      .replace(/[\s,_-]+(?=[A-Z0-9_-]*\d)[A-Z0-9]{2,6}[_ -]?\d{3,}\s*$/, '')
      .replace(/[\s,_-]+(img|dsc|dscn|dscf|pict|p|mg|pxl)[_ -]?\d{3,}\s*$/i, '');
  }
  // Photographer serials such as ", 2023-01-05, DD 66-68 HDR" (date and shot numbers).
  t = t.replace(/(,\s*\d{4}-\d{2}-\d{2})?,\s*DD\s?[\d-]+(\s?HDR)?\s*$/, '');
  // Filename counters glued to a word: "Find the range of your patriotism2" → "…patriotism".
  t = t.replace(/(\p{Ll}{3,})\d{1,2}$/u, '$1');
  return t.replace(/\s+/g, ' ').trim();
}

/**
 * Commons photos of artworks often carry the *photograph's* capture date ("Taken on 16 June 2018",
 * "(according to Exif data)"). When that happens and the title names an earlier year
 * ("L'omnibus (1895)"), the title year is the better date for the work itself.
 */
export function chooseDateText(dateText: string | null, title: string): string | null {
  const plain = stripHtml(dateText ?? '');
  const isCaptureDate = /taken on|according to exif|exif data/i.test(plain);
  if (!isCaptureDate) return dateText;
  const captureYear = Number(plain.match(/\b(1[89]\d\d|20\d\d)\b/)?.[1] ?? NaN);
  const titleYears = [
    ...title.matchAll(/(?<![\d-])(1[0-9]\d\d)(?:\s*[-–]\s*(1[0-9]\d\d))?(?![\d-])/g),
  ];
  const candidate = titleYears.find(
    (m) => !Number.isFinite(captureYear) || Number(m[1]) <= captureYear - 20,
  );
  if (!candidate) return dateText;
  return candidate[2] ? `${candidate[1]}-${candidate[2]}` : candidate[1]!;
}

/**
 * Commons categories mix subject matter with provenance and housekeeping ("Google Art Project
 * works in private collection (formerly in the Israel Museum, Jerusalem)", "Taken with Canon EOS").
 * Only subject-like categories are kept, so they don't mislead region/subject detection.
 */
const NON_SUBJECT_CATEGORY =
  /^(google art project|files? (from|by|with|uploaded)|media (contributed|from|needing)|uploaded|photographs by|photos by|taken with|images? (from|by|with)|featured|quality|valued|cc[- ]|pd[- ]|license|pages with|self-published|scans? (from|by)|lens focal|created with|retouched|supported by|wiki loves|collection of)|\b(collections?|works in|accession|exif|camera|uploaded by)\b/i;

export function subjectCategories(categories: { title: string }[] | undefined): string[] {
  return (categories ?? [])
    .map((c) => c.title.replace(/^Category:/, ''))
    .filter((t) => !NON_SUBJECT_CATEGORY.test(t));
}

/** Remove Commons boilerplate from the Artist field ("Myself – Foo (talk)", "Own work"). */
export function cleanCreator(artistHtml: string | undefined): string | null {
  let text = stripHtml(artistHtml ?? '');
  text = text
    .replace(/^(myself|own work|i,)\s*[–—-]?\s*/i, '')
    .replace(/\b(talk|contribs?)\b(\s*[·|]\s*(talk|contribs?))*\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || /^(unknown|anonymous|unknown author|unknown artist)$/i.test(text)) return null;
  return text.slice(0, 200);
}

export const wikimediaCommons: SourceAdapter = {
  id: 'wikimedia-commons',

  async fetchBatch(ctx: AdapterContext, cursorIn: unknown): Promise<FetchResult> {
    const config = readConfig(ctx.config);
    const cursor: CommonsCursor = {
      recentSeeds: [],
      requestsTotal: 0,
      ...(cursorIn && typeof cursorIn === 'object' ? (cursorIn as Partial<CommonsCursor>) : {}),
    };
    // Unidentified clients get ~10 requests/min from Wikimedia (2026 limits); stay under it.
    const minIntervalMs = Number(ctx.config.minIntervalMs ?? (ctx.contactConfigured ? 1000 : 6500));
    const raw: CommonsRaw[] = [];
    const seen = new Set<number>();

    for (let i = 0; i < config.maxRequests && raw.length < ctx.maxCandidates; i++) {
      const poolDef = pickWeighted(config.pools, ctx.random);
      const pool = poolDef.filter ? `${poolDef.category} [${poolDef.filter}]` : poolDef.category;
      let seed: string | null = null;
      if (
        config.seeds.length > 0 &&
        ctx.random() < (poolDef.seedProbability ?? config.seedProbability)
      ) {
        const fresh = config.seeds.filter((s) => !cursor.recentSeeds.includes(s));
        const choices = fresh.length > 0 ? fresh : config.seeds;
        seed = choices[Math.floor(ctx.random() * choices.length)]!;
        cursor.recentSeeds = [...cursor.recentSeeds, seed].slice(-RECENT_SEED_MEMORY);
      }
      const url = buildSearchUrl(config, poolDef, seed);
      const body = await ctx.http.getJson<{
        query?: { pages?: unknown[] };
        error?: { info?: string };
      }>(url, {
        minIntervalMs,
      });
      cursor.requestsTotal++;
      if (body.error) throw new Error(`Commons API error: ${body.error.info ?? 'unknown'}`);
      const pages = body.query?.pages ?? [];
      ctx.log('commons_request', { pool, seed, results: pages.length });
      // Skip files we already hold so small pools don't fill the batch with duplicates.
      const known = ctx.knownExternalIds(
        pages.map((p) => String((p as { pageid?: number }).pageid ?? '')),
      );
      for (const page of pages) {
        const id = (page as { pageid?: number }).pageid;
        if (typeof id === 'number') {
          if (seen.has(id) || known.has(String(id))) continue;
          seen.add(id);
        }
        raw.push({ page, pool, seed });
        if (raw.length >= ctx.maxCandidates) break;
      }
    }
    return { raw, cursor };
  },

  normalise(record: unknown): NormaliseResult {
    const { page, pool } = (record ?? {}) as Partial<CommonsRaw>;
    const parsed = PageSchema.safeParse(page);
    if (!parsed.success) {
      const p = page as { pageid?: unknown; title?: unknown } | undefined;
      return {
        rejected: true,
        reasonCode: 'invalid_payload',
        detail: parsed.error.issues
          .slice(0, 3)
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; '),
        externalId: p?.pageid != null ? String(p.pageid) : null,
        title: typeof p?.title === 'string' ? p.title : null,
      };
    }
    const { pageid, title: fileTitle, imageinfo, categories } = parsed.data;
    const info = imageinfo[0]!;
    const meta = info.extmetadata ?? {};
    const m = (key: string) => meta[key]?.value;

    if (!info.mime || !ALLOWED_MIME.has(info.mime)) {
      return {
        rejected: true,
        reasonCode: 'unsupported_media',
        detail: info.mime ?? 'no mime type',
        externalId: String(pageid),
        url: info.descriptionurl,
        title: fileTitle,
      };
    }

    const objectName = cleanTitle(stripHtml(m('ObjectName')));
    const title = objectName || cleanTitle(titleFromFileName(fileTitle));
    const curated = /featured|valued|quality/i.test(pool ?? '');

    return {
      externalId: String(pageid),
      url: info.descriptionurl,
      format: 'image',
      title,
      excerpt: m('ImageDescription') ?? null,
      creator: cleanCreator(m('Artist')),
      dateText: chooseDateText(m('DateTimeOriginal') ?? null, title),
      subjects: subjectCategories(categories),
      thumbUrl: info.thumburl ?? null,
      thumbW: info.thumbwidth ?? null,
      thumbH: info.thumbheight ?? null,
      mediaUrl: info.url ?? null,
      licenseCode: m('LicenseShortName') ?? null,
      licenseUrl: m('LicenseUrl') ?? null,
      rightsNote: m('AttributionRequired') === 'true' ? 'Attribution required' : null,
      signals: {
        curated,
        pool,
        originalWidth: info.width,
        originalHeight: info.height,
      },
    };
  },
};
