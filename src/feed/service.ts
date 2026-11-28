import type { LinkChecker } from '../links/checker.ts';
import { currentEventsMultiplier } from './current-events.ts';
import { randomBytes } from 'node:crypto';
import type { DB } from '../db/index.ts';
import {
  selectPage,
  type Candidate,
  type PagePick,
  type RecentCard,
  type Rules,
} from './select.ts';
import type { FeedCard, FeedPage } from './types.ts';

export type { FeedCard, FeedPage } from './types.ts';

/**
 * Feed service: loads a weighted, randomly ordered candidate pool from SQLite, runs the selector,
 * and keeps per-session state (served ids, recent cards) so pages never repeat and the diversity
 * rules hold across page boundaries.
 */

export const PAGE_SIZE = 20;
/** Candidates loaded per page, split across sources by weight (each source gets at least MIN). */
const CANDIDATE_BUDGET = 240;
const MIN_PER_SOURCE = 6;
const RECENT_KEEP = 60;
const SESSION_TTL_HOURS = 48;

interface SessionRow {
  id: string;
  seed: number;
  pages: number;
  served: string;
  recent: string;
  visitor_id: string | null;
}

export interface FeedOptions {
  session?: string | null;
  shuffle?: boolean;
  visitorId?: string | null;
  pageSize?: number;
  rules?: Partial<Rules>;
  /** Count this page toward items' global exposure (false for admin previews). Default true. */
  countExposure?: boolean;
  /** Injectable for tests. */
  newSeed?: () => number;
}

function newToken(): string {
  return randomBytes(12).toString('base64url');
}

function loadOrCreateSession(db: DB, opts: FeedOptions): SessionRow {
  if (opts.session && !opts.shuffle) {
    const row = db.prepare('SELECT * FROM feed_sessions WHERE id = ?').get(opts.session) as
      SessionRow | undefined;
    if (row) return row;
  }
  // Housekeeping: drop stale sessions whenever a new one starts.
  db.prepare(
    `DELETE FROM feed_sessions WHERE updated_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)`,
  ).run(`-${SESSION_TTL_HOURS} hours`);
  const seed = opts.newSeed ? opts.newSeed() : randomBytes(4).readUInt32BE(0);
  const row: SessionRow = {
    id: newToken(),
    seed,
    pages: 0,
    served: '[]',
    recent: '[]',
    visitor_id: opts.visitorId ?? null,
  };
  db.prepare('INSERT INTO feed_sessions (id, seed, visitor_id) VALUES (?, ?, ?)').run(
    row.id,
    row.seed,
    row.visitor_id,
  );
  return row;
}

interface CandidateRow {
  url: string;
  title: string;
  excerpt: string | null;
  date_start: string | null;
  id: number;
  source_id: string;
  format: string;
  era_bucket: string;
  region: string;
  subject_bucket: string;
  creator: string | null;
  quality_score: number;
  times_served: number;
}

/**
 * Per-source candidate sample, sized by weight (not by how many items the source has), in a
 * seeded pseudo-random order so each session sees a different slice of every collection.
 */
export function loadCandidates(
  db: DB,
  seed: number,
  page: number,
  exclude: number[],
  visitorId: string | null,
): { candidates: Candidate[]; weights: Record<string, number> } {
  const sources = db
    .prepare(
      `SELECT s.id, s.weight FROM sources s
       WHERE s.enabled = 1 AND EXISTS (SELECT 1 FROM items i WHERE i.source_id = s.id AND i.status = 'active')`,
    )
    .all() as { id: string; weight: number }[];
  const totalWeight = sources.reduce((s, x) => s + x.weight, 0) || 1;
  const weights = Object.fromEntries(sources.map((s) => [s.id, s.weight]));

  // A different shuffle per (session seed, page) — page varies so a source whose first slice
  // was all excluded still yields fresh candidates.
  const salt = (seed ^ Math.imul(page + 1, 0x27d4eb2d)) >>> 0;
  const excludeJson = JSON.stringify(exclude);
  const stmt = db.prepare(
    `SELECT id, source_id, format, era_bucket, region, subject_bucket, creator, quality_score, times_served, title, excerpt, date_start, url
     FROM items
     WHERE source_id = @source AND status = 'active'
       AND id NOT IN (SELECT value FROM json_each(@exclude))
       AND (@visitor IS NULL OR id NOT IN (
         SELECT item_id FROM interactions WHERE visitor_id = @visitor AND kind IN ('seen', 'dismissed')
         UNION SELECT item_id FROM saves WHERE visitor_id = @visitor))
     ORDER BY rank_hash(id, @salt)
     LIMIT @limit`,
  );
  const candidates: Candidate[] = [];
  for (const s of sources) {
    const limit = Math.max(MIN_PER_SOURCE, Math.ceil((CANDIDATE_BUDGET * s.weight) / totalWeight));
    const rows = stmt.all({
      source: s.id,
      exclude: excludeJson,
      visitor: visitorId,
      salt,
      limit,
    }) as CandidateRow[];
    for (const r of rows) {
      candidates.push({
        id: r.id,
        sourceId: r.source_id,
        format: r.format,
        era: r.era_bucket,
        region: r.region,
        subject: r.subject_bucket,
        creator: r.creator,
        quality: r.quality_score,
        rankingMultiplier: currentEventsMultiplier(r),
        timesServed: r.times_served,
      });
    }
  }
  return { candidates, weights };
}

/** Build API cards for item ids, preserving the given order. Unknown ids are skipped. */
export function cardsByIds(
  db: DB,
  ids: number[],
  pickFor: (id: number) => FeedCard['pick'] = () => ({ reason: 'saved', relaxed: [] }),
): FeedCard[] {
  if (ids.length === 0) return [];
  const rows = db
    .prepare(
      `SELECT i.*, s.name AS source_name, s.homepage_url AS source_homepage FROM items i
       JOIN sources s ON s.id = i.source_id
       WHERE i.id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(ids)) as Record<string, any>[];
  const byId = new Map(rows.map((r) => [r.id as number, r]));
  return ids
    .map((id) => byId.get(id))
    .filter((r): r is Record<string, any> => !!r)
    .map((r) => ({
      id: r.id,
      source: { id: r.source_id, name: r.source_name, homepage: r.source_homepage },
      url: r.url,
      format: r.format,
      title: r.title,
      excerpt: r.excerpt,
      creator: r.creator,
      date: { display: r.date_display, precision: r.date_precision, era: r.era_bucket },
      region: r.region,
      subject: r.subject_bucket,
      language: r.language,
      thumbnail:
        r.thumb_url && r.allow_thumbnail
          ? { url: r.thumb_url, width: r.thumb_w, height: r.thumb_h }
          : null,
      media: { url: r.media_url, durationSeconds: r.duration_s },
      licence: { code: r.license_code, url: r.license_url, note: r.rights_note },
      community: r.community_context ? JSON.parse(r.community_context) : null,
      pick: pickFor(r.id),
    }));
}

function toCards(db: DB, picks: PagePick[]): FeedCard[] {
  const meta = new Map(
    picks.map((p) => [p.candidate.id, { reason: p.reason, relaxed: p.relaxed }]),
  );
  return cardsByIds(
    db,
    picks.map((p) => p.candidate.id),
    (id) => meta.get(id)!,
  );
}

function prepareFeedPage(db: DB, opts: FeedOptions = {}) {
  const pageSize = opts.pageSize ?? PAGE_SIZE;
  const session = loadOrCreateSession(db, opts);
  const served = JSON.parse(session.served) as number[];
  const recent = JSON.parse(session.recent) as RecentCard[];
  const visitorId = opts.visitorId ?? session.visitor_id;

  const { candidates, weights } = loadCandidates(
    db,
    session.seed,
    session.pages,
    served,
    visitorId,
  );
  const picks = selectPage(candidates, {
    pageSize,
    seed: session.seed,
    page: session.pages,
    weights,
    recent,
    startIndex: served.length,
    rules: opts.rules,
  });

  return {
    picks,
    session: session.id,
    finish: () => {
      const pickedIds = picks.map((p) => p.candidate.id);
      const newRecent = [
        ...recent,
        ...picks.map(({ candidate: c }) => ({
          id: c.id,
          sourceId: c.sourceId,
          format: c.format,
          era: c.era,
          region: c.region,
          subject: c.subject,
          creator: c.creator,
        })),
      ].slice(-RECENT_KEEP);

      db.transaction(() => {
        db.prepare(
          `UPDATE feed_sessions SET pages = pages + 1, served = ?, recent = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
        ).run(JSON.stringify([...served, ...pickedIds]), JSON.stringify(newRecent), session.id);
        // Global exposure count: lets rarely shown items resurface ahead of frequently shown ones.
        if (opts.countExposure !== false) {
          db.prepare(
            'UPDATE items SET times_served = times_served + 1 WHERE id IN (SELECT value FROM json_each(?))',
          ).run(JSON.stringify(pickedIds));
        }
      })();

      return {
        session: session.id,
        page: session.pages,
        items: toCards(db, picks),
        exhausted: picks.length < pageSize,
      };
    },
  };
}

export function buildFeedPage(db: DB, opts: FeedOptions = {}): FeedPage {
  return prepareFeedPage(db, opts).finish();
}

/** Serialize requests for the same session while its network checks are outstanding. */
const sessionChecks = new Map<string, Promise<FeedPage>>();
export function buildCheckedFeedPage(
  db: DB,
  checker: LinkChecker,
  opts: FeedOptions = {},
): Promise<FeedPage> {
  const key = opts.shuffle ? undefined : opts.session;
  const previous = key ? sessionChecks.get(key) : undefined;
  const work = (async () => {
    if (previous) await previous.catch(() => {});
    let plan = prepareFeedPage(db, opts);
    for (;;) {
      const results = await checker.checkMany(plan.picks.map((p) => p.candidate.id));
      if (!results.some((r) => r.dead)) return plan.finish();
      plan = prepareFeedPage(db, { ...opts, session: plan.session, shuffle: false });
    }
  })();
  if (key) {
    sessionChecks.set(key, work);
    void work
      .finally(() => {
        if (sessionChecks.get(key) === work) sessionChecks.delete(key);
      })
      .catch(() => {});
  }
  return work;
}
