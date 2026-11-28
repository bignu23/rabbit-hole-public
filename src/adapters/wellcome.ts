import { z } from 'zod';
import { stripHtml } from '../ingest/stages/text.ts';
import type {
  AdapterContext,
  FetchResult,
  NormaliseResult,
  SourceAdapter,
} from '../ingest/types.ts';

/**
 * Wellcome Collection catalogue adapter (keyless).
 *
 * Samples online *Pictures* (workType=k) whose images carry an open licence (PDM, CC0, CC BY).
 * The API only serves the first 10,000 results of any query, so we sample through many
 * narrower queries — seed terms and date windows — at a random page within each.
 */

export interface WellcomeConfig {
  seeds: string[];
  seedProbability: number;
  /** [from, to] year windows used when no seed is chosen. */
  dateWindows: [number, number][];
  pageSize: number;
  maxRequests: number;
  licences: string[];
}

export const WORKS_URL = 'https://api.wellcomecollection.org/catalogue/v2/works';
const MAX_RESULTS_WINDOW = 10_000;

const Label = z.object({ label: z.string() });
const WorkSchema = z.object({
  id: z.string(),
  title: z.string().min(1),
  description: z.string().nullish(),
  physicalDescription: z.string().nullish(),
  production: z
    .array(z.object({ dates: z.array(Label).optional(), places: z.array(Label).optional() }))
    .optional(),
  contributors: z.array(z.object({ agent: Label })).optional(),
  subjects: z.array(Label).optional(),
  genres: z.array(Label).optional(),
  languages: z.array(Label).optional(),
  notes: z
    .array(z.object({ contents: z.array(z.string()), noteType: Label.optional() }))
    .optional(),
  thumbnail: z
    .object({
      url: z.string(),
      license: z
        .object({ id: z.string(), label: z.string().optional(), url: z.string().optional() })
        .optional(),
    })
    .nullish(),
});

export interface WellcomeRaw {
  work: unknown;
  query: string;
}

const LICENCE_CODES: Record<string, string> = {
  pdm: 'Public domain',
  'cc-0': 'CC0',
  'cc-by': 'CC BY',
};

export function buildWorksUrl(
  config: WellcomeConfig,
  opts: { query?: string | null; window?: [number, number] | null; page: number; pageSize: number },
): string {
  const params = new URLSearchParams({
    workType: 'k',
    availabilities: 'online',
    'items.locations.license': config.licences.join(','),
    pageSize: String(opts.pageSize),
    page: String(opts.page),
    include: 'production,subjects,contributors,genres,notes,languages',
  });
  if (opts.query) params.set('query', opts.query);
  if (opts.window) {
    params.set('production.dates.from', `${opts.window[0]}-01-01`);
    params.set('production.dates.to', `${opts.window[1]}-12-31`);
  }
  return `${WORKS_URL}?${params}`;
}

/** "India: a fishmonger's stall. Watercolour, 18--." → title + medium/credit line. */
export function splitWellcomeTitle(full: string): { title: string; rest: string | null } {
  const text = stripHtml(full);
  // Split at the first ". " followed by a capital that starts the medium/credit sentence.
  const m = text.match(/^(.{12,}?[^.\s][^.]{0,3})\.\s+(\p{Lu}.*)$/u);
  if (!m || /\b(St|Dr|Mr|Mrs|Capt|Col|Gen|Rev|ca|c|fig|vol|no)$/i.test(m[1]!)) {
    return { title: text.replace(/\.$/, ''), rest: null };
  }
  return { title: m[1]!, rest: m[2]!.trim() };
}

export function resizeIiif(url: string, size = '!800,800'): string {
  return url.replace(/\/full\/[^/]+\/0\//, `/full/${size}/0/`);
}

function readConfig(raw: Record<string, unknown>): WellcomeConfig {
  return {
    seeds: (raw.seeds as string[]) ?? [],
    seedProbability: Number(raw.seedProbability ?? 0.7),
    dateWindows: (raw.dateWindows as [number, number][]) ?? [],
    pageSize: Number(raw.pageSize ?? 50),
    maxRequests: Number(raw.maxRequests ?? 4),
    licences: (raw.licences as string[]) ?? ['pdm', 'cc-0', 'cc-by'],
  };
}

export const wellcome: SourceAdapter = {
  id: 'wellcome',

  async fetchBatch(ctx: AdapterContext): Promise<FetchResult> {
    const config = readConfig(ctx.config);
    const raw: WellcomeRaw[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < config.maxRequests && raw.length < ctx.maxCandidates; i++) {
      const useSeed = config.seeds.length > 0 && ctx.random() < config.seedProbability;
      const query = useSeed ? config.seeds[Math.floor(ctx.random() * config.seeds.length)]! : null;
      const window =
        !useSeed && config.dateWindows.length > 0
          ? config.dateWindows[Math.floor(ctx.random() * config.dateWindows.length)]!
          : null;
      const label = query ?? (window ? `${window[0]}–${window[1]}` : 'all');

      // 1) learn how many results this query has, 2) fetch a random page within the API window.
      const probe = await ctx.http.getJson<{ totalResults?: number }>(
        buildWorksUrl(config, { query, window, page: 1, pageSize: 1 }),
      );
      const total = Math.min(probe.totalResults ?? 0, MAX_RESULTS_WINDOW);
      if (total === 0) {
        ctx.log('wellcome_request', { query: label, results: 0 });
        continue;
      }
      const pages = Math.max(1, Math.floor(total / config.pageSize));
      const page = 1 + Math.floor(ctx.random() * pages);
      const body = await ctx.http.getJson<{
        results?: unknown[];
        errorType?: string;
        description?: string;
      }>(buildWorksUrl(config, { query, window, page, pageSize: config.pageSize }));
      if (!body.results)
        throw new Error(
          `Wellcome API error: ${body.description ?? body.errorType ?? 'no results'}`,
        );
      ctx.log('wellcome_request', { query: label, page, total, results: body.results.length });
      const ids = body.results
        .map((w) => (w as { id?: string }).id)
        .filter((x): x is string => !!x);
      const known = ctx.knownExternalIds(ids);
      for (const work of body.results) {
        const id = (work as { id?: string }).id;
        if (id && (seen.has(id) || known.has(id))) continue;
        if (id) seen.add(id);
        raw.push({ work, query: label });
        if (raw.length >= ctx.maxCandidates) break;
      }
    }
    return { raw, cursor: null };
  },

  normalise(record: unknown): NormaliseResult {
    const { work } = (record ?? {}) as Partial<WellcomeRaw>;
    const parsed = WorkSchema.safeParse(work);
    if (!parsed.success) {
      return {
        rejected: true,
        reasonCode: 'invalid_payload',
        detail: parsed.error.issues
          .slice(0, 3)
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; '),
        externalId: (work as { id?: string } | undefined)?.id ?? null,
      };
    }
    const w = parsed.data;
    const url = `https://wellcomecollection.org/works/${w.id}`;
    if (!w.thumbnail) {
      return { rejected: true, reasonCode: 'no_image', externalId: w.id, url, title: w.title };
    }
    const { title, rest } = splitWellcomeTitle(w.title);
    const description = stripHtml(w.description ?? '');
    const generalNote = w.notes?.find((n) => /general|description/i.test(n.noteType?.label ?? ''))
      ?.contents[0];
    const places = (w.production ?? [])
      .flatMap((p) => p.places ?? [])
      .map((p) => p.label.replace(/^\[|\]$/g, ''))
      .filter((p) => !/unknown|undetermined/i.test(p));
    const dateLabel = (w.production ?? []).flatMap((p) => p.dates ?? [])[0]?.label ?? null;
    const licenceId = w.thumbnail.license?.id ?? '';

    return {
      externalId: w.id,
      url,
      format: 'image',
      title,
      excerpt:
        [rest, description || stripHtml(generalNote ?? '')].filter(Boolean).join(' ') || null,
      creator:
        (w.contributors ?? [])
          .map((c) => c.agent.label)
          .slice(0, 3)
          .join('; ') || null,
      // Fall back to a year in the title ("Photograph, ca. 1900") when production has no date.
      dateText: dateLabel?.replace(/[[\]?]/g, '') || rest || w.title,
      subjects: [...(w.subjects ?? []), ...(w.genres ?? [])].map((s) => s.label).concat(places),
      language: w.languages?.[0]?.label.toLowerCase() ?? null,
      thumbUrl: resizeIiif(w.thumbnail.url),
      licenseCode: LICENCE_CODES[licenceId] ?? w.thumbnail.license?.label ?? null,
      licenseUrl: w.thumbnail.license?.url ?? null,
      rightsNote: licenceId === 'cc-by' ? 'Attribution: Wellcome Collection' : null,
      signals: { curated: false },
    };
  },
};
