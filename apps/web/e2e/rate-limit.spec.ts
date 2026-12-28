import type { Page } from '@playwright/test';
import { expectAccessible } from './axe';
import { expect, open, test } from './visitor';

// The real limiter of the Worker (AGG_RATE_LIMITER in wrangler.jsonc): 30 uncached pages a minute for one address.
const WAIT = 'Твърде много отворени страници за кратко време. Опитай пак след минута.';

const leftOfMinute = () => 60_000 - (Date.now() % 60_000);
let asked = 0;

/** Leaves the visitor over the limit for the next 15 seconds at least. The budget is counted by the clock's minute,
 *  so when too little of it is left the next minute's is used up too. */
async function useUpBudget(page: Page) {
  for (;;) {
    let status = 0;
    while (status !== 429) {
      // An address nobody asked for, or the edge cache answers and nothing is counted.
      const answer = await page.request.get(`/companies.data?q=rate${(asked += 1)}`);
      status = answer.status();
      expect([200, 429]).toContain(status);
    }
    if (leftOfMinute() > 15_000) return;
    await page.waitForTimeout(leftOfMinute() + 500);
  }
}

// Each leads to an address no other check opens. A page that is already in the edge cache is served over the limit
// too, as it is to a real visitor.
const CHANGES: [path: string, change: (page: Page) => Promise<unknown>, param: [string, string]][] =
  [
    [
      '/flows',
      (page) => page.locator('select[name="sector"]').selectOption('45'),
      ['sector', '45'],
    ],
    [
      '/contracts',
      async (page) => {
        await page.locator('.table-search input[name="q"]').fill('лимит');
        await page.locator('.table-search input[name="q"]').press('Enter');
      },
      ['q', 'лимит'],
    ],
  ];

for (const [path, change, [name, value]] of CHANGES) {
  test.describe(`${path} over the limit`, () => {
    // The browser reports each refused answer: the data of the transition, then the page.
    const refused = 'Failed to load resource: the server responded with a status of 429 ()';
    // `page.request` checks the certificate of the local server itself.
    test.use({ knownErrors: [refused, refused], ignoreHTTPSErrors: true });

    test('says so and when to try again, on a transition and on a direct visit', async ({
      page,
    }) => {
      test.slow(); // it may wait for a new minute, twice
      await open(page, path);
      await useUpBudget(page);

      await change(page);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Твърде много заявки');
      await expect(page).toHaveURL(
        (url) => url.pathname === path && url.searchParams.get(name) === value,
      );
      await expect(page.getByRole('main')).toContainText(WAIT);
      await expect(page).toHaveTitle('Твърде много заявки — СИГМА');

      await useUpBudget(page);
      expect((await page.goto(page.url()))!.status()).toBe(429);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Твърде много заявки');
      await expect(page.getByRole('main')).toContainText(WAIT);
      await expectAccessible(page);
    });
  });
}
