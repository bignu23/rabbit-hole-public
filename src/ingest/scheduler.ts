import type { DB } from '../db/index.ts';
import type { HttpClient } from '../http/client.ts';
import { runIngestion, type RunSummary } from './pipeline.ts';
import type { SourceRecord } from './types.ts';

/**
 * In-process ingestion scheduler: no queue, no Redis. Every tick it runs whichever enabled
 * sources are due, one at a time. Failing sources back off exponentially (and are auto-paused
 * by the pipeline after repeated failures).
 */

export const DEFAULT_INTERVAL_HOURS = 12;

export interface DueSource {
  source: SourceRecord;
  lastStartedAt: string | null;
  dueAt: Date;
}

function intervalMs(source: SourceRecord): number {
  let hours = DEFAULT_INTERVAL_HOURS;
  try {
    const cfg = JSON.parse(source.config) as { intervalHours?: number };
    if (typeof cfg.intervalHours === 'number' && cfg.intervalHours > 0) hours = cfg.intervalHours;
  } catch {
    /* default */
  }
  const backoff = 2 ** Math.min(source.consecutive_failures, 3);
  return hours * backoff * 3600_000;
}

/** When each enabled source is next due (never-run sources are due immediately). */
export function sourceSchedule(db: DB): DueSource[] {
  const rows = db
    .prepare(
      `SELECT s.*, (SELECT MAX(started_at) FROM ingestion_runs r WHERE r.source_id = s.id) AS last_started
       FROM sources s WHERE s.enabled = 1 ORDER BY s.id`,
    )
    .all() as (SourceRecord & { last_started: string | null })[];
  return rows.map(({ last_started, ...source }) => ({
    source,
    lastStartedAt: last_started,
    dueAt: last_started ? new Date(Date.parse(last_started) + intervalMs(source)) : new Date(0),
  }));
}

export function dueSources(db: DB, now: Date = new Date()): SourceRecord[] {
  return sourceSchedule(db)
    .filter((d) => d.dueAt.getTime() <= now.getTime())
    .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime())
    .map((d) => d.source);
}

/** Runs left in 'running' state by a crashed process are marked failed so they don't look live. */
export function recoverInterruptedRuns(db: DB): number {
  return db
    .prepare(
      `UPDATE ingestion_runs SET status = 'failed', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
         error_message = COALESCE(error_message, 'interrupted (process stopped during run)')
       WHERE status = 'running'`,
    )
    .run().changes;
}

export interface SchedulerOptions {
  http: HttpClient;
  contactConfigured: boolean;
  tickMs?: number;
  onRun?: (summary: RunSummary) => void;
  onError?: (sourceId: string, error: unknown) => void;
}

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly db: DB,
    private readonly options: SchedulerOptions,
  ) {}

  start(): void {
    if (this.timer) return;
    recoverInterruptedRuns(this.db);
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.options.tickMs ?? 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Run every due source once, sequentially. Overlapping ticks are skipped. */
  async tick(now: Date = new Date()): Promise<RunSummary[]> {
    if (this.running) return [];
    this.running = true;
    const results: RunSummary[] = [];
    try {
      for (const source of dueSources(this.db, now)) {
        try {
          const summary = await runIngestion(this.db, source.id, {
            http: this.options.http,
            contactConfigured: this.options.contactConfigured,
          });
          results.push(summary);
          this.options.onRun?.(summary);
        } catch (err) {
          this.options.onError?.(source.id, err);
        }
      }
    } finally {
      this.running = false;
    }
    return results;
  }
}
