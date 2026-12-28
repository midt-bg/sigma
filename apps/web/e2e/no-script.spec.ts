import { expect, test } from './visitor';

// The server sends the whole page, so everything here has to work before, or without, any script.
test.use({ javaScriptEnabled: false });

test('without JavaScript the filter and the pages of the list work', async ({ page }) => {
  await page.goto('/contracts');
  const rows = page.locator('.contract-row');
  await expect(rows).toHaveCount(15);
  const first = await rows.first().textContent();
  await page.getByRole('link', { name: 'Следваща' }).click();
  await expect(page.locator('.paging-status')).toContainText('Страница 2 от 9');
  await expect(rows).toHaveCount(15);
  expect(await rows.first().textContent()).not.toBe(first);

  await page.getByRole('checkbox', { name: '2022' }).check();
  await page.getByRole('button', { name: 'Покажи резултатите' }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get('year') === '2022');
  await expect(rows).toHaveCount(3);
});

test('without JavaScript every joint contract of a company can be reached', async ({ page }) => {
  await page.goto('/companies/999000145');
  const rows = page.getByRole('region', { name: 'Съвместно изпълнение' }).locator('tbody tr');
  await expect(rows).toHaveCount(100);
  await page.getByRole('link', { name: 'Следваща' }).click();
  await expect(rows).toHaveCount(5);
  // The oldest one, at the very end.
  await rows.last().getByRole('link', { name: 'Поддръжка на детски площадки, обект 1' }).click();
  await expect(page).toHaveURL('/contracts/e2e-joint-001');
});

test('without JavaScript the menu and the search work on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto('/');
  await page
    .getByRole('navigation', { name: 'Главна навигация' })
    .getByRole('link', { name: 'Договори' })
    .click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Договори');

  await page.getByRole('banner').getByRole('link', { name: 'Търсене' }).click();
  await page.getByRole('main').getByRole('searchbox').fill('микроскопи');
  await page.getByRole('main').getByRole('button', { name: 'Търси' }).click();
  await expect(page.locator('a.result')).toHaveCount(1);
  await expect(page.locator('a.result')).toContainText(
    'Доставка на микроскопи за училищна лаборатория',
  );
});
