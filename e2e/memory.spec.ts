import { expect, test, type Page } from '@playwright/test';

/** M5: seen tracking, Not for me, saving, and clearing — each test is a fresh anonymous browser. */

const cards = (page: Page) => page.locator('article.card');

async function openFeed(page: Page) {
  await page.goto('/');
  await expect(cards(page).first()).toBeVisible();
  await expect(page.locator('.feed[role="feed"]')).toHaveAttribute('aria-busy', 'false');
}

/** Item ids this browser would get across several fresh feed sessions (shares the page's cookie). */
async function upcomingIds(page: Page, pages = 8): Promise<number[]> {
  const ids: number[] = [];
  let session = '';
  for (let i = 0; i < pages; i++) {
    const res = await page.request.get(
      `/api/feed${session ? `?session=${session}` : '?shuffle=1'}`,
    );
    const body = (await res.json()) as { session: string; items: { id: number }[] };
    session = body.session;
    ids.push(...body.items.map((it) => it.id));
  }
  return ids;
}

const me = async (page: Page) =>
  (await (await page.request.get('/api/me')).json()) as {
    seen: number;
    dismissed: number;
    saved: number;
  };

test('items scrolled past are remembered and do not reappear after reload', async ({ page }) => {
  await openFeed(page);
  // The cards visible on screen now will count as seen after ~1 s; hiding the tab flushes them.
  const visibleIds = await page.locator('article.card').evaluateAll((els) =>
    els
      .filter((e) => {
        const r = e.getBoundingClientRect();
        const visible = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
        return visible >= r.height * 0.5;
      })
      .map((e) => Number(e.getAttribute('data-id'))),
  );
  expect(visibleIds.length).toBeGreaterThan(0);
  await page.waitForTimeout(1600);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(async () => (await me(page)).seen).toBeGreaterThanOrEqual(visibleIds.length);

  await page.reload();
  await expect(cards(page).first()).toBeVisible();
  const shownNow = await page
    .locator('article.card')
    .evaluateAll((els) => els.map((e) => Number(e.getAttribute('data-id'))));
  expect(shownNow.filter((id) => visibleIds.includes(id))).toEqual([]);
  const later = await upcomingIds(page);
  expect(later.filter((id) => visibleIds.includes(id))).toEqual([]);
});

test('“Not for me” hides a card, offers Undo, and the item never returns', async ({ page }) => {
  await openFeed(page);
  const first = cards(page).first();
  const id = Number(await first.getAttribute('data-id'));
  await first.getByRole('button', { name: /^Not for me/ }).click();
  await expect(page.locator(`[data-hidden-id="${id}"]`)).toContainText('won’t show you this again');

  // Undo brings it back.
  await page.locator(`[data-hidden-id="${id}"]`).getByRole('button', { name: 'Undo' }).click();
  await expect(page.locator(`article.card[data-id="${id}"]`)).toBeVisible();
  await expect.poll(async () => (await me(page)).dismissed).toBe(0);

  // Dismiss for real.
  await page
    .locator(`article.card[data-id="${id}"]`)
    .getByRole('button', { name: /^Not for me/ })
    .click();
  await expect.poll(async () => (await me(page)).dismissed).toBe(1);
  await page.reload();
  await expect(cards(page).first()).toBeVisible();
  expect(await upcomingIds(page, 10)).not.toContain(id);
});

test('saved items appear on Saved and survive a reload; unsaving removes them', async ({
  page,
}) => {
  await openFeed(page);
  const card = cards(page).nth(1);
  const id = Number(await card.getAttribute('data-id'));
  const title = (await card.locator('h2.title').textContent())!;
  await card.getByRole('button', { name: /^Save:/ }).click();
  await expect(card.getByRole('button', { name: /^Saved:/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByRole('link', { name: /^Saved/ })).toContainText('1');

  await page.getByRole('link', { name: /^Saved/ }).click();
  await expect(page.getByRole('heading', { name: 'Saved', level: 1 })).toBeVisible();
  // The feed stays mounted (hidden) underneath, so look only inside the Saved screen.
  const savedCard = page.locator(`.saved-view article.card[data-id="${id}"]`);
  await expect(savedCard.locator('h2.title')).toHaveText(title);

  await page.reload(); // URL is /#saved
  await expect(savedCard).toBeVisible();
  await expect(page.getByTestId('counts')).toContainText('Saved 1');
  // A saved item is never served again in the feed (it would be a repeat).
  expect(await upcomingIds(page, 10)).not.toContain(id);

  await savedCard.getByRole('button', { name: /^Saved:/ }).click();
  await expect.poll(async () => (await me(page)).saved).toBe(0);
  await page.reload();
  await expect(page.getByText('Nothing saved yet.')).toBeVisible();
});

test('going to Saved and back keeps the same feed', async ({ page }) => {
  await openFeed(page);
  const firstId = await cards(page).first().getAttribute('data-id');
  await page.getByRole('link', { name: /^Saved/ }).click();
  await expect(page.getByRole('heading', { name: 'Saved', level: 1 })).toBeVisible();
  await page.goBack();
  await expect(cards(page).first()).toHaveAttribute('data-id', firstId!);
});

test('Clear seen history resets what the feed avoids, keeping saves', async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  await openFeed(page);
  const ids = await cards(page).evaluateAll((els) =>
    els.slice(0, 5).map((e) => Number(e.getAttribute('data-id'))),
  );
  await page.request.post('/api/seen', { data: { ids } });
  await page.request.post('/api/saves', { data: { id: ids[0] } });
  await page.goto('/#saved');
  await expect(page.getByTestId('counts')).toContainText('Seen 5');
  await page.getByRole('button', { name: 'Clear seen history' }).click();
  await expect(page.getByRole('status')).toContainText('Seen history cleared');
  await expect(page.getByTestId('counts')).toContainText('Seen 0 · Hidden 0 · Saved 1');
});

test('Delete everything removes saved items and history', async ({ page }) => {
  page.on('dialog', (d) => void d.accept());
  await openFeed(page);
  await cards(page)
    .first()
    .getByRole('button', { name: /^Save:/ })
    .click();
  await expect(page.getByRole('link', { name: /^Saved/ })).toContainText('1');
  await page.getByRole('link', { name: /^Saved/ }).click();
  await page.getByRole('button', { name: 'Delete everything' }).click();
  await expect(page.getByRole('status')).toContainText('Everything deleted');
  await expect(page.getByText('Nothing saved yet.')).toBeVisible();
  await expect(page.getByRole('link', { name: /^Saved/ })).not.toContainText('1');
  expect(await me(page)).toEqual({ seen: 0, dismissed: 0, saved: 0 });
});

test('a failed save reverts the button and says so (no silent failure)', async ({ page }) => {
  await openFeed(page);
  await page.route('**/api/saves', (route) => route.fulfill({ status: 500, body: '{}' }));
  const card = cards(page).first();
  await card.getByRole('button', { name: /^Save:/ }).click();
  await expect(page.locator('.toast')).toHaveText('Couldn’t save that. Please try again.');
  await expect(card.getByRole('button', { name: /^Save:/ })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
});

test('accessibility: the Saved screen has no serious or critical axe violations', async ({
  page,
}) => {
  const { default: AxeBuilder } = await import('@axe-core/playwright');
  await openFeed(page);
  await cards(page)
    .first()
    .getByRole('button', { name: /^Save:/ })
    .click();
  await page.getByRole('link', { name: /^Saved/ }).click();
  await expect(page.locator('.saved-view article.card')).toHaveCount(1);
  const results = await new AxeBuilder({ page }).analyze();
  const serious = results.violations.filter(
    (v) => v.impact === 'serious' || v.impact === 'critical',
  );
  expect(serious.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
});
