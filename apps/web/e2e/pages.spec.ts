import { expectAccessible } from './axe';
import { PAGES } from './pages';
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
