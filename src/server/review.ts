import type { Hono } from 'hono';
import { html } from 'hono/html';
import type { DB } from '../db/index.ts';
import {
  computeMetrics,
  createSample,
  defaultOutsideUs,
  deleteSample,
  getSample,
  listSamples,
  rateItem,
  sampleCsv,
  setSampleNote,
  type Metric,
  type ReviewItem,
} from '../review/store.ts';
import { layout } from './layout.ts';

/**
 * Admin → Review: the built-in discovery-quality evaluation (PRODUCT.md §9, F20).
 * Server-rendered forms only (no client JS): saving an item jumps to the next one.
 */

const REVIEW_STYLE = `
.metrics-table td.status { font-weight:650; }
.metrics-table .met { color:var(--ok); } .metrics-table .missed { color:var(--bad); } .metrics-table .pending { color:var(--warn); }
.review-item { display:grid; grid-template-columns:120px 1fr; gap:14px; border:1px solid var(--line); border-radius:10px; padding:12px; margin:0 0 12px; scroll-margin-top:12px; }
.review-item.rated { border-color:color-mix(in srgb, var(--ok) 45%, var(--line)); }
.review-item img { width:120px; height:90px; object-fit:cover; border-radius:6px; background:var(--chip); }
.review-item .noimg { width:120px; height:90px; border-radius:6px; background:var(--chip); display:grid; place-items:center; color:var(--muted); font-size:12px; }
.review-item h3 { font-size:15px; margin:0 0 4px; }
.review-item .excerpt { color:var(--muted); font-size:13px; margin:4px 0 8px; }
.ratings { display:flex; flex-wrap:wrap; gap:6px 14px; align-items:center; margin:6px 0; }
.ratings label { display:inline-flex; gap:5px; align-items:center; }
.ratings textarea { width:100%; min-height:34px; font:inherit; }
.badge-rated { color:var(--ok); font-weight:650; }
button, input[type=text], select, textarea { font:inherit; }
button { padding:5px 12px; border-radius:6px; border:1px solid var(--line); background:var(--chip); color:var(--fg); cursor:pointer; }
button.primary { background:var(--link); color:#fff; border-color:var(--link); }
@media (max-width: 640px) { .review-item { grid-template-columns:1fr; } .review-item img, .review-item .noimg { width:100%; height:160px; } }
`;

const statusLabel = { met: 'met', missed: 'not met', pending: 'pending' } as const;

function metricsTable(metrics: Metric[]) {
  return html`<div class="table-wrap">
    <table class="metrics-table">
      <thead>
        <tr>
          <th>Question</th>
          <th>Target</th>
          <th>Result</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        ${metrics.map(
          (m) =>
            html`<tr data-metric="${m.id}">
              <td>
                ${m.label}${m.detail ? html`<br /><span class="muted">${m.detail}</span>` : ''}
              </td>
              <td>${m.target}</td>
              <td class="num">${m.value}</td>
              <td class="status ${m.status}">${statusLabel[m.status]}</td>
            </tr>`,
        )}
      </tbody>
    </table>
  </div>`;
}

function checkbox(name: string, label: string, checked: boolean | null) {
  return html`<label
    ><input type="checkbox" name="${name}" value="1" ${checked ? 'checked' : ''} />${label}</label
  >`;
}

function itemForm(sampleId: number, item: ReviewItem) {
  const s = item.snapshot;
  const autoOutside = defaultOutsideUs(s.region);
  const autoLabel =
    autoOutside === null
      ? 'unknown region'
      : autoOutside
        ? 'yes (from region)'
        : 'no (from region)';
  const outsideValue = item.outsideUs === null ? 'auto' : item.outsideUs ? 'yes' : 'no';
  return html`<section
    class="review-item${item.ratedAt ? ' rated' : ''}"
    id="item-${item.position}"
    data-item="${item.itemId}"
  >
    ${
      s.thumbnail
        ? html`<img src="${s.thumbnail}" alt="" loading="lazy" referrerpolicy="no-referrer" />`
        : html`<div class="noimg">${s.format}</div>`
    }
    <div>
      <h3>
        ${item.position}. <a href="${s.url}" target="_blank" rel="noopener">${s.title}</a>
        ${item.ratedAt ? html`<span class="badge-rated" aria-label="rated">✓</span>` : ''}
      </h3>
      <p class="muted">
        ${s.sourceName} · ${s.kind} · ${s.format} · ${s.dateDisplay ?? 'date unknown'} · ${s.region}
      </p>
      ${s.excerpt ? html`<p class="excerpt">${s.excerpt}</p>` : ''}
      <form method="post" action="/admin/review/${sampleId}/items/${item.itemId}">
        <div class="ratings">
          ${checkbox('interesting', 'Interesting', item.interesting)}
          ${checkbox('unfamiliar', 'Unfamiliar subject', item.unfamiliar)}
          ${checkbox('low_quality', 'Low quality / spam', item.lowQuality)}
          ${checkbox('broken', 'Original didn’t open', item.broken)}
          ${checkbox('repetitive', 'Repeats another item', item.repetitive)}
          <label
            >Outside the US?
            <select name="outside_us">
              <option value="auto" ${outsideValue === 'auto' ? 'selected' : ''}>
                Auto: ${autoLabel}
              </option>
              <option value="yes" ${outsideValue === 'yes' ? 'selected' : ''}>Yes</option>
              <option value="no" ${outsideValue === 'no' ? 'selected' : ''}>No</option>
            </select>
          </label>
        </div>
        <div class="ratings">
          <textarea
            name="note"
            rows="1"
            aria-label="Note on item ${item.position}"
            placeholder="Note (optional)"
          >
${item.note ?? ''}</textarea>
        </div>
        <button type="submit" class="primary">
          ${item.ratedAt ? 'Update rating' : 'Save rating'}
        </button>
      </form>
    </div>
  </section>`;
}

export function registerReviewRoutes(app: Hono<any>, db: DB): void {
  app.get('/admin/review', (c) => {
    const samples = listSamples(db);
    const error = c.req.query('error');
    return c.html(
      layout(
        'Review',
        '/admin/review',
        html`<style>
            ${REVIEW_STYLE}
          </style>
          <h1>Discovery review</h1>
          <p class="sub">
            The evaluation from PRODUCT.md §9. Start a sample to get the first 50 cards of a fresh
            feed session — what a new visitor would see. Open each original, rate it, and the
            results are compared with the approved targets. Run it again after content changes and
            compare.
          </p>
          ${error ? html`<p class="err" role="alert">${error}</p>` : ''}
          <form method="post" action="/admin/review" class="filters">
            <label
              >Reviewer
              <input type="text" name="reviewer" required maxlength="80" autocomplete="name"
            /></label>
            <button type="submit" class="primary">Start a new 50-item sample</button>
          </form>
          <h2>Samples</h2>
          ${
            samples.length === 0
              ? html`<p class="muted">No samples yet.</p>`
              : html`<div class="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Sample</th>
                        <th>Reviewer</th>
                        <th>Started</th>
                        <th class="num">Rated</th>
                        <th class="num">Interesting</th>
                        <th class="num">Unfamiliar</th>
                        <th class="num">Low quality</th>
                        <th class="num">Repetitive</th>
                        <th>Targets</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${samples.map((s) => {
                        const byId = Object.fromEntries(s.metrics.metrics.map((m) => [m.id, m]));
                        const met = s.metrics.metrics.filter((m) => m.status === 'met').length;
                        return html`<tr>
                          <td><a href="/admin/review/${s.id}">#${s.id}</a></td>
                          <td>${s.reviewer}</td>
                          <td>${s.createdAt.replace('T', ' ').slice(0, 16)} UTC</td>
                          <td class="num">${s.rated}/${s.size}</td>
                          <td class="num">${byId.interesting?.value}</td>
                          <td class="num">${byId.unfamiliar?.value}</td>
                          <td class="num">${byId['low-quality']?.value}</td>
                          <td class="num">${byId.repetitive?.value}</td>
                          <td>
                            ${s.metrics.complete ? `${met} of ${s.metrics.metrics.length} met` : 'in progress'}
                          </td>
                        </tr>`;
                      })}
                    </tbody>
                  </table>
                </div>`
          }`,
      ),
    );
  });

  app.post('/admin/review', async (c) => {
    const body = await c.req.parseBody();
    const reviewer = typeof body.reviewer === 'string' ? body.reviewer : '';
    try {
      const id = createSample(db, reviewer);
      return c.redirect(`/admin/review/${id}`, 303);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'could not start a sample';
      return c.redirect(`/admin/review?error=${encodeURIComponent(message)}`, 303);
    }
  });

  app.get('/admin/review/:id{[0-9]+}', (c) => {
    const sample = getSample(db, Number(c.req.param('id')));
    if (!sample) return c.notFound();
    const m = computeMetrics(sample);
    const nextUnrated = sample.items.find((i) => !i.ratedAt);
    return c.html(
      layout(
        `Review #${sample.id}`,
        '/admin/review',
        html`<style>
            ${REVIEW_STYLE}
          </style>
          <h1>Review sample #${sample.id}</h1>
          <p class="sub">
            ${sample.reviewer} · started ${sample.createdAt.replace('T', ' ').slice(0, 16)} UTC ·
            pool of ${sample.poolSize} items ·
            <strong data-testid="rated-count">${m.rated} of ${m.size} rated</strong>
            ${nextUnrated ? html` · <a href="#item-${nextUnrated.position}">next unrated →</a>` : ' · complete'}
            ·
            <a href="/admin/review/${sample.id}.csv">download CSV</a>
          </p>
          ${metricsTable(m.metrics)}
          <h2>Does the feed encourage curiosity?</h2>
          <form method="post" action="/admin/review/${sample.id}/note">
            <textarea name="note" rows="3" style="width:100%" aria-label="Overall note">
${sample.note ?? ''}</textarea>
            <p><button type="submit">Save note</button></p>
          </form>
          <h2>Items</h2>
          <p class="muted">
            Open each original (title link), then tick what applies. An item with nothing ticked
            counts as rated “not interesting, familiar, fine”. “Original didn’t open” counts as
            broken.
          </p>
          ${sample.items.map((item) => itemForm(sample.id, item))}
          <form
            method="post"
            action="/admin/review/${sample.id}/delete"
            onsubmit="return confirm('Delete this sample and its ratings?')"
          >
            <button type="submit">Delete this sample</button>
          </form>`,
      ),
    );
  });

  app.post('/admin/review/:id{[0-9]+}/items/:itemId{[0-9]+}', async (c) => {
    const sampleId = Number(c.req.param('id'));
    const itemId = Number(c.req.param('itemId'));
    const body = await c.req.parseBody();
    const on = (k: string) => body[k] === '1' || body[k] === 'on';
    const outside = body.outside_us === 'yes' ? true : body.outside_us === 'no' ? false : null;
    const ok = rateItem(db, sampleId, itemId, {
      interesting: on('interesting'),
      unfamiliar: on('unfamiliar'),
      lowQuality: on('low_quality'),
      broken: on('broken'),
      repetitive: on('repetitive'),
      outsideUs: outside,
      note: typeof body.note === 'string' ? body.note : null,
    });
    if (!ok) return c.notFound();
    // Continue at the next unrated item (or stay at this one).
    const sample = getSample(db, sampleId)!;
    const current = sample.items.find((i) => i.itemId === itemId)!;
    const next =
      sample.items.find((i) => !i.ratedAt && i.position > current.position) ??
      sample.items.find((i) => !i.ratedAt);
    return c.redirect(`/admin/review/${sampleId}#item-${(next ?? current).position}`, 303);
  });

  app.post('/admin/review/:id{[0-9]+}/note', async (c) => {
    const sampleId = Number(c.req.param('id'));
    const body = await c.req.parseBody();
    if (!setSampleNote(db, sampleId, typeof body.note === 'string' ? body.note : ''))
      return c.notFound();
    return c.redirect(`/admin/review/${sampleId}`, 303);
  });

  app.post('/admin/review/:id{[0-9]+}/delete', (c) => {
    deleteSample(db, Number(c.req.param('id')));
    return c.redirect('/admin/review', 303);
  });

  app.get('/admin/review/:file{[0-9]+\\.csv}', (c) => {
    const sample = getSample(db, Number(c.req.param('file').replace('.csv', '')));
    if (!sample) return c.notFound();
    c.header('content-type', 'text/csv; charset=utf-8');
    c.header('content-disposition', `attachment; filename="rabbit-hole-review-${sample.id}.csv"`);
    return c.body(sampleCsv(sample));
  });
}
