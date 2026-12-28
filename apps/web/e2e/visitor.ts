import { test as base, type Page } from '@playwright/test';

export { expect } from '@playwright/test';

let visitors = 0;

/**
 * Every check is a visitor of its own. The Worker's rate limits count per address and are on here as they are in
 * production, so checks from one address would throttle each other. The addresses are from the range reserved
 * for documentation; in production Cloudflare sets this header and a visitor cannot.
 *
 * An uncaught script error, or anything the browser reports as an error (a script the CSP refuses, a failed
 * file), fails the check it happened in. An error the site is known to have goes into `knownError` of the one
 * check that meets it, with its cause; once it is gone the check fails, so that the entry is deleted.
 */
export const test = base.extend<{ knownError: string; cleanConsole: void }>({
  knownError: ['', { option: true }],
  extraHTTPHeaders: async ({}, use, testInfo) => {
    visitors += 1;
    await use({
      'CF-Connecting-IP': `2001:db8:${testInfo.workerIndex.toString(16)}:${visitors.toString(16)}::1`,
    });
  },
  cleanConsole: [
    async ({ page, knownError }, use) => {
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(String(error)));
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
      });
      await use();
      const known = errors.filter((error) => knownError !== '' && error.includes(knownError));
      base
        .expect(
          errors.filter((error) => !known.includes(error)),
          'errors in the browser console',
        )
        .toEqual([]);
      if (knownError !== '')
        base.expect(known, 'known error that is gone: delete it from the check').not.toEqual([]);
    },
    { auto: true },
  ],
});

/**
 * Opens a page and waits until React has taken it over. The server sends finished HTML, so a button is visible
 * before its handler exists; a click in between is lost and the check would fail at random. React marks every
 * element it owns with a `__reactProps$…` key.
 */
export async function open(page: Page, path: string) {
  const response = await page.goto(path);
  base.expect(response?.status(), path).toBe(200);
  await page.waitForFunction(() => {
    const header = document.querySelector('.site-header');
    return header !== null && Object.keys(header).some((key) => key.startsWith('__reactProps$'));
  });
}
