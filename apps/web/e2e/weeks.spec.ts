import { expect, open, test } from './visitor';

const menu = { name: 'Главна навигация' };

test('the menu leads to the weeks, and a week to its contracts, with the keyboard alone', async ({
  page,
}) => {
  await open(page, '/');
  await page.getByRole('navigation', menu).getByRole('link', { name: 'Седмици' }).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL('/weeks');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    'Обществените поръчки по седмици',
  );
  await expect(
    page.getByRole('navigation', menu).getByRole('link', { name: 'Седмици' }),
  ).toHaveAttribute('aria-current', 'page');

  await page.locator('main a[href="/weeks/2020-W20"]').focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL('/weeks/2020-W20');
  await expect(page).toHaveTitle('Седмица 20, 2020 — седмичен отчет — СИГМА');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Седмица 20, 2020');
  // Seven contracts, 98 to 104: the framework agreement has no value, the smallest one is flagged.
  const section = (name: string) =>
    page.locator('section').filter({ has: page.getByRole('heading', { name, exact: true }) });
  await expect(section('Най-големи договори').locator('tbody tr')).toHaveCount(6);
  await expect(section('Най-големи възложители').locator('tbody tr')).toHaveCount(1);
  await expect(section('По дни').locator('tbody tr')).toHaveCount(8);

  const contract = section('Най-големи договори').getByRole('link', { name: /обект 102$/ });
  await contract.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL('/contracts/e2e-joint-102');
});

test('the weeks beside the open one are a click away, also where nothing was signed', async ({
  page,
}) => {
  await open(page, '/weeks/2021-W10');
  await expect(page.getByRole('heading', { level: 2 }).first()).toHaveText(
    'Няма договори през тази седмица',
  );
  const others = page.getByRole('navigation', { name: 'Други седмици' });
  await others.locator('a[href="/weeks/2021-W09"]').click();
  await expect(page).toHaveURL('/weeks/2021-W09');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Седмица 9, 2021');
});

test('a week that does not exist or is not covered is not found', async ({
  baseURL,
  playwright,
}) => {
  const request = await playwright.request.newContext({ baseURL, ignoreHTTPSErrors: true });
  for (const iso of ['2021-W53', '2020-W00', '2020-W54', '2019-W52', '2199-W01', 'x']) {
    const answer = await request.get(`/weeks/${iso}`);
    expect(answer.status(), iso).toBe(404);
    expect(answer.headers()['x-robots-tag'], iso).toBe('noindex');
  }
  await request.dispose();
});

test('the link to the weeks is in the menu at every width, on one row with the others', async ({
  page,
}) => {
  await open(page, '/');
  const nav = page.getByRole('navigation', menu);
  const weeks = nav.getByRole('link', { name: 'Седмици' });
  for (const width of [320, 375, 760, 1061, 1140, 1141, 1280, 1380, 1381])
    await test.step(`${width} px`, async () => {
      await page.setViewportSize({ width, height: 800 });
      const toggle = page.getByRole('button', { name: 'Меню', exact: true });
      if (await toggle.isVisible()) {
        await toggle.click();
        await expect(weeks).toBeInViewport({ ratio: 1 });
        await page.keyboard.press('Escape');
        await expect(nav).toBeHidden();
      } else {
        await expect(weeks).toBeInViewport({ ratio: 1 });
        const tops = await nav
          .locator('a')
          .evaluateAll((all) =>
            all.filter((a) => a.checkVisibility()).map((a) => a.getBoundingClientRect().top),
          );
        expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(5);
      }
    });
});
