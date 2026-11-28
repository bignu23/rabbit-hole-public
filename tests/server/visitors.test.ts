import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/server/app.ts';
import { expireVisitors, touchVisitor } from '../../src/visitors/store.ts';
import { memoryDb } from '../helpers.ts';
import { insertSyntheticItems, REALISTIC } from '../feed/synthetic.ts';

function setup(production = false) {
  const db = memoryDb();
  insertSyntheticItems(db, REALISTIC);
  const app = createApp(db, { adminPassword: undefined, isProduction: production });
  return { db, app };
}

/** A tiny cookie-keeping client for one "browser". */
function browser(app: ReturnType<typeof createApp>) {
  let cookie = '';
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const res = await app.request(path, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        host: 'localhost',
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0]!.endsWith('=') ? '' : set.split(';')[0]!;
    return res;
  };
  return {
    call,
    get cookie() {
      return cookie;
    },
    json: async (method: string, path: string, body?: unknown) =>
      (await call(method, path, body)).json() as Promise<any>,
  };
}

/** Ids served across `pages` fresh feed pages for this browser. */
async function feedIds(b: ReturnType<typeof browser>, pages = 5): Promise<number[]> {
  const ids: number[] = [];
  let session = '';
  for (let i = 0; i < pages; i++) {
    const p = await b.json('GET', `/api/feed${session ? `?session=${session}` : '?shuffle=1'}`);
    session = p.session;
    ids.push(...p.items.map((it: { id: number }) => it.id));
  }
  return ids;
}

describe('anonymous visitor cookie', () => {
  it('issues a random HttpOnly, SameSite=Lax cookie on first API call and reuses it', async () => {
    const { app, db } = setup();
    const res = await app.request('/api/me', { headers: { host: 'localhost' } });
    const set = res.headers.get('set-cookie')!;
    expect(set).toMatch(/^rh_v=[A-Za-z0-9_-]{24};/);
    expect(set).toMatch(/HttpOnly/);
    expect(set).toMatch(/SameSite=Lax/);
    expect(set).not.toMatch(/Secure/);
    const cookie = set.split(';')[0]!;
    const again = await app.request('/api/me', { headers: { cookie, host: 'localhost' } });
    expect(again.headers.get('set-cookie')).toBeNull();
    // Reading stores nothing; the row appears with the first write.
    expect(db.prepare('SELECT COUNT(*) FROM visitors').pluck().get()).toBe(0);
    await app.request('/api/seen', {
      method: 'POST',
      headers: { cookie, host: 'localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [1] }),
    });
    expect(db.prepare('SELECT COUNT(*) FROM visitors').pluck().get()).toBe(1);
  });

  it('marks the cookie Secure in production and replaces malformed tokens', async () => {
    const { app } = setup(true);
    const res = await app.request('/api/me', {
      headers: { cookie: 'rh_v=bad', host: 'localhost' },
    });
    expect(res.headers.get('set-cookie')).toMatch(/Secure/);
    expect(res.headers.get('set-cookie')).not.toMatch(/rh_v=bad/);
  });

  it('stores no personal data: only a random id and last-active day', async () => {
    const { app, db } = setup();
    await app.request('/api/seen', {
      method: 'POST',
      headers: {
        host: 'localhost',
        'user-agent': 'Secret UA',
        'x-forwarded-for': '203.0.113.9',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ids: [1] }),
    });
    const row = db.prepare('SELECT * FROM visitors').get() as Record<string, unknown>;
    expect(Object.keys(row).sort()).toEqual(['created_at', 'id', 'last_seen_at']);
    expect(String(row.last_seen_at)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const dump = JSON.stringify(
      ['visitors', 'interactions', 'saves', 'feed_sessions'].map((t) =>
        db.prepare(`SELECT * FROM ${t}`).all(),
      ),
    );
    expect(dump).not.toMatch(/Secret UA|203\.0\.113/);
  });
});

describe('seen, dismissed and saved', () => {
  it('seen items never come back in the feed for that browser — but do for others', async () => {
    const { app, db } = setup();
    const a = browser(app);
    const b = browser(app);
    const first = await a.json('GET', '/api/feed');
    const seen = first.items.slice(0, 10).map((i: { id: number }) => i.id);
    expect(await a.json('POST', '/api/seen', { ids: seen })).toEqual({ recorded: 10 });
    const later = await feedIds(a, 8);
    expect(later.filter((id) => seen.includes(id))).toEqual([]);
    // Stronger: mark a whole source as seen; it must vanish from this browser's feed entirely.
    const himal = db
      .prepare("SELECT id FROM items WHERE source_id = 'himal'")
      .pluck()
      .all() as number[];
    await a.json('POST', '/api/seen', { ids: himal });
    const overlap = himal.filter((id) => seen.includes(id)).length; // recording is idempotent
    expect((await a.json('GET', '/api/me')).seen).toBe(seen.length + himal.length - overlap);
    const sources = new Set<string>();
    let session = '';
    for (let i = 0; i < 10; i++) {
      const p = await a.json('GET', `/api/feed${session ? `?session=${session}` : '?shuffle=1'}`);
      session = p.session;
      for (const it of p.items) sources.add(it.source.id);
    }
    expect(sources.has('himal')).toBe(false);
    expect(sources.size).toBeGreaterThan(8);
    // Another browser is unaffected.
    await b.json('GET', '/api/me');
    expect((await b.json('GET', '/api/me')).seen).toBe(0);
  });

  it('recording seen is idempotent and ignores unknown or invalid ids', async () => {
    const { app } = setup();
    const a = browser(app);
    expect(await a.json('POST', '/api/seen', { ids: [1, 1, 2, 999999, -3, 'x', 1.5] })).toEqual({
      recorded: 2,
    });
    expect(await a.json('POST', '/api/seen', { ids: [1, 2] })).toEqual({ recorded: 0 });
    expect(
      (await a.call('POST', '/api/seen', { ids: Array.from({ length: 201 }, (_, i) => i + 1) }))
        .status,
    ).toBe(400);
    expect((await a.call('POST', '/api/seen', { nope: true })).status).toBe(400);
  });

  it('dismissed items never come back; undo restores eligibility', async () => {
    const { app } = setup();
    const a = browser(app);
    const first = await a.json('GET', '/api/feed');
    const id = first.items[0].id;
    expect(await a.json('POST', '/api/dismissed', { id })).toEqual({ ok: true });
    expect(await feedIds(a, 8)).not.toContain(id);
    expect((await a.json('GET', '/api/me')).dismissed).toBe(1);
    await a.json('DELETE', `/api/dismissed/${id}`);
    expect((await a.json('GET', '/api/me')).dismissed).toBe(0);
    expect((await a.call('POST', '/api/dismissed', { id: 999999 })).status).toBe(404);
  });

  it('saves are listed newest first as full cards, and can be removed', async () => {
    const { app } = setup();
    const a = browser(app);
    const { items } = await a.json('GET', '/api/feed');
    for (const it of items.slice(0, 3)) await a.json('POST', '/api/saves', { id: it.id });
    await a.json('POST', '/api/saves', { id: items[0].id }); // idempotent
    const saved = await a.json('GET', '/api/saves');
    expect(saved.items.map((i: { id: number }) => i.id)).toEqual([
      items[2].id,
      items[1].id,
      items[0].id,
    ]);
    expect(saved.items[0]).toMatchObject({
      title: expect.any(String),
      url: expect.any(String),
      pick: { reason: 'saved' },
    });
    // Saved items are not served again in the feed.
    expect(await feedIds(a, 6)).not.toContain(items[0].id);
    await a.json('DELETE', `/api/saves/${items[1].id}`);
    expect((await a.json('GET', '/api/saves')).items).toHaveLength(2);
    expect((await a.json('GET', '/api/me')).saved).toBe(2);
  });

  it('clearing history makes seen items eligible again but keeps saves', async () => {
    const { app } = setup();
    const a = browser(app);
    const { items } = await a.json('GET', '/api/feed');
    await a.json('POST', '/api/seen', { ids: items.map((i: { id: number }) => i.id) });
    await a.json('POST', '/api/dismissed', { id: items[0].id });
    await a.json('POST', '/api/saves', { id: items[1].id });
    await a.json('DELETE', '/api/history');
    expect(await a.json('GET', '/api/me')).toEqual({ seen: 0, dismissed: 0, saved: 1 });
  });

  it('deleting everything removes all rows for the visitor and expires the cookie', async () => {
    const { app, db } = setup();
    const a = browser(app);
    const { items } = await a.json('GET', '/api/feed');
    await a.json('POST', '/api/seen', { ids: [items[0].id] });
    await a.json('POST', '/api/saves', { id: items[1].id });
    const res = await a.call('DELETE', '/api/me');
    expect(res.headers.get('set-cookie')).toMatch(/rh_v=;.*Max-Age=0/);
    const count = (t: string) => db.prepare(`SELECT COUNT(*) FROM ${t}`).pluck().get();
    expect([
      count('visitors'),
      count('interactions'),
      count('saves'),
      count('feed_sessions WHERE visitor_id IS NOT NULL'),
    ]).toEqual([0, 0, 0, 0]);
  });
});

describe('request safety', () => {
  it('state changes require JSON (blocks plain cross-site form posts)', async () => {
    const { app } = setup();
    const res = await app.request('/api/saves', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', host: 'localhost' },
      body: 'id=1',
    });
    expect(res.status).toBe(415);
  });

  it('rejects requests whose Origin is another site', async () => {
    const { app } = setup();
    const a = browser(app);
    const res = await a.call('POST', '/api/saves', { id: 1 }, { origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    expect(
      (await a.call('POST', '/api/saves', { id: 1 }, { origin: 'http://localhost' })).status,
    ).toBe(200);
    // Behind a proxy that rewrites Host, the forwarded host is what the browser saw.
    const proxied = await a.call(
      'POST',
      '/api/saves',
      { id: 2 },
      {
        origin: 'http://localhost:5173',
        host: '127.0.0.1:3000',
        'x-forwarded-host': 'localhost:5173',
      },
    );
    expect(proxied.status).toBe(200);
    expect((await a.call('POST', '/api/saves', { id: 3 }, { origin: 'not a url' })).status).toBe(
      403,
    );
  });

  it('API responses are not cacheable', async () => {
    const { app } = setup();
    expect(
      (await app.request('/api/me', { headers: { host: 'localhost' } })).headers.get(
        'cache-control',
      ),
    ).toBe('no-store');
  });
});

describe('retention', () => {
  it('expires visitors inactive beyond the retention period, with their data', () => {
    const { db } = setup();
    touchVisitor(db, 'a'.repeat(24));
    touchVisitor(db, 'b'.repeat(24));
    db.prepare("UPDATE visitors SET last_seen_at = date('now', '-500 days') WHERE id = ?").run(
      'a'.repeat(24),
    );
    db.prepare('INSERT INTO saves (visitor_id, item_id) VALUES (?, 1)').run('a'.repeat(24));
    expect(expireVisitors(db)).toBe(1);
    expect(db.prepare('SELECT id FROM visitors').pluck().all()).toEqual(['b'.repeat(24)]);
    expect(db.prepare('SELECT COUNT(*) FROM saves').pluck().get()).toBe(0);
  });
});
