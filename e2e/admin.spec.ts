import { expect, test } from '@playwright/test';

test('admin searches item ids and titles and shows link health', async ({ page, request }) => {
  const response = await request.get('/api/feed');
  const { items } = await response.json();
  const item = items[0];
  await page.goto('/admin/items');
  await page.getByLabel('Item ID or title').fill(String(item.id));
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.locator('article.card')).toHaveCount(1);
  await expect(page.locator('article.card h3')).toHaveText(item.title);
  await expect(page.locator('article.card')).toContainText('Last checked:');
  await expect(page.locator('article.card')).toContainText('quality');
  await page.getByLabel('Item ID or title').fill(item.title);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.locator('article.card h3').first()).toHaveText(item.title);
  await page.getByLabel('Status', { exact: true }).selectOption('dead');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByText('No matching items.')).toBeVisible();
});

test('reviewer runs a 50-item discovery review from the admin', async ({ page }) => {
  await page.goto('/admin/review');
  await page.getByLabel('Reviewer').fill('Team member');
  await page.getByRole('button', { name: 'Start a new 50-item sample' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(/Review sample #\d+/);
  await expect(page.getByTestId('rated-count')).toHaveText('0 of 50 rated');
  await expect(page.locator('.review-item')).toHaveCount(50);

  // Every title opens the original source in a new tab.
  const links = page.locator('.review-item h3 a');
  await expect(links.first()).toHaveAttribute('target', '_blank');
  expect(
    await links.evaluateAll((as) =>
      as.every((a) => /^https?:\/\//.test(a.getAttribute('href') ?? '')),
    ),
  ).toBe(true);

  // Rate the first two items; the page moves on to the next unrated one.
  const first = page.locator('#item-1');
  await first.getByLabel('Interesting').check();
  await first.getByLabel('Unfamiliar subject').check();
  await first.getByRole('button', { name: 'Save rating' }).click();
  await expect(page).toHaveURL(/#item-2$/);
  await expect(page.getByTestId('rated-count')).toHaveText('1 of 50 rated');
  await expect(page.locator('#item-1 .badge-rated')).toBeVisible();

  const second = page.locator('#item-2');
  await second.getByLabel('Low quality / spam').check();
  await second.getByLabel('Outside the US?').selectOption('yes');
  await second.getByRole('button', { name: 'Save rating' }).click();
  await expect(page.getByTestId('rated-count')).toHaveText('2 of 50 rated');
  await expect(page.locator('tr[data-metric="interesting"]')).toContainText('50% (1/2)');
  await expect(page.locator('tr[data-metric="interesting"] .status')).toHaveText('pending');

  // Overall note and export.
  await page.getByLabel('Overall note').fill('Curious mix; the 78s were a delight.');
  await page.getByRole('button', { name: 'Save note' }).click();
  await expect(page.getByLabel('Overall note')).toHaveValue('Curious mix; the 78s were a delight.');
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'download CSV' }).click();
  expect((await download).suggestedFilename()).toMatch(/^rabbit-hole-review-\d+\.csv$/);

  await page.goto('/admin/review');
  await expect(page.locator('tbody tr').first()).toContainText('2/50');
});
