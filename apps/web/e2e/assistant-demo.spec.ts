import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { expectAccessible } from './axe';
import { expect, open, test } from './visitor';

// These run against the second server of playwright.config.ts, the one with the assistant demo on. The other
// checks see the site without it; the last two here are about the difference and call both.
const BANNER = 'Демо режим (примерни данни) — без реални AI заявки и без изпращане на данни навън';
const READY = 'Кои възложители имат договори за най-голяма стойност?';
const NAME = 'Асистент (демо)';
/** The first server: the same build as released, without the demo. */
const RELEASED = 'https://localhost:5273';
const opener = (page: Page) => page.getByRole('button', { name: NAME });
const panel = (page: Page) => page.getByRole('dialog', { name: NAME });

// Colours halfway through a transition are not the colours a visitor reads.
test.use({ contextOptions: { reducedMotion: 'reduce' } });

const overflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('the panel works with the keyboard alone', async ({ page }) => {
  await open(page, '/methodology');
  await opener(page).focus();
  await page.keyboard.press('Enter');
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByRole('heading', { name: NAME })).toBeFocused();
  await expect(panel(page).getByText(BANNER)).toBeVisible();

  // The link, the close button, then the first ready question.
  for (let i = 0; i < 3; i++) await page.keyboard.press('Tab');
  await expect(panel(page).getByRole('button', { name: READY })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(
    panel(page).getByRole('heading', { name: 'Възложители по стойност на договорите' }),
  ).toBeVisible();
  await expect(panel(page).locator('[aria-live="polite"]')).toContainText('Отговор 1.');

  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
  await expect(opener(page)).toBeFocused();
});

for (const width of [320, 375, 760, 1280]) {
  test(`the panel and the page fit and are accessible at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await open(page, '/methodology');
    const phone = width <= 760;

    // The button covers neither the accessibility button nor the one back to the top.
    await page.evaluate(() => window.scrollTo(0, 1500));
    const top = page.getByRole('button', { name: 'Към началото' });
    await expect(top).toBeVisible();
    const boxes = await Promise.all(
      [opener(page), top, page.locator('.a11y-tools__button')].map(
        async (el) => (await el.boundingBox())!,
      ),
    );
    const mine = boxes[0]!;
    for (const other of boxes.slice(1))
      expect(
        mine.x + mine.width <= other.x ||
          other.x + other.width <= mine.x ||
          mine.y + mine.height <= other.y ||
          other.y + other.height <= mine.y,
        'the floating buttons do not touch',
      ).toBe(true);

    await opener(page).click();
    await expect(panel(page)).toBeVisible();
    if (phone) expect(await panel(page).boundingBox()).toEqual({ x: 0, y: 0, width, height: 800 });
    else {
      const box = (await panel(page).boundingBox())!;
      const widget = boxes[2]!;
      expect(box.x + box.width).toBeLessThanOrEqual(widget.x);
      expect(box.y + box.height).toBeLessThanOrEqual(mine.y);
    }
    await panel(page).getByRole('button', { name: READY }).click();
    await panel(page).getByRole('textbox', { name: 'Ваш въпрос' }).fill('Кой е Иван Измисленов?');
    await page.keyboard.press('Enter');
    await expect(
      panel(page).locator('li').getByText('Асистентът не профилира физически лица'),
    ).toBeVisible();
    // The banner stays while the conversation scrolls under it.
    await expect(panel(page).getByText(BANNER)).toBeInViewport({ ratio: 1 });
    const body = panel(page).locator('.assistant-dock-body');
    expect(await body.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    expect(await overflow(page)).toBe(0);
    await expectAccessible(page);

    await panel(page).getByRole('link', { name: 'На цяла страница' }).click();
    await expect(page).toHaveURL('/assistant');
    await expect(panel(page)).toBeHidden();
    const main = page.getByRole('main');
    for (const question of await main.locator('.assistant-demo-questions button').all())
      await question.click();
    await expect(main.locator('.assistant-demo-turns > li')).toHaveCount(5);
    // A sticky box may lose a part of a pixel at the edge of the screen.
    await expect(main.getByText(BANNER)).toBeInViewport({ ratio: 0.99 });
    expect(await overflow(page)).toBe(0);
    await expectAccessible(page);
  });
}

for (const width of [320, 375, 800, 1060]) {
  test(`the open menu covers the button and closes the panel at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 667 });
    await open(page, '/methodology');
    const menu = page.getByRole('button', { name: 'Меню', exact: true });
    const nav = page.getByRole('navigation', { name: 'Главна навигация' });
    /** What a click in the middle of the button of the assistant would reach. */
    const hit = () =>
      page.locator('.assistant-dock-button').evaluate((el) => {
        const { x, y, width, height } = el.getBoundingClientRect();
        const target = document.elementFromPoint(x + width / 2, y + height / 2);
        return target?.closest('.assistant-dock-button, .site-nav, .nav-backdrop')?.classList[0];
      });
    // Until its own code has loaded it is a link, which the button then replaces.
    await expect(opener(page)).toBeVisible();
    expect(await hit()).toBe('assistant-dock-button');

    // On a phone the open panel is modal and the menu is out of reach.
    if (width > 760) {
      await opener(page).click();
      await expect(panel(page)).toBeVisible();
    }
    await menu.click();
    await expect(panel(page)).toBeHidden();
    await expect(page.locator('.nav-backdrop')).toHaveCSS('opacity', '1');
    expect(await hit()).toMatch(/^(site-nav|nav-backdrop)$/);

    // The menu has the keyboard, also after the screen is turned.
    for (const turned of [width, 375, 800]) {
      await page.setViewportSize({ width: turned, height: 667 });
      await expect(panel(page)).toBeHidden();
      let before = '';
      for (const key of ['Tab', 'Tab', 'Shift+Tab']) {
        await page.keyboard.press(key);
        const focused = nav.locator(':focus');
        await expect(focused).toHaveCount(1);
        expect(await focused.innerText()).not.toBe(before);
        before = await focused.innerText();
      }
    }
    await page.keyboard.press('Escape');
    await expect(menu).toBeFocused();

    // And then the panel has it.
    await opener(page).click();
    await expect(panel(page).getByRole('heading', { name: NAME })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(panel(page).getByRole('link', { name: 'На цяла страница' })).toBeFocused();
  });
}

for (const width of [760, 800, 1024]) {
  test(`the panel closes the open menu in the text version at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    await open(page, '/methodology');
    await page.locator('.a11y-tools__button').click();
    await page.locator('.a11y__item--textonly button').click();
    await expect(page.locator('html')).toHaveClass(/a11y-textonly/);
    const menu = page.locator('.nav-toggle');
    // Without the styles nothing covers the button of the assistant.
    await menu.click();
    await expect(menu).toHaveAttribute('aria-expanded', 'true');
    await opener(page).click();
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
    const heading = panel(page).getByRole('heading', { name: NAME });

    // The panel has the keyboard, also after the screen is turned.
    for (const turned of [width, 375]) {
      await page.setViewportSize({ width: turned, height: 667 });
      await heading.focus();
      await page.keyboard.press('Tab');
      await expect(panel(page).getByRole('link', { name: 'На цяла страница' })).toBeFocused();
    }
    await page.keyboard.press('Escape');
    await expect(panel(page)).toBeHidden();

    // And then the menu has it.
    await menu.click();
    await expect(menu).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Tab');
    const nav = page.getByRole('navigation', { name: 'Главна навигация' });
    await expect(nav.locator(':focus')).toHaveCount(1);
  });
}

for (const width of [761, 800, 1060, 1061, 1280])
  test(`the panel leaves the header free at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 667 });
    await open(page, '/methodology');
    await opener(page).click();
    const header = (await page.locator('.site-header').boundingBox())!;
    const box = (await panel(page).boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(header.y + header.height);
    expect(box.height).toBeGreaterThan(400);
  });

test('the panel and the search of the header are never open together', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 667 });
  await open(page, '/methodology');
  await opener(page).click();
  await expect(panel(page)).toBeVisible();
  await page.getByRole('button', { name: 'Търсене', exact: true }).click();
  await expect(panel(page)).toBeHidden();
  const drawer = page.locator('.search-drawer');
  await expect(drawer.locator('input').first()).toBeFocused();

  // Opened with the keyboard, without a click outside the search.
  await opener(page).focus();
  await page.keyboard.press('Enter');
  await expect(panel(page)).toBeVisible();
  await expect(drawer).not.toHaveClass(/is-open/);
  await expect(panel(page).getByRole('heading', { name: NAME })).toBeFocused();
});

test('the banner stays in view with the form and the reports, and never over the focus', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await open(page, '/assistant');
  const main = page.getByRole('main');
  /** Scrolls through the whole page and returns every place where a part of the demo is in view and a part of
   *  the banner is not. */
  const scrollThrough = () =>
    page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const bad: string[] = [];
      let seen = 0;
      for (let y = 0; y <= document.documentElement.scrollHeight - innerHeight; y += 10) {
        window.scrollTo(0, y);
        const demo = box('.assistant-demo');
        if (demo.bottom <= 0 || demo.top >= innerHeight) continue;
        seen += 1;
        const { top, bottom } = box('.assistant-demo-banner');
        // A sticky box may lose a part of a pixel at the edge of the screen.
        if (top < -1 || bottom > innerHeight + 1) bad.push(`${y}: ${top}–${bottom}`);
      }
      return { bad, seen };
    });
  const empty = await scrollThrough();
  expect(empty.bad).toEqual([]);
  expect(empty.seen).toBeGreaterThan(20);

  const bannerBottom = () =>
    main.getByText(BANNER).evaluate((el) => el.getBoundingClientRect().bottom);
  await main.getByRole('button', { name: READY }).click();
  const turn = main.locator('.assistant-demo-turns > li');
  await expect(turn).toBeInViewport();
  expect(await turn.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(
    await bannerBottom(),
  );
  const answered = await scrollThrough();
  expect(answered.bad).toEqual([]);
  expect(answered.seen).toBeGreaterThan(empty.seen);

  // Backwards from the end of the page: the button, the field, the table and the ready questions.
  await page.locator('footer a').first().focus();
  const reached: string[] = [];
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('Shift+Tab');
    const focused = await page.evaluate(() => {
      const el = document.activeElement!;
      const { top, bottom } = el.getBoundingClientRect();
      return { tag: el.closest('.assistant-demo') ? el.tagName : '', top, bottom };
    });
    if (focused.tag !== 'BUTTON' && focused.tag !== 'INPUT') continue;
    reached.push(focused.tag);
    expect(focused.top, `control ${i}`).toBeGreaterThanOrEqual(await bannerBottom());
    expect(focused.bottom, `control ${i}`).toBeLessThanOrEqual(640);
  }
  expect(reached).toEqual(['BUTTON', 'INPUT', ...Array(5).fill('BUTTON')]);
});

test('a question causes no request and leaves no trace', async ({ page }) => {
  await open(page, '/assistant');
  await page.waitForLoadState('networkidle');
  const state = () =>
    page.evaluate(() =>
      JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href]),
    );
  const before = await state();
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  const main = page.getByRole('main');
  for (const question of [
    'Кой сектор е най-голям?',
    'Кой е Иван Измисленов?',
    'Какво е времето?',
  ]) {
    await main.getByRole('textbox', { name: 'Ваш въпрос' }).fill(question);
    await main.getByRole('button', { name: 'Попитай' }).click();
  }
  await main.getByRole('button', { name: READY }).first().click();
  await expect(main.locator('.assistant-demo-turns > li')).toHaveCount(4);
  await page.waitForTimeout(500);
  expect(requests).toEqual([]);
  expect(await state()).toBe(before);
});

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  test('the button is a link to the page, which shows the reports and sends nothing', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('link', { name: NAME }).click();
    await expect(page).toHaveURL('/assistant');
    await expect(page.getByText(BANNER)).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(5);
    const main = page.getByRole('main');
    await expect(main.getByRole('button', { name: 'Попитай' })).toBeDisabled();
    await main.getByRole('textbox', { name: 'Ваш въпрос' }).fill('тест');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/assistant');
  });
});

test('the demo changes no security header', async ({ playwright, baseURL, extraHTTPHeaders }) => {
  const request = await playwright.request.newContext({
    baseURL,
    extraHTTPHeaders,
    ignoreHTTPSErrors: true,
  });
  const NAMES = [
    'content-security-policy',
    'permissions-policy',
    'x-frame-options',
    'referrer-policy',
  ];
  const headers = async (url: string) => {
    const answer = (await request.get(url)).headers();
    return NAMES.map((name) => answer[name]?.replace(/'(nonce|sha256)-[^']+'/g, '$1'));
  };
  // The scripts of a cached page are allowed by hash and each page has its own number of them.
  const unique = (values: (string | undefined)[]) =>
    values.map((value) => value && [...new Set(value.split(' '))].join(' '));
  expect(unique(await headers('/privacy'))).toEqual(unique(await headers(`${RELEASED}/privacy`)));

  const response = await request.get('/assistant');
  expect(response.headers()['x-robots-tag']).toBe('noindex');
});

const assets = resolve(import.meta.dirname, '../build/client/assets');
/** The file of the route /assistant. */
const ROUTE = /^assistant-(?!demo-)[\w-]+\.js$/;

/** The files of the build that only the demo uses: the route and the two parts with all they load, without what
 *  the other pages load. */
function demoFiles(): string[] {
  const files = readdirSync(assets);
  const mentioned = (text: string) =>
    [...text.matchAll(/["'`](?:\.\/|\/?assets\/)([\w.-]+\.(?:js|css))["'`]/g)].map((m) => m[1]!);
  // React Router lists every page there, with all the files it starts with, and so the route of the demo too.
  const manifest = files.find((file) => /^manifest-.*\.js$/.test(file))!;
  const pages = new Set(mentioned(readFileSync(resolve(assets, manifest), 'utf8')));
  const found = new Set(
    files.filter((file) => ROUTE.test(file) || /^AssistantDemo(Dock|Page)-.*\.js$/.test(file)),
  );
  for (const file of found)
    if (file.endsWith('.js'))
      for (const next of mentioned(readFileSync(resolve(assets, file), 'utf8')))
        if (!pages.has(next)) found.add(next);
  return [...found].sort();
}

test.describe('without the demo', () => {
  // The page that is missing.
  test.use({
    knownErrors: ['Failed to load resource: the server responded with a status of 404 ()'],
  });

  test('/assistant is a 404 that loads the route alone, and no other page loads a file of the demo', async ({
    page,
  }) => {
    const files = demoFiles();
    for (const part of [
      ROUTE,
      /^AssistantDemoDock-/,
      /^AssistantDemoPage-/,
      /^Conversation-/,
      /\.css$/,
    ])
      expect(
        files.filter((file) => part.test(file)),
        String(part),
      ).toHaveLength(1);

    let loaded = new Set<string>();
    page.on('request', (request) => loaded.add(new URL(request.url()).pathname.split('/').at(-1)!));
    const loadedOfDemo = () => files.filter((file) => loaded.has(file));

    // With the demo on the same two pages load all of them.
    for (const path of ['/methodology', '/assistant']) {
      await open(page, path);
      await page.waitForLoadState('networkidle');
    }
    expect(loadedOfDemo()).toEqual(files);

    loaded = new Set();
    await open(page, `${RELEASED}/methodology`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByText(NAME)).toHaveCount(0);
    expect(loaded.size).toBeGreaterThan(5);
    expect(loadedOfDemo()).toEqual([]);

    loaded = new Set();
    expect((await page.goto(`${RELEASED}/assistant`))!.status()).toBe(404);
    await page.waitForLoadState('networkidle');
    await expect(page.getByText(NAME)).toHaveCount(0);
    await expect(page.getByText(BANNER)).toHaveCount(0);
    expect(loaded.size).toBeGreaterThan(5);
    // The one file allowed: React Router loads the module of the matched route also when its loader answers 404.
    // It holds the title and the address of the page's own file, and nothing of the answers, reports or panel.
    const route = files.find((file) => ROUTE.test(file))!;
    expect(loadedOfDemo()).toEqual([route]);
    const code = readFileSync(resolve(assets, route), 'utf8');
    expect(code.match(/[а-я][^`'"]*/gi)).toEqual(['Асистент (демо) — СИГМА']);
    expect(code.length).toBeLessThan(2000);
  });
});
