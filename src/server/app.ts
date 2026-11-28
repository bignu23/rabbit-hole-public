import type { LinkChecker } from '../links/checker.ts';
import { serveStatic } from '@hono/node-server/serve-static';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { basicAuth } from 'hono/basic-auth';
import { compress } from 'hono/compress';
import { getCookie, setCookie } from 'hono/cookie';
import { html, raw } from 'hono/html';
import type { AppConfig } from '../config.ts';
import type { DB } from '../db/index.ts';
import { sourceSchedule } from '../ingest/scheduler.ts';
import { checkPage, DEFAULT_RULES } from '../feed/select.ts';
import { buildCheckedFeedPage, buildFeedPage, cardsByIds } from '../feed/service.ts';
import * as visitors from '../visitors/store.ts';
import { layout, STYLE } from './layout.ts';
import { registerReviewRoutes } from './review.ts';
import { pct, poolStats } from './stats.ts';

interface SourceRow {
  id: string;
  name: string;
  homepage_url: string;
  kind: string;
  enabled: number;
  weight: number;
  consecutive_failures: number;
  disabled_reason: string | null;
  active_items: number;
  last_run_id: number | null;
  last_status: string | null;
  last_started: string | null;
  last_finished: string | null;
  last_fetched: number | null;
  last_accepted: number | null;
  last_rejected: number | null;
  last_duplicates: number | null;
  last_error: string | null;
}

interface RunRow {
  id: number;
  source_id: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  requests: number;
  fetched: number;
  accepted: number;
  rejected: number;
  duplicates: number;
  error_message: string | null;
  log: string;
}

function sourceHealth(s: SourceRow): string {
  if (!s.enabled) return 'paused';
  if (!s.last_status) return 'never';
  if (s.last_status === 'running') return 'running';
  if (s.consecutive_failures > 0) return s.consecutive_failures >= 3 ? 'failed' : 'degraded';
  return 'healthy';
}

function when(ts: string | null): string {
  if (!ts) return '—';
  return ts.replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}

export interface AppOptions {
  linkChecker?: LinkChecker;
  /** Directory of the built web UI (dist/web). */
  webRoot?: string;
}

export function createApp(
  db: DB,
  config: Pick<AppConfig, 'adminPassword' | 'isProduction'>,
  options: AppOptions = {},
) {
  const app = new Hono<{ Variables: { visitor: string } }>();
  app.use('*', compress());

  app.get('/health', (c) => {
    const items = db.prepare("SELECT COUNT(*) FROM items WHERE status = 'active'").pluck().get();
    return c.json({ ok: true, activeItems: items });
  });

  // ── Web UI ──
  // Production: serve the built Preact app (npm run build → dist/web). Development: Vite serves it
  // on :5173 and proxies /api here, so this route only explains how to get the UI.
  const indexPath = options.webRoot ? join(options.webRoot, 'index.html') : null;
  if (indexPath && existsSync(indexPath)) {
    const indexHtml = readFileSync(indexPath, 'utf8');
    app.use(
      '/assets/*',
      serveStatic({
        root: options.webRoot!,
        onFound: (_p, c) => c.header('cache-control', 'public, max-age=31536000, immutable'),
      }),
    );
    app.get('/favicon.svg', serveStatic({ root: options.webRoot!, path: 'favicon.svg' }));
    app.get('/saved', (c) => c.redirect('/#saved'));
    app.get('/', (c) => {
      // Images and audio are hotlinked from the sources themselves; everything else is same-origin.
      c.header(
        'content-security-policy',
        "default-src 'self'; img-src 'self' https: data:; media-src 'self' https: http:; connect-src 'self'; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
      );
      c.header('referrer-policy', 'strict-origin-when-cross-origin');
      c.header('x-content-type-options', 'nosniff');
      return c.html(indexHtml);
    });
  } else {
    app.get('/', (c) =>
      c.html(
        html`<!doctype html>
          <html lang="en">
            <head>
              <meta charset="utf-8" />
              <meta name="viewport" content="width=device-width, initial-scale=1" />
              <title>Rabbit Hole</title>
              <style>
                ${raw(STYLE)}
              </style>
            </head>
            <body>
              <main>
                <h1>Rabbit Hole</h1>
                <p class="sub">
                  The web UI isn’t built. Run <code>npm run dev</code> and open
                  <a href="http://localhost:5173">localhost:5173</a>, or
                  <code>npm run build</code> and restart. Admin: <a href="/admin">/admin</a>.
                </p>
              </main>
            </body>
          </html>`,
      ),
    );
  }

  // ── Public API ──
  // Anonymous visitor: a random token in a first-party, HttpOnly cookie (no account, no IP, no UA).
  app.use('/api/*', async (c, next) => {
    let id = getCookie(c, visitors.VISITOR_COOKIE);
    if (!id || !visitors.VISITOR_TOKEN.test(id)) {
      id = visitors.newVisitorToken();
      setCookie(c, visitors.VISITOR_COOKIE, id, {
        httpOnly: true,
        sameSite: 'Lax',
        secure: config.isProduction,
        path: '/',
        maxAge: visitors.VISITOR_RETENTION_DAYS * 86400,
      });
    }
    // The database row is created lazily, on the first write (seen/save/hide): a crawler that
    // only loads the feed leaves nothing stored.
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') visitors.touchVisitor(db, id);
    c.set('visitor', id);
    c.header('cache-control', 'no-store');
    // State-changing requests must be JSON: browsers can't send that cross-site without a CORS
    // preflight we never grant, which (with SameSite=Lax) blocks cross-site request forgery.
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      if (
        c.req.method !== 'DELETE' &&
        !c.req.header('content-type')?.startsWith('application/json')
      ) {
        return c.json({ error: 'expected application/json' }, 415);
      }
      // Same-site check. Behind a reverse proxy (or Vite's dev proxy) the Host header is the
      // upstream's, so X-Forwarded-Host counts too; a cross-site page can't set that header
      // without a CORS preflight, which we never grant.
      const origin = c.req.header('origin');
      if (origin) {
        const allowed = [c.req.header('x-forwarded-host'), c.req.header('host')].filter(Boolean);
        let originHost = '';
        try {
          originHost = new URL(origin).host;
        } catch {
          /* malformed → rejected below */
        }
        if (!allowed.includes(originHost)) return c.json({ error: 'cross-site request' }, 403);
      }
    }
    await next();
  });

  const readJson = async (c: {
    req: { json: () => Promise<unknown> };
  }): Promise<Record<string, unknown> | null> => {
    try {
      const body = await c.req.json();
      return body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };
  const itemId = (v: unknown): number | null =>
    Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : null;

  app.get('/api/feed', async (c) => {
    const session = c.req.query('session');
    if (session && !/^[A-Za-z0-9_-]{8,64}$/.test(session))
      return c.json({ error: 'invalid session' }, 400);
    const feedOptions = {
      session,
      shuffle: c.req.query('shuffle') === '1',
      visitorId: c.get('visitor'),
    };
    const page = options.linkChecker
      ? await buildCheckedFeedPage(db, options.linkChecker, feedOptions)
      : buildFeedPage(db, feedOptions);
    return c.json(page);
  });

  /** Cards this visitor has had on screen (≥ 50% visible for ≥ 1 s), sent in batches. */
  app.post('/api/seen', async (c) => {
    const body = await readJson(c);
    const ids = Array.isArray(body?.ids) ? body.ids : null;
    if (!ids || ids.length > visitors.MAX_BATCH)
      return c.json({ error: `ids: array of up to ${visitors.MAX_BATCH} item ids` }, 400);
    return c.json({ recorded: visitors.recordSeen(db, c.get('visitor'), ids as number[]) });
  });

  app.post('/api/dismissed', async (c) => {
    const id = itemId((await readJson(c))?.id);
    if (!id) return c.json({ error: 'id: item id' }, 400);
    if (!visitors.dismiss(db, c.get('visitor'), id)) return c.json({ error: 'unknown item' }, 404);
    return c.json({ ok: true });
  });

  app.delete('/api/dismissed/:id', (c) => {
    const id = itemId(Number(c.req.param('id')));
    if (!id) return c.json({ error: 'id: item id' }, 400);
    visitors.undismiss(db, c.get('visitor'), id);
    return c.json({ ok: true });
  });

  app.get('/api/saves', (c) => {
    const ids = visitors.savedIds(db, c.get('visitor'));
    return c.json({ items: cardsByIds(db, ids) });
  });

  app.post('/api/saves', async (c) => {
    const id = itemId((await readJson(c))?.id);
    if (!id) return c.json({ error: 'id: item id' }, 400);
    if (!visitors.save(db, c.get('visitor'), id)) return c.json({ error: 'unknown item' }, 404);
    return c.json({ ok: true });
  });

  app.delete('/api/saves/:id', (c) => {
    const id = itemId(Number(c.req.param('id')));
    if (!id) return c.json({ error: 'id: item id' }, 400);
    visitors.unsave(db, c.get('visitor'), id);
    return c.json({ ok: true });
  });

  /** What we hold about this visitor: counts only. */
  app.get('/api/me', (c) => c.json(visitors.counts(db, c.get('visitor'))));

  /** Forget seen and dismissed items (saved items stay). */
  app.delete('/api/history', (c) => {
    visitors.clearHistory(db, c.get('visitor'));
    return c.json({ ok: true });
  });

  /** Delete everything for this visitor and drop the cookie. */
  app.delete('/api/me', (c) => {
    visitors.deleteVisitor(db, c.get('visitor'));
    setCookie(c, visitors.VISITOR_COOKIE, '', { path: '/', maxAge: 0 });
    return c.json({ ok: true });
  });

  // Admin: password-protected when ADMIN_PASSWORD is set; refused in production without one.
  app.use('/admin/*', async (c, next) => {
    if (!config.adminPassword) {
      if (config.isProduction) return c.text('Admin disabled: set ADMIN_PASSWORD', 503);
      return next();
    }
    return basicAuth({ username: 'admin', password: config.adminPassword })(c, next);
  });
  // Admin forms (review ratings) change state: refuse cross-site posts. Browsers always send Origin on
  // cross-site POSTs; behind a proxy the browser-visible host is in X-Forwarded-Host.
  app.on('POST', ['/admin', '/admin/*'], async (c, next) => {
    const origin = c.req.header('origin');
    if (origin) {
      let host = '';
      try {
        host = new URL(origin).host;
      } catch {
        /* malformed → refused */
      }
      const allowed = [c.req.header('x-forwarded-host'), c.req.header('host')].filter(Boolean);
      if (!allowed.includes(host)) return c.text('Cross-site request refused', 403);
    }
    await next();
  });

  app.use('/admin', async (c, next) => {
    if (!config.adminPassword) {
      if (config.isProduction) return c.text('Admin disabled: set ADMIN_PASSWORD', 503);
      return next();
    }
    return basicAuth({ username: 'admin', password: config.adminPassword })(c, next);
  });

  app.get('/admin', (c) => {
    const sources = db
      .prepare(
        `SELECT s.*,
           (SELECT COUNT(*) FROM items i WHERE i.source_id = s.id AND i.status = 'active') AS active_items,
           r.id AS last_run_id, r.status AS last_status, r.started_at AS last_started, r.finished_at AS last_finished,
           r.fetched AS last_fetched, r.accepted AS last_accepted, r.rejected AS last_rejected,
           r.duplicates AS last_duplicates, r.error_message AS last_error
         FROM sources s
         LEFT JOIN ingestion_runs r ON r.id = (SELECT MAX(id) FROM ingestion_runs WHERE source_id = s.id)
         ORDER BY s.id`,
      )
      .all() as SourceRow[];
    const schedule = new Map(sourceSchedule(db).map((d) => [d.source.id, d.dueAt]));
    const totals = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM items WHERE status = 'active') AS active,
           (SELECT COUNT(*) FROM rejections WHERE reason_code != 'duplicate') AS rejected,
           (SELECT COUNT(*) FROM rejections WHERE reason_code = 'duplicate') AS duplicates,
           (SELECT COUNT(*) FROM ingestion_runs) AS runs`,
      )
      .get() as { active: number; rejected: number; duplicates: number; runs: number };

    return c.html(
      layout(
        'Sources',
        '/admin',
        html`<h1>Sources</h1>
          <p class="sub">
            ${totals.active} active items · ${totals.rejected} rejected · ${totals.duplicates}
            duplicates · ${totals.runs} runs
          </p>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Source</th>
                  <th>Health</th>
                  <th class="num">Items</th>
                  <th>Last run</th>
                  <th class="num">Fetched</th>
                  <th class="num">Accepted</th>
                  <th class="num">Rejected</th>
                  <th class="num">Dupes</th>
                  <th class="num">Failures</th>
                  <th class="num">Weight</th>
                  <th>Next due</th>
                </tr>
              </thead>
              <tbody>
                ${sources.map((s) => {
                  const health = sourceHealth(s);
                  return html`<tr data-source="${s.id}">
                    <td>
                      <a href="${s.homepage_url}" rel="noopener">${s.name}</a><br /><span
                        class="muted"
                        >${s.id} · ${s.kind}</span
                      >
                    </td>
                    <td>
                      <span class="status ${health}">${health}</span>
                      ${s.disabled_reason ? html`<br /><span class="err">${s.disabled_reason}</span>` : ''}
                      ${s.last_error ? html`<br /><span class="err">${s.last_error}</span>` : ''}
                    </td>
                    <td class="num" data-col="items">${s.active_items}</td>
                    <td>
                      ${
                        s.last_run_id
                          ? html`<a href="/admin/runs/${s.last_run_id}">#${s.last_run_id}</a>
                              <span class="status ${s.last_status ?? ''}">${s.last_status}</span
                              ><br /><span class="muted"
                                >${when(s.last_finished ?? s.last_started)}</span
                              >`
                          : html`<span class="muted">never</span>`
                      }
                    </td>
                    <td class="num">${s.last_fetched ?? '—'}</td>
                    <td class="num">${s.last_accepted ?? '—'}</td>
                    <td class="num">${s.last_rejected ?? '—'}</td>
                    <td class="num">${s.last_duplicates ?? '—'}</td>
                    <td class="num">${s.consecutive_failures}</td>
                    <td class="num">${s.weight}</td>
                    <td class="muted">
                      ${
                        s.enabled
                          ? (() => {
                              const due = schedule.get(s.id);
                              return !due || due.getTime() <= Date.now()
                                ? 'now'
                                : when(due.toISOString());
                            })()
                          : '—'
                      }
                    </td>
                  </tr>`;
                })}
              </tbody>
            </table>
          </div>
          <p class="muted">
            Run ingestion with <code>npm run ingest -- &lt;source-id&gt;</code>.
          </p>`,
      ),
    );
  });

  app.get('/admin/runs', (c) => {
    const source = c.req.query('source');
    const runs = db
      .prepare(
        `SELECT * FROM ingestion_runs ${source ? 'WHERE source_id = ?' : ''} ORDER BY id DESC LIMIT 200`,
      )
      .all(...(source ? [source] : [])) as RunRow[];
    return c.html(
      layout(
        'Runs',
        '/admin/runs',
        html`<h1>Ingestion runs</h1>
          <p class="sub">Most recent 200${source ? html` for <b>${source}</b>` : ''}.</p>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Source</th>
                  <th>Status</th>
                  <th>Started</th>
                  <th class="num">Requests</th>
                  <th class="num">Fetched</th>
                  <th class="num">Accepted</th>
                  <th class="num">Rejected</th>
                  <th class="num">Dupes</th>
                  <th>Error</th>
                </tr>
              </thead>
              <tbody>
                ${runs.map(
                  (r) =>
                    html`<tr>
                      <td><a href="/admin/runs/${r.id}">#${r.id}</a></td>
                      <td><a href="/admin/runs?source=${r.source_id}">${r.source_id}</a></td>
                      <td><span class="status ${r.status}">${r.status}</span></td>
                      <td>${when(r.started_at)}</td>
                      <td class="num">${r.requests}</td>
                      <td class="num">${r.fetched}</td>
                      <td class="num">${r.accepted}</td>
                      <td class="num">${r.rejected}</td>
                      <td class="num">${r.duplicates}</td>
                      <td class="err">${r.error_message ?? ''}</td>
                    </tr>`,
                )}
              </tbody>
            </table>
          </div>`,
      ),
    );
  });

  app.get('/admin/runs/:id', (c) => {
    const run = db
      .prepare('SELECT * FROM ingestion_runs WHERE id = ?')
      .get(Number(c.req.param('id'))) as RunRow | undefined;
    if (!run) return c.notFound();
    const reasons = db
      .prepare(
        'SELECT reason_code, COUNT(*) AS n FROM rejections WHERE run_id = ? GROUP BY reason_code ORDER BY n DESC',
      )
      .all(run.id) as { reason_code: string; n: number }[];
    let log: unknown[] = [];
    try {
      log = JSON.parse(run.log);
    } catch {
      /* keep empty */
    }
    return c.html(
      layout(
        `Run #${run.id}`,
        '/admin/runs',
        html`<h1>Run #${run.id} · ${run.source_id}</h1>
          <p class="sub">
            <span class="status ${run.status}">${run.status}</span> · started
            ${when(run.started_at)} · finished ${when(run.finished_at)}
          </p>
          <p>
            ${run.requests} requests · ${run.fetched} fetched · ${run.accepted} accepted ·
            ${run.rejected} rejected · ${run.duplicates} duplicates
          </p>
          ${run.error_message ? html`<p class="err">Error: ${run.error_message}</p>` : ''}
          <h2>Rejections by reason</h2>
          <p>
            ${
              reasons.length
                ? reasons.map(
                    (r) =>
                      html`<a
                        class="chip"
                        href="/admin/rejections?run=${run.id}&reason=${r.reason_code}"
                        >${r.reason_code}: ${r.n}</a
                      >`,
                  )
                : html`<span class="muted">none</span>`
            }
          </p>
          <p><a href="/admin/items?run=${run.id}">Items accepted in this run →</a></p>
          <h2>Event log</h2>
          <pre>${log.map((e) => JSON.stringify(e)).join('\n') || 'empty'}</pre>`,
      ),
    );
  });

  app.get('/admin/rejections', (c) => {
    const run = c.req.query('run');
    const reason = c.req.query('reason');
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (run) {
      where.push('run_id = ?');
      args.push(Number(run));
    }
    if (reason) {
      where.push('reason_code = ?');
      args.push(reason);
    }
    const rows = db
      .prepare(
        `SELECT * FROM rejections ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT 300`,
      )
      .all(...args) as {
      id: number;
      run_id: number;
      source_id: string;
      external_id: string | null;
      url: string | null;
      title: string | null;
      reason_code: string;
      detail: string | null;
      duplicate_of_item_id: number | null;
    }[];
    const reasons = db
      .prepare(
        'SELECT reason_code, COUNT(*) AS n FROM rejections GROUP BY reason_code ORDER BY n DESC',
      )
      .all() as { reason_code: string; n: number }[];
    return c.html(
      layout(
        'Rejections',
        '/admin/rejections',
        html`<h1>Rejected candidates</h1>
          <p class="sub">
            Every candidate that did not become an item, with the reason. Latest 300.
          </p>
          <p>
            <a class="chip" href="/admin/rejections">all</a>
            ${reasons.map(
              (r) =>
                html`<a class="chip" href="/admin/rejections?reason=${r.reason_code}"
                  >${r.reason_code}: ${r.n}</a
                >`,
            )}
          </p>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Source</th>
                  <th>Title</th>
                  <th>Reason</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                ${rows.map(
                  (r) =>
                    html`<tr>
                      <td><a href="/admin/runs/${r.run_id}">#${r.run_id}</a></td>
                      <td>${r.source_id}</td>
                      <td>
                        ${r.url ? html`<a href="${r.url}" rel="noopener">${r.title ?? r.url}</a>` : (r.title ?? '—')}
                      </td>
                      <td><span class="chip">${r.reason_code}</span></td>
                      <td>
                        ${r.detail ?? ''}
                        ${
                          r.duplicate_of_item_id
                            ? html` →
                                <a href="/admin/items?id=${r.duplicate_of_item_id}"
                                  >item ${r.duplicate_of_item_id}</a
                                >`
                            : ''
                        }
                      </td>
                    </tr>`,
                )}
              </tbody>
            </table>
          </div>`,
      ),
    );
  });

  app.get('/admin/items', (c) => {
    const id = c.req.query('id');
    const run = c.req.query('run');
    const query = (c.req.query('q') ?? '').trim().slice(0, 200);
    const status = c.req.query('status') ?? 'all';
    if (!['all', 'active', 'dead', 'withdrawn'].includes(status))
      return c.text('Invalid status', 400);
    if (
      [id, run].some(
        (v) =>
          v !== undefined &&
          (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v)) || Number(v) < 1),
      )
    )
      return c.text('Invalid item or run ID', 400);
    const where: string[] = [];
    const args: (number | string)[] = [];
    if (status !== 'all') {
      where.push('status = ?');
      args.push(status);
    }
    if (query) {
      if (/^\d+$/.test(query) && Number.isSafeInteger(Number(query))) {
        where.push('id = ?');
        args.push(Number(query));
      } else {
        where.push('instr(lower(title), lower(?)) > 0');
        args.push(query);
      }
    }
    if (id) {
      where.push('id = ?');
      args.push(Number(id));
    }
    if (run) {
      where.push('run_id = ?');
      args.push(Number(run));
    }
    const items = db
      .prepare(
        `SELECT * FROM items ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${
          id || run || query || status !== 'all' ? 'id DESC' : 'RANDOM()'
        } LIMIT 60`,
      )
      .all(...args) as {
      id: number;
      source_id: string;
      url: string;
      title: string;
      excerpt: string | null;
      creator: string | null;
      date_display: string | null;
      era_bucket: string;
      region: string;
      subject_bucket: string;
      thumb_url: string | null;
      license_code: string | null;
      quality_score: number;
      quality_reasons: string;
      status: string;
      last_checked_at: string | null;
      next_link_check_at: string | null;
      link_status: number | null;
      link_error: string | null;
    }[];
    return c.html(
      layout(
        'Items',
        '/admin/items',
        html`<h1>Items</h1>
          <form method="get" action="/admin/items">
            <label>Item ID or title <input name="q" value="${query}" maxlength="200" /></label>
            <label for="item-status">Status</label>
            <select name="status" id="item-status">
              ${['all', 'active', 'dead', 'withdrawn'].map((value) => html`<option value="${value}" ${status === value ? html`selected` : ''}>${value}</option>`)}
            </select>
            ${run ? html`<input type="hidden" name="run" value="${run}" />` : ''}
            <button type="submit">Search</button> <a href="/admin/items">Reset</a>
          </form>
          <p class="sub">
            ${items.length} results (up to 60), including the selected statuses. Quality reasons and
            link health are shown below.
          </p>
          ${items.length === 0 ? html`<p>No matching items.</p>` : ''}
          <div class="grid">
            ${items.map((i) => {
              const reasons = (JSON.parse(i.quality_reasons) as [string, number][])
                .map(([r, p]) => `${r} ${p > 0 ? '+' : ''}${p}`)
                .join(', ');
              return html`<article class="card">
                ${i.thumb_url ? html`<img src="${i.thumb_url}" alt="${i.title}" loading="lazy" />` : ''}
                <div class="body">
                  <h3><a href="${i.url}" rel="noopener" target="_blank">${i.title}</a></h3>
                  <p class="muted">
                    ${i.date_display ?? 'date unknown'}${i.creator ? html` · ${i.creator}` : ''}
                  </p>
                  ${i.excerpt ? html`<p>${i.excerpt}</p>` : ''}
                  <p>
                    <span class="chip">${i.source_id}</span><span class="chip">${i.era_bucket}</span
                    ><span class="chip">${i.region}</span
                    ><span class="chip">${i.subject_bucket}</span
                    ><span class="chip">${i.license_code ?? 'rights unknown'}</span>
                  </p>
                  <p class="muted">#${i.id} · quality ${i.quality_score}: ${reasons}</p>
                  <p>
                    Item status: <strong>${i.status}</strong> · Link:
                    ${i.link_status ?? 'not confirmed'}
                  </p>
                  <p class="muted">
                    Last checked: ${i.last_checked_at ?? 'never'} · Next check:
                    ${i.status === 'active' ? (i.next_link_check_at ?? 'due') : 'not scheduled'}
                  </p>
                  ${i.link_error ? html`<p class="muted">${i.link_error}</p>` : ''}
                </div>
              </article>`;
            })}
          </div>`,
      ),
    );
  });

  app.get('/admin/stats', (c) => {
    const s = poolStats(db);
    const totalWeight = s.bySource.reduce((a, b) => a + b.weight, 0) || 1;
    const bar = (n: number, max: number) =>
      html`<span
        class="bar"
        style="width:${Math.max(2, Math.round((n / Math.max(1, max)) * 220))}px"
      ></span>`;
    const table = (title: string, rows: { key: string; n: number }[]) => {
      const max = Math.max(...rows.map((r) => r.n), 1);
      return html`<section>
        <h2>${title}</h2>
        <table>
          <tbody>
            ${rows.map(
              (r) =>
                html`<tr>
                  <td>${r.key}</td>
                  <td class="num">${r.n}</td>
                  <td class="num muted">${pct(r.n, s.active)}</td>
                  <td>${bar(r.n, max)}</td>
                </tr>`,
            )}
          </tbody>
        </table>
      </section>`;
    };
    const metric = (label: string, value: string, target: string, ok: boolean) =>
      html`<div class="metric ${ok ? 'ok' : 'miss'}">
        <div class="v">${value}</div>
        <div>${label}</div>
        <div class="muted">target ${target}</div>
      </div>`;
    const nonNA = s.knownRegion - s.northAmerica;
    return c.html(
      layout(
        'Stats',
        '/admin/stats',
        html`<style>
            .metrics {
              display: flex;
              gap: 12px;
              flex-wrap: wrap;
              margin-bottom: 22px;
            }
            .metric {
              border: 1px solid var(--line);
              border-radius: 10px;
              padding: 10px 14px;
              min-width: 150px;
            }
            .metric .v {
              font-size: 22px;
              font-weight: 650;
              font-variant-numeric: tabular-nums;
            }
            .metric.ok .v {
              color: var(--ok);
            }
            .metric.miss .v {
              color: var(--warn);
            }
            .bar {
              display: inline-block;
              height: 9px;
              border-radius: 5px;
              background: var(--link);
              opacity: 0.7;
            }
            .cols {
              display: grid;
              grid-template-columns: repeat(auto-fit, minmax(330px, 1fr));
              gap: 10px 28px;
            }
            h2 {
              font-size: 15px;
              margin: 18px 0 6px;
            }
          </style>
          <h1>Pool composition</h1>
          <p class="sub">Active items only. Targets from docs/PLAN.md (M2 acceptance).</p>
          <div class="metrics">
            ${metric('active items', String(s.active), '≥ 3,000', s.active >= 3000)}
            ${metric('sources with items', String(s.sourcesWithItems), '≥ 5', s.sourcesWithItems >= 5)}
            ${metric('kinds of source', String(s.kinds), '≥ 3', s.kinds >= 3)}
            ${metric('formats', String(s.byFormat.length), '≥ 4', s.byFormat.length >= 4)}
            ${metric('dated before 1990', pct(s.pre1990, s.active), '≥ 30% of pool', s.pre1990 / Math.max(1, s.active) >= 0.3)}
            ${metric(
              'outside North America',
              pct(nonNA, s.knownRegion),
              '≥ 40% of known-region items',
              nonNA / Math.max(1, s.knownRegion) >= 0.4,
            )}
          </div>
          <p class="muted">
            ${s.datedCount} items have a known date; ${s.knownRegion} have a detected region
            (${pct(s.knownRegion, s.active)}). Region is a coarse, rule-based guess.
          </p>
          <section>
            <h2>Sources: share of pool vs. configured feed weight</h2>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Source</th>
                    <th class="num">Items</th>
                    <th class="num">Pool share</th>
                    <th class="num">Feed weight</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  ${s.bySource.map(
                    (r) =>
                      html`<tr>
                        <td>${r.key}</td>
                        <td class="num">${r.n}</td>
                        <td class="num">${pct(r.n, s.active)}</td>
                        <td class="num">${pct(r.weight, totalWeight)}</td>
                        <td>${bar(r.n, Math.max(...s.bySource.map((x) => x.n), 1))}</td>
                      </tr>`,
                  )}
                </tbody>
              </table>
            </div>
          </section>
          <div class="cols">
            ${table('Format', s.byFormat)} ${table('Era (original date)', s.byEra)}
            ${table('Region', s.byRegion)} ${table('Subject', s.bySubject)}
            ${table('Language (top 12)', s.byLanguage)}
          </div>`,
      ),
    );
  });

  app.get('/admin/duplicates', (c) => {
    const crossOnly = c.req.query('cross') === '1';
    const rows = db
      .prepare(
        `SELECT r.id, r.run_id, r.source_id, r.title, r.url, r.detail, i.id AS item_id, i.source_id AS item_source,
                i.title AS item_title, i.url AS item_url
         FROM rejections r JOIN items i ON i.id = r.duplicate_of_item_id
         WHERE r.reason_code = 'duplicate' ${crossOnly ? 'AND r.source_id != i.source_id' : ''}
         ORDER BY r.id DESC LIMIT 300`,
      )
      .all() as {
      id: number;
      run_id: number;
      source_id: string;
      title: string | null;
      url: string | null;
      detail: string | null;
      item_id: number;
      item_source: string;
      item_title: string;
      item_url: string;
    }[];
    const counts = db
      .prepare(
        `SELECT r.detail AS how, SUM(r.source_id != i.source_id) AS cross_source, COUNT(*) AS n
         FROM rejections r JOIN items i ON i.id = r.duplicate_of_item_id
         WHERE r.reason_code = 'duplicate' GROUP BY r.detail ORDER BY n DESC`,
      )
      .all() as { how: string; cross_source: number; n: number }[];
    return c.html(
      layout(
        'Duplicates',
        '/admin/duplicates',
        html`<h1>Duplicates</h1>
          <p class="sub">
            Candidates matched to an existing item by source id, canonical URL or normalised title.
            Latest 300.
          </p>
          <p>
            ${counts.map((x) => html`<span class="chip">${x.how}: ${x.n} (${x.cross_source} cross-source)</span>`)}
            <a class="chip" href="/admin/duplicates${crossOnly ? '' : '?cross=1'}"
              >${crossOnly ? 'show all' : 'cross-source only'}</a
            >
          </p>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Candidate</th>
                  <th>Matched</th>
                  <th>Existing item</th>
                </tr>
              </thead>
              <tbody>
                ${rows.map(
                  (r) =>
                    html`<tr>
                      <td><a href="/admin/runs/${r.run_id}">#${r.run_id}</a></td>
                      <td>
                        <span class="chip">${r.source_id}</span><br />${
                          r.url
                            ? html`<a href="${r.url}" rel="noopener">${r.title ?? r.url}</a>`
                            : (r.title ?? '—')
                        }
                      </td>
                      <td><span class="chip">${r.detail}</span></td>
                      <td>
                        <span class="chip">${r.item_source}</span><br /><a
                          href="/admin/items?id=${r.item_id}"
                          >#${r.item_id}</a
                        >
                        ${r.item_title}
                      </td>
                    </tr>`,
                )}
              </tbody>
            </table>
          </div>`,
      ),
    );
  });

  app.get('/admin/feed-preview', (c) => {
    const pages = Math.min(10, Math.max(1, Number(c.req.query('pages') ?? 3)));
    const out: ReturnType<typeof buildFeedPage>[] = [];
    let session: string | undefined;
    for (let i = 0; i < pages; i++) {
      const p = buildFeedPage(db, { session, countExposure: false });
      session = p.session;
      out.push(p);
      if (p.exhausted) break;
    }
    const toRecent = (it: (typeof out)[number]['items'][number]) => ({
      id: it.id,
      sourceId: it.source.id,
      format: it.format,
      era: it.date.era,
      region: it.region,
      subject: it.subject,
      creator: it.creator,
    });
    return c.html(
      layout(
        'Feed preview',
        '/admin/feed-preview',
        html`<h1>Feed preview</h1>
          <p class="sub">
            A fresh session, ${out.length} page(s) of ${out[0]?.items.length ?? 0}. Not counted as
            exposure. Reload for a new seed. Hard rules: no adjacent source, ≤
            ${DEFAULT_RULES.maxPerSourcePerPage} per source per page, ≥
            ${DEFAULT_RULES.minFormatsPerPage} formats and ≥ ${DEFAULT_RULES.minErasPerPage} eras
            per page, wildcard every ${DEFAULT_RULES.wildcardEvery}th card.
          </p>
          ${out.map((p, pi) => {
            const prev = pi > 0 ? out[pi - 1]!.items.at(-1) : undefined;
            const problems = checkPage(p.items.map(toRecent), prev ? toRecent(prev) : undefined);
            return html`<h2>
                Page ${p.page + 1}
                <span class="status ${problems.length ? 'failed' : 'success'}"
                  >${problems.length ? `rule problems: ${problems.join(', ')}` : 'all hard rules hold'}</span
                >
              </h2>
              <p class="muted">
                ${new Set(p.items.map((i) => i.source.id)).size} sources ·
                ${new Set(p.items.map((i) => i.format)).size} formats ·
                ${new Set(p.items.map((i) => i.date.era).filter((e) => e !== 'unknown')).size} eras
                · ${new Set(p.items.map((i) => i.region).filter((e) => e !== 'unknown')).size}
                regions
              </p>
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Source</th>
                      <th>Format</th>
                      <th>Date</th>
                      <th>Region</th>
                      <th>Subject</th>
                      <th>Title</th>
                      <th>Pick</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${p.items.map(
                      (it, i) =>
                        html`<tr>
                          <td class="num">${p.page * 20 + i + 1}</td>
                          <td>${it.source.id}</td>
                          <td>${it.format}</td>
                          <td>${it.date.display ?? '—'}</td>
                          <td>${it.region}</td>
                          <td>${it.subject}</td>
                          <td>
                            <a href="${it.url}" rel="noopener" target="_blank">${it.title}</a>
                          </td>
                          <td class="muted">
                            ${it.pick.reason}${it.pick.relaxed.length ? ` (relaxed: ${it.pick.relaxed.join(', ')})` : ''}
                          </td>
                        </tr>`,
                    )}
                  </tbody>
                </table>
              </div>`;
          })}`,
      ),
    );
  });

  registerReviewRoutes(app, db);

  return app;
}
