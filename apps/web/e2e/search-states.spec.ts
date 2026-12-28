import type { Page, Route } from '@playwright/test';
import { expectAccessible } from './axe';
import { expect, open, test } from './visitor';

// The four answers the search box can get, at a phone's width and at a desktop's. One announcement each, and a
// list that never holds anything but suggestions.
const WIDTHS = [320, 375, 760, 1280];
const SUGGEST = '**/search/suggest?*';

const box = (page: Page) => page.locator('.smart-search--hero');
const field = (page: Page) => box(page).getByRole('combobox', { name: 'Търсене' });

async function expectState(page: Page, announced: string, visible: string | null) {
  await expect(box(page).locator('[role="status"], [role="alert"], [aria-live]')).toHaveText([
    announced,
  ]);
  const message = box(page).locator('.smart-search-empty');
  if (visible === null) await expect(message).toHaveCount(0);
  else await expect(message).toHaveText(visible);
  await expect(box(page).locator('[role="listbox"] .smart-search-empty')).toHaveCount(0);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 800 });
    if (visible !== null) await expect(message).toBeInViewport({ ratio: 1 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      `sideways scrolling at ${width} px`,
    ).toBeLessThanOrEqual(0);
    if (width === 320 || width === 1280) await expectAccessible(page);
  }
}

test('the search box announces each of its four states once', async ({ page }) => {
  await open(page, '/');

  let held: Route | undefined;
  await page.route(SUGGEST, (route) => void (held = route));
  await field(page).pressSequentially('микроскоп');
  await expectState(page, 'Търсене…', 'Търсене…');
  await expect.poll(() => held !== undefined).toBe(true);
  await held!.continue();
  await expectState(page, '1 предложение', null);
  await page.unroute(SUGGEST);

  await field(page).fill('няматакавадума');
  await expectState(page, 'Няма съвпадения', 'Няма съвпадения. Пробвай с име, ЕИК или УНП.');
  await field(page).press('ArrowDown');
  await expect(field(page)).not.toHaveAttribute('aria-activedescendant');

  // What the Worker answers while the database is overloaded.
  await page.route(SUGGEST, (route) =>
    route.fulfill({
      json: { query: '', groups: [], empty: true },
      headers: { 'X-Sigma-Degraded': 'suggest' },
    }),
  );
  await field(page).fill('училищна');
  await expectState(page, 'Предложенията не са достъпни в момента', null);
  await expect(field(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(box(page)).not.toContainText('Няма съвпадения');
  // The form still works without suggestions.
  await field(page).press('Enter');
  await expect(page).toHaveURL((url) => url.pathname === '/search');
});
