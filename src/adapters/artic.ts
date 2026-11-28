import { z } from 'zod';
import { loadConfig, userAgent } from '../config.ts';
import { detectRegion } from '../ingest/stages/geo.ts';
import type { SourceAdapter, ItemDraft } from '../ingest/types.ts';

const Artwork = z.object({
  id: z.number().int().positive(),
  title: z.string().min(1),
  is_public_domain: z.boolean(),
  image_id: z.string().nullable(),
  artist_display: z.string().nullable().optional(),
  place_of_origin: z.string().nullable().optional(),
  medium_display: z.string().nullable().optional(),
  artwork_type_title: z.string().nullable().optional(),
  date_display: z.string().nullable().optional(),
  date_start: z.number().nullable().optional(),
  date_end: z.number().nullable().optional(),
  credit_line: z.string().nullable().optional(),
  thumbnail: z
    .object({ width: z.number().optional(), height: z.number().optional() })
    .nullable()
    .optional(),
});
const FIELDS = [
  'id',
  'title',
  'is_public_domain',
  'image_id',
  'artist_display',
  'place_of_origin',
  'medium_display',
  'artwork_type_title',
  'date_display',
  'date_start',
  'date_end',
  'credit_line',
  'thumbnail',
];

export function artworkSearch(seed: string, page: number, limit = 10): string {
  const url = new URL('https://api.artic.edu/api/v1/artworks/search');
  url.searchParams.set(
    'params',
    JSON.stringify({
      query: {
        bool: {
          must: [
            {
              multi_match: {
                query: seed,
                fields: [
                  'title',
                  'place_of_origin',
                  'artist_display',
                  'medium_display',
                  'artwork_type_title',
                ],
              },
            },
          ],
          filter: [{ term: { is_public_domain: true } }, { exists: { field: 'image_id' } }],
        },
      },
      fields: FIELDS,
      page,
      limit,
    }),
  );
  return url.href;
}

/** Small, serial API samples; never download/rehost images or infer origin from museum location. */
export const artic: SourceAdapter = {
  id: 'artic',
  async fetchBatch(ctx) {
    const seeds = ctx.config.seeds as string[];
    if (!seeds?.length) throw new Error('artic requires seeds');
    const raw: unknown[] = [];
    const seen = new Set<string>();
    const remaining = [...seeds];
    const headers = { 'AIC-User-Agent': userAgent(loadConfig()) };
    for (
      let i = 0;
      i < Math.min(Number(ctx.config.seedsPerRun ?? 2), seeds.length) &&
      raw.length < ctx.maxCandidates;
      i++
    ) {
      const seed = remaining.splice(Math.floor(ctx.random() * remaining.length), 1)[0]!;
      const probe = await ctx.http.getJson<{ pagination: { total: number } }>(
        artworkSearch(seed, 1, 1),
        { headers },
      );
      if (probe.pagination.total === 0) continue;
      const pages = Math.max(1, Math.ceil(Math.min(probe.pagination.total, 10000) / 10));
      const page = 1 + Math.floor(ctx.random() * pages);
      const body = await ctx.http.getJson<{ data: unknown[] }>(artworkSearch(seed, page), {
        headers,
      });
      if (!Array.isArray(body.data)) throw new Error('artic response lacks artworks');
      const known = ctx.knownExternalIds(body.data.map((d: any) => String(d.id)));
      for (const item of body.data) {
        const id = String((item as { id: unknown }).id);
        if (known.has(id) || seen.has(id)) continue;
        raw.push(item);
        seen.add(id);
        if (raw.length >= ctx.maxCandidates) break;
      }
      ctx.log('artic_request', { seed, page, results: body.data.length });
    }
    return { raw, cursor: null };
  },
  normalise(raw) {
    const parsed = Artwork.safeParse(raw);
    if (!parsed.success) return { rejected: true, reasonCode: 'invalid_payload' };
    const w = parsed.data;
    const base = {
      externalId: String(w.id),
      url: `https://www.artic.edu/artworks/${w.id}`,
      title: w.title,
    };
    if (!w.is_public_domain) return { rejected: true, reasonCode: 'not_public_domain', ...base };
    if (!w.image_id || !/^[\w-]+$/.test(w.image_id))
      return { rejected: true, reasonCode: 'no_image', ...base };
    const start = w.date_start,
      end = w.date_end;
    const dateText =
      start && start >= 1000 && end && end >= start
        ? start === end
          ? String(start)
          : `${start}–${end}`
        : w.date_display;
    return {
      ...base,
      format: 'image',
      creator: w.artist_display,
      excerpt: [w.medium_display, w.place_of_origin].filter(Boolean).join(' · ') || null,
      dateText,
      dateDisplay: w.date_display,
      region: detectRegion({ title: w.place_of_origin ?? '' }),
      subjects: [w.artwork_type_title, 'art'].filter((s): s is string => !!s),
      thumbUrl: `https://www.artic.edu/iiif/2/${w.image_id}/full/843,/0/default.jpg`,
      thumbW: w.thumbnail?.width,
      thumbH: w.thumbnail?.height,
      licenseCode: 'CC0',
      licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
      rightsNote: `Art Institute of Chicago${w.credit_line ? ': ' + w.credit_line : ''}`,
    } satisfies ItemDraft;
  },
};
