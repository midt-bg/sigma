import { expect, it } from 'vitest';
import { links, useSite } from './site';

const { get, env } = useSite();

const TOTALS = [
  'home_totals',
  'company_totals',
  'authority_totals',
  'contract_rollup',
  'facet_counts',
];

// Through the built Worker: a page that says its totals are being refreshed must not outlive the refresh in the
// edge cache, and it is still the whole page.
it('keeps a page without its totals at the edge only briefly', async () => {
  const { DB } = await env();
  await DB.batch(TOTALS.map((table) => DB.prepare(`DELETE FROM ${table}`)));

  for (const [path, words, kept] of [
    ['/', 'Обобщените числа и класациите липсват', '/analytics'],
    ['/companies', 'Обобщението по компании липсва', '/contracts'],
    ['/authorities', 'Обобщението по институции липсва', '/contracts'],
    ['/contracts', 'Броят на договорите по процедура липсва', '/'],
  ] as const) {
    const page = await get(path);
    expect(page.status, path).toBe(200);
    expect(page.headers.get('X-Sigma-Degraded'), path).toBe('data');
    expect(page.body, path).toContain(words);
    expect(page.body, path).not.toContain('Базата е празна');
    expect(
      links(page.body).map(({ href }) => href),
      path,
    ).toContain(kept);

    const data = await get(path === '/' ? '/_root.data' : `${path}.data`);
    expect(data.headers.get('X-Sigma-Degraded'), path).toBe('data');
  }
  // Without its totals the search on the home page still answers.
  expect((await get('/')).body).toMatch(/<input[^>]*name="q"/);
});
