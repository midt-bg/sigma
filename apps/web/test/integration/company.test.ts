import { beforeAll, describe, expect, it } from 'vitest';
import { links, PRODUCTION, useSite } from './site';

const { get, run } = useSite();

// Two invented companies in one group with 130 joint contracts: two pages of the list on their profiles.
const [FIRST, SECOND] = ['999000309', '999000316'];
const TOTAL = 130;

beforeAll(() =>
  run(`INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES
      ('eik:${FIRST}', 'ТЕСТ АЛФА ЕООД', '${FIRST}', '${FIRST}', 1, 'company'),
      ('eik:${SECOND}', 'ТЕСТ БЕТА ООД', '${SECOND}', '${SECOND}', 1, 'company'),
      ('name:test-group', 'ТЕСТ АЛФА ЕООД; ТЕСТ БЕТА ООД', NULL, NULL, 0, 'consortium');
    INSERT INTO company_totals (bidder_id, name, kind, eik, eik_valid, won_eur, contracts, authorities, eu_eur)
      SELECT id, name, kind, eik_normalized, 1, 0, 0, 0, 0 FROM bidders WHERE id IN ('eik:${FIRST}', 'eik:${SECOND}');
    INSERT INTO consortium_members (consortium_id, bidder_id) VALUES
      ('name:test-group', 'eik:${FIRST}'), ('name:test-group', 'eik:${SECOND}');
    WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${TOTAL})
      INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, contract_subject, amount_eur)
      SELECT 'c:joint-' || n, 't-build-01', 'name:test-group', n, 'EUR', '2021-03-15', 'Съвместна позиция ' || n, n
      FROM seq;`),
);

const joint = (html: string) =>
  links(html)
    .filter(({ href }) => href?.startsWith('/contracts/joint-'))
    .map(({ href }) => href);

describe('the joint contracts of a company', () => {
  it('are all reachable by plain links, and each page has an edge copy of its own', async () => {
    const path = `/companies/${FIRST}`;
    const first = await get(path);
    expect(first.status).toBe(200);
    expect(joint(first.body)).toHaveLength(100);
    expect(first.body).toContain(`${TOTAL} договора`);

    const next = links(first.body).find(({ rel }) => rel === 'next')!.href!;
    expect(next).toBe(`${path}?page=2#joint-contracts`);
    const second = await get(next);
    expect(second.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(joint(second.body)).toHaveLength(TOTAL - 100);
    expect(new Set([...joint(first.body), ...joint(second.body)]).size).toBe(TOTAL);
    expect(second.body).toContain(`<link rel="canonical" href="${PRODUCTION}${path}"/>`);
    expect(joint((await get(next)).body)).toEqual(joint(second.body));
    expect((await get(next)).headers.get('X-Edge-Cache')).toBe('HIT');

    // After the last page: the last page. Not a page number: the first, from its own copy.
    expect(joint((await get(`${path}?page=57`)).body)).toEqual(joint(second.body));
    const junk = await get(`${path}?page=abc`);
    expect(junk.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(joint(junk.body)).toEqual(joint(first.body));
  });

  // Last in the file: the table is gone after it.
  it('leave the rest of the profile standing when only their own read fails', async () => {
    await run('DROP TABLE consortium_members');
    const page = await get(`/companies/${SECOND}`);
    expect(page.status).toBe(200);
    expect(page.body).toContain('ТЕСТ БЕТА ООД');
    expect(page.body).toContain('Данните за съвместно изпълнение временно не са налични.');
    expect(joint(page.body)).toEqual([]);
    expect(page.headers.get('X-Sigma-Degraded')).toBe('joint-contracts');
  });
});
