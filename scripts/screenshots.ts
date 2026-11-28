import { mkdirSync } from 'node:fs';
/**
 * Capture one card of each format from the running dev UI (real data) at phone and desktop widths.
 * Usage: (npm run dev in another terminal) npx tsx scripts/screenshots.ts [baseUrl]
 */
import { chromium } from '@playwright/test';

const base = process.argv[2] ?? 'http://localhost:5173';
const FORMATS = ['image', 'article', 'document', 'video', 'audio', 'website'];
mkdirSync('docs/screenshots', { recursive: true });
const browser = await chromium.launch();
for (const [name, width, height, scheme] of [
  ['mobile', 375, 812, 'light'],
  ['desktop', 1280, 900, 'light'],
  ['desktop-dark', 1280, 900, 'dark'],
] as const) {
  const page = await browser.newPage({
    viewport: { width, height },
    colorScheme: scheme,
    deviceScaleFactor: name === 'mobile' ? 2 : 1,
  });
  await page.goto(base);
  await page.locator('article.card').first().waitFor();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `docs/screenshots/${name}-feed.png` });
  if (name === 'desktop-dark') {
    await page.request.delete(`${base}/api/me`); // leave no data behind in the dev database
    await page.close();
    continue;
  }
  // Scroll a few pages so every format has a chance to appear.
  for (let i = 0; i < 4; i++) {
    await page.locator('.sentinel').scrollIntoViewIfNeeded();
    await page.waitForTimeout(700);
  }
  for (const f of FORMATS) {
    // Prefer a card that shows an image when the format can have one.
    const withImg = page.locator(`article.card--${f}:has(img)`).first();
    const card = (await withImg.count()) > 0 ? withImg : page.locator(`article.card--${f}`).first();
    if ((await card.count()) === 0) {
      console.log(`${name}: no ${f} card found`);
      continue;
    }
    await card.scrollIntoViewIfNeeded();
    await page.waitForTimeout(900);
    await card.screenshot({ path: `docs/screenshots/${name}-${f}.png` });
  }
  await page.request.delete(`${base}/api/me`); // leave no data behind in the dev database
  await page.close();
}
// M5: a hidden card and the Saved screen (phone). The throwaway visitor deletes its data afterwards.
{
  const page = await browser.newPage({
    viewport: { width: 375, height: 812 },
    colorScheme: 'light',
    deviceScaleFactor: 2,
  });
  page.on('dialog', (d) => void d.accept());
  await page.goto(base);
  await page.locator('article.card').first().waitFor();
  const cards = page.locator('article.card');
  await cards
    .nth(0)
    .getByRole('button', { name: /^Save:/ })
    .click();
  await cards
    .nth(1)
    .getByRole('button', { name: /^Save:/ })
    .click();
  await cards
    .nth(2)
    .getByRole('button', { name: /^Not for me/ })
    .click();
  await page.waitForTimeout(800);
  await page.locator('.hidden-card').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'docs/screenshots/mobile-hidden.png' });
  await page.getByRole('link', { name: /^Saved/ }).click();
  await page.locator('.saved-view article.card').first().waitFor();
  await page.waitForTimeout(1200);
  await page.screenshot({ path: 'docs/screenshots/mobile-saved.png', fullPage: true });
  await page.request.delete(`${base}/api/me`);
  await page.close();
}
await browser.close();
console.log('screenshots written to docs/screenshots/');
