/**
 * Feed API types, shared by the server and the web UI (no imports, so both can use it).
 */
export interface FeedCard {
  id: number;
  source: { id: string; name: string; homepage: string };
  url: string;
  format: string;
  title: string;
  excerpt: string | null;
  creator: string | null;
  date: { display: string | null; precision: string; era: string };
  region: string;
  subject: string;
  language: string | null;
  thumbnail: { url: string; width: number | null; height: number | null } | null;
  media: { url: string | null; durationSeconds: number | null };
  licence: { code: string | null; url: string | null; note: string | null };
  community: Record<string, unknown> | null;
  /** Why this card was picked (for transparency/debugging, not personalisation). */
  pick: { reason: string; relaxed: string[] };
}

export interface FeedPage {
  session: string;
  page: number;
  items: FeedCard[];
  /** True when nothing unseen is left for this session. */
  exhausted: boolean;
}
