import { z } from 'zod';
import { loadConfig } from '../config.ts';
import { detectRegion } from '../ingest/stages/geo.ts';
import type {
  AdapterContext,
  FetchResult,
  NormaliseResult,
  SourceAdapter,
} from '../ingest/types.ts';
import type { HttpClient } from '../http/client.ts';

/**
 * YouTube Data API v3, curated channels only (owner decision D11).
 *
 * Never uses search (it has its own small quota). Each run walks a few channels' uploads
 * playlists (`UC…` → `UU…`) a page at a time, continuing where the last run stopped, so the
 * whole back catalogue is reached over time; `videos.list` then adds duration and status.
 * Both calls cost 1 quota unit per 50 videos.
 *
 * The API key is sent in the `X-Goog-Api-Key` header, never in a URL, so it cannot leak into
 * logs, run records or the admin pages. Stored data is refreshed or removed within 30 days
 * (youtube-refresh.ts), as the YouTube API terms require. Cards link to youtube.com and show
 * the API-supplied thumbnail; the player is never embedded or modified.
 */

export interface YoutubeChannel {
  id: string;
  /** Curated playlist instead of all channel uploads (e.g. BFI India on Film). */
  playlistId?: string;
  name?: string;
  /** Coarse region for videos whose title and description name no place. */
  region?: string;
}

export interface YoutubeConfig {
  channels: YoutubeChannel[];
  /** A Kagi-format list: lines of `https://www.youtube.com/feeds/videos.xml?channel_id=UC… # Name`. */
  channelListUrl?: string;
  channelsPerRun: number;
  videosPerChannel: number;
  /**
   * Archive channels upload old footage, so the upload date is not the original date: only a
   * year in the title is used. For other channels the upload date is the original date.
   */
  archive: boolean;
  minDurationS: number;
  /** Channels whose name matches this (case-insensitive) are skipped, e.g. conference uploads. */
  blockedChannelPattern?: string;
}

export const API_BASE = 'https://www.googleapis.com/youtube/v3';

export function readYoutubeConfig(raw: Record<string, unknown>): YoutubeConfig {
  return {
    channels: (raw.channels as YoutubeChannel[]) ?? [],
    channelListUrl: raw.channelListUrl as string | undefined,
    channelsPerRun: Number(raw.channelsPerRun ?? 6),
    videosPerChannel: Number(raw.videosPerChannel ?? 4),
    archive: raw.archive === true,
    minDurationS: Number(raw.minDurationS ?? 60),
    blockedChannelPattern: raw.blockedChannelPattern as string | undefined,
  };
}

export function apiKey(): string {
  const key = loadConfig().youtubeApiKey;
  if (!key) throw new Error('YOUTUBE_API_KEY is not set in .env');
  return key;
}

export function apiGet<T>(
  http: HttpClient,
  key: string,
  path: string,
  params: Record<string, string>,
) {
  return http.getJson<T>(`${API_BASE}/${path}?${new URLSearchParams(params)}`, {
    headers: { 'x-goog-api-key': key },
    // API data may be kept for at most 30 days, so never in the development cache.
    noCache: true,
    minIntervalMs: 200,
  });
}

/** Parse Kagi's smallyt.txt into channels. */
export function parseChannelList(text: string): YoutubeChannel[] {
  const out: YoutubeChannel[] = [];
  for (const line of text.split('\n')) {
    const id = line.match(/channel_id=(UC[\w-]{22})/)?.[1];
    if (!id) continue;
    const name = line
      .split('#')[1]
      ?.replace(/https?:\/\/\S+/g, '')
      .trim();
    out.push({ id, name: name || undefined });
  }
  return out;
}

export function uploadsPlaylist(channelId: string): string {
  return 'UU' + channelId.slice(2);
}

/** ISO 8601 duration (PT1H2M3S) → seconds. */
export function parseIsoDuration(value: string | undefined): number | null {
  const m = value?.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return null;
  const [, d, h, min, s] = m.map((v) => Number(v ?? 0));
  return d! * 86400 + h! * 3600 + min! * 60 + s!;
}

const BOILERPLATE =
  /(https?:\/\/|www\.|subscribe|licens|follow us|patreon|instagram|twitter|facebook|tiktok|merch|sponsor|newsletter|©|\(c\)|all rights reserved|footage|clip id|film id|^#|business enquir|support (the|this) channel|join this channel|perks|please note this upload|not an endorsement|vous reconnaissez|activez les notifications|abonnez|écrivez-nous|ecrivez-nous|retrouvez|notifications)/i;

const EMOJI = /[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu;

/**
 * Keep the descriptive part of a video description: split into lines and sentences, then drop
 * links, credits, promotion and channel disclaimers.
 */
export function cleanDescription(text: string | undefined): string | null {
  if (!text) return null;
  const parts = text
    .replace(EMOJI, ' ')
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+/))
    .map((part) => part.replace(/\s+/g, ' ').trim())
    .filter((part) => part && !BOILERPLATE.test(part));
  const joined = parts.join(' ').trim();
  return joined.length >= 20 ? joined : null;
}

/** A plausible original year named in an archive video's title: "(1953)", "1953", "1950s". */
export function titleYear(title: string, now = new Date()): string | null {
  const max = now.getUTCFullYear() - 1;
  const decade = title.match(/\b(1[89]\d0)s\b/)?.[1];
  if (decade) return `${decade}s`;
  for (const m of title.matchAll(/\b(1[89]\d\d|20[0-2]\d)\b/g)) {
    const y = Number(m[1]);
    if (y >= 1880 && y <= max) return String(y);
  }
  return null;
}

/**
 * Broadcast year from an archive's description header, e.g. INA's
 * "La rage de lire | TF1 | 25/06/1980" or Huntley's "1960s. Checkpoints at …".
 */
export function broadcastYear(description: string | undefined, now = new Date()): string | null {
  const head = (description ?? '').slice(0, 200);
  const dated = head.match(/\|\s*\d{1,2}\/\d{1,2}\/(1[89]\d\d|20[0-2]\d)\b/)?.[1];
  if (dated && Number(dated) < now.getUTCFullYear()) return dated;
  return head.match(/^(1[89]\d0)s\./)?.[1] ? `${head.match(/^(1[89]\d0)s\./)![1]}s` : null;
}

/** Strip channel branding that archives append to titles. */
export function cleanVideoTitle(title: string, channelTitle?: string): string {
  let out = title.replace(EMOJI, ' ').replace(/#[\p{L}\p{N}_]+/gu, ' ');
  // Trailing "| Channel name", "| Archive Highlights", "| Vintage Films" segments.
  const suffixes = [
    'archive highlights?',
    'archive ina',
    'archive film( \\d+)?',
    'full documentary',
    'national film board of canada',
    'vintage films?',
    'british path[ée]',
    'periscope ?film',
    'huntley film archives',
    'ina( [\\p{L}]+)?',
    'nfb',
  ];
  if (channelTitle) suffixes.push(channelTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const suffix = new RegExp(`\\s*[|｜–—-]\\s*(${suffixes.join('|')})\\s*$`, 'iu');
  for (let i = 0; i < 3 && suffix.test(out.trim()); i++) out = out.trim().replace(suffix, '');
  return out
    .replace(/\s*\((?:\d{4}|\d{4}s)\)\s*$/, '')
    .replace(/\s+/g, ' ')
    .replace(/[\s|｜:–—-]+$/, '')
    .trim();
}

const VideoSchema = z.object({
  id: z.string(),
  snippet: z.object({
    title: z.string().min(1),
    description: z.string().optional(),
    publishedAt: z.string(),
    channelId: z.string().optional(),
    channelTitle: z.string().optional(),
    defaultAudioLanguage: z.string().optional(),
    defaultLanguage: z.string().optional(),
    liveBroadcastContent: z.string().optional(),
    thumbnails: z
      .record(
        z.string(),
        z.object({ url: z.string(), width: z.number().optional(), height: z.number().optional() }),
      )
      .optional(),
  }),
  contentDetails: z.object({ duration: z.string().optional() }).optional(),
  status: z
    .object({
      privacyStatus: z.string().optional(),
      embeddable: z.boolean().optional(),
      madeForKids: z.boolean().optional(),
      license: z.string().optional(),
      uploadStatus: z.string().optional(),
    })
    .optional(),
});

export interface YoutubeRaw {
  video: unknown;
  channel: YoutubeChannel;
}

export interface YoutubeCursor {
  /** Next uploads-playlist page per channel; absent means start from the newest uploads. */
  pages: Record<string, string>;
}

function shuffle<T>(items: T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export async function fetchVideos(
  http: HttpClient,
  key: string,
  ids: string[],
): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let i = 0; i < ids.length; i += 50) {
    const body = await apiGet<{ items?: unknown[] }>(http, key, 'videos', {
      part: 'snippet,contentDetails,status',
      id: ids.slice(i, i + 50).join(','),
      maxResults: '50',
    });
    out.push(...(body.items ?? []));
  }
  return out;
}

export const youtube: SourceAdapter = {
  id: 'youtube',

  async fetchBatch(ctx: AdapterContext, cursor: unknown): Promise<FetchResult> {
    const config = readYoutubeConfig(ctx.config);
    const key = apiKey();
    const state: YoutubeCursor = {
      pages: { ...((cursor as YoutubeCursor | null)?.pages ?? {}) },
    };
    const warnings: string[] = [];
    let channels = config.channels;
    if (config.channelListUrl) {
      channels = [...channels, ...parseChannelList(await ctx.http.getText(config.channelListUrl))];
    }
    const picked = shuffle(channels, ctx.random).slice(0, config.channelsPerRun);
    const wanted: { id: string; channel: YoutubeChannel }[] = [];
    for (const channel of picked) {
      try {
        const cursorKey = channel.playlistId ?? channel.id;
        const pageToken = state.pages[cursorKey];
        const body = await apiGet<{
          items?: { contentDetails?: { videoId?: string } }[];
          nextPageToken?: string;
        }>(ctx.http, key, 'playlistItems', {
          part: 'contentDetails',
          playlistId: channel.playlistId ?? uploadsPlaylist(channel.id),
          maxResults: '50',
          ...(pageToken ? { pageToken } : {}),
        });
        // Walk back through the catalogue; after the oldest page, start again from the newest.
        if (body.nextPageToken) state.pages[cursorKey] = body.nextPageToken;
        else delete state.pages[cursorKey];
        const ids = (body.items ?? [])
          .map((i) => i.contentDetails?.videoId)
          .filter((id): id is string => Boolean(id));
        const known = ctx.knownExternalIds(ids);
        const fresh = shuffle(
          ids.filter((id) => !known.has(id)),
          ctx.random,
        ).slice(0, config.videosPerChannel);
        ctx.log('youtube_request', {
          channel: channel.name ?? channel.id,
          page: ids.length,
          sampled: fresh.length,
        });
        for (const id of fresh) wanted.push({ id, channel });
      } catch (err) {
        warnings.push(`${channel.name ?? channel.id}: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (picked.length > 0 && warnings.length === picked.length)
      throw new Error(warnings.join('; '));
    const byId = new Map(wanted.map((w) => [w.id, w.channel]));
    const videos = await fetchVideos(
      ctx.http,
      key,
      wanted.slice(0, ctx.maxCandidates).map((w) => w.id),
    );
    const raw: YoutubeRaw[] = videos.map((video) => ({
      video,
      channel: byId.get((video as { id: string }).id) ?? { id: '' },
    }));
    return { raw, cursor: state, warnings };
  },

  normalise(record: unknown, ctx): NormaliseResult {
    const config = readYoutubeConfig(ctx.config);
    const { video, channel } = (record ?? {}) as Partial<YoutubeRaw>;
    const parsed = VideoSchema.safeParse(video);
    if (!parsed.success) {
      return {
        rejected: true,
        reasonCode: 'invalid_payload',
        detail: parsed.error.issues
          .slice(0, 3)
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; '),
        externalId: (video as { id?: string } | undefined)?.id ?? null,
      };
    }
    const v = parsed.data;
    const url = `https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}`;
    const base = { externalId: v.id, url, title: v.snippet.title };
    const status = v.status ?? {};
    if (status.privacyStatus && status.privacyStatus !== 'public')
      return { rejected: true, reasonCode: 'not_public', detail: status.privacyStatus, ...base };
    if (status.embeddable === false)
      return { rejected: true, reasonCode: 'not_embeddable', ...base };
    if (status.madeForKids) return { rejected: true, reasonCode: 'made_for_kids', ...base };
    if (v.snippet.liveBroadcastContent && v.snippet.liveBroadcastContent !== 'none')
      return { rejected: true, reasonCode: 'live_broadcast', ...base };
    if (
      config.blockedChannelPattern &&
      new RegExp(config.blockedChannelPattern, 'i').test(v.snippet.channelTitle ?? '')
    )
      return {
        rejected: true,
        reasonCode: 'off_topic_channel',
        detail: v.snippet.channelTitle,
        ...base,
      };
    const durationS = parseIsoDuration(v.contentDetails?.duration);
    if (durationS !== null && durationS < config.minDurationS)
      return { rejected: true, reasonCode: 'short_video', detail: `${durationS}s`, ...base };

    const title = cleanVideoTitle(v.snippet.title, v.snippet.channelTitle) || v.snippet.title;
    const excerpt = cleanDescription(v.snippet.description);
    const thumbs = v.snippet.thumbnails ?? {};
    const thumb = thumbs.high ?? thumbs.medium ?? thumbs.default ?? null;
    const detected = detectRegion({ title, excerpt });
    const cc = status.license === 'creativeCommon';
    return {
      externalId: v.id,
      url,
      format: 'video',
      title,
      excerpt,
      creator: v.snippet.channelTitle ?? channel?.name ?? null,
      dateText: config.archive
        ? (titleYear(v.snippet.title) ?? broadcastYear(v.snippet.description))
        : v.snippet.publishedAt,
      publishedOnlineAt: v.snippet.publishedAt,
      region: detected !== 'unknown' ? detected : (channel?.region ?? null),
      language: v.snippet.defaultAudioLanguage ?? v.snippet.defaultLanguage ?? null,
      thumbUrl: thumb?.url ?? null,
      thumbW: thumb?.width ?? null,
      thumbH: thumb?.height ?? null,
      durationS,
      licenseCode: cc ? 'CC BY 3.0' : null,
      licenseUrl: cc ? 'https://creativecommons.org/licenses/by/3.0/' : null,
      rightsNote: cc ? null : 'Standard YouTube Licence',
      signals: {},
    };
  },
};
