import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect } from './visitor';

/** The site aims at WCAG 2.1 AA (docs/accessibility.md); the checks of 2.2 AA are on as well. */
const STANDARDS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

export interface KnownDefect {
  rule: string;
  element: string;
  /** Every defective element, once each: the address of a link, the text of anything else. */
  names: string[];
}

/**
 * Fails on every serious or critical axe defect of the page as it is now, unless it is one of the known ones. The
 * known elements are named one by one, so another element of the same kind fails too. All of them have to be there:
 * once one is fixed the check fails, so that its name is deleted and cannot hide a new defect.
 */
export async function expectAccessible(page: Page, known: KnownDefect[] = []) {
  const { violations } = await new AxeBuilder({ page }).withTags(STANDARDS).analyze();
  const defects: string[] = [];
  const left = known.flatMap(({ rule, element, names }) =>
    names.map((name) => ({ rule, element, name })),
  );
  for (const { id, impact, help, nodes } of violations) {
    if (impact !== 'serious' && impact !== 'critical') continue;
    for (const { target, html, failureSummary } of nodes) {
      // The site has no frames and no shadow roots, so the last part of the target is the whole selector.
      const expected = await page.locator(String(target.at(-1))).evaluate(
        (el, { rule, left }) => {
          const name = el.getAttribute('href') ?? el.textContent;
          return left.findIndex((d) => d.rule === rule && d.name === name && el.matches(d.element));
        },
        { rule: id, left },
      );
      if (expected >= 0) left.splice(expected, 1);
      else defects.push(`${id} (${impact}): ${help}\n${html}\n${failureSummary}`);
    }
  }
  expect(defects, 'serious or critical accessibility defects').toEqual([]);
  expect(left, 'known defects that are gone: delete them from e2e/pages.ts').toEqual([]);
}
