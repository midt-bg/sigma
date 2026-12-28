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
  (await getParticipantContracts(d1FromSqlite(db), bidder)).map((c) => [c.id, c.valueEur]);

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
    expect(await joint(DELTA)).toEqual([]);
  });

  it('leaves out a group the daily refresh has since recognised as parties to an agreement', async () => {
    // As refresh-slice.sql does it: the kind changes, and consortium_members waits for the next precompute.
    db.exec(`UPDATE bidders SET kind = 'framework_parties' WHERE id = '${GROUP}'`);
    expect(
      db.prepare('SELECT COUNT(*) AS n FROM consortium_members WHERE bidder_id = ?').get(ALPHA),
    ).toEqual({ n: 1 });
    expect(await joint(ALPHA)).toEqual([]);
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
