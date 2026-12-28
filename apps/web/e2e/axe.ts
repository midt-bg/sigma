import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect } from './visitor';

/** The site aims at WCAG 2.1 AA (docs/accessibility.md); the checks of 2.2 AA are on as well. */
const STANDARDS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

export interface KnownDefect {
  rule: string;
  /** The defective elements. The same rule on any other element of the page still fails. */
  element: string;
}

/**
 * Fails on every serious or critical axe defect of the page as it is now. A known defect has to be there: once it
 * is fixed the check fails too, so that its entry is deleted and cannot hide a new one.
 */
export async function expectAccessible(page: Page, known: KnownDefect[] = []) {
  const { violations } = await new AxeBuilder({ page }).withTags(STANDARDS).analyze();
  const defects: string[] = [];
  const found = new Set<KnownDefect>();
  for (const { id, impact, help, nodes } of violations) {
    if (impact !== 'serious' && impact !== 'critical') continue;
    for (const { target, html, failureSummary } of nodes) {
      // The site has no frames and no shadow roots, so the last part of the target is the whole selector.
      const element = page.locator(String(target.at(-1)));
      let expected: KnownDefect | undefined;
      for (const defect of known)
        if (
          defect.rule === id &&
          (await element.evaluate((el, css) => el.matches(css), defect.element))
        )
          expected = defect;
      if (expected) found.add(expected);
      else defects.push(`${id} (${impact}): ${help}\n${html}\n${failureSummary}`);
    }
  }
  expect(defects, 'serious or critical accessibility defects').toEqual([]);
  expect(
    known.filter((defect) => !found.has(defect)),
    'known defects that are gone: delete them from e2e/pages.ts',
  ).toEqual([]);
}
