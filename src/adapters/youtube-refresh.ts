import type { DB } from '../db/index.ts';
import type { HttpClient } from '../http/client.ts';
import { screenSafety } from '../ingest/stages/safety.ts';
import { stripCallToAction, truncateExcerpt } from '../ingest/stages/text.ts';
import { isRejection, type ItemDraft, type SourceRecord } from '../ingest/types.ts';
import { fetchVideos, youtube } from './youtube.ts';

/**
 * YouTube API data may be stored for at most 30 days unless refreshed (D11, SOURCES.md §7).
 *
 * - Items older than 25 days are re-fetched in batches of 50 (1 quota unit each). Changed
 *   titles, descriptions and thumbnails are updated.
 * - Videos that are gone, private, no longer embeddable or now fail our rules are removed.
 * - Anything still unrefreshed after 30 days (no key, API down, server stopped) is removed
 *   regardless, so a failure can only ever delete data, never keep it too long.
 *
 * "Removed" means the row is kept (saves, history and evaluations reference it) but every
 * field that came from the API is erased and the item is withdrawn. Only the video id remains.
 */

const DAY = 86_400_000;
export const REFRESH_AFTER_MS = 25 * DAY;
export const MAX_AGE_MS = 30 * DAY;
export const REMOVED_TITLE = 'YouTube video (details removed)';

export interface RefreshSummary {
  refreshed: number;
  removed: number;
  expired: number;
  errors: string[];
}

interface Row {
  id: number;
  external_id: string;
  source_id: string;
}

const AGE = 'COALESCE(i.source_refreshed_at, i.created_at)';
const YOUTUBE_ITEMS = `FROM items i JOIN sources s ON s.id = i.source_id
  WHERE s.adapter = 'youtube' AND i.title <> '${REMOVED_TITLE}'`;

export function removeYoutubeData(db: DB, itemId: number): void {
  db.transaction(() => {
    db.prepare(
      `UPDATE items SET status = 'withdrawn', title = ?, title_key = '', excerpt = NULL, creator = NULL,
         date_start = NULL, date_end = NULL, date_precision = 'unknown', date_display = NULL,
         published_online_at = NULL, era_bucket = 'unknown', region = 'unknown', country = NULL,
         language = NULL, subjects = '[]', subject_bucket = 'unknown', thumb_url = NULL, thumb_w = NULL,
         thumb_h = NULL, embed_url = NULL, media_url = NULL, duration_s = NULL, rights_note = NULL,
         community_context = NULL, source_refreshed_at = NULL
       WHERE id = ?`,
    ).run(REMOVED_TITLE, itemId);
    // Evaluation snapshots keep their ratings and derived buckets (era, region) so past metrics
    // stay stable, but lose the text and images copied from the API.
    db.prepare(
      `UPDATE review_items SET snapshot = json_set(snapshot, '$.title', ?, '$.excerpt', NULL,
         '$.thumbnail', NULL, '$.dateDisplay', NULL) WHERE item_id = ?`,
    ).run(REMOVED_TITLE, itemId);
  })();
}

export async function refreshYoutube(
  db: DB,
  http: HttpClient,
  opts: { key?: string; now?: number; limit?: number } = {},
): Promise<RefreshSummary> {
  const now = opts.now ?? Date.now();
  const summary: RefreshSummary = { refreshed: 0, removed: 0, expired: 0, errors: [] };

  if (opts.key) {
    const due = db
      .prepare(
        `SELECT i.id, i.external_id, i.source_id ${YOUTUBE_ITEMS} AND ${AGE} <= ?
         ORDER BY ${AGE} LIMIT ?`,
      )
      .all(new Date(now - REFRESH_AFTER_MS).toISOString(), opts.limit ?? 500) as Row[];
    const sources = new Map(
      (db.prepare(`SELECT * FROM sources WHERE adapter = 'youtube'`).all() as SourceRecord[]).map(
        (s) => [s.id, s],
      ),
    );
    for (let i = 0; i < due.length; i += 50) {
      const batch = due.slice(i, i + 50);
      let videos: unknown[];
      try {
        videos = await fetchVideos(
          http,
          opts.key,
          batch.map((r) => r.external_id),
        );
      } catch (err) {
        // Leave them; the 30-day expiry below is the backstop.
        summary.errors.push(err instanceof Error ? err.message : String(err));
        continue;
      }
      const byId = new Map(videos.map((v) => [(v as { id: string }).id, v]));
      for (const row of batch) {
        const source = sources.get(row.source_id)!;
        const video = byId.get(row.external_id);
        const draft = video
          ? youtube.normalise(
              { video, channel: { id: '' } },
              { config: JSON.parse(source.config), source },
            )
          : null;
        if (!draft || isRejection(draft) || !passesSafety(draft, source)) {
          removeYoutubeData(db, row.id);
          summary.removed++;
          continue;
        }
        const excerpt = draft.excerpt ? truncateExcerpt(stripCallToAction(draft.excerpt)) : null;
        db.prepare(
          `UPDATE items SET title = ?, excerpt = ?, creator = ?, thumb_url = ?, thumb_w = ?, thumb_h = ?,
             duration_s = ?, source_refreshed_at = ? WHERE id = ?`,
        ).run(
          draft.title,
          excerpt,
          draft.creator ?? null,
          draft.thumbUrl ?? null,
          draft.thumbW ?? null,
          draft.thumbH ?? null,
          draft.durationS ?? null,
          new Date(now).toISOString(),
          row.id,
        );
        summary.refreshed++;
      }
    }
  }

  const expired = db
    .prepare(`SELECT i.id ${YOUTUBE_ITEMS} AND ${AGE} <= ?`)
    .all(new Date(now - MAX_AGE_MS).toISOString()) as { id: number }[];
  for (const { id } of expired) removeYoutubeData(db, id);
  summary.expired = expired.length;
  return summary;
}

function passesSafety(draft: ItemDraft, source: SourceRecord): boolean {
  const config = JSON.parse(source.config) as { extraSafetyTerms?: string[] };
  return screenSafety({
    title: draft.title,
    excerpt: draft.excerpt,
    extraTerms: config.extraSafetyTerms,
  }).ok;
}

/** Run the refresh now and then hourly, for as long as the process lives. */
export function startYoutubeRefresh(
  db: DB,
  http: HttpClient,
  key: string | undefined,
  log: (line: string) => void = console.log,
): () => void {
  const run = () => {
    refreshYoutube(db, http, { key })
      .then((s) => {
        if (s.refreshed || s.removed || s.expired || s.errors.length)
          log(
            `[youtube] refreshed ${s.refreshed}, removed ${s.removed}, expired ${s.expired}${s.errors.length ? `; errors: ${s.errors.join('; ')}` : ''}`,
          );
      })
      .catch((err) => log(`[youtube] refresh failed: ${err instanceof Error ? err.message : err}`));
  };
  run();
  const timer = setInterval(run, 60 * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
