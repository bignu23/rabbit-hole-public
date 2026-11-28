import { randomBytes } from 'node:crypto';
import type { DB } from '../db/index.ts';

/**
 * Anonymous visitor state (docs/PRODUCT.md F8–F11).
 *
 * A visitor is a random token in a first-party cookie: no account, no IP address, no user
 * agent, no fingerprint. We store only which items that token has seen, dismissed or saved,
 * and the day it was last active (for expiring abandoned data). Clearing history or deleting
 * everything is one request away.
 */

export const VISITOR_COOKIE = 'rh_v';
export const VISITOR_TOKEN = /^[A-Za-z0-9_-]{22,64}$/;
/** Visitors inactive this long are deleted with all their data. */
export const VISITOR_RETENTION_DAYS = 400;
export const MAX_BATCH = 200;

export function newVisitorToken(): string {
  return randomBytes(18).toString('base64url'); // 24 chars, 144 bits
}

/** Create the visitor row if missing; record activity at day precision only. */
export function touchVisitor(db: DB, id: string): void {
  db.prepare(
    `INSERT INTO visitors (id, last_seen_at) VALUES (?, date('now'))
     ON CONFLICT (id) DO UPDATE SET last_seen_at = date('now') WHERE last_seen_at IS NOT date('now')`,
  ).run(id);
}

/** Keep only ids that are real, active items. */
function existingIds(db: DB, ids: number[]): number[] {
  const clean = [...new Set(ids.filter((n) => Number.isSafeInteger(n) && n > 0))].slice(
    0,
    MAX_BATCH,
  );
  if (clean.length === 0) return [];
  return db
    .prepare(
      `SELECT id FROM items WHERE id IN (SELECT value FROM json_each(?)) AND status = 'active'`,
    )
    .pluck()
    .all(JSON.stringify(clean)) as number[];
}

export function recordSeen(db: DB, visitor: string, ids: number[]): number {
  const valid = existingIds(db, ids);
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO interactions (visitor_id, item_id, kind) VALUES (?, ?, 'seen')`,
  );
  let added = 0;
  db.transaction(() => {
    for (const id of valid) added += stmt.run(visitor, id).changes;
  })();
  return added;
}

export function dismiss(db: DB, visitor: string, id: number): boolean {
  const [valid] = existingIds(db, [id]);
  if (valid === undefined) return false;
  db.prepare(
    `INSERT OR IGNORE INTO interactions (visitor_id, item_id, kind) VALUES (?, ?, 'dismissed')`,
  ).run(visitor, valid);
  return true;
}

export function undismiss(db: DB, visitor: string, id: number): void {
  db.prepare(
    `DELETE FROM interactions WHERE visitor_id = ? AND item_id = ? AND kind = 'dismissed'`,
  ).run(visitor, id);
}

export function save(db: DB, visitor: string, id: number): boolean {
  const [valid] = existingIds(db, [id]);
  if (valid === undefined) return false;
  db.prepare(`INSERT OR IGNORE INTO saves (visitor_id, item_id) VALUES (?, ?)`).run(visitor, valid);
  return true;
}

export function unsave(db: DB, visitor: string, id: number): void {
  db.prepare(`DELETE FROM saves WHERE visitor_id = ? AND item_id = ?`).run(visitor, id);
}

/** Saved item ids, newest first. Items that were later withdrawn (dead links) are left out. */
export function savedIds(db: DB, visitor: string): number[] {
  return db
    .prepare(
      `SELECT s.item_id FROM saves s JOIN items i ON i.id = s.item_id
       WHERE s.visitor_id = ? AND i.status = 'active' ORDER BY s.created_at DESC, s.rowid DESC`,
    )
    .pluck()
    .all(visitor) as number[];
}

export interface VisitorCounts {
  seen: number;
  dismissed: number;
  saved: number;
}

export function counts(db: DB, visitor: string): VisitorCounts {
  const row = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM interactions WHERE visitor_id = @v AND kind = 'seen') AS seen,
         (SELECT COUNT(*) FROM interactions WHERE visitor_id = @v AND kind = 'dismissed') AS dismissed,
         (SELECT COUNT(*) FROM saves WHERE visitor_id = @v) AS saved`,
    )
    .get({ v: visitor }) as VisitorCounts;
  return row;
}

/** Forget what this visitor has seen and dismissed (saved items are kept). */
export function clearHistory(db: DB, visitor: string): void {
  db.transaction(() => {
    db.prepare(`DELETE FROM interactions WHERE visitor_id = ?`).run(visitor);
    db.prepare(`DELETE FROM feed_sessions WHERE visitor_id = ?`).run(visitor);
  })();
}

/** Delete everything stored for this visitor, including saved items and the visitor itself. */
export function deleteVisitor(db: DB, visitor: string): void {
  db.transaction(() => {
    db.prepare(`DELETE FROM interactions WHERE visitor_id = ?`).run(visitor);
    db.prepare(`DELETE FROM saves WHERE visitor_id = ?`).run(visitor);
    db.prepare(`DELETE FROM feed_sessions WHERE visitor_id = ?`).run(visitor);
    db.prepare(`DELETE FROM visitors WHERE id = ?`).run(visitor);
  })();
}

/** Remove visitors (and their data) inactive for longer than the retention period. */
export function expireVisitors(db: DB, days = VISITOR_RETENTION_DAYS): number {
  const stale = db
    .prepare(`SELECT id FROM visitors WHERE COALESCE(last_seen_at, created_at) < date('now', ?)`)
    .pluck()
    .all(`-${days} days`) as string[];
  for (const id of stale) deleteVisitor(db, id);
  return stale.length;
}
