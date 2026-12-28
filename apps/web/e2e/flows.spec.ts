import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { expectAccessible } from './axe';
import { expect, open, test } from './visitor';

// The paths of a citizen through the records of scripts/seed.sql (three contracts of 2022) and e2e/seed.sql
// (one of 2010, sixteen of 2024, 105 of 2020), all invented.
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

// The Worker renders the page for the canonical query: parameters in alphabetical order, unknown ones dropped
// (workers/cache-key.ts). The browser has the address as it was typed. Fields that followed it made React throw the
// finished HTML away and build the page again (error 418), which fails every check here as an error in the console.
for (const [name, address, fields] of [
  ['as the filter writes it', FILTERED, FILTERED_SORTED],
  ['in alphabetical order', FILTERED_SORTED, FILTERED_SORTED],
  ['with a parameter the site does not know', 'year=2022&utm_source=letter', 'year=2022'],
] as const)
  test(`the address of a filtered list ${name} opens the same list`, async ({ page }) => {
    const html = await openFiltered(page, `/contracts?${address}`);
    expect(await hiddenFields(page, html), 'fields from the server').toBe(fields);
    expect(await hiddenFields(page), 'fields from React').toBe(fields);
    await expect(page).toHaveURL(`/contracts?${address}`);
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

test('the pages of the list hold every contract once, and the last one only the rest', async ({
  page,
}) => {
  await open(page, '/contracts');
  const pager = page.getByRole('navigation', { name: 'Навигация по страници' });
  const next = pager.getByRole('link', { name: 'Следваща' });
  const seen: string[] = [];
  for (let n = 1; n <= 9; n += 1) {
    if (n > 1) await next.click();
    await expect(pager).toContainText(`Страница ${n} от 9`);
    // 125 contracts, 15 a page.
    await expect(titles(page)).toHaveCount(n < 9 ? 15 : 5);
    seen.push(
      ...(await titles(page).evaluateAll((links) => links.map((a) => a.getAttribute('href')!))),
    );
  }
  expect(new Set(seen).size).toBe(125);
  await expect(next).toHaveCount(0);
  await expect(pager.getByText('Следваща')).toHaveAttribute('aria-disabled', 'true');

  await pager.getByRole('link', { name: 'Предишна' }).click();
  await expect(pager).toContainText('Страница 8 от 9');
  await expect(titles(page)).toHaveCount(15);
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

for (const width of [320, 375, 760, 1280])
  test(`a contract without a value leads to its parties and their lists at ${width} px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    const main = page.getByRole('main');
    const fits = async () => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
      await expectAccessible(page);
    };
    const parties = [
      ['институцията', 'Община Празна', '/authorities/999000401', '/contracts?authority=999000401'],
      ['изпълнителя', 'ТЕСТ ПРАЗНА ООД', '/companies/999000410', '/contracts?bidder=999000410'],
    ] as const;
    for (const [role, name, profile, list] of parties) {
      await open(page, '/contracts/e2e-05');
      // The numbers are in the name of the link, and the zero is said to be of the contracts with a value.
      const all = main.getByRole('link', {
        name: new RegExp(`^→ Всички договори на ${role} \\(0 договора със стойност, 0\\s€\\)$`),
      });
      await expect(all).toHaveAttribute('href', list);
      await fits();
      const party = main
        .getByRole('region', { name: 'Възложител и изпълнител' })
        .getByRole('link', { name, exact: true });
      await party.focus();
      await page.keyboard.press('Enter');

      await expect(page).toHaveURL(profile);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(name);
      await expect(main.locator('dl').first()).toContainText('в списъка е 1: 1 без стойност');
      const contracts = main.getByRole('region', { name: 'Договори', exact: true });
      await expect(contracts).toContainText('1 запис, от тях 0 договора със стойност');
      await expect(contracts.getByRole('link', { name: /обект 5$/ }).first()).toBeVisible();
      await fits();
      await contracts.getByRole('link', { name: /Виж всички/ }).focus();
      await page.keyboard.press('Enter');

      await expect(page).toHaveURL(list);
      await expect(titles(page)).toHaveCount(1);
    }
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
