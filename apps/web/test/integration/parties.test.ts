import { beforeAll, describe, expect, it } from 'vitest';
import { SAMPLE } from './records';
import { links, OTHER_HOST, PRODUCTION, useSite } from './site';

const { get, run } = useSite();

// An invented authority and an invented company with three contracts, none with a value: two without one and a
// framework agreement. The rollups have no row for either.
const AUTHORITY = '999000401';
const COMPANY = '999000410';

beforeAll(() =>
  run(`INSERT INTO authorities (id, name, bulstat) VALUES ('auth:${AUTHORITY}', 'Община Празна', '${AUTHORITY}');
    INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES
      ('eik:${COMPANY}', 'ТЕСТ ПРАЗНА ООД', '${COMPANY}', '${COMPANY}', 1, 'company');
    INSERT INTO tenders (id, source_id, title, authority_id, procedure_type) VALUES
      ('t-unpriced', 'TEST-2024-0401', 'Тестова поръчка без стойност', 'auth:${AUTHORITY}', 'Открита процедура');
    INSERT INTO contracts
      (id, tender_id, bidder_id, amount, currency, signed_at, contract_subject, amount_eur, value_flag, framework, signing_value_eur)
    VALUES
      ('c:unpriced-1', 't-unpriced', 'eik:${COMPANY}', 1, 'EUR', '2024-03-01', 'Без стойност 1', NULL, 'value_suspect', 0, NULL),
      ('c:unpriced-2', 't-unpriced', 'eik:${COMPANY}', 1, 'EUR', '2024-03-02', 'Без стойност 2', NULL, 'value_suspect', 0, NULL),
      ('c:unpriced-3', 't-unpriced', 'eik:${COMPANY}', 1, 'EUR', '2024-03-03', 'Споразумение', NULL, 'ok', 2, 70000);`),
);

const textOf = (html: string) =>
  html
    .replace(/<!--.*?-->/g, '')
    .replace(/<[^>]+>/g, '\n')
    .replace(/[\s\u00a0]+/g, ' ');
/** The links from a contract to the lists of its parties' contracts. */
const partyLinks = (html: string) =>
  links(html)
    .filter(({ text }) => text?.startsWith('→ Всички договори'))
    .map(({ href, text }) => [href, text?.replace(/\s+/g, ' ')]);

describe('parties whose contracts have no value', () => {
  it('have profiles that the contract leads to and that lead to every contract', async () => {
    const contract = await get('/contracts/unpriced-1');
    expect(contract.status).toBe(200);
    expect(partyLinks(contract.body)).toEqual([
      [
        `/contracts?authority=${AUTHORITY}`,
        '→ Всички договори на институцията (0 договора със стойност, 0 €)',
      ],
      [
        `/contracts?bidder=${COMPANY}`,
        '→ Всички договори на изпълнителя (0 договора със стойност, 0 €)',
      ],
    ]);

    for (const [profile, list] of [
      [`/authorities/${AUTHORITY}`, `/contracts?authority=${AUTHORITY}`],
      [`/companies/${COMPANY}`, `/contracts?bidder=${COMPANY}`],
    ]) {
      expect(links(contract.body).map(({ href }) => href)).toContain(profile);
      const page = await get(profile!);
      expect(page.status, profile).toBe(200);
      expect(page.headers.get('X-Sigma-Degraded')).toBeNull();
      expect(textOf(page.body)).toContain(
        'в списъка са 3: 2 без стойност и 1 рамково споразумение',
      );
      const hrefs = links(page.body).map(({ href }) => href);
      expect(hrefs, profile).toContain(list);
      for (const n of [1, 2, 3]) expect(hrefs, profile).toContain(`/contracts/unpriced-${n}`);
    }
    // Neither profile leads to a page that is not there.
    for (const profile of [`/authorities/${AUTHORITY}`, `/companies/${COMPANY}`]) {
      const paths = new Set(
        links(/<main[^]*<\/main>/.exec((await get(profile)).body)![0])
          .map(({ href }) => href?.split('#')[0])
          .filter((href) => href?.startsWith('/')),
      );
      expect(paths.size, profile).toBeGreaterThan(4);
      for (const path of paths) expect((await get(path!)).status, `${profile} ${path}`).toBe(200);
    }
    expect((await get('/authorities/999000999')).status).toBe(404);
  });

  it('do not claim 0 € for a ceiling nobody published, nor a share of nothing', async () => {
    const ceiling = (value: string) =>
      run(`UPDATE contracts SET bids_received = 1 WHERE tender_id = 't-unpriced';
        UPDATE contracts SET signing_value_eur = ${value} WHERE id = 'c:unpriced-3'`);
    await ceiling('NULL');
    for (const path of [`/authorities/${AUTHORITY}`, `/companies/${COMPANY}`]) {
      const page = textOf((await get(`${OTHER_HOST}${path}`)).body);
      expect(page, path).toContain('1 · таванът не е известен');
      expect(page, path).not.toMatch(/таван 0 €|0 € от 0 €|\(0%\)/);
    }
    await ceiling('70000');
  });

  it('show no part above its whole while their totals are older than their contracts', async () => {
    // A pair whose totals still count 4 contracts, 5000 €: one record without a value is left in its list.
    const [authority, company] = ['999000402', '999000411'];
    await run(`INSERT INTO authorities (id, name, bulstat) VALUES ('auth:${authority}', 'Община Стара', '${authority}');
      INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES
        ('eik:${company}', 'ТЕСТ СТАРА ООД', '${company}', '${company}', 1, 'company');
      INSERT INTO tenders (id, source_id, title, authority_id, procedure_type) VALUES
        ('t-older', 'TEST-2024-0402', 'Тестова поръчка', 'auth:${authority}', 'Открита процедура');
      INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, amount_eur, value_flag) VALUES
        ('c:older-1', 't-older', 'eik:${company}', 1, 'EUR', '2024-03-01', NULL, 'value_suspect');
      INSERT INTO authority_totals (authority_id, name, spent_eur, contracts, suppliers, avg_eur)
        VALUES ('auth:${authority}', 'Община Стара', 5000, 4, 1, 1250);
      INSERT INTO company_totals (bidder_id, name, kind, eik, eik_valid, won_eur, contracts, authorities)
        VALUES ('eik:${company}', 'ТЕСТ СТАРА ООД', 'company', '${company}', 1, 5000, 4, 1)`);
    for (const path of [`/authorities/${authority}`, `/companies/${company}`]) {
      const page = await get(path);
      expect(page.status, path).toBe(200);
      const text = textOf(page.body);
      expect(text, path).toContain(
        'със стойност по обобщение, което се обновява; сега в списъка е 1, от тях 1 без стойност',
      );
      expect(text, path).toContain(
        '1 запис (по обобщение, което се обновява: 4 договора със стойност)',
      );
      expect(text, path).not.toContain('от тях 4');
      expect(links(page.body).map(({ href }) => href)).toContain('/contracts/older-1');
    }
  });

  // Last in the file: the rollups are empty after it.
  it('and all others keep their numbers while the rollups are empty', async () => {
    const contract = `/contracts/${SAMPLE.id}`;
    const profiles = [`/authorities/${SAMPLE.authority.eik}`, `/companies/${SAMPLE.company.eik}`];
    // The two hosts have edge copies of their own, so the second reading is not a copy of the first.
    const read = async (host: string) => {
      const pages = await Promise.all([contract, ...profiles].map((path) => get(host + path)));
      for (const page of pages) {
        expect(page.status).toBe(200);
        expect(page.headers.get('X-Edge-Cache')).toBe('MISS');
      }
      return {
        parties: partyLinks(pages[0]!.body),
        facts: pages
          .slice(1)
          .map(({ body }) => textOf(/<dl class="facts"[^]*?<\/dl>/.exec(body)![0])),
      };
    };
    const before = await read(OTHER_HOST);
    expect(before.parties).toHaveLength(2);
    for (const facts of before.facts) expect(facts).toMatch(/Брой договори [1-9]/);

    await run('DELETE FROM authority_totals; DELETE FROM company_totals;');
    expect(await read(PRODUCTION)).toEqual(before);
  });
});
