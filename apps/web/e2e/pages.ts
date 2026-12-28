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
 * Every kind of page with an address of its own, each with records on it where the invented data has any.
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
  { path: '/companies' },
  { path: '/companies/999000113' },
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
  { path: '/methodology' },
  { path: '/accessibility' },
  { path: '/privacy' },
  { path: '/impressum' },
];
