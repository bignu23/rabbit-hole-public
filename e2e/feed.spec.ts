import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const cards = (page: Page) => page.locator('article.card');

async function openFeed(page: Page) {
  await page.goto('/');
  await expect(cards(page).first()).toBeVisible();
  await expect(page.locator('.feed')).toHaveAttribute('aria-busy', 'false');
}

test('opens straight into a feed of at least 20 cards, no onboarding', async ({ page }) => {
  await openFeed(page);
  expect(await cards(page).count()).toBeGreaterThanOrEqual(20);
  await expect(page.getByRole('feed', { name: 'Discoveries' })).toBeVisible();
});

test('every card links to its original source in a new tab, and names the source', async ({
  page,
}) => {
  await openFeed(page);
  const count = await cards(page).count();
  for (let i = 0; i < count; i++) {
    const card = cards(page).nth(i);
    const link = card.locator('a.card-link');
    await expect(link).toHaveAttribute('href', /^https:\/\/t-[a-z]+\.example\/items\/\d+$/);
    await expect(link).toHaveAttribute('target', '_blank');
    await expect(link).toHaveAttribute('rel', /noopener/);
    await expect(card.locator('.kicker .source')).toHaveText(/^Test /);
  }
});

test('clicking anywhere on a card opens the original', async ({ page, context }) => {
  // The test sources' domains are fictional; answer them locally so the new tab can load.
  await context.route(/https:\/\/t-[a-z]+\.example\//, (route) =>
    route.fulfill({ body: 'original source page', contentType: 'text/plain' }),
  );
  await openFeed(page);
  const card = cards(page).first();
  const href = await card.locator('a.card-link').getAttribute('href');
  // Click the card body (not the title): the whole card is the link to the original.
  const [popup] = await Promise.all([
    context.waitForEvent('page'),
    card.click({ position: { x: 24, y: 24 } }),
  ]);
  expect(popup.url()).toContain(new URL(href!).pathname);
  await popup.close();
});

test('infinite scroll loads the next page without repeats', async ({ page }) => {
  await openFeed(page);
  const before = await cards(page).count();
  await page.locator('.sentinel').scrollIntoViewIfNeeded();
  await expect.poll(() => cards(page).count()).toBeGreaterThanOrEqual(before + 20);
  const hrefs = await page
    .locator('a.card-link')
    .evaluateAll((as) => as.map((a) => a.getAttribute('href')));
  expect(new Set(hrefs).size).toBe(hrefs.length);
});

test('Shuffle replaces the feed with a different one', async ({ page }) => {
  await openFeed(page);
  const firstTitles = await page
    .locator('h2.title')
    .evaluateAll((hs) => hs.slice(0, 5).map((h) => h.textContent));
  await page.getByRole('button', { name: 'Shuffle' }).first().click();
  await expect(page.locator('.feed')).toHaveAttribute('aria-busy', 'false');
  await expect.poll(() => cards(page).count()).toBeGreaterThanOrEqual(20);
  const newTitles = await page
    .locator('h2.title')
    .evaluateAll((hs) => hs.slice(0, 5).map((h) => h.textContent));
  expect(newTitles).not.toEqual(firstTitles);
});

test('no horizontal overflow', async ({ page }) => {
  await openFeed(page);
  await page.locator('.sentinel').scrollIntoViewIfNeeded();
  await expect.poll(() => cards(page).count()).toBeGreaterThanOrEqual(40);
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
});

test('each format gets its own presentation', async ({ page }) => {
  await openFeed(page);
  // Two pages gives every test source a chance to appear.
  await page.locator('.sentinel').scrollIntoViewIfNeeded();
  await expect.poll(() => cards(page).count()).toBeGreaterThanOrEqual(40);

  const formats = await cards(page).evaluateAll((els) => [
    ...new Set(els.map((e) => e.getAttribute('data-format'))),
  ]);
  expect(formats.sort()).toEqual(['article', 'audio', 'document', 'image', 'video', 'website']);

  // Image: the image leads (unless it failed to load).
  await expect(page.locator('article.card--image .media img').first()).toBeVisible();
  // Document without a cover: a spine with the year.
  await expect(page.locator('article.card--document .spine').first()).toBeVisible();
  // Website: the domain is shown prominently.
  await expect(page.locator('article.card--website .domain').first()).toHaveText(/\.example$/);
  // Community context links to the discussion, separately from the item.
  await expect(page.locator('article.card--website a.community').first()).toHaveAttribute(
    'href',
    /thread/,
  );
  // Video: duration shown.
  await expect(
    page
      .locator('article.card--video')
      .filter({ hasText: /\d+:\d{2}/ })
      .first(),
  ).toBeVisible();
  // Non-English items are labelled with their language.
  await expect(page.locator('.lang', { hasText: /Telugu|Hindi|German/ }).first()).toBeVisible();
});

test('audio plays inline; only one sound at a time', async ({ page }) => {
  await openFeed(page);
  await page.locator('.sentinel').scrollIntoViewIfNeeded();
  await expect.poll(() => page.locator('.play-btn').count()).toBeGreaterThanOrEqual(2);
  const [a, b] = [page.locator('.play-btn').nth(0), page.locator('.play-btn').nth(1)];
  await a.click();
  await expect(a).toHaveAttribute('aria-pressed', 'true');
  await b.click();
  await expect(b).toHaveAttribute('aria-pressed', 'true');
  await expect(a).toHaveAttribute('aria-pressed', 'false');
  await b.click();
  await expect(b).toHaveAttribute('aria-pressed', 'false');
});

test('a broken image falls back to a text card', async ({ page }) => {
  await page.route('**/__e2e/img/**', (route) => route.fulfill({ status: 404, body: '' }));
  await openFeed(page);
  // Images load lazily, so check cards that have actually been scrolled into view.
  const imageCards = page.locator('article.card--image');
  for (let i = 0; i < 2; i++) {
    const card = imageCards.nth(i);
    await card.scrollIntoViewIfNeeded();
    await expect(card.locator('img')).toHaveCount(0);
    await expect(card.locator('h2.title')).toBeVisible();
  }
});

test('honest end-of-feed and error states', async ({ page }) => {
  await page.route('**/api/feed**', (route) =>
    route.fulfill({ json: { session: 'sessionAAAA', page: 0, items: [], exhausted: true } }),
  );
  await page.goto('/');
  await expect(page.getByText('You’ve reached the bottom of the rabbit hole')).toBeVisible();

  await page.unroute('**/api/feed**');
  await page.route('**/api/feed**', (route) => route.fulfill({ status: 500, body: 'boom' }));
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('Couldn’t reach the feed');
  await page.unroute('**/api/feed**');
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(cards(page).first()).toBeVisible();
});

test('keyboard: first Tab stops reach the header, then the first card', async ({ page }) => {
  await openFeed(page);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Rabbit Hole, home' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: /^Saved/ })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Shuffle' }).first()).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('article.card').first().locator('a').first()).toBeFocused();
});

test('accessibility: no serious or critical axe violations', async ({ page }) => {
  await openFeed(page);
  const results = await new AxeBuilder({ page }).analyze();
  const serious = results.violations.filter(
    (v) => v.impact === 'serious' || v.impact === 'critical',
  );
  expect(serious.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
});
