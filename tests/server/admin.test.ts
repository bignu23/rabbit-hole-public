import { describe, expect, it } from 'vitest';
import { runIngestion } from '../../src/ingest/pipeline.ts';
import { createApp } from '../../src/server/app.ts';
import { fakeHttp, json, loadCommonsFixture, memoryDb, seededRandom } from '../helpers.ts';

async function seeded() {
  const db = memoryDb();
  const fx = loadCommonsFixture('featured-random');
  const ok = await runIngestion(db, 'wikimedia-commons', {
    http: fakeHttp(() => json(fx.body)).http,
    random: seededRandom(),
    maxCandidates: 20,
  });
  const bad = await runIngestion(db, 'wikimedia-commons', {
    http: fakeHttp(() => new Response('', { status: 403 })).http,
  });
  return { db, ok, bad };
}

describe('admin pages', () => {
  it('sources page shows counts that match the database', async () => {
    const { db, ok } = await seeded();
    const app = createApp(db, { adminPassword: undefined, isProduction: false });
    const res = await app.request('/admin');
    expect(res.status).toBe(200);
    const page = await res.text();
    const items = db.prepare("SELECT COUNT(*) FROM items WHERE status='active'").pluck().get();
    expect(items).toBe(ok.accepted);
    expect(page).toMatch(new RegExp(`data-col="items">${items}<`));
    expect(page).toContain('Wikimedia Commons');
    expect(page).toContain('degraded'); // last run failed once
    expect(page).toContain('HTTP 403');
  });

  it('runs, run detail, rejections and items pages render', async () => {
    const { db, ok, bad } = await seeded();
    const app = createApp(db, { adminPassword: undefined, isProduction: false });
    expect(await (await app.request('/admin/runs')).text()).toContain(`#${bad.runId}`);
    const detail = await (await app.request(`/admin/runs/${ok.runId}`)).text();
    expect(detail).toContain(`${ok.accepted} accepted`);
    expect((await app.request('/admin/runs/99999')).status).toBe(404);
    expect((await app.request('/admin/rejections')).status).toBe(200);
    const items = await (await app.request(`/admin/items?run=${ok.runId}`)).text();
    expect(items).toContain('quality');
  });

  it('escapes item content', async () => {
    const db = memoryDb();
    const run = Number(
      db.prepare("INSERT INTO ingestion_runs (source_id) VALUES ('wikimedia-commons')").run()
        .lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO items (source_id, external_id, url, canonical_url, url_hash, title_key, format, title, run_id)
       VALUES ('wikimedia-commons', '1', 'https://x', 'https://x', 'h', 'k', 'image', '<script>alert(1)</script>', ?)`,
    ).run(run);
    const app = createApp(db, { adminPassword: undefined, isProduction: false });
    const page = await (await app.request('/admin/items')).text();
    expect(page).not.toContain('<script>alert(1)</script>');
    expect(page).toContain('&lt;script&gt;');
  });

  it('requires the password when configured, and refuses in production without one', async () => {
    const db = memoryDb();
    const locked = createApp(db, { adminPassword: 'secret', isProduction: false });
    expect((await locked.request('/admin')).status).toBe(401);
    const auth = 'Basic ' + Buffer.from('admin:secret').toString('base64');
    expect((await locked.request('/admin', { headers: { authorization: auth } })).status).toBe(200);
    expect((await locked.request('/admin/runs', { headers: { authorization: auth } })).status).toBe(
      200,
    );
    const prod = createApp(db, { adminPassword: undefined, isProduction: true });
    expect((await prod.request('/admin')).status).toBe(503);
    expect((await prod.request('/admin/items')).status).toBe(503);
  });

  it('health endpoint reports item count', async () => {
    const db = memoryDb();
    const app = createApp(db, { adminPassword: undefined, isProduction: false });
    expect(await (await app.request('/health')).json()).toEqual({ ok: true, activeItems: 0 });
  });
});

describe('stats and duplicates pages', () => {
  it('stats page reports pool composition against M2 targets', async () => {
    const { db } = await seeded();
    const { poolStats } = await import('../../src/server/stats.ts');
    const s = poolStats(db);
    expect(s.active).toBe(
      db.prepare("SELECT COUNT(*) FROM items WHERE status='active'").pluck().get(),
    );
    expect(s.byFormat).toEqual([{ key: 'image', n: s.active }]);
    expect(s.byEra.reduce((a, b) => a + b.n, 0)).toBe(s.active);
    const app = createApp(db, { adminPassword: undefined, isProduction: false });
    const page = await (await app.request('/admin/stats')).text();
    expect(page).toContain('Pool composition');
    expect(page).toContain('dated before 1990');
    expect(page).toContain('outside North America');
  });

  it('duplicates page lists matches with the existing item, including cross-source ones', async () => {
    const { db } = await seeded();
    const existing = db.prepare('SELECT id, url FROM items LIMIT 1').get() as {
      id: number;
      url: string;
    };
    const source = db.prepare("SELECT * FROM sources WHERE id = 'wellcome'").get() as any;
    const runId = Number(
      db.prepare("INSERT INTO ingestion_runs (source_id) VALUES ('wellcome')").run()
        .lastInsertRowid,
    );
    const { processDraft } = await import('../../src/ingest/pipeline.ts');
    processDraft(db, source, runId, {
      externalId: 'w1',
      url: existing.url,
      format: 'image',
      title: 'Same file elsewhere',
    });
    const app = createApp(db, { adminPassword: undefined, isProduction: false });
    const page = await (await app.request('/admin/duplicates?cross=1')).text();
    expect(page).toContain('same url: 1 (1 cross-source)');
    expect(page).toContain(`href="/admin/items?id=${existing.id}"`);
  });
});

it('searches titles literally or by id and exposes dead link health', async () => {
  const { db } = await seeded();
  const id = db.prepare('SELECT id FROM items LIMIT 1').pluck().get() as number;
  db.prepare(
    "UPDATE items SET title = '100% Rare_Map', status = 'dead', link_status = 410, link_error = 'HTTP 410', last_checked_at = '2026-11-11T00:00:00Z' WHERE id = ?",
  ).run(id);
  const app = createApp(db, { adminPassword: undefined, isProduction: false });
  db.prepare('UPDATE items SET title = ? WHERE id != ?').run('Title containing ' + id, id);
  for (const q of ['rare_map', '100%', String(id)]) {
    const text = await (await app.request('/admin/items?q=' + encodeURIComponent(q))).text();
    expect(text).toContain('100% Rare_Map');
    expect(text).toContain('HTTP 410');
    expect(text).toContain('2026-11-11T00:00:00Z');
    expect(text).toContain('quality');
  }
  const absent = await (await app.request('/admin/items?q=Rare_Map&status=active')).text();
  expect(absent).toContain('No matching items');
  const injection = await (
    await app.request('/admin/items?q=' + encodeURIComponent("' OR 1=1 --"))
  ).text();
  expect(injection).toContain('No matching items');
  expect((await app.request('/admin/items?id=oops')).status).toBe(400);
  expect((await app.request('/admin/items?status=oops')).status).toBe(400);
});
