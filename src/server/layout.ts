import { html, raw } from 'hono/html';
import type { HtmlEscapedString } from 'hono/utils/html';

export type Html = HtmlEscapedString | Promise<HtmlEscapedString>;

export const STYLE = `
:root { --bg:#faf9f6; --fg:#1d1b18; --muted:#6b665e; --line:#e4e0d8; --ok:#1f7a44; --warn:#a86500; --bad:#b3261e; --chip:#efece5; --link:#2a5db0; }
@media (prefers-color-scheme: dark) { :root { --bg:#151412; --fg:#ece8e1; --muted:#9a948a; --line:#2e2b27; --ok:#5cc28a; --warn:#e0a24a; --bad:#ef7d74; --chip:#24221f; --link:#8ab4f8; } }
* { box-sizing: border-box; }
body { margin:0; font:14px/1.45 system-ui, -apple-system, Segoe UI, sans-serif; background:var(--bg); color:var(--fg); }
header { display:flex; gap:20px; align-items:baseline; padding:14px 20px; border-bottom:1px solid var(--line); flex-wrap:wrap; }
header strong { font-size:16px; }
header a { color:var(--muted); text-decoration:none; } header a.on, header a:hover { color:var(--fg); }
main { padding:20px; max-width:1200px; }
h1 { font-size:20px; margin:0 0 4px; } p.sub { color:var(--muted); margin:0 0 18px; }
a { color:var(--link); }
.table-wrap { overflow-x:auto; }
table { border-collapse:collapse; width:100%; }
th, td { text-align:left; padding:7px 10px; border-bottom:1px solid var(--line); vertical-align:top; }
th { font-weight:600; color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.03em; }
td.num, th.num { text-align:right; font-variant-numeric:tabular-nums; }
.status { font-weight:600; } .status.success, .status.healthy { color:var(--ok); } .status.failed, .status.paused { color:var(--bad); } .status.running, .status.degraded, .status.never, .status.partial { color:var(--warn); }
.chip { display:inline-block; background:var(--chip); border-radius:999px; padding:1px 8px; font-size:12px; margin:0 4px 4px 0; }
.muted { color:var(--muted); } .err { color:var(--bad); }
.grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(240px, 1fr)); gap:16px; }
.card { border:1px solid var(--line); border-radius:10px; overflow:hidden; background:color-mix(in srgb, var(--bg) 92%, var(--fg)); }
.card img { width:100%; aspect-ratio:4/3; object-fit:cover; display:block; background:var(--chip); }
.card .body { padding:10px 12px; } .card h3 { font-size:14px; margin:0 0 4px; }
.card p { margin:4px 0; font-size:13px; }
pre { white-space:pre-wrap; background:var(--chip); padding:10px; border-radius:6px; font-size:12px; }
form.filters { display:flex; gap:8px; margin-bottom:14px; flex-wrap:wrap; }
`;

export function layout(title: string, active: string, body: Html) {
  const nav = [
    ['/admin', 'Sources'],
    ['/admin/runs', 'Runs'],
    ['/admin/rejections', 'Rejections'],
    ['/admin/items', 'Items'],
    ['/admin/stats', 'Stats'],
    ['/admin/duplicates', 'Duplicates'],
    ['/admin/feed-preview', 'Feed preview'],
    ['/admin/review', 'Review'],
  ];
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${title} · Rabbit Hole admin</title>
        <style>
          ${raw(STYLE)}
        </style>
      </head>
      <body>
        <header>
          <strong>Rabbit Hole admin</strong>
          ${nav.map(([href, label]) => html`<a href="${href}" class="${active === href ? 'on' : ''}">${label}</a>`)}
        </header>
        <main>${body}</main>
      </body>
    </html>`;
}
