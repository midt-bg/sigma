import { expectAccessible } from './axe';
import { PAGES } from './pages';
import { expect, open, test } from './visitor';

// 1280 is the computer; the others are phones and both sides of the two breakpoints most styles change at.
const LAYOUT_WIDTHS = [320, 375, 601, 759, 760, 1280];
const AXE_WIDTHS = [1280, 375];

// Colours halfway through a transition are not the colours a visitor reads.
test.use({ contextOptions: { reducedMotion: 'reduce' } });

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
        if (cause) {
          expect(
            await pageWidth(),
            'known defect that is gone: delete it from e2e/pages.ts',
          ).toBeGreaterThan(width);
          // Without its known cause the page has to fit, so the entry hides nothing else.
          await page.locator(cause).evaluateAll((elements) => {
            for (const element of elements) (element as HTMLElement).style.whiteSpace = 'normal';
          });
        }
        expect(await pageWidth(), `width of the page on a ${width} px screen`).toBeLessThanOrEqual(
          width,
        );
      });
  });
}
