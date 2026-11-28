import { describe, expect, it } from 'vitest';
import { getSample } from '../../src/review/store.ts';
import { createApp } from '../../src/server/app.ts';
import { memoryDb } from '../helpers.ts';
import { insertSyntheticItems, REALISTIC } from '../feed/synthetic.ts';

function setup(adminPassword?: string) {
  const db = memoryDb();
  insertSyntheticItems(db, REALISTIC);
  return { db, app: createApp(db, { adminPassword, isProduction: false }) };
}

const form = (data: Record<string, string>, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', host: 'localhost', ...headers },
  body: new URLSearchParams(data).toString(),
});

describe('admin review routes', () => {
  it('starts a sample, rates items in order, and reports progress and metrics', async () => {
    const { app, db } = setup();
    const start = await app.request('/admin/review', form({ reviewer: 'Sample reviewer' }));
    expect(start.status).toBe(303);
    const location = start.headers.get('location')!;
    expect(location).toMatch(/^\/admin\/review\/\d+$/);
    const id = Number(location.split('/').pop());
    const sample = getSample(db, id)!;

    const page = await (await app.request(location)).text();
    expect(page).toContain('0 of 50 rated');
    expect(page).toContain('Genuinely interesting');
    expect(page.match(/class="review-item/g)).toHaveLength(50);

    const first = sample.items[0]!;
    const rated = await app.request(
      `/admin/review/${id}/items/${first.itemId}`,
      form({ interesting: '1', unfamiliar: '1', outside_us: 'no', note: 'lovely' }),
    );
    expect(rated.status).toBe(303);
    expect(rated.headers.get('location')).toBe(`/admin/review/${id}#item-2`);
    expect(getSample(db, id)!.items[0]).toMatchObject({
      interesting: true,
      unfamiliar: true,
      lowQuality: false,
      outsideUs: false,
      note: 'lovely',
    });

    const after = await (await app.request(location)).text();
    expect(after).toContain('1 of 50 rated');
    expect(after).toContain('provisional: 1 of 50 rated');
    expect(after).toContain('Update rating');
  });

  it('shows an error instead of failing when the reviewer name is missing', async () => {
    const { app } = setup();
    const res = await app.request('/admin/review', form({ reviewer: '  ' }));
    expect(res.headers.get('location')).toMatch(/\/admin\/review\?error=/);
    const page = await (await app.request(res.headers.get('location')!)).text();
    expect(page).toContain('reviewer name is required');
  });

  it('saves the overall note, exports CSV and deletes a sample', async () => {
    const { app } = setup();
    const id = (await app.request('/admin/review', form({ reviewer: 'R' }))).headers
      .get('location')!
      .split('/')
      .pop();
    await app.request(
      `/admin/review/${id}/note`,
      form({ note: 'Went down a rabbit hole on kolam patterns.' }),
    );
    expect(await (await app.request(`/admin/review/${id}`)).text()).toContain('kolam patterns');
    const csv = await app.request(`/admin/review/${id}.csv`);
    expect(csv.headers.get('content-type')).toMatch(/text\/csv/);
    expect(csv.headers.get('content-disposition')).toContain(`rabbit-hole-review-${id}.csv`);
    expect((await csv.text()).trim().split('\n')).toHaveLength(52);
    expect(await (await app.request('/admin/review')).text()).toContain(`#${id}`);
    await app.request(`/admin/review/${id}/delete`, form({}));
    expect((await app.request(`/admin/review/${id}`)).status).toBe(404);
  });

  it('refuses cross-site form posts and requires the admin password when set', async () => {
    const { app } = setup('secret');
    const auth = { authorization: 'Basic ' + Buffer.from('admin:secret').toString('base64') };
    expect((await app.request('/admin/review', form({ reviewer: 'R' }))).status).toBe(401);
    expect(
      (
        await app.request(
          '/admin/review',
          form({ reviewer: 'R' }, { ...auth, origin: 'https://evil.example' }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(
          '/admin/review',
          form({ reviewer: 'R' }, { ...auth, origin: 'http://localhost' }),
        )
      ).status,
    ).toBe(303);
  });

  it('404s for unknown samples and items', async () => {
    const { app } = setup();
    expect((await app.request('/admin/review/999')).status).toBe(404);
    expect((await app.request('/admin/review/999.csv')).status).toBe(404);
    expect((await app.request('/admin/review/999/items/1', form({}))).status).toBe(404);
  });
});
