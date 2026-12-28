import type { KnownDefect } from './axe';

// As packages/db/src/queries/identity.ts builds it. The person is invented, from scripts/seed.sql.
const person = Buffer.from('ИВАН ПЕТРОВ ТЕСТОВ|ОБЩИНА ПРИМЕР').toString('base64url');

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
  { path: '/companies' },
  { path: '/companies/999000113' },
  { path: '/search?q=доставка' },
  {
    path: '/conflicts?include=outside',
    // WCAG 2.2, 2.5.8: the button that explains a label is 23.2 px high instead of 24, and on a phone another
    // link or button is too close to it. The height comes from `.chip` in app/styles/components.css.
    // The link to the company in a card is 23 px high in Liberation Sans, the font of these checks, and as close to
    // its neighbours. In some other fonts, Noto Sans for one, it passes.
    axe: {
      375: [
        { rule: 'target-size', element: 'button.chip', names: ['дял на свързано лице'] },
        { rule: 'target-size', element: '.entity-list > li > a', names: ['/companies/999000120'] },
      ],
    },
  },
  { path: '/conflicts/methodology' },
  { path: '/conflicts/company/999000113' },
  {
    path: `/persons/${person}`,
    // WCAG 2.2, 2.5.8: a contract on the time line is a link 2 px high (`.time-procurement` in
    // app/styles/consistency.css), and on a phone neighbouring contracts are closer than 24 px.
    axe: {
      375: [
        {
          rule: 'target-size',
          element: 'a.time-procurement',
          names: ['/contracts/e2e-06', '/contracts/e2e-12'],
        },
      ],
    },
  },
  { path: '/plans' },
  { path: '/analytics' },
  { path: '/competition' },
  { path: '/flows' },
  { path: '/network' },
  { path: '/map' },
  { path: '/trends' },
  {
    path: '/methodology',
    // The label „при налична стойност след изменение“ in the table of sources is wider than a 320 px screen:
    // `.flag` in app/styles/components.css never wraps (white-space: nowrap).
    wide: { 320: { element: 'td .flag', text: 'при налична стойност след изменение' } },
  },
  { path: '/accessibility' },
  { path: '/privacy' },
  { path: '/impressum' },
];
