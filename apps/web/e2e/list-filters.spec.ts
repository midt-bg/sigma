import type { Page } from '@playwright/test';
import { expectAccessible } from './axe';
import { expect, open, test } from './visitor';

// The filters of the three lists and the home page in the states a visitor rarely meets, on a phone, a tablet and
// a desktop. The narrow ones keep the filters behind a button.
const WIDTHS = [320, 375, 760, 1280];

/** Nothing on the page is wider than the window. */
async function expectNoSideways(page: Page) {
  const [wide, window] = await page.evaluate(() => [
    document.documentElement.scrollWidth,
    document.documentElement.clientWidth,
  ]);
  expect(wide).toBeLessThanOrEqual(window!);
}

/** Tabs from the start of the results until the element has the focus. */
async function tabTo(page: Page, name: RegExp) {
  const target = page.locator('#results').getByRole('link', { name });
  await page.locator('#results').focus();
  for (let i = 0; i < 40; i += 1) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((el) => el === document.activeElement)) return target;
  }
  throw new Error(`The keyboard does not reach ${name}`);
}

for (const width of WIDTHS) {
  test.describe(`${width} px`, () => {
    test.use({ viewport: { width, height: 800 } });

    test('a filter outside the options is shown and taken off alone, with the keyboard', async ({
      page,
    }) => {
      await open(page, '/companies?year=2022,1999&count=bogus&sort=name');
      const results = page.locator('#results');
      const notes = results.locator('.active-filters');
      await expect(notes).toHaveCount(2);
      await expect(notes.first()).toContainText('Година: 1999');
      await expectNoSideways(page);
      await expectAccessible(page);

      await tabTo(page, /премахни „1999“/);
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL((url) => url.searchParams.get('year') === '2022');
      expect(new URL(page.url()).searchParams.get('sort')).toBe('name');
      await expect(notes).toHaveCount(1);
      await expect(notes).toContainText('не се прилага');
    });

    test('the numbers beside the filters say what they count', async ({ page }) => {
      for (const path of ['/contracts', '/companies', '/authorities']) {
        await open(page, `${path}?year=2022`);
        const toggle = page.locator('.filter-rail-summary');
        if (await toggle.isVisible()) await toggle.click();
        const scope = page.locator('.filter-count-scope').first();
        await expect(scope).toHaveText('Общо в базата');
        await expect(scope).toBeVisible();
        await expect(
          page
            .locator(`.filter-rail [aria-describedby="${await scope.getAttribute('id')}"]`)
            .first(),
        ).toHaveAccessibleDescription('Общо в базата');
        await expectNoSideways(page);
        await expectAccessible(page);
      }
    });

    // The database here is complete, so its answer to a click is changed on the way: only the state in it.
    for (const [state, words] of [
      ['empty', 'Базата е празна'],
      ['totals-missing', 'липсват или се обновяват'],
      ['unavailable', 'Не успяхме да проверим'],
    ] as const)
      test(`the home page stays whole: ${state}`, async ({ page }) => {
        await answerWithState(page, state);
        await open(page, '/companies');
        await page.locator('.crumbs').getByRole('link', { name: 'Начало' }).first().click();
        await expect(page.locator('main [role="status"]').filter({ hasText: words })).toBeVisible();
        await expect(page.locator('.hero-panel input').first()).toBeVisible();
        for (const id of ['find-yours', 'top-bene', 'single-offer', 'analytics', 'how'])
          await expect(page.locator(`#${id}`)).toBeVisible();
        await expectNoSideways(page);
        await expectAccessible(page);
      });

    test('a search without its index leads back to the list, with the keyboard', async ({
      page,
    }) => {
      await answerWithState(page, 'search-missing');
      await open(page, '/authorities');
      const search = page.locator('#results input[name="q"]');
      await search.fill('несъществуващо');
      await search.press('Enter');
      await expect(page.locator('#results')).toContainText('Търсенето в списъка не работи');
      await expect(page.locator('#results')).toContainText('Показани са — от —');
      await expectNoSideways(page);
      await expectAccessible(page);
      await tabTo(page, /Виж списъка без търсене/);
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL((url) => !url.searchParams.has('q'));
    });
  });
}

/** Changes the state in every answer the browser gets for a click; the rest of the answer is the server's. */
async function answerWithState(page: Page, state: string) {
  await page.addInitScript((state) => {
    const real = window.fetch;
    window.fetch = async (...args) => {
      const response = await real(...args);
      if (!new URL(response.url).pathname.endsWith('.data')) return response;
      const body = (await response.text()).replace('"ready"', `"${state}"`);
      return new Response(body, { status: response.status, headers: response.headers });
    };
  }, state);
}
