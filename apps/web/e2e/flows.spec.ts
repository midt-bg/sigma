import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { expectAccessible } from './axe';
import { expect, open, test } from './visitor';

// The paths of a citizen through the records of scripts/seed.sql (three contracts of 2022) and e2e/seed.sql
// (seventeen of 2024, 105 of 2020), all invented.
const MICROSCOPES = 'Доставка на микроскопи за училищна лаборатория';
// Newest first, as the list orders them.
const CONTRACTS_2022 = [
  'Строителен надзор на общински обекти',
  'Консултантски услуги по проект',
  'Доставка на офис оборудване',
];
// The query the year filter leads to, and the same one in alphabetical order.
const FILTERED = 'year=2022&sort=value-desc';
const FILTERED_SORTED = 'sort=value-desc&year=2022';

const titles = (page: Page) => page.locator('.contract-row .title');

test('search finds the one contract with the word and opens it', async ({ page }) => {
  await open(page, '/');
  const search = page.locator('.smart-search--hero');
  await search.getByRole('combobox', { name: 'Търсене' }).fill('микроскопи');
  await search.getByRole('button', { name: 'Намери' }).click();

  await expect(page).toHaveURL(
    (url) => url.pathname === '/search' && url.searchParams.get('q') === 'микроскопи',
  );
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('микроскопи');
  const results = page
    .getByRole('region', { name: 'Договори' })
    .getByRole('link', { name: MICROSCOPES });
  await expect(results).toHaveCount(1);
  await results.click();
  await expect(page).toHaveURL('/contracts/e2e-01');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(MICROSCOPES);
});

test('search says so when nothing matches', async ({ page }) => {
  await open(page, '/search?q=няматакавадума');
  await expect(page.getByRole('main')).toContainText('Нищо не намерихме за „няматакавадума“');
});

test('a filter narrows the list and goes into the address', async ({ page }) => {
  await open(page, '/contracts');
  await expect(titles(page)).toHaveCount(15);
  await expect(page.locator('#results')).toContainText('Намерени 125 договора');

  const year = page.getByRole('group', { name: 'Година' }).getByRole('checkbox', { name: '2022' });
  // click, not check: the box follows the address, so it is ticked only once the filtered list has arrived.
  await year.click();
  await expect(page).toHaveURL(`/contracts?${FILTERED}`);
  await expect(year).toBeChecked();
  await expect(titles(page)).toHaveText(CONTRACTS_2022);
  await expect(page.locator('#results')).toContainText('Намерени 3 договора');
});

/** Opens the list of 2022 and returns the HTML the server sent for it. */
async function openFiltered(page: Page, address: string) {
  const html = await (await open(page, address)).text();
  await expect(
    page.getByRole('group', { name: 'Година' }).getByRole('checkbox', { name: '2022' }),
  ).toBeChecked();
  await expect(titles(page)).toHaveText(CONTRACTS_2022);
  await expect(page.locator('#results')).toContainText('Намерени 3 договора');
  return html;
}

/** The filters the search form of the list repeats as hidden fields: in the page as it is now, or in `html`. */
const hiddenFields = (page: Page, html?: string) =>
  page.evaluate((source) => {
    const root =
      source === undefined ? document : new DOMParser().parseFromString(source, 'text/html');
    const fields = root.querySelectorAll<HTMLInputElement>('.table-search input[type="hidden"]');
    return [...fields].map(({ name, value }) => `${name}=${value}`).join('&');
  }, html);

test.describe('the address of a filtered list', () => {
  // The Worker renders the page for the address with its parameters in alphabetical order (workers/cache-key.ts),
  // here `sort` before `year`. The search form of the list repeats them as hidden fields in the order of the
  // address (ListControls.tsx), so the browser expects another order than it received, and React drops the
  // finished HTML and builds the page again (error 418). What the visitor ends up with is right.
  test.use({
    knownErrors: [
      'Error: Minified React error #418; visit https://react.dev/errors/418?args[]=HTML&args[]= for the full message or use the non-minified dev environment for full errors and additional helpful warnings.',
    ],
  });

  test('opens the same list with the filter ticked', async ({ page }) => {
    const html = await openFiltered(page, `/contracts?${FILTERED}`);
    // The cause of the known error: one order from the server, another from React. Without this difference the
    // error has another cause, although its text is the same.
    expect(await hiddenFields(page, html), 'fields from the server').toBe(FILTERED_SORTED);
    await expect.poll(() => hiddenFields(page), 'fields from React').toBe(FILTERED);
  });
});

test.describe('the address of a filtered list with the known cause taken away', () => {
  // `route.fetch` checks the certificate of the local server itself.
  test.use({ ignoreHTTPSErrors: true });

  // The answer of the server, changed only in the order of the hidden fields before React sees it. Any error left
  // has another cause, which the known error above would hide: the browser reports only the first difference.
  test('opens without an error', async ({ page }) => {
    await page.route(`**/contracts?${FILTERED}`, async (route) => {
      const response = await route.fetch();
      const html = await response.text();
      const form = html.slice(html.indexOf('class="table-search"')).split('</form>')[0];
      const fields = form.match(/<input[^>]*type="hidden"[^>]*>/g) ?? [];
      const body = html.replace(
        form,
        form.replace(fields.join(''), [...fields].reverse().join('')),
      );
      await route.fulfill({ response, body });
    });
    const html = await openFiltered(page, `/contracts?${FILTERED}`);
    expect(await hiddenFields(page, html), 'fields as sent to React').toBe(FILTERED);
  });
});

// The same list without the cause, so without any error: a difference between the server and the browser that has
// another cause fails here.
test('the address of a filtered list in alphabetical order opens it without an error', async ({
  page,
}) => {
  const html = await openFiltered(page, `/contracts?${FILTERED_SORTED}`);
  expect(await hiddenFields(page, html), 'fields from the server').toBe(FILTERED_SORTED);
  await expect.poll(() => hiddenFields(page), 'fields from React').toBe(FILTERED_SORTED);
});

test('the CSV holds the contracts of the filtered list', async ({ page }) => {
  await open(page, '/contracts?year=2022');
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Изтегли CSV' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('sigma-contracts.csv');

  const [header, ...rows] = (await readFile(await file.path(), 'utf8')).trim().split('\n');
  expect(header).toContain('subject');
  expect(rows).toHaveLength(3);
  for (const title of CONTRACTS_2022)
    expect(
      rows.filter((row) => row.includes(title)),
      title,
    ).toHaveLength(1);
  const supervision = rows.find((row) => row.includes('Строителен надзор'));
  for (const value of ['Община Пример', 'АЛФА СТРОЙ ООД', '999000113', '429000'])
    expect(supervision).toContain(value);
});

test('the list has a second page with the next contracts, and a way back', async ({ page }) => {
  await open(page, '/contracts');
  const pager = page.getByRole('navigation', { name: 'Навигация по страници' });
  await expect(pager).toContainText('Страница 1 от 9');
  await expect(titles(page)).toHaveCount(15);
  const first = await titles(page).allTextContents();

  await pager.getByRole('link', { name: 'Следваща' }).click();
  await expect(pager).toContainText('Страница 2 от 9');
  await expect(titles(page)).toHaveCount(15);
  const second = await titles(page).allTextContents();
  expect(second).toContain(MICROSCOPES);
  expect(new Set([...first, ...second]).size).toBe(30);

  await pager.getByRole('link', { name: 'Предишна' }).click();
  await expect(pager).toContainText('Страница 1 от 9');
  await expect(titles(page)).toHaveText(first);
});

test('a contract opens from the list with its parties, value and annex', async ({ page }) => {
  await open(page, '/contracts?sort=date-asc&year=2024');
  await page.getByRole('link', { name: MICROSCOPES }).click();

  await expect(page).toHaveURL('/contracts/e2e-01');
  await expect(page).toHaveTitle(`${MICROSCOPES} — СИГМА`);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1 })).toHaveText(MICROSCOPES);
  // 110 000 BGN when signed, 121 000 after the annex.
  await expect(main).toContainText(/При сключване56\sхил\.\s€Текуща стойност62\sхил\.\s€/);
  await expect(main).toContainText('увеличение на количеството с два микроскопа');
  await expect(main.getByRole('link', { name: 'БЕТА КОНСУЛТ ЕООД' }).first()).toHaveAttribute(
    'href',
    '/companies/999000120',
  );

  await main.getByRole('link', { name: 'Община Пример' }).first().click();
  await expect(page).toHaveURL('/authorities/999000155');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Община Пример');
});

test('a company with contracts of its own also shows the ones it won in a group', async ({
  page,
}) => {
  await open(page, '/companies/999000113');
  const main = page.getByRole('main');
  // One contract of 2022 and five of 2024 are its own; the group's contract is not among them.
  const facts = main.locator('dl').first();
  await expect(facts).toContainText(/Брой договори\s*6(?!\d)/);
  const joint = main.getByRole('region', { name: 'Съвместно изпълнение', exact: true });
  await expect(joint).toContainText('индивидуален дял от тях не е установен');

  const jump = facts.getByRole('link', { name: '1 договор', exact: true });
  await jump.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL('/companies/999000113#joint-contracts');
  await expect(joint).toBeInViewport();

  const table = joint.getByRole('table', { name: 'Договори за съвместно изпълнение' });
  await expect(table.getByRole('row')).toHaveCount(2);
  await expect(table).toContainText('АЛФА СТРОЙ ООД; ГАМА ИНВЕСТ АД');
  await table.getByRole('link', { name: 'Ремонт на покриви, обект 14' }).click();
  await expect(page).toHaveURL('/contracts/e2e-14');
});

for (const width of [320, 1280])
  test(`the joint contracts of a company have pages that work with the keyboard at ${width} px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await open(page, '/companies/999000145');
    const main = page.getByRole('main');
    // The agreement is in the list of 105 and not in the number of joint contracts.
    const facts = main.locator('dl').first();
    await expect(facts.getByRole('link', { name: '104 договора', exact: true })).toBeVisible();
    await expect(facts).toContainText('извън този брой: 1 рамково споразумение');
    const joint = main.getByRole('region', { name: 'Съвместно изпълнение', exact: true });
    const rows = joint.locator('tbody tr');
    await expect(joint).toContainText('Показани са 1–100 от 105.');
    await expect(rows).toHaveCount(100);
    await expect(rows.nth(0)).toContainText(/10\sхил\.\s€\s*заменена с прогнозната/);
    await expect(rows.nth(1)).toContainText('стойността в източника изглежда грешна');
    await expect(rows.nth(2)).toContainText(/рамково споразумение[^]*таван\s90\sхил\.\s€/);
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth);
    expect(await fits()).toBeLessThanOrEqual(width);
    await expectAccessible(page);

    const pager = joint.getByRole('navigation', { name: 'Навигация по страници' });
    await pager.getByRole('link', { name: 'Следваща' }).focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/companies/999000145?page=2#joint-contracts');
    await expect(pager).toContainText('Страница 2 от 2');
    await expect(rows).toHaveCount(5);
    // The reader stays at the list: its heading has the focus, on the screen.
    const heading = joint.getByRole('heading', { name: 'Съвместно изпълнение' });
    await expect(heading).toBeFocused();
    await expect(heading).toBeInViewport();
    expect(await fits()).toBeLessThanOrEqual(width);
    await expectAccessible(page);

    // The address alone opens the same page.
    await page.reload();
    await expect(rows).toHaveCount(5);
    await pager.getByRole('link', { name: 'Предишна' }).press('Enter');
    await expect(pager).toContainText('Страница 1 от 2');
    await expect(rows).toHaveCount(100);
  });

test('the search works with the keyboard alone', async ({ page }) => {
  await open(page, '/');
  const field = page.locator('.smart-search--hero').getByRole('combobox', { name: 'Търсене' });
  const focused = () => field.evaluate((element) => element === document.activeElement);
  // The bar for accessibility, the skip links and the menu come first.
  for (let stops = 0; stops < 40 && !(await focused()); stops += 1)
    await page.keyboard.press('Tab');
  await expect(field).toBeFocused();

  await page.keyboard.type('микроскоп');
  const option = page.getByRole('option', { name: MICROSCOPES });
  await expect(option).toBeVisible();
  await expectAccessible(page);
  await page.keyboard.press('ArrowDown');
  await expect(option).toHaveAttribute('aria-selected', 'true');
  await expect(field).toHaveAttribute('aria-activedescendant', (await option.getAttribute('id'))!);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL('/contracts/e2e-01');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(MICROSCOPES);
});
