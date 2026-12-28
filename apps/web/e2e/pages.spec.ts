import { expectAccessible } from './axe';
import { PAGES, PERSON_PATH } from './pages';
import { expect, open, test } from './visitor';

// 1280 is the computer; the others are phones and both sides of the two breakpoints most styles change at.
const LAYOUT_WIDTHS = [320, 375, 601, 759, 760, 1280];
const AXE_WIDTHS = [1280, 375];

// Colours halfway through a transition are not the colours a visitor reads.
test.use({ contextOptions: { reducedMotion: 'reduce' } });

// The known defects in pages.ts are the ones these fonts show, so with another font the checks below would fail
// for no visible reason, or miss one.
test('the pages are drawn in the fonts of e2e/fonts.conf', async ({ page }) => {
  await open(page, '/methodology');
  const browser = await page.context().newCDPSession(page);
  await browser.send('DOM.enable');
  await browser.send('CSS.enable');
  const { root } = await browser.send('DOM.getDocument');
  for (const [selector, font] of [
    ['main p:not([class])', 'Liberation Sans'],
    ['main h1', 'Liberation Serif'],
    ['main td .flag', 'Liberation Mono'],
  ] as const) {
    const { nodeId } = await browser.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    const { fonts } = await browser.send('CSS.getPlatformFontsForNode', { nodeId });
    expect(
      // The bold and the italic of a font are listed apart.
      [...new Set(fonts.map(({ familyName }) => familyName))],
      `font of ${selector}; on Linux install the Liberation fonts`,
    ).toEqual([font]);
  }
});

// axe lets a smaller target pass when nothing is near it, so with other records these could fail again.
for (const [path, target] of [
  ['/conflicts?include=outside', '.conflicts-people-table :is(button.chip, .entity-list > li > a)'],
  [PERSON_PATH, '.time-procurement'],
  ['/contracts/e2e-01', 'main :is(.figure-amount a, .external-eik-link)'],
] as const)
  test(`${target} is at least 24 px and apart from the next one`, async ({ page }) => {
    await open(page, path);
    for (const width of [320, 375, 760, 1280])
      await test.step(`${width} px`, async () => {
        await page.setViewportSize({ width, height: 800 });
        const boxes = await page.locator(target).evaluateAll((all) =>
          all.map((element) => {
            const { x, y, right, bottom } = element.getBoundingClientRect();
            return { x, y, right, bottom };
          }),
        );
        expect(boxes.length).toBeGreaterThan(1);
        for (const [i, a] of boxes.entries()) {
          // Layout rounds to 1/64 px.
          expect(a.right - a.x, `width of number ${i + 1}`).toBeGreaterThan(23.98);
          expect(a.bottom - a.y, `height of number ${i + 1}`).toBeGreaterThan(23.98);
          for (const b of boxes.slice(i + 1))
            expect(
              Math.min(a.right, b.right) - Math.max(a.x, b.x) > 0.02 &&
                Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y) > 0.02,
              `number ${i + 1} overlaps another`,
            ).toBe(false);
        }
      });
  });

// Another element over a link takes its clicks, and its own box does not show that.
test('every contract on the time line takes a click on all of its area', async ({ page }) => {
  await open(page, PERSON_PATH);
  for (const width of [320, 375, 760, 1280])
    await test.step(`${width} px`, async () => {
      await page.setViewportSize({ width, height: 800 });
      const marks = await page.locator('.time-procurement').evaluateAll((all) =>
        all.map((element) => {
          element.scrollIntoView({ block: 'center', inline: 'center' });
          const box = element.getBoundingClientRect();
          const track = element.closest('.person-time-track')!.getBoundingClientRect();
          const hit = (x: number, y: number) => element.contains(document.elementFromPoint(x, y));
          const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
          // elementFromPoint looks at whole pixels, and a box between two of them can touch one more.
          const clickable = (from: number, to: number, at: (n: number) => boolean) => {
            let pixels = 0;
            for (let n = Math.floor(from); n < to; n++) if (at(n)) pixels++;
            return { pixels, whole: Math.floor(to - from + 0.02) };
          };
          const line = getComputedStyle(element, '::before');
          return {
            own: element.classList.contains('own'),
            // How far the drawn line starts before the link: there it would open a neighbour.
            lineOutside: box.x - (box.right - parseFloat(line.right) - parseFloat(line.width)),
            atStart: box.x < track.x,
            atEnd: box.right > track.right,
            centre: hit(middle.x, middle.y),
            across: clickable(box.x, box.right, (x) => hit(x, middle.y)),
            down: clickable(box.y, box.bottom, (y) => hit(middle.x, y)),
          };
        }),
      );
      // The records have one on the first day of the axis and one on the last.
      expect(marks.filter((mark) => mark.atStart)).toHaveLength(1);
      expect(marks.filter((mark) => mark.atEnd)).toHaveLength(1);
      expect(marks.some((mark) => mark.own)).toBe(true);
      for (const [i, { centre, across, down, lineOutside }] of marks.entries()) {
        expect(lineOutside, `line of number ${i + 1} outside its link`).toBeLessThanOrEqual(0.05);
        expect(centre, `centre of number ${i + 1}`).toBe(true);
        for (const { pixels, whole } of [across, down]) {
          expect(pixels, `clickable px of number ${i + 1}`).toBeGreaterThanOrEqual(24);
          expect(pixels, `clickable px of number ${i + 1}, whole box`).toBeGreaterThanOrEqual(
            whole,
          );
        }
      }
    });
});

for (const { path, axe = {}, wide = {} } of PAGES) {
  test(`${path} has no serious accessibility defects`, async ({ page }) => {
    await open(page, path);
    for (const width of AXE_WIDTHS)
      await test.step(`${width} px`, async () => {
        await page.setViewportSize({ width, height: 800 });
        await expectAccessible(page, axe[width]);
      });
  });

  test(`${path} does not scroll sideways`, async ({ page }) => {
    await page.setViewportSize({ width: LAYOUT_WIDTHS[0]!, height: 800 });
    await open(page, path);
    const pageWidth = () => page.evaluate(() => document.documentElement.scrollWidth);
    for (const width of LAYOUT_WIDTHS)
      await test.step(`${width} px`, async () => {
        await page.setViewportSize({ width, height: 800 });
        const cause = wide[width];
        let measured = await pageWidth();
        if (cause) {
          expect(
            measured,
            'known defect that is gone: delete it from e2e/pages.ts',
          ).toBeGreaterThan(width);
          // With this one element wrapped, and nothing else changed, the page has to fit. The style is taken back
          // at once, so it cannot hide anything at the next width.
          measured = await page
            .locator(cause.element)
            .and(page.getByText(cause.text, { exact: true }))
            .evaluate((element) => {
              const { style } = element as HTMLElement;
              const before = style.whiteSpace;
              style.whiteSpace = 'normal';
              const fitted = document.documentElement.scrollWidth;
              style.whiteSpace = before;
              return fitted;
            });
        }
        expect(measured, `width of the page on a ${width} px screen`).toBeLessThanOrEqual(width);
      });
  });
}
