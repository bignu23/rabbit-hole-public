import type { HttpClient } from '../http/client.ts';
import type { RobotsCache } from '../http/robots.ts';

export const FORMATS = [
  'image',
  'article',
  'document',
  'video',
  'audio',
  'discussion',
  'website',
] as const;
export type Format = (typeof FORMATS)[number];

/** What an adapter produces from one raw record, before pipeline checks. */
export interface ItemDraft {
  externalId: string;
  url: string;
  format: Format;
  title: string;
  excerpt?: string | null;
  creator?: string | null;
  /** Free-text original date from the source; parsed by the pipeline. */
  dateText?: string | null;
  /** Overrides the parsed date's display label (e.g. an era inferred from the medium). */
  dateDisplay?: string | null;
  publishedOnlineAt?: string | null;
  region?: string | null;
  country?: string | null;
  language?: string | null;
  subjects?: string[];
  thumbUrl?: string | null;
  thumbW?: number | null;
  thumbH?: number | null;
  embedUrl?: string | null;
  mediaUrl?: string | null;
  durationS?: number | null;
  licenseCode?: string | null;
  licenseUrl?: string | null;
  rightsNote?: string | null;
  /** For community sources: where the discussion is and how big it is (shown as context). */
  communityContext?: Record<string, unknown> | null;
  /** Source-specific facts that quality/safety rules may use (e.g. { curated: true }). */
  signals?: Record<string, unknown>;
}

/** A candidate the adapter could not turn into an item. */
export interface AdapterRejection {
  rejected: true;
  reasonCode: string;
  detail?: string;
  externalId?: string | null;
  url?: string | null;
  title?: string | null;
}

export type NormaliseResult = ItemDraft | AdapterRejection;

export function isRejection(r: NormaliseResult): r is AdapterRejection {
  return (r as AdapterRejection).rejected === true;
}

export interface SourceRecord {
  id: string;
  name: string;
  homepage_url: string;
  adapter: string;
  kind: string;
  enabled: number;
  weight: number;
  trust_tier: number;
  default_region: string | null;
  default_language: string | null;
  config: string;
  cursor: string | null;
  consecutive_failures: number;
  disabled_reason: string | null;
}

export interface AdapterContext {
  http: HttpClient;
  /** robots.txt checks for any non-API page fetch (sitemaps, article pages). */
  robots: RobotsCache;
  /** Which of these external ids this source already stored or rejected (to skip refetching). */
  knownExternalIds: (ids: string[]) => Set<string>;
  source: SourceRecord;
  /** Parsed `sources.config` JSON. */
  config: Record<string, unknown>;
  /** Max candidates the adapter should return this run. */
  maxCandidates: number;
  /** Whether the User-Agent carries operator contact details (affects some sources' limits). */
  contactConfigured: boolean;
  /** Random number source (injectable for deterministic tests). */
  random: () => number;
  log: (event: string, data?: Record<string, unknown>) => void;
}

export interface FetchResult {
  raw: unknown[];
  /** Adapter-owned state persisted to `sources.cursor` for the next run. */
  cursor: unknown;
  /** Non-fatal problems (e.g. sitemap unavailable but feed fine): the run is marked 'partial'. */
  warnings?: string[];
}

export interface SourceAdapter {
  id: string;
  fetchBatch(ctx: AdapterContext, cursor: unknown): Promise<FetchResult>;
  /** Pure: raw record → draft or rejection. Must never throw for bad data. */
  normalise(raw: unknown, ctx: Pick<AdapterContext, 'config' | 'source'>): NormaliseResult;
}
