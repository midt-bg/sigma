import { expectAccessible } from './axe';
import { expect, open, test } from './visitor';

test('the menu opens and leads to another page', async ({ page }) => {
  await open(page, '/');
  const toggle = page.getByRole('button', { name: 'Меню', exact: true });
  const menu = page.getByRole('navigation', { name: 'Главна навигация' });
  await expect(menu).toBeHidden();
  await toggle.tap();
  await expect(menu).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  await menu.getByRole('link', { name: 'Договори' }).tap();
  await expect(page).toHaveURL('/contracts');
  await expect(page).toHaveTitle('Договори — СИГМА');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Договори');
  await expect(page.locator('.contract-row')).toHaveCount(15);
  await expect(menu).toBeHidden();
});

test('the menu works with the keyboard alone', async ({ page }) => {
  await open(page, '/');
  const toggle = page.getByRole('button', { name: 'Меню', exact: true });
  const menu = page.getByRole('navigation', { name: 'Главна навигация' });
  const close = menu.getByRole('button', { name: 'Затвори менюто' });

  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(close).toBeFocused();
  await expectAccessible(page);
  // Focus stays in the open menu: one step back from its first control is its last.
  await page.keyboard.press('Shift+Tab');
  await expect(menu.getByRole('link', { name: 'Методология' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(toggle).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(close).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL('/methodology');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Методология');
});
