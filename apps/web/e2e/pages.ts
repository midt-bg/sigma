import type { KnownDefect } from './axe';

// As packages/db/src/queries/identity.ts builds it. The person is invented, from scripts/seed.sql.
export const PERSON_PATH = `/persons/${Buffer.from('ИВАН ПЕТРОВ ТЕСТОВ|ОБЩИНА ПРИМЕР').toString('base64url')}`;

export interface SitePage {
  path: string;
  /** Accessibility defects the page has today, by the width it was scanned at. */
  axe?: Record<number, KnownDefect[]>;
  /** The one element that makes the page scroll sideways today, by width: its selector and its whole text. */
  wide?: Record<number, { element: string; text: string }>;
}

/**
 * The pages the checks open, each with records on it where the invented data has any. The two detail pages of the
 * plans, `/plans/tender/:tenderId` and `/plans/item/:itemId`, are not covered: the invented data has no plans.
 *
 * A defect found by a check is not switched off for the whole site: it is written here, on its page, with the
 * element and the cause.
 */
export const PAGES: SitePage[] = [
  { path: '/' },
  { path: '/contracts' },
  { path: '/contracts/e2e-01' },
  { path: '/authorities' },
  { path: '/authorities/999000155' },
  // One contract, without a value.
  { path: '/authorities/999000401' },
  { path: '/companies' },
  { path: '/companies/999000113' },
  { path: '/companies/999000410' },
  { path: '/search?q=доставка' },
  { path: '/conflicts?include=outside' },
  { path: '/conflicts/methodology' },
  { path: '/conflicts/company/999000113' },
  { path: PERSON_PATH },
  { path: '/plans' },
  { path: '/analytics' },
  { path: '/competition' },
  { path: '/flows' },
  { path: '/network' },
  { path: '/map' },
  { path: '/trends' },
  { path: '/weeks' },
  // A framework agreement and a flagged value beside five ordinary ones.
  { path: '/weeks/2020-W20' },
  // A week without a contract.
  { path: '/weeks/2021-W10' },
  { path: '/methodology' },
  { path: '/accessibility' },
  { path: '/privacy' },
  { path: '/impressum' },
];
