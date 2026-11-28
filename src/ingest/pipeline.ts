import type { DB } from '../db/index.ts';
import { HttpClient } from '../http/client.ts';
import { RobotsCache } from '../http/robots.ts';
import { getAdapter } from './registry.ts';
import { parseDate } from './stages/dates.ts';
import { detectRegion } from './stages/geo.ts';
import { normaliseLanguage } from './stages/language.ts';
import { archivePreview, youtubeThumbnail, decideLicence } from './stages/licence.ts';
import { DEFAULT_MIN_QUALITY, scoreQuality } from './stages/quality.ts';
import { screenSafety } from './stages/safety.ts';
import { detectSubjectBucket } from './stages/subjects.ts';
import { stripCallToAction, stripHtml, truncateExcerpt } from './stages/text.ts';
import { canonicalUrl, isHttpUrl, stripTracking, titleKey, urlHash } from './stages/url.ts';
import {
  FORMATS,
  isRejection,
  type AdapterContext,
  type ItemDraft,
  type SourceAdapter,
  type SourceRecord,
} from './types.ts';

/** After this many consecutive failed runs a source is paused automatically. */
export const AUTO_PAUSE_AFTER_FAILURES = 5;
export const DEFAULT_MAX_CANDIDATES = 200;
export const DEFAULT_SERIES_LIMIT = 3;

/** First ~28 characters of the normalised title, cut at a word boundary; '' if too short to judge. */
export function seriesPrefix(titleKey: string): string {
  const title = titleKey.split('|')[0] ?? '';
  if (title.length < 20) return '';
  const cut = title.slice(0, 28);
  const lastSpace = cut.lastIndexOf(' ');
  return lastSpace > 12 ? cut.slice(0, lastSpace) : cut;
}

export type Outcome =
  | { kind: 'accepted'; itemId: number }
  | { kind: 'rejected'; reasonCode: string; detail?: string }
  | { kind: 'duplicate'; duplicateOf: number; detail: string };

export interface RunSummary {
  runId: number;
  sourceId: string;
  status: 'success' | 'partial' | 'failed';
  requests: number;
  fetched: number;
  accepted: number;
  rejected: number;
  duplicates: number;
  error?: string;
}

export interface RunOptions {
  http: HttpClient;
  maxCandidates?: number;
  random?: () => number;
  adapter?: SourceAdapter;
  contactConfigured?: boolean;
  robots?: RobotsCache;
  /** Called for progress output (CLI). */
  onLog?: (line: string) => void;
}

/** External ids this source already has as items or as recorded rejections. */
export function knownExternalIds(db: DB, sourceId: string, ids: string[]): Set<string> {
  const known = new Set<string>();
  const stmt = db.prepare(
    `SELECT external_id FROM items WHERE source_id = ? AND external_id = ?
     UNION SELECT external_id FROM rejections WHERE source_id = ? AND external_id = ? LIMIT 1`,
  );
  for (const id of ids) {
    if (stmt.get(sourceId, id, sourceId, id)) known.add(id);
  }
  return known;
}

export function getSource(db: DB, sourceId: string): SourceRecord | undefined {
  return db.prepare('SELECT * FROM sources WHERE id = ?').get(sourceId) as SourceRecord | undefined;
}

function parseJson(text: string | null, fallback: unknown): unknown {
  if (!text) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * Run the full pipeline for one candidate draft and store it, or record why not.
 * Exported for tests; `runIngestion` calls it for every fetched record.
 */
export function processDraft(
  db: DB,
  source: SourceRecord,
  runId: number,
  draft: ItemDraft,
): Outcome {
  const reject = (reasonCode: string, detail?: string, duplicateOf?: number): Outcome => {
    db.prepare(
      `INSERT INTO rejections (run_id, source_id, external_id, url, title, reason_code, detail, duplicate_of_item_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      runId,
      source.id,
      draft.externalId ?? null,
      draft.url ?? null,
      draft.title ?? null,
      reasonCode,
      detail ?? null,
      duplicateOf ?? null,
    );
    return duplicateOf !== undefined
      ? { kind: 'duplicate', duplicateOf, detail: detail ?? reasonCode }
      : { kind: 'rejected', reasonCode, detail };
  };

  // 1. Validate.
  const title = stripHtml(draft.title).slice(0, 300).trim();
  if (!draft.externalId) return reject('missing_external_id');
  if (!title) return reject('missing_title');
  if (!isHttpUrl(draft.url)) return reject('invalid_url', String(draft.url));
  if (!FORMATS.includes(draft.format)) return reject('invalid_format', String(draft.format));

  // Per-source topical filter (e.g. keep Hacker News and tech blogs from drowning the feed in tech news).
  const filterConfig = parseJson(source.config, {}) as { blockedTitlePattern?: string };
  if (filterConfig.blockedTitlePattern) {
    const m = title.match(new RegExp(filterConfig.blockedTitlePattern, 'i'));
    if (m) return reject('off_topic', `title matches "${m[0]}"`);
  }

  const url = stripTracking(draft.url);
  const canonical = canonicalUrl(url);
  const hash = urlHash(canonical);
  const excerptText = stripCallToAction(stripHtml(draft.excerpt));
  const excerpt = excerptText ? truncateExcerpt(excerptText) : null;
  const creator = stripHtml(draft.creator).slice(0, 200) || null;
  const subjects = (draft.subjects ?? []).map((s) => stripHtml(s)).filter(Boolean);
  let thumbUrl = draft.thumbUrl && isHttpUrl(draft.thumbUrl) ? stripTracking(draft.thumbUrl) : null;

  // 2. Enrich: dates, region, subject bucket.
  const parsed = parseDate(draft.dateText);
  const date =
    parsed.start && draft.dateDisplay ? { ...parsed, display: draft.dateDisplay } : parsed;
  const detected = draft.region ?? detectRegion({ title, excerpt, subjects });
  const region = detected !== 'unknown' ? detected : (source.default_region ?? 'unknown');
  const subjectBucket = detectSubjectBucket({ title, excerpt, subjects });

  // 3. Licence.
  const licence = decideLicence(draft.licenseCode, draft.licenseUrl);

  const preview = archivePreview({
    adapter: source.adapter,
    format: draft.format,
    externalId: draft.externalId,
    url,
  });
  if (preview) {
    thumbUrl = preview;
    licence.allowThumbnail = true;
  } else if (youtubeThumbnail(source.adapter, thumbUrl)) {
    licence.allowThumbnail = true;
  }

  // 4. Safety.
  const safetyConfig = parseJson(source.config, {}) as { extraSafetyTerms?: string[] };
  const safety = screenSafety({
    extraTerms: safetyConfig.extraSafetyTerms,
    title,
    excerpt,
    subjects,
    sourceFlags: Array.isArray(draft.signals?.flags) ? (draft.signals.flags as string[]) : [],
  });
  if (!safety.ok) return reject(safety.reasonCode!, safety.detail);

  // 5. Deduplicate: same source id, same URL, or same title+creator+year within the source.
  const key = titleKey(title, creator, date.start);
  const existing = db
    .prepare(
      `SELECT id, 'external_id' AS how FROM items WHERE source_id = ? AND external_id = ?
       UNION ALL SELECT id, 'url' FROM items WHERE url_hash = ?
       UNION ALL SELECT id, 'title' FROM items WHERE source_id = ? AND title_key = ?
       LIMIT 1`,
    )
    .get(source.id, draft.externalId, hash, source.id, key) as
    { id: number; how: string } | undefined;
  if (existing) return reject('duplicate', `same ${existing.how}`, existing.id);

  // 5b. Series cap: archives often hold dozens of near-identical records (one photo series,
  // volumes 1–12 of a gazetteer). Keep at most a few per title prefix per source.
  const config0 = parseJson(source.config, {}) as { seriesLimit?: number };
  const seriesLimit = config0.seriesLimit ?? DEFAULT_SERIES_LIMIT;
  const prefix = seriesPrefix(key);
  if (prefix) {
    const inSeries = db
      .prepare(
        'SELECT COUNT(*) FROM items WHERE source_id = ? AND title_key >= ? AND title_key < ?',
      )
      .pluck()
      .get(source.id, prefix, prefix + '\uffff') as number;
    if (inSeries >= seriesLimit)
      return reject('series_repetition', `${inSeries} items already start "${prefix}"`);
  }

  // 6. Quality.
  const config = parseJson(source.config, {}) as { minQuality?: number };
  const quality = scoreQuality({
    format: draft.format,
    title,
    excerpt,
    hasDate: date.precision !== 'unknown',
    licenceKnown: licence.code !== null,
    thumbUrl: licence.allowThumbnail ? thumbUrl : null,
    trustTier: source.trust_tier,
    signals: draft.signals ?? {},
  });
  const minQuality = config.minQuality ?? DEFAULT_MIN_QUALITY;
  if (quality.score < minQuality) {
    return reject(
      'low_quality',
      `score ${quality.score} < ${minQuality}: ${quality.reasons.map(([r, p]) => `${r} ${p > 0 ? '+' : ''}${p}`).join(', ')}`,
    );
  }

  // 7. Store.
  const info = db
    .prepare(
      `INSERT INTO items (
        source_id, external_id, url, canonical_url, url_hash, title_key, format, title, excerpt, creator,
        date_start, date_end, date_precision, date_display, published_online_at, era_bucket,
        region, country, language, subjects, subject_bucket,
        thumb_url, thumb_w, thumb_h, embed_url, media_url, duration_s,
        license_code, license_url, rights_note, allow_thumbnail, allow_embed,
        safety_flags, quality_score, quality_reasons, run_id, community_context
      ) VALUES (?,?,?,?,?,?,?,?,?,?, ?,?,?,?,?,?, ?,?,?,?,?, ?,?,?,?,?,?, ?,?,?,?,?, ?,?,?,?,?)`,
    )
    .run(
      source.id,
      draft.externalId,
      url,
      canonical,
      hash,
      key,
      draft.format,
      title,
      excerpt,
      creator,
      date.start,
      date.end,
      date.precision,
      date.display,
      draft.publishedOnlineAt ?? null,
      date.era,
      region,
      draft.country ?? null,
      normaliseLanguage(draft.language ?? source.default_language),
      JSON.stringify(subjects.slice(0, 30)),
      subjectBucket,
      licence.allowThumbnail ? thumbUrl : null,
      licence.allowThumbnail ? (draft.thumbW ?? null) : null,
      licence.allowThumbnail ? (draft.thumbH ?? null) : null,
      licence.allowEmbed ? (draft.embedUrl ?? null) : null,
      draft.mediaUrl ?? null,
      draft.durationS ?? null,
      licence.code,
      draft.licenseUrl ?? null,
      draft.rightsNote ?? null,
      licence.allowThumbnail ? 1 : 0,
      licence.allowEmbed ? 1 : 0,
      JSON.stringify(safety.flags),
      quality.score,
      JSON.stringify(quality.reasons),
      runId,
      draft.communityContext ? JSON.stringify(draft.communityContext) : null,
    );
  return { kind: 'accepted', itemId: Number(info.lastInsertRowid) };
}

/**
 * Fetch one batch from a source and push every record through the pipeline.
 * Never throws for source problems: failures are recorded on the run and the source.
 */
export async function runIngestion(
  db: DB,
  sourceId: string,
  options: RunOptions,
): Promise<RunSummary> {
  const source = getSource(db, sourceId);
  if (!source) throw new Error(`Unknown source "${sourceId}"`);
  if (!source.enabled)
    throw new Error(`Source "${sourceId}" is disabled (${source.disabled_reason ?? 'manually'})`);

  const adapter = options.adapter ?? getAdapter(source.adapter);
  const runId = Number(
    db.prepare('INSERT INTO ingestion_runs (source_id) VALUES (?)').run(source.id).lastInsertRowid,
  );
  const log: Record<string, unknown>[] = [];
  const emit = (event: string, data: Record<string, unknown> = {}) => {
    if (log.length < 100) log.push({ event, ...data, at: new Date().toISOString() });
    options.onLog?.(`${event} ${JSON.stringify(data)}`);
  };
  const requestsBefore = options.http.requestCount;
  const summary: RunSummary = {
    runId,
    sourceId: source.id,
    status: 'success',
    requests: 0,
    fetched: 0,
    accepted: 0,
    rejected: 0,
    duplicates: 0,
  };

  const ctx: AdapterContext = {
    http: options.http,
    robots: options.robots ?? new RobotsCache(options.http),
    knownExternalIds: (ids) => knownExternalIds(db, source.id, ids),
    source,
    config: parseJson(source.config, {}) as Record<string, unknown>,
    maxCandidates:
      options.maxCandidates ??
      Number(
        (parseJson(source.config, {}) as { maxCandidates?: number }).maxCandidates ??
          DEFAULT_MAX_CANDIDATES,
      ),
    contactConfigured: options.contactConfigured ?? false,
    random: options.random ?? Math.random,
    log: emit,
  };

  const previousListener = options.http.listener;
  options.http.listener = (event, data) => emit(event, data);
  try {
    const { raw, cursor, warnings } = await adapter.fetchBatch(ctx, parseJson(source.cursor, null));
    summary.fetched = raw.length;
    if (warnings && warnings.length > 0) {
      summary.status = 'partial';
      summary.error = warnings.join('; ');
      for (const w of warnings) emit('warning', { message: w });
    }
    db.transaction(() => {
      for (const record of raw) {
        let normalised: ReturnType<SourceAdapter['normalise']>;
        try {
          normalised = adapter.normalise(record, ctx);
        } catch (err) {
          normalised = {
            rejected: true as const,
            reasonCode: 'normalise_error',
            detail: err instanceof Error ? err.message : String(err),
          };
        }
        if (isRejection(normalised)) {
          db.prepare(
            `INSERT INTO rejections (run_id, source_id, external_id, url, title, reason_code, detail)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            runId,
            source.id,
            normalised.externalId ?? null,
            normalised.url ?? null,
            normalised.title ?? null,
            normalised.reasonCode,
            normalised.detail ?? null,
          );
          summary.rejected++;
          continue;
        }
        const outcome = processDraft(db, source, runId, normalised);
        if (outcome.kind === 'accepted') summary.accepted++;
        else if (outcome.kind === 'duplicate') summary.duplicates++;
        else summary.rejected++;
      }
      db.prepare('UPDATE sources SET cursor = ?, consecutive_failures = 0 WHERE id = ?').run(
        JSON.stringify(cursor ?? null),
        source.id,
      );
    })();
  } catch (err) {
    summary.status = 'failed';
    summary.error = err instanceof Error ? err.message : String(err);
    emit('run_failed', { error: summary.error });
    const failures = source.consecutive_failures + 1;
    const pause = failures >= AUTO_PAUSE_AFTER_FAILURES;
    db.prepare(
      'UPDATE sources SET consecutive_failures = ?, enabled = CASE WHEN ? THEN 0 ELSE enabled END, disabled_reason = CASE WHEN ? THEN ? ELSE disabled_reason END WHERE id = ?',
    ).run(
      failures,
      pause ? 1 : 0,
      pause ? 1 : 0,
      `auto-paused after ${failures} consecutive failures`,
      source.id,
    );
  } finally {
    options.http.listener = previousListener;
  }

  summary.requests = options.http.requestCount - requestsBefore;
  db.prepare(
    `UPDATE ingestion_runs SET finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), status = ?, requests = ?,
       fetched = ?, accepted = ?, rejected = ?, duplicates = ?, error_message = ?, log = ? WHERE id = ?`,
  ).run(
    summary.status,
    summary.requests,
    summary.fetched,
    summary.accepted,
    summary.rejected,
    summary.duplicates,
    summary.error ?? null,
    JSON.stringify(log),
    runId,
  );
  return summary;
}
