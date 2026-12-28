import type { Page } from '@playwright/test';
import { expectAccessible } from './axe';
import { expect, open, test } from './visitor';

// The real limiter of the Worker (AGG_RATE_LIMITER in wrangler.jsonc): 30 uncached pages a minute for one address.
const WAIT = 'Твърде много отворени страници за кратко време. Опитай пак след минута.';

const MINUTE = 60_000;
const minuteOf = (time: number) => Math.floor(time / MINUTE);
let asked = 0;

/** Leaves the visitor over the limit for the next 15 seconds at least. The budget is counted by the clock's minute,
 *  so only a refusal asked for and received within one minute says that this minute's budget is gone. When too
 *  little of the minute is left, the next one's is used up too. */
async function useUpBudget(page: Page) {
  for (;;) {
    const before = Date.now();
    // An address nobody asked for, or the edge cache answers and nothing is counted.
    const answer = await page.request.get(`/companies.data?q=rate${(asked += 1)}`);
    const after = Date.now();
    expect([200, 429]).toContain(answer.status());
    if (answer.status() !== 429 || minuteOf(before) !== minuteOf(after)) continue;
    const left = MINUTE - (after % MINUTE);
    if (left > 15_000) return;
    await page.waitForTimeout(left + 500);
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
      // The search goes by itself once the typing settles. Enter on top of it can make a second refused request.
      (page) => page.locator('.table-search input[name="q"]').fill('лимит'),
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
