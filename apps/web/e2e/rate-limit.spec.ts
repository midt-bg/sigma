import type { Page } from '@playwright/test';
import { expectAccessible } from './axe';
import { expect, open, test } from './visitor';

// The real limiter of the Worker (AGG_RATE_LIMITER in wrangler.jsonc): 30 uncached pages a minute for one address.
const WAIT = 'Твърде много отворени страници за кратко време. Опитай пак след минута.';

/** Uses up the visitor's budget. It is counted by the clock's minute, so near its end this waits for the next. */
async function useUpBudget(page: Page) {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 25_000) await page.waitForTimeout(left + 500);
  for (let i = 0; i < 60; i += 1) {
    // An address nobody asked for, or the edge cache answers and nothing is counted.
    const answer = await page.request.get(`/companies.data?q=${test.info().testId}${i}`);
    if (answer.status() === 429) return;
  }
  throw new Error('the limit was not reached');
}

for (const [path, from] of [
  ['/flows', '/analytics'],
  ['/contracts', '/methodology'],
]) {
  test.describe(`${path} over the limit`, () => {
    // The browser reports each refused answer: the data of the transition, then the page.
    const refused = 'Failed to load resource: the server responded with a status of 429 ()';
    // `page.request` checks the certificate of the local server itself.
    test.use({ knownErrors: [refused, refused], ignoreHTTPSErrors: true });

    test('says so and when to try again, on a transition and on a direct visit', async ({
      page,
    }) => {
      await open(page, from);
      await useUpBudget(page);

      await page.locator(`a[href="${path}"]`).first().click();
      await expect(page).toHaveURL(path);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Твърде много заявки');
      await expect(page.getByRole('main')).toContainText(WAIT);
      await expect(page).toHaveTitle('Твърде много заявки — СИГМА');

      expect((await page.goto(path))!.status()).toBe(429);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Твърде много заявки');
      await expect(page.getByRole('main')).toContainText(WAIT);
      await expectAccessible(page);
    });
  });
}
