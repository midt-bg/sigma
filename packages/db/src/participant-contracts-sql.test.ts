import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { d1FromSqlite } from '@sigma/test-support';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCompany, getParticipantContracts } from './queries/details';

// A company with contracts of its own that is also named in groups (#250). The real migrations, precompute and
// queries; every name is invented. „ТЕСТ АЛФА“ has two contracts of its own, one won together with „ТЕСТ БЕТА“,
// and is a party to a framework agreement with it.

const root = resolve(import.meta.dirname, '../../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const migrationDir = 'packages/db/migrations';

const ALPHA = 'eik:999000014';
const BETA = 'eik:999000021';
const DELTA = 'eik:999000039';
const GROUP = 'name:тест алфа еоод; тест бета оод';
const PARTIES = 'name:тест бета оод; тест алфа еоод';

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  for (const name of readdirSync(resolve(root, migrationDir))
    .filter((name) => name.endsWith('.sql'))
    .sort())
    db.exec(read(`${migrationDir}/${name}`));
  db.exec(`
    INSERT INTO authorities (id, name, bulstat) VALUES ('auth:1', 'Община Тест', '1');
    INSERT INTO tenders (id, source_id, title, authority_id, status, procedure_type, cpv_code)
      VALUES ('t:1', 'T-1', 'Тестова поръчка', 'auth:1', 'awarded', 'открита процедура', '45000000');
    INSERT INTO bidders (id, name, eik_normalized, eik_valid, kind) VALUES
      ('${ALPHA}', '„ТЕСТ АЛФА“ ЕООД', '999000014', 1, 'company'),
      ('${BETA}', 'ТЕСТ БЕТА ООД', '999000021', 1, 'company'),
      ('${DELTA}', 'ТЕСТ ДЕЛТА АД', '999000039', 1, 'company'),
      ('${GROUP}', 'ТЕСТ АЛФА ЕООД; ТЕСТ БЕТА ООД', NULL, 0, 'consortium'),
      ('${PARTIES}', 'ТЕСТ БЕТА ООД; ТЕСТ АЛФА ЕООД', NULL, 0, 'framework_parties');
    INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, value_flag, amount_eur, signing_value_eur, framework) VALUES
      ('own-1', 't:1', '${ALPHA}', 1000, 'EUR', '2025-01-10', 'ok', 1000, 1000, 0),
      ('own-2', 't:1', '${ALPHA}', 2000, 'EUR', '2025-02-10', 'ok', 2000, 2000, 0),
      ('delta-1', 't:1', '${DELTA}', 500, 'EUR', '2025-02-11', 'ok', 500, 500, 0),
      ('joint-1', 't:1', '${GROUP}', 70000, 'EUR', '2025-03-10', 'ok', 70000, 70000, 0),
      ('joint-2', 't:1', '${GROUP}', 0, 'EUR', '2025-04-10', 'ok', NULL, NULL, 0),
      ('agreement', 't:1', '${PARTIES}', 0, 'EUR', '2025-05-10', 'ok', NULL, 900000, 2);`);
  db.exec(read('scripts/precompute.sql'));
});

afterEach(() => db.close());

const joint = async (bidder: string) =>
  (await getParticipantContracts(d1FromSqlite(db), bidder)).items.map((c) => [c.id, c.valueEur]);

describe('joint contracts of a company', () => {
  it('lists them apart from its own, whose count and sum they do not enter', async () => {
    expect(await joint(ALPHA)).toEqual([
      ['joint-2', null], // a missing value stays missing
      ['joint-1', 70000],
    ]);
    expect(await getCompany(d1FromSqlite(db), ALPHA)).toMatchObject({ contracts: 2, wonEur: 3000 });
    // Without contracts of its own the company has the same list, and still no sum.
    expect(await joint(BETA)).toHaveLength(2);
    expect(await getCompany(d1FromSqlite(db), BETA)).toMatchObject({ contracts: 0, wonEur: 0 });
    expect(await getParticipantContracts(d1FromSqlite(db), DELTA)).toMatchObject({
      items: [],
      joint: 0,
      agreements: 0,
      page: 1,
      pageCount: 1,
    });
  });

  it('keeps the agreement of a group in the list, marked, and out of the number of joint contracts', async () => {
    // The group also signs a framework agreement, so its kind stays 'consortium'.
    db.exec(`INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, value_flag, amount_eur, signing_value_eur, framework)
      VALUES ('group-agreement', 't:1', '${GROUP}', 0, 'EUR', '2025-06-10', 'ok', NULL, 500000, 2),
             ('group-order', 't:1', '${GROUP}', 300, 'EUR', '2025-07-10', 'ok', 300, 300, 1)`);
    const list = await getParticipantContracts(d1FromSqlite(db), ALPHA);
    expect(list).toMatchObject({ joint: 3, agreements: 1 });
    expect(
      list.items.map((c) => [c.id, c.frameworkAgreement, c.valueEur, c.frameworkCeilingEur]),
    ).toEqual([
      ['group-order', false, 300, null], // an order under an agreement is performed like any contract
      ['group-agreement', true, null, 500000],
      ['joint-2', false, null, null],
      ['joint-1', false, 70000, null],
    ]);
  });

  it('keeps the rows of a group the daily refresh has since recognised as parties to an agreement', async () => {
    // As refresh-slice.sql does it: the contracts are agreements now, the kind changes, and consortium_members
    // waits for the next precompute.
    db.exec(`UPDATE contracts SET framework = 2, amount_eur = NULL, signing_value_eur = 70000 WHERE bidder_id = '${GROUP}';
      UPDATE bidders SET kind = 'framework_parties' WHERE id = '${GROUP}'`);
    const list = await getParticipantContracts(d1FromSqlite(db), BETA);
    expect(list).toMatchObject({ joint: 0, agreements: 2 });
    expect(list.items.map((c) => [c.id, c.authorityId, c.frameworkCeilingEur])).toEqual([
      ['joint-2', 'auth:1', 70000],
      ['joint-1', 'auth:1', 70000],
    ]);
  });

  it('says which values are not the ones submitted', async () => {
    const marks = async (flag: string) => {
      db.exec(`UPDATE contracts SET value_flag = '${flag}' WHERE id = 'joint-1'`);
      const { items } = await getParticipantContracts(d1FromSqlite(db), ALPHA);
      const { valueReplaced, valueUnverified } = items.find((c) => c.id === 'joint-1')!;
      return { valueReplaced, valueUnverified };
    };
    expect(await marks('ok')).toEqual({ valueReplaced: false, valueUnverified: false });
    expect(await marks('value_suspect')).toEqual({ valueReplaced: true, valueUnverified: false });
    expect(await marks('value_low')).toEqual({ valueReplaced: false, valueUnverified: true });
  });

  it('gives a long list in pages that together hold every contract once', async () => {
    // With the two already there: 250 contracts, several of them on the same day.
    db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 248)
      INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, value_flag, amount_eur)
      SELECT 'many-' || n, 't:1', '${GROUP}', n, 'EUR', date('2024-01-01', '+' || (n / 7) || ' days'), 'ok', n FROM seq`);
    const at = (page?: number) => getParticipantContracts(d1FromSqlite(db), ALPHA, page);
    const pages = [await at(), await at(2), await at(3)];
    expect(pages.map((p) => [p.page, p.items.length])).toEqual([
      [1, 100],
      [2, 100],
      [3, 50],
    ]);
    for (const p of pages) expect(p).toMatchObject({ joint: 250, pageCount: 3, pageSize: 100 });
    const items = pages.flatMap((p) => p.items);
    expect(new Set(items.map((c) => c.id)).size).toBe(250);
    const dates = items.map((c) => c.signedAt!);
    expect(dates).toEqual([...dates].sort().reverse());
    // A page after the last is the last one, as in the other lists.
    expect(await at(99)).toEqual(pages[2]);
    // A list that ends exactly with a page has no empty page after it.
    db.exec("DELETE FROM contracts WHERE id LIKE 'many-%' AND CAST(substr(id, 6) AS INTEGER) > 98");
    expect(await at(2)).toMatchObject({ page: 1, pageCount: 1, joint: 100 });
  });

  it('starts from the index on the company, so a company in no group costs no rows', async () => {
    const d1 = d1FromSqlite(db);
    const prepare = vi.spyOn(d1, 'prepare');
    await getParticipantContracts(d1, DELTA);
    expect(prepare).toHaveBeenCalledTimes(1);
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${prepare.mock.calls[0]![0]}`)
      .all(DELTA)
      .map((step) => String(step.detail));
    expect(plan[0]).toBe('SEARCH m USING INDEX idx_consortium_members_bidder (bidder_id=?)');
    expect(plan.filter((detail) => detail.startsWith('SCAN'))).toEqual([]);
  });
});
