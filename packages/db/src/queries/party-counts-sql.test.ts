import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { d1FromSqlite } from '@sigma/test-support';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAuthoritySupplierTies, getCompanyTies } from './company-ties';
import { listContracts } from './contracts';
import { getAuthority, getCompany, getPartyTotals } from './details';
import { authoritySlug, companySlug } from './identity';

// The numbers of a profile and of the links to it, over the real migrations and precompute. Every name is
// invented. „ТЕСТ ГРУП“ has 4 contracts with a value, 2 without one and a framework agreement: 7 in its list.

const root = resolve(import.meta.dirname, '../../../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const migrationDir = 'packages/db/migrations';

const MIXED = { authorityId: 'auth:000000101', bidderId: 'eik:000000201' };
const UNPRICED = { authorityId: 'auth:000000102', bidderId: 'eik:000000202' };
const ZERO_SUM = { authorityId: 'auth:000000103', bidderId: 'eik:000000203' };
const NO_CONTRACTS = { authorityId: 'auth:000000104', bidderId: 'eik:000000204' };

let sqlite: DatabaseSync;
let db: D1Database;

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  for (const name of readdirSync(resolve(root, migrationDir))
    .filter((name) => name.endsWith('.sql'))
    .sort())
    sqlite.exec(read(`${migrationDir}/${name}`));
  sqlite.exec(`
    INSERT INTO authorities (id, name, bulstat, type_group, settlement, region) VALUES
      ('auth:000000101', 'Община Тест', '000000101', 'община', 'Тестово', 'Тестова'),
      ('auth:000000102', 'Община Празна', '000000102', 'община', 'Празно', 'Тестова'),
      ('auth:000000103', 'Община Нула', '000000103', 'община', 'Нулево', 'Тестова'),
      ('auth:000000104', 'Община Без Договори', '000000104', 'община', NULL, NULL);
    INSERT INTO bidders (id, name, eik_normalized, eik_valid, kind, settlement) VALUES
      ('eik:000000201', 'ТЕСТ ГРУП ЕООД', '000000201', 1, 'company', 'Тестово'),
      ('eik:000000202', 'ТЕСТ ПРАЗНА ООД', '000000202', 1, 'company', NULL),
      ('eik:000000203', 'ТЕСТ НУЛА АД', '000000203', 1, 'company', NULL),
      ('eik:000000204', 'ТЕСТ УЧАСТНИК ООД', '000000204', 1, 'company', NULL);
    INSERT INTO tenders (id, source_id, title, authority_id, status, procedure_type, cpv_code) VALUES
      ('t:1', 'T-1', 'Поръчка 1', 'auth:000000101', 'awarded', 'открита процедура', '45000000'),
      ('t:2', 'T-2', 'Поръчка 2', 'auth:000000101', 'awarded', 'публично състезание', '72000000'),
      ('t:3', 'T-3', 'Поръчка 3', 'auth:000000102', 'awarded', 'открита процедура', '33000000'),
      ('t:4', 'T-4', 'Поръчка 4', 'auth:000000103', 'awarded', 'открита процедура', '33000000');
    INSERT INTO contracts
      (id, tender_id, bidder_id, amount, currency, signed_at, bids_received, eu_funded, value_flag, amount_eur, signing_value, framework)
    VALUES
      ('c:m1', 't:1', 'eik:000000201', 1000, 'EUR', '2024-01-10', 1, 1, 'ok', 1000, 1000, 0),
      ('c:m2', 't:1', 'eik:000000201', 2000, 'EUR', '2024-02-10', 2, 0, 'ok', 2000, 2000, 0),
      ('c:m3', 't:2', 'eik:000000201', 5000, 'EUR', '2024-03-10', 3, 0, 'ok', 5000, 5000, 0),
      ('c:m4', 't:2', 'eik:000000201', 7, 'EUR', '2024-04-10', 4, 0, 'value_low', 7, 7, 0),
      ('c:m5', 't:1', 'eik:000000201', 9, 'EUR', '2024-05-10', 1, 0, 'value_suspect', NULL, NULL, 0),
      ('c:m6', 't:1', 'eik:000000201', 9, 'EUR', '2024-06-10', 1, 0, 'value_suspect', NULL, NULL, 0),
      ('c:m7', 't:1', 'eik:000000201', 90000, 'EUR', '2024-07-10', 1, 0, 'ok', NULL, 90000, 2),
      ('c:u1', 't:3', 'eik:000000202', 9, 'EUR', '2024-05-10', 1, 0, 'value_suspect', NULL, NULL, 0),
      ('c:u2', 't:3', 'eik:000000202', 9, 'EUR', '2024-06-10', 1, 0, 'value_suspect', NULL, NULL, 0),
      ('c:u3', 't:3', 'eik:000000202', 70000, 'EUR', '2024-07-10', 1, 0, 'ok', NULL, 70000, 2),
      ('c:z1', 't:4', 'eik:000000203', 5, 'EUR', '2024-05-10', 1, 0, 'value_low', 5, 5, 0),
      ('c:z2', 't:4', 'eik:000000203', -5, 'EUR', '2024-06-10', 1, 0, 'value_low', -5, -5, 0);`);
  sqlite.exec(read('scripts/precompute.sql'));
  db = d1FromSqlite(sqlite);
});

afterEach(() => sqlite.close());

const totals = async ({ authorityId, bidderId }: typeof MIXED) => [
  await getPartyTotals(db, { authorityId }),
  await getPartyTotals(db, { bidderId }),
];
const both = (contracts: number, valueEur: number) => [
  { contracts, valueEur },
  { contracts, valueEur },
];

describe('getPartyTotals', () => {
  it('counts what the rollups hold, and tells a true zero from a missing row', async () => {
    expect(await totals(MIXED)).toEqual(both(4, 8007));
    expect(await totals(ZERO_SUM)).toEqual(both(2, 0));
    expect(await totals(UNPRICED)).toEqual(both(0, 0));
    expect(await totals(NO_CONTRACTS)).toEqual(both(0, 0));
    // The rollups have a row for a sum of zero, and none for no contract with a value.
    const rows = (table: string, id: string) =>
      sqlite.prepare(`SELECT ${id} AS id, contracts FROM ${table} ORDER BY ${id}`).all();
    expect(rows('company_totals', 'bidder_id')).toEqual([
      { id: MIXED.bidderId, contracts: 4 },
      { id: ZERO_SUM.bidderId, contracts: 2 },
    ]);
    expect(rows('authority_totals', 'authority_id')).toEqual([
      { id: MIXED.authorityId, contracts: 4 },
      { id: ZERO_SUM.authorityId, contracts: 2 },
    ]);
  });
});

describe('the size of the list of a profile', () => {
  it('is the number of rows the list itself holds, beside the summed contracts', async () => {
    const mixed = { contracts: 4, missingValue: 2, frameworkAgreements: 1, listedContracts: 7 };
    expect(await getCompany(db, MIXED.bidderId)).toMatchObject({ ...mixed, wonEur: 8007 });
    expect(await getAuthority(db, MIXED.authorityId)).toMatchObject({ ...mixed, spentEur: 8007 });
    for (const filter of [
      { bidder: companySlug(MIXED.bidderId) },
      { authority: authoritySlug(MIXED.authorityId) },
    ]) {
      const list = await listContracts(db, { ...filter, sort: 'value-desc', pageSize: 50 });
      expect(list.items).toHaveLength(7);
    }
  });

  it('is not the number of rows the profile shows of it', async () => {
    sqlite.exec(`INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, amount_eur)
      VALUES ('c:m8', 't:1', 'eik:000000201', 9, 'EUR', '2024-08-10', NULL),
             ('c:m9', 't:1', 'eik:000000201', 9, 'EUR', '2024-09-10', NULL)`);
    const company = (await getCompany(db, MIXED.bidderId))!;
    expect([company.listedContracts, company.recentContracts.length]).toEqual([9, 7]);
    const authority = (await getAuthority(db, MIXED.authorityId))!;
    expect([authority.listedContracts, authority.recentContracts.length]).toEqual([9, 6]);
  });
});

describe('a profile without a row in the rollups', () => {
  const profile = async ({ authorityId, bidderId }: typeof MIXED) => [
    await getCompany(db, bidderId),
    await getAuthority(db, authorityId),
  ];

  it.each([
    ['contracts with and without a value', MIXED],
    ['a sum of zero', ZERO_SUM],
  ])('has the same numbers counted live: %s', async (_, party) => {
    const rolledUp = await profile(party);
    expect(rolledUp).not.toContain(null);
    sqlite.exec('DELETE FROM company_totals; DELETE FROM authority_totals');
    expect(await profile(party)).toEqual(rolledUp);
  });

  it('has its contracts when none of them has a value, and no sum', async () => {
    const counts = { contracts: 0, missingValue: 2, frameworkAgreements: 1, listedContracts: 3 };
    const [company, authority] = await profile(UNPRICED);
    expect(company).toMatchObject({ ...counts, wonEur: 0, authorities: 0, periodFirst: null });
    expect(authority).toMatchObject({
      ...counts,
      name: 'Община Празна',
      eik: '000000102',
      settlement: 'Празно',
      spentEur: 0,
      suppliers: 0,
      avgEur: 0,
      periodFirst: null,
      frameworkCeilingEur: 70000,
    });
    expect(authority!.recentContracts.map((c) => c.id)).toEqual(['u3', 'u2', 'u1']);
    expect(authority!.procedureMix.map((s) => s.contracts)).toEqual([3]);
  });

  it('takes the main sector from the contracts with a value alone', async () => {
    const live = async (party: typeof MIXED) => {
      const company = (await getCompany(db, party.bidderId))!;
      const { primary_sector } = sqlite
        .prepare(`SELECT * FROM (${await liveSql(party.authorityId)})`)
        .get(party.authorityId) as { primary_sector: string | null };
      return [company.sector?.code ?? null, primary_sector];
    };
    expect(await live(UNPRICED)).toEqual([null, null]);
    sqlite.exec('DELETE FROM company_totals; DELETE FROM authority_totals');
    expect(await live(MIXED)).toEqual(['72', '72']);
  });

  /** The statement getAuthority counts the totals with: its sector is not on the profile. */
  async function liveSql(authorityId: string): Promise<string> {
    const prepare = vi.spyOn(db, 'prepare');
    await getAuthority(db, authorityId);
    const sql = prepare.mock.calls.map(([q]) => q).find((q) => q.includes('AS primary_sector'))!;
    prepare.mockRestore();
    return sql;
  }

  it('is there without any contract, and is not made up for an id nobody has', async () => {
    const none = { contracts: 0, missingValue: 0, frameworkAgreements: 0, listedContracts: 0 };
    expect(await profile(NO_CONTRACTS)).toEqual([
      expect.objectContaining(none),
      expect.objectContaining(none),
    ]);
    expect(await profile({ authorityId: 'auth:000000999', bidderId: 'eik:000000999' })).toEqual([
      null,
      null,
    ]);
  });

  it('costs one more statement, and one with a row none', async () => {
    const statements = async (party: typeof MIXED) => {
      const prepare = vi.spyOn(db, 'prepare');
      await getCompany(db, party.bidderId);
      const company = prepare.mock.calls.length;
      await getAuthority(db, party.authorityId);
      const authority = prepare.mock.calls.length - company;
      prepare.mockRestore();
      return { company, authority };
    };
    expect(await statements(MIXED)).toEqual({ company: 11, authority: 10 });
    expect(await statements(UNPRICED)).toEqual({ company: 12, authority: 11 });
  });
});

describe('a profile whose totals are of an older state than its contracts', () => {
  const company = (id: string) => getCompany(db, id).then((c) => c!);
  const authority = (id: string) => getAuthority(db, id).then((a) => a!);
  const shares = async ({ authorityId, bidderId }: typeof MIXED) => {
    const [c, a] = [await company(bidderId), await authority(authorityId)];
    return [
      c.sectorSharePct,
      c.euSharePct,
      ...c.topAuthorities.map((x) => x.sharePct),
      ...c.procedureMix.map((x) => x.sharePct),
      a.euSharePct,
      ...[...a.topContractors, ...a.sectors, ...a.procedureMix].map((x) => x.sharePct),
    ];
  };

  it('is told apart from one that is up to date', async () => {
    for (const { authorityId, bidderId } of [MIXED, UNPRICED, ZERO_SUM, NO_CONTRACTS]) {
      expect((await company(bidderId)).totalsOutdated, bidderId).toBe(false);
      expect((await authority(authorityId)).totalsOutdated, authorityId).toBe(false);
    }
    // Every contract with a value of the first pair is another pair's now.
    sqlite.exec(`UPDATE contracts SET tender_id = 't:3', bidder_id = 'eik:000000202'
      WHERE id IN ('c:m1', 'c:m2', 'c:m3', 'c:m4')`);
    const older = { contracts: 4, listedContracts: 3, totalsOutdated: true };
    expect(await company(MIXED.bidderId)).toMatchObject({ ...older, moreAuthorities: 0 });
    expect(await authority(MIXED.authorityId)).toMatchObject({ ...older, moreContractors: 0 });
  });

  it('is told apart by the sum too, when the count is the same', async () => {
    sqlite.exec(`UPDATE contracts SET amount_eur = 6000 WHERE id = 'c:m3'`);
    const older = { contracts: 4, listedContracts: 7, totalsOutdated: true };
    expect(await company(MIXED.bidderId)).toMatchObject({ ...older, wonEur: 8007 });
    expect(await authority(MIXED.authorityId)).toMatchObject({ ...older, spentEur: 8007 });
  });

  it('has no share above the whole', async () => {
    sqlite.exec(`UPDATE contracts SET amount_eur = 1000000 WHERE id = 'c:m3'`);
    const all = await shares(MIXED);
    expect(all.length).toBeGreaterThan(8);
    for (const s of all) if (s !== null) expect(s).toBeLessThanOrEqual(1);
    expect((await company(MIXED.bidderId)).topAuthorities[0]!.sharePct).toBe(1);
  });

  it('has no share above the whole beside an amount below zero either', async () => {
    // 5000 € from one authority and −1000 € from another: 4000 € in all.
    sqlite.exec(`UPDATE contracts SET amount_eur = NULL WHERE id IN ('c:m1', 'c:m2', 'c:m4');
      UPDATE contracts SET bidder_id = 'eik:000000201', amount_eur = -1000 WHERE id = 'c:u1'`);
    const c = await company(MIXED.bidderId);
    expect(c.topAuthorities.map((a) => [a.paidEur, a.sharePct])).toEqual([
      [5000, null],
      [-1000, null],
    ]);
    expect(c.procedureMix.map((s) => s.sharePct)).toEqual([1]);
  });
});

describe('what a profile does not know', () => {
  it('is no share of a sum of zero', async () => {
    const c = (await getCompany(db, ZERO_SUM.bidderId))!;
    const a = (await getAuthority(db, ZERO_SUM.authorityId))!;
    expect([c.euSharePct, c.sectorSharePct, c.topAuthorities[0]!.sharePct]).toEqual([
      null,
      null,
      null,
    ]);
    expect([a.euSharePct, a.sectors[0]!.sharePct, a.topContractors[0]!.sharePct]).toEqual([
      null,
      null,
      null,
    ]);
  });

  it('is no share of EU funding when no contract says how it is funded', async () => {
    const both = async () => [
      (await getCompany(db, MIXED.bidderId))!.euSharePct,
      (await getAuthority(db, MIXED.authorityId))!.euSharePct,
    ];
    expect(await both()).toEqual([1000 / 8007, 1000 / 8007]);
    sqlite.exec('UPDATE contracts SET eu_funded = NULL');
    expect(await both()).toEqual([null, null]);
  });

  it('is no ceiling of zero, and a sum of ceilings says how many it lacks', async () => {
    const ceilings = async () =>
      [
        (await getCompany(db, UNPRICED.bidderId))!,
        (await getAuthority(db, UNPRICED.authorityId))!,
      ].map((p) => [p.frameworkAgreements, p.frameworkCeilingEur, p.frameworkCeilingMissing]);
    expect(await ceilings()).toEqual([
      [1, 70000, 0],
      [1, 70000, 0],
    ]);
    sqlite.exec(`UPDATE contracts SET framework = 2 WHERE id = 'c:u1'`);
    expect(await ceilings()).toEqual([
      [2, 70000, 1],
      [2, 70000, 1],
    ]);
    sqlite.exec(`UPDATE contracts SET signing_value_eur = NULL WHERE id = 'c:u3'`);
    expect(await ceilings()).toEqual([
      [2, null, 2],
      [2, null, 2],
    ]);
  });

  it('is no sum of zero in the ties, whose flows do not depend on the totals', async () => {
    sqlite.exec('DELETE FROM company_totals; DELETE FROM authority_totals');
    const company = await getCompanyTies(db, MIXED.bidderId, { includeFunders: true });
    expect(company.center).toMatchObject({ label: 'ТЕСТ ГРУП ЕООД', valueEur: null });
    expect(company.edges.map((e) => [e.kind, e.weightEur])).toEqual([['money', 8007]]);
    const authority = await getAuthoritySupplierTies(db, MIXED.authorityId);
    expect(authority.center).toMatchObject({ label: 'Община Тест', valueEur: null });
    expect(authority.edges.map((e) => [e.kind, e.weightEur])).toEqual([['money', 8007]]);
  });
});
