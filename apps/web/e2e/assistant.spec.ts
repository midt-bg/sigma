import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expectAccessible } from './axe';
import { expect, open, test } from './visitor';

// These run against the second server of playwright.config.ts, the one with the assistant on: the real route,
// tools, database and screen, with a provider of our own (provider.mjs). The other checks see the site without the
// assistant; the last ones here are about the difference and call both.
const LABEL = 'AI асистент (BgGPT) · числата са от публичната база на СИГМА';
const READY = 'Кои възложители имат договори за най-голяма стойност?';
const NAME = 'Асистент';
const REPORT = 'Възложители по стойност';
const PROVIDER = 'http://127.0.0.1:5275';
/** The first server: the same build as released, without the assistant. */
const RELEASED = 'https://localhost:5273';
const opener = (page: Page) => page.getByRole('button', { name: NAME, exact: true });
/** What is on the screen, without the words for a screen reader below it. */
const turnsOf = (place: Locator) => place.locator('.assistant-turns > li');
/** The page is a part of its own, which React takes over a moment after the header that `open` waits for. */
async function ask(place: Locator, question: string) {
  await place.getByRole('textbox', { name: 'Твоят въпрос' }).fill(question);
  await expect(place.getByRole('button', { name: 'Попитай' })).toBeEnabled();
  await place.getByRole('textbox', { name: 'Твоят въпрос' }).press('Enter');
}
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
  await expect(panel(page).getByText(LABEL)).toBeVisible();

  // The link, the close button, then the first ready question.
  for (let i = 0; i < 3; i++) await page.keyboard.press('Tab');
  await expect(panel(page).getByRole('button', { name: READY })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel(page).getByRole('heading', { name: REPORT })).toBeVisible();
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
    await expect(turnsOf(panel(page)).getByText('Справката е готова.')).toBeVisible();
    await ask(panel(page), 'Мълчи');
    await expect(panel(page).getByRole('button', { name: 'Опитай отново' })).toBeVisible();
    // The label stays while the conversation scrolls under it.
    await expect(panel(page).getByText(LABEL)).toBeInViewport({ ratio: 1 });
    const body = panel(page).locator('.assistant-dock-body');
    expect(await body.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    expect(await overflow(page)).toBe(0);
    await expectAccessible(page);

    await panel(page).getByRole('link', { name: 'На цяла страница' }).click();
    await expect(page).toHaveURL('/assistant');
    await expect(panel(page)).toBeHidden();
    // The conversation goes on from the panel.
    const main = page.getByRole('main');
    await expect(turnsOf(main)).toHaveCount(2);
    await expect(main.getByRole('heading', { name: REPORT })).toBeVisible();
    await ask(main, 'Кой купува най-много?');
    await expect(turnsOf(main).getByText('Справката е готова.')).toHaveCount(2);
    // A sticky box may lose a part of a pixel at the edge of the screen.
    await expect(main.getByText(LABEL)).toBeInViewport({ ratio: 0.99 });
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

test('the label stays in view with the form and the reports, and never over the focus', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await open(page, '/assistant');
  const main = page.getByRole('main');
  /** Scrolls through the whole page and returns every place where a part of the assistant is in view and a part
   *  of the label is not. */
  const scrollThrough = () =>
    page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const bad: string[] = [];
      let seen = 0;
      for (let y = 0; y <= document.documentElement.scrollHeight - innerHeight; y += 10) {
        window.scrollTo(0, y);
        const whole = box('.assistant');
        if (whole.bottom <= 0 || whole.top >= innerHeight) continue;
        seen += 1;
        const { top, bottom } = box('.assistant-label');
        // A sticky box may lose a part of a pixel at the edge of the screen.
        if (top < -1 || bottom > innerHeight + 1) bad.push(`${y}: ${top}–${bottom}`);
      }
      return { bad, seen };
    });
  const empty = await scrollThrough();
  expect(empty.bad).toEqual([]);
  expect(empty.seen).toBeGreaterThan(20);

  const labelBottom = () =>
    main.getByText(LABEL).evaluate((el) => el.getBoundingClientRect().bottom);
  await main.getByRole('button', { name: READY }).click();
  const turn = turnsOf(main);
  await expect(turn.getByText('Справката е готова.')).toBeAttached();
  await expect(turn).toBeInViewport();
  expect(await turn.evaluate((el) => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(
    await labelBottom(),
  );
  const answered = await scrollThrough();
  expect(answered.bad).toEqual([]);
  expect(answered.seen).toBeGreaterThan(empty.seen);

  // Backwards from the end of the page: the button, the field, the report and the ready questions.
  await page.locator('footer a').first().focus();
  const reached: string[] = [];
  for (let i = 0; i < 40 && reached.length < 7; i++) {
    await page.keyboard.press('Shift+Tab');
    const focused = await page.evaluate(() => {
      const el = document.activeElement!;
      const { top, bottom } = el.getBoundingClientRect();
      return { tag: el.closest('.assistant') ? el.tagName : '', top, bottom };
    });
    if (focused.tag !== 'BUTTON' && focused.tag !== 'INPUT') continue;
    reached.push(focused.tag);
    expect(focused.top, `control ${i}`).toBeGreaterThanOrEqual(await labelBottom());
    expect(focused.bottom, `control ${i}`).toBeLessThanOrEqual(640);
  }
  expect(reached).toEqual(['BUTTON', 'INPUT', ...Array(5).fill('BUTTON')]);
});

for (const width of [375, 1024])
  test(`the label stays in view in the text version at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    await open(page, '/assistant');
    await page.locator('.a11y-tools__button').click();
    await page.locator('.a11y__item--textonly button').click();
    await expect(page.locator('html')).toHaveClass(/a11y-textonly/);
    const main = page.getByRole('main');
    await main.getByRole('button', { name: READY }).click();
    await expect(turnsOf(main).getByText('Справката е готова.')).toBeAttached();
    for (const part of ['h3', 'table', 'form']) {
      await main.locator(part).last().scrollIntoViewIfNeeded();
      await expect(main.getByText(LABEL)).toBeInViewport({ ratio: 0.99 });
    }

    await page.getByRole('link', { name: 'Методология' }).first().click();
    await opener(page).click();
    await panel(page).getByRole('textbox').scrollIntoViewIfNeeded();
    await expect(panel(page).getByText(LABEL)).toBeInViewport({ ratio: 0.99 });
  });

test('a question goes to the model, the database and back, and leaves no trace in the browser', async ({
  page,
}) => {
  await open(page, '/assistant');
  await page.waitForLoadState('networkidle');
  const state = () =>
    page.evaluate(() =>
      JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie, location.href]),
    );
  const before = await state();
  const requests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    expect(decodeURIComponent(url.href)).not.toContain('Кой възложител');
    // React Router asks for the routes of the links that have appeared, by their paths alone.
    if (url.pathname !== '/__manifest') requests.push(`${request.method()} ${url.pathname}`);
  });
  const main = page.getByRole('main');
  await main.getByRole('textbox', { name: 'Твоят въпрос' }).fill('Кой възложител е първи?');
  await main.getByRole('button', { name: 'Попитай' }).click();
  const turn = turnsOf(main);
  await expect(turn.getByText('Справката е готова.')).toBeVisible();
  await expect(turn.locator('[aria-busy]')).toHaveAttribute('aria-busy', 'false');
  await expect(turn).toHaveCount(1);

  // A figure of the model's own is held back; those of the report come from the database.
  await expect(turn.getByText('Изречение с число извън справка не се показва.')).toBeVisible();
  await expect(turn).not.toContainText('138 договора');
  await expect(turn).not.toContainText('12 млн');

  // The report whose references were wrong is not shown, and neither is anything of the work inside.
  await expect(turn.getByRole('heading')).toHaveText([REPORT]);
  expect(await turn.innerHTML()).not.toMatch(/SELECT|run_sql|emit_report|Грешна/);

  // The figures are those of the site's own page.
  const first = turn.getByRole('table').first().getByRole('row').nth(1);
  const [name, value, contracts] = await first
    .getByRole('cell')
    .or(first.getByRole('rowheader'))
    .allInnerTexts();
  const link = first.getByRole('link');
  await expect(link).toHaveAttribute('href', /^\/authorities\/\d{9}$/);
  await expect(turn.locator('.totals')).toContainText(value!);
  await expect(turn.locator('.totals')).toContainText(contracts!);
  await expect(turn.locator('.facts')).toContainText(name!);
  await expect(turn.locator('.ranked-bars li')).not.toHaveCount(0);
  await expect(turn.locator('.flow-scroll svg')).toBeVisible();
  await expect(turn.getByRole('table')).toHaveCount(3);
  await expect(turn.locator('.callout')).toContainText('Метод');

  // The text of the model: a page of the site, another site by its name, and nothing that runs.
  await expect(turn.getByRole('link', { name: 'методологията' })).toHaveAttribute(
    'href',
    '/methodology',
  );
  await expect(turn.getByText('портала (example.org) и това.')).toBeVisible();
  await expect(turn.locator('img, script, [href^="javascript"]')).toHaveCount(0);

  expect(requests).toEqual(['POST /assistant/chat']);
  expect(await state()).toBe(before);

  await link.click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(name!);
  await expect(page.getByRole('main')).toContainText(value!);
});

test('„Спри“ stops the model too, and the question can be asked again', async ({ page }) => {
  await open(page, '/assistant');
  const main = page.getByRole('main');
  const question = 'Чакай, докато не те спра';
  const abandoned = async () => (await page.request.get(`${PROVIDER}/abandoned`)).json();
  await ask(main, question);
  await expect(turnsOf(main).getByText('Започвам отговора.')).toBeVisible();
  await expect(main.locator('[aria-busy]')).toHaveAttribute('aria-busy', 'true');
  expect(await abandoned()).not.toContain(question);

  // The next question waits, in the field.
  await main.getByRole('textbox').fill('следващ');
  await page.keyboard.press('Enter');
  await expect(turnsOf(main)).toHaveCount(1);
  await expect(main.getByRole('textbox')).toHaveValue('следващ');

  await main.getByRole('button', { name: 'Спри' }).focus();
  await page.keyboard.press('Enter');
  await expect(turnsOf(main).getByText('Ти спря отговора.')).toBeVisible();
  await expect(turnsOf(main).getByText('Започвам отговора.')).toBeVisible();
  await expect(main.getByRole('textbox')).toBeFocused();
  await expect.poll(abandoned).toContain(question);

  await main.getByRole('button', { name: 'Опитай отново' }).click();
  await expect(main.getByRole('button', { name: 'Спри' })).toBeVisible();
  await expect(turnsOf(main)).toHaveCount(1);
});

test('closing the page stops the model', async ({ page, context }) => {
  await open(page, '/assistant');
  const question = 'Чакай, докато не затворя страницата';
  await ask(page.getByRole('main'), question);
  await expect(turnsOf(page.getByRole('main')).getByText('Започвам отговора.')).toBeVisible();
  await page.close();
  await expect
    .poll(async () => (await context.request.get(`${PROVIDER}/abandoned`)).json())
    .toContain(question);
});

test('a failure of the model is said in plain words and does not end the conversation', async ({
  page,
}) => {
  await open(page, '/assistant');
  const main = page.getByRole('main');
  const last = turnsOf(main).last();
  for (const [question, note] of [
    ['Откажи', 'Асистентът временно не е достъпен.'],
    ['Мълчи', 'Асистентът не стигна до отговор.'],
  ] as const) {
    await ask(main, question);
    await expect(last.locator('.assistant-asked')).toContainText(question);
    await expect(last.locator('.assistant-status')).toContainText(note);
    await expect(last.getByRole('button', { name: 'Опитай отново' })).toBeVisible();
    await expect(last).not.toContainText('internal detail');
  }
  await ask(main, 'Кой купува най-много?');
  await expect(last.getByRole('heading', { name: REPORT })).toBeVisible();
  await expect(main.getByRole('button', { name: 'Опитай отново' })).toHaveCount(0);
});

test.describe('a stream that breaks off', () => {
  test.use({ knownErrors: ['Failed to load resource: net::ERR_INCOMPLETE_CHUNKED_ENCODING'] });

  test('keeps what has come and says that it is not all', async ({ page }) => {
    await open(page, '/assistant');
    await ask(page.getByRole('main'), 'Прекъсни');
    const turn = turnsOf(page.getByRole('main'));
    await expect(turn.locator('.assistant-status')).toContainText(
      'Връзката прекъсна, преди отговорът да завърши.',
    );
    await expect(turn).toContainText('Започвам отговора.');
    await expect(turn.getByRole('button', { name: 'Опитай отново' })).toBeVisible();
  });
});

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  test('the button is a link to the page, which says what it needs and sends nothing', async ({
    page,
  }) => {
    await page.goto('/');
    await page.getByRole('link', { name: NAME, exact: true }).click();
    await expect(page).toHaveURL('/assistant');
    await expect(page.getByText(LABEL)).toBeVisible();
    // Playwright does not look for text inside <noscript>.
    await expect(page.locator('noscript .callout')).toContainText(
      'Асистентът работи само с JavaScript',
    );
    const main = page.getByRole('main');
    await expect(main.getByRole('button', { name: 'Попитай' })).toBeDisabled();
    await main.getByRole('textbox', { name: 'Твоят въпрос' }).fill('тест');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL('/assistant');
  });
});

test('the assistant changes no security header', async ({
  playwright,
  baseURL,
  extraHTTPHeaders,
}) => {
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
  expect(response.headers()['cache-control']).toContain('no-store');
});

const assets = resolve(import.meta.dirname, '../build/client/assets');
/** The file of the route /assistant. */
const ROUTE = /^assistant-[\w-]+\.js$/;

/** The files of the build that only the assistant uses: the route and the two parts with all they load, without what
 *  the other pages load. */
function assistantFiles(): string[] {
  const files = readdirSync(assets);
  const mentioned = (text: string) =>
    [...text.matchAll(/["'`](?:\.\/|\/?assets\/)([\w.-]+\.(?:js|css))["'`]/g)].map((m) => m[1]!);
  // React Router lists every page there, with all the files it starts with, and so the route of the assistant too.
  const manifest = files.find((file) => /^manifest-.*\.js$/.test(file))!;
  const pages = new Set(mentioned(readFileSync(resolve(assets, manifest), 'utf8')));
  const found = new Set(
    files.filter((file) => ROUTE.test(file) || /^Assistant(Dock|Page)-.*\.js$/.test(file)),
  );
  for (const file of found)
    if (file.endsWith('.js'))
      for (const next of mentioned(readFileSync(resolve(assets, file), 'utf8')))
        if (!pages.has(next)) found.add(next);
  return [...found].sort();
}

test.describe('without the assistant', () => {
  // The page that is missing.
  test.use({
    knownErrors: ['Failed to load resource: the server responded with a status of 404 ()'],
  });

  test('/assistant is a 404 that loads the route alone, and no other page loads a file of it', async ({
    page,
  }) => {
    const files = assistantFiles();
    for (const part of [ROUTE, /^AssistantDock-/, /^AssistantPage-/, /^Conversation-/, /\.css$/])
      expect(
        files.filter((file) => part.test(file)),
        String(part),
      ).toHaveLength(1);

    let loaded = new Set<string>();
    page.on('request', (request) => loaded.add(new URL(request.url()).pathname.split('/').at(-1)!));
    const loadedOfAssistant = () => files.filter((file) => loaded.has(file));

    // With the assistant on the same two pages load all of them.
    for (const path of ['/methodology', '/assistant']) {
      await open(page, path);
      await page.waitForLoadState('networkidle');
    }
    expect(loadedOfAssistant()).toEqual(files);

    loaded = new Set();
    await open(page, `${RELEASED}/methodology`);
    await page.waitForLoadState('networkidle');
    await expect(page.getByText(NAME, { exact: true })).toHaveCount(0);
    expect(loaded.size).toBeGreaterThan(5);
    expect(loadedOfAssistant()).toEqual([]);

    loaded = new Set();
    expect((await page.goto(`${RELEASED}/assistant`))!.status()).toBe(404);
    await page.waitForLoadState('networkidle');
    await expect(page.getByText(NAME, { exact: true })).toHaveCount(0);
    await expect(page.getByText(LABEL)).toHaveCount(0);
    expect(loaded.size).toBeGreaterThan(5);
    // The one file allowed: React Router loads the module of the matched route also when its loader answers 404.
    // It holds the title and the address of the page's own file, and nothing of the answers, reports or panel.
    const route = files.find((file) => ROUTE.test(file))!;
    expect(loadedOfAssistant()).toEqual([route]);
    const code = readFileSync(resolve(assets, route), 'utf8');
    expect(code.match(/[а-я][^`'"]*/gi)).toEqual(['Асистент — СИГМА']);
    expect(code.length).toBeLessThan(2000);
  });
});

test('a question to the site without the assistant is refused, and nothing answers instead', async ({
  playwright,
  extraHTTPHeaders,
}) => {
  const request = await playwright.request.newContext({
    extraHTTPHeaders,
    ignoreHTTPSErrors: true,
  });
  const response = await request.post(`${RELEASED}/assistant/chat`, {
    data: { messages: [{ id: '1', role: 'user', parts: [{ type: 'text', text: 'въпрос' }] }] },
  });
  expect(response.status()).toBe(503);
  expect(await response.json()).toEqual({ error: 'Асистентът все още не е конфигуриран.' });
  await request.dispose();
});
