/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { addDays, parseIsoWeek } from '@sigma/shared';
import { d1FromSqlite } from '@sigma/test-support';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDb } from '../readonly-d1';
import {
  coveredWeek,
  coveredWeeks,
  getRecentWeeks,
  getWeeklyReport,
  weekFinalFrom,
  weekStatus,
} from './weekly';

const root = resolve(import.meta.dirname, '../../../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const TODAY = '2026-12-29';
// 2 to 8 November 2026.
const WEEK = parseIsoWeek('2026-W45')!;

let sqlite: DatabaseSync;
beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  const migrations = 'packages/db/migrations';
  for (const file of readdirSync(resolve(root, migrations)).sort())
    if (file.endsWith('.sql')) sqlite.exec(read(`${migrations}/${file}`));
  sqlite.exec(`
    INSERT INTO authorities (id, name, bulstat) VALUES
      ('auth:100000001', 'Община Тест', '100000001'), ('auth:100000002', 'Агенция Тест', '100000002');
    INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES
      ('eik:200000001', 'АЛФА ТЕСТ ЕООД', '200000001', '200000001', 1, 'company'),
      ('eik:200000002', 'БЕТА ТЕСТ ООД; ВЕГА ТЕСТ АД', '200000002', '200000002', 1, 'consortium');
    INSERT INTO tenders (id, source_id, title, authority_id, cpv_code, procedure_type) VALUES
      ('t:1', 'UNP-1', 'Ремонт на училище', 'auth:100000001', '45000000', 'Открита процедура'),
      ('t:2', 'UNP-2', 'Софтуер', 'auth:100000002', '72000000', 'Открита процедура'),
      ('t:3', 'UNP-3', 'Поръчка без код', 'auth:100000002', NULL, 'Открита процедура'),
      ('t:4', 'UNP-4', 'Поръчка с непознат код', 'auth:100000002', '02000000', 'Открита процедура');`);
});
afterEach(() => sqlite.close());

interface Contract {
  id: string;
  day: string;
  eur?: number | null;
  tender?: string;
  bidder?: string;
  bids?: number | null;
  flag?: string;
  framework?: number | null;
  subject?: string | null;
}
function add(...contracts: Contract[]) {
  const insert = sqlite.prepare(`INSERT INTO contracts
    (id, tender_id, bidder_id, amount, currency, signed_at, bids_received, value_flag, amount_eur, framework, contract_subject)
    VALUES (?, ?, ?, 1, 'EUR', ?, ?, ?, ?, ?, ?)`);
  for (const c of contracts)
    insert.run(
      c.id,
      c.tender ?? 't:1',
      c.bidder ?? 'eik:200000001',
      c.day,
      c.bids === undefined ? 1 : c.bids,
      c.flag ?? 'ok',
      c.eur === undefined ? 100 : c.eur,
      c.framework ?? null,
      c.subject ?? null,
    );
}
/** What a whole refresh leaves: its date for each source, and for the site a later one. */
function refreshed(refreshedAt: string, asOf = '2026-12-28', ocdsRefreshedAt = refreshedAt) {
  sqlite.exec(`DELETE FROM home_totals; DELETE FROM data_freshness;
    INSERT INTO home_totals (id, contracts, value_eur, authorities, bidders, suspect, as_of, refreshed_at)
      VALUES (1, 1, 1, 1, 1, 0, '${asOf}', '2026-12-29 09:00:00');
    INSERT INTO data_freshness (source, as_of, rows, refreshed_at)
      VALUES ('eop', '${asOf}', 1, '${refreshedAt}'), ('ocds', '2026-11-01', 1, '${ocdsRefreshedAt}');`);
}
const report = (week = WEEK, today = TODAY) => getWeeklyReport(d1FromSqlite(sqlite), week, today);

/** One contract of every kind of value, over several days, sectors and authorities. */
function everyKind() {
  add(
    { id: 'c:ok', day: '2026-11-02', eur: 1000.25, bids: 3 },
    { id: 'c:low', day: '2026-11-02', eur: 5, flag: 'value_low' },
    { id: 'c:replaced', day: '2026-11-03', eur: 7000, flag: 'value_suspect', tender: 't:2' },
    { id: 'c:unusable', day: '2026-11-03', eur: null, flag: 'value_suspect', tender: 't:2' },
    { id: 'c:annex', day: '2026-11-04', eur: 300, flag: 'annex_suspect', tender: 't:3', bids: 0 },
    { id: 'c:doubled', day: '2026-11-04', eur: 400, flag: 'annex_total_suspect', bids: null },
    { id: 'c:review', day: '2026-11-06', eur: 500, flag: 'review', tender: 't:4' },
    { id: 'c:none', day: '2026-11-08', eur: null, tender: 't:3' },
    { id: 'c:frame', day: '2026-11-08', eur: null, framework: 2, flag: 'value_low' },
    // The days on both sides are other weeks.
    { id: 'c:before', day: '2026-11-01', eur: 1e6 },
    { id: 'c:after', day: '2026-11-09', eur: 2e6 },
  );
}
const SUM = 1000.25 + 5 + 7000 + 300 + 400 + 500;

describe('the week', () => {
  it('is one of the series: from the week of 1 January 2020 to the running one', () => {
    expect(coveredWeek('2020-W01', TODAY)?.monday).toBe('2019-12-30');
    expect(coveredWeek('2026-W53', TODAY)?.monday).toBe('2026-12-28');
    for (const iso of ['2019-W52', '2027-W01', '2025-W53', '2026-W00', '2026-W54', 'x'])
      expect(coveredWeek(iso, TODAY), iso).toBeNull();
    const all = coveredWeeks(TODAY);
    expect([all[0]!.iso, all.at(-1)!.iso]).toEqual(['2026-W53', '2020-W01']);
    // 2020 and 2026 have 53 weeks.
    expect(all).toHaveLength(7 * 52 + 2);
  });

  it('is final only by a refresh 30 days after its end, never by the date of a contract', () => {
    expect(weekFinalFrom(WEEK)).toBe('2026-12-09');
    const status = (refreshedAt: string | null, asOf: string | null, today = TODAY) =>
      weekStatus(WEEK, { refreshedAt, asOf, today });
    expect(status('2026-11-08 10:00:00', '2026-11-08', '2026-11-08')).toBe('running');
    expect(status(null, null, '2026-11-08')).toBe('running');
    expect(status(null, '2026-12-28')).toBe('unknown');
    expect(status('2026-12-08 23:59:59', '2026-12-08')).toBe('filling');
    expect(status('2026-12-09 00:00:00', '2026-12-08')).toBe('final');
    // Refreshed late enough, but with nothing signed after the week.
    expect(status('2026-12-28 00:00:00', '2026-11-08')).toBe('filling');
    expect(status('2026-12-28 00:00:00', '2026-11-09')).toBe('final');
    expect(status('2026-12-28 00:00:00', null)).toBe('filling');
  });

  it('is not made final by one contract signed on its Sunday', async () => {
    add({ id: 'c:sunday', day: '2026-11-08' });
    refreshed('2026-11-09 03:00:00', '2026-11-08');
    expect(await report()).toMatchObject({ status: 'filling', totals: { contracts: 1 } });
    // Nor by a contract signed after it.
    add({ id: 'c:later', day: '2026-11-10' });
    refreshed('2026-11-10 03:00:00', '2026-11-10');
    expect((await report()).status).toBe('filling');
  });
});

describe('the date of the refresh', () => {
  const setup = read('scripts/refresh-slice.sql').match(
    /^-- @refresh-batch setup\n([\s\S]*?)^-- @refresh-batch /m,
  )![1]!;

  it('is not moved by a refresh that stopped before the contracts', async () => {
    add({ id: 'c:known', day: '2026-11-04' });
    refreshed('2026-12-01 04:00:00', '2026-11-30');
    const before = await report();
    expect(before).toMatchObject({ status: 'filling', refreshedAt: '2026-12-01 04:00:00' });
    const site = () => sqlite.prepare('SELECT refreshed_at FROM home_totals').get()!.refreshed_at;
    const old = site();
    sqlite.exec(setup);
    // The date of the site has moved, the contracts have not come.
    expect(site()).not.toBe(old);
    expect(await report()).toEqual(before);
    const { weeks, refreshedAt } = await getRecentWeeks(d1FromSqlite(sqlite), TODAY);
    expect(refreshedAt).toBe('2026-12-01 04:00:00');
    expect(weeks.find((w) => w.week.iso === WEEK.iso)!.status).toBe('filling');
  });

  it('is the earliest one when the sources differ', async () => {
    refreshed('2026-12-28 04:00:00', '2026-12-28', '2026-12-08 04:00:00');
    expect(await report()).toMatchObject({
      status: 'filling',
      refreshedAt: '2026-12-08 04:00:00',
      asOf: '2026-12-28',
    });
  });
});

describe('the days outside the series', () => {
  it('leaves out what is dated after today, in the report and in the list', async () => {
    const running = parseIsoWeek('2026-W53')!;
    add(
      { id: 'c:before', day: '2026-12-25', eur: 50 },
      { id: 'c:today', day: '2026-12-29', eur: 100 },
      { id: 'c:tomorrow', day: '2026-12-30', eur: 9e9, tender: 't:2' },
      { id: 'c:sunday', day: '2027-01-03', eur: 8e9, tender: 't:2' },
    );
    const found = await report(running);
    expect(found).toMatchObject({
      counted: { from: '2026-12-28', through: TODAY },
      totals: { contracts: 1, priced: 1, valueEur: 100 },
      previous: { counted: { from: '2026-12-21', through: '2026-12-27' }, valueEur: 50 },
    });
    expect(found.days.map((day) => day.contracts)).toEqual([0, 1, 0, 0, 0, 0, 0]);
    expect(found.sectors.map((s) => s.division)).toEqual(['45']);
    expect(found.topContracts.map((c) => c.slug)).toEqual(['today']);
    expect(found.topAuthorities.map((a) => a.name)).toEqual(['Община Тест']);
    const { weeks } = await getRecentWeeks(d1FromSqlite(sqlite), TODAY);
    expect(weeks.slice(0, 2).map((w) => [w.contracts, w.valueEur])).toEqual([
      [1, 100],
      [1, 50],
    ]);
  });

  it('leaves out what is dated before 1 January 2020, also from the list and the comparison', async () => {
    add(
      { id: 'c:2019', day: '2019-12-31', eur: 9e9, tender: 't:2' },
      { id: 'c:first', day: '2020-01-01', eur: 100 },
      { id: 'c:last', day: '2020-01-05', eur: 10 },
    );
    const found = await report(parseIsoWeek('2020-W01')!);
    expect(found).toMatchObject({
      counted: { from: '2020-01-01', through: '2020-01-05' },
      totals: { contracts: 2, valueEur: 110 },
      previous: null,
    });
    expect(found.days.map((day) => day.contracts)).toEqual([0, 0, 1, 0, 0, 0, 1]);
    expect(found.topContracts.map((c) => c.slug)).toEqual(['first', 'last']);
    expect(found.topAuthorities).toHaveLength(1);
    expect(found.sectors).toHaveLength(1);
    expect((await report(parseIsoWeek('2020-W02')!)).previous).toMatchObject({
      counted: { from: '2020-01-01' },
      valueEur: 110,
    });
    const { weeks } = await getRecentWeeks(d1FromSqlite(sqlite), '2020-01-08');
    expect(weeks.map((w) => [w.week.iso, w.valueEur])).toEqual([
      ['2020-W02', 0],
      ['2020-W01', 110],
    ]);
  });
});

it('gives parts of the same data when contracts are written while it reads', async () => {
  everyKind();
  refreshed('2026-12-28 04:00:00');
  // Another writer gets in after every read that holds no transaction.
  let written = 0;
  const write = () => {
    if (sqlite.isTransaction) return;
    written += 1;
    sqlite.exec(`INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, value_flag, amount_eur)
      VALUES ('c:new${written}', 't:1', 'eik:200000001', 1, 'EUR', '2026-11-05', 'ok', 1e7);
      UPDATE data_freshness SET refreshed_at = '2026-11-20 00:00:0${written % 10}';`);
  };
  const prepare = sqlite.prepare.bind(sqlite);
  sqlite.prepare = (sql) => {
    const statement = prepare(sql);
    const { all, get } = { all: statement.all.bind(statement), get: statement.get.bind(statement) };
    return Object.assign(statement, {
      all: (...values: SQLInputValue[]) => {
        const rows = all(...values);
        write();
        return rows;
      },
      get: (...values: SQLInputValue[]) => {
        const row = get(...values);
        write();
        return row;
      },
    });
  };
  const db = getDb({ DB: d1FromSqlite(sqlite) });
  await db.prepare('SELECT 1').all();
  expect(written).toBe(1);

  const { totals, days, sectors, topContracts, status } = await getWeeklyReport(db, WEEK, TODAY);
  expect(totals.valueEur).toBeCloseTo(SUM + 1e7, 6);
  for (const parts of [days, sectors])
    expect(parts.reduce((sum, part) => sum + part.valueEur, 0)).toBeCloseTo(totals.valueEur, 6);
  expect(topContracts.reduce((sum, c) => sum + c.valueEur, 0)).toBeCloseTo(totals.valueEur, 6);
  expect(status).toBe('filling');
  await getRecentWeeks(db, TODAY);
  expect(written).toBe(1);
});

describe('the report', () => {
  it('counts every contract once by how its value stands, and sums exactly those with one', async () => {
    everyKind();
    refreshed('2026-12-28 04:00:00');
    const { totals, status, asOf, refreshedAt } = await report();
    expect({ status, asOf, refreshedAt }).toEqual({
      status: 'final',
      asOf: '2026-12-28',
      refreshedAt: '2026-12-28 04:00:00',
    });
    expect(totals).toMatchObject({ contracts: 9, priced: 6 });
    expect(totals.valueEur).toBeCloseTo(SUM, 6);
    expect(totals.verdicts).toEqual({
      ok: 1,
      value_low: 1,
      value_suspect: 1,
      annex_suspect: 1,
      annex_total_suspect: 1,
      review: 1,
      missing: 2,
      framework: 1,
    });
    // No offers and an unpublished number are both unknown.
    expect(totals.offers).toEqual({ single: 6, known: 7, unknown: 2 });
  });

  it('has days and sectors that add up to the total', async () => {
    everyKind();
    const { totals, days, sectors } = await report();
    expect(days.map((day) => [day.date, day.contracts, day.priced])).toEqual([
      ['2026-11-02', 2, 2],
      ['2026-11-03', 2, 1],
      ['2026-11-04', 2, 2],
      ['2026-11-05', 0, 0],
      ['2026-11-06', 1, 1],
      ['2026-11-07', 0, 0],
      ['2026-11-08', 2, 0],
    ]);
    expect(sectors.map((s) => [s.division, s.sector !== null, s.contracts, s.priced])).toEqual([
      ['72', true, 2, 1],
      ['45', true, 4, 3],
      ['02', false, 1, 1],
      ['', false, 2, 1],
    ]);
    for (const parts of [days, sectors])
      for (const key of ['contracts', 'priced', 'valueEur'] as const)
        expect(parts.reduce((sum, part) => sum + part[key], 0)).toBeCloseTo(totals[key], 6);
  });

  it('stands on the same base as the totals of the site', async () => {
    everyKind();
    sqlite.exec(`DELETE FROM contracts WHERE id IN ('c:before', 'c:after')`);
    sqlite.exec(read('scripts/precompute.sql'));
    const { totals, topAuthorities, sectors } = await report();
    const home = sqlite.prepare('SELECT contracts, value_eur FROM home_totals').get()!;
    expect(home.contracts).toBe(totals.contracts);
    expect(home.value_eur).toBeCloseTo(totals.valueEur, 6);
    expect(
      sqlite
        .prepare('SELECT name, contracts, spent_eur FROM authority_totals ORDER BY spent_eur DESC')
        .all()
        .map((r) => [r.name, r.contracts, r.spent_eur]),
    ).toEqual(topAuthorities.map((a) => [a.name, a.contracts, a.valueEur]));
    expect(
      sqlite.prepare("SELECT value_eur FROM sector_totals WHERE division = '45'").get()!.value_eur,
    ).toBeCloseTo(sectors.find((s) => s.division === '45')!.valueEur, 6);
  });

  it('ranks the contracts with a value, with the parties and the remark on the value', async () => {
    everyKind();
    add({
      id: 'c:e:UNP/1',
      day: '2026-11-05',
      eur: 9000,
      bidder: 'eik:200000002',
      subject: 'Покрив',
      bids: 2,
    });
    const { topContracts, topAuthorities } = await report();
    expect(topContracts.map((c) => c.valueEur)).toEqual([9000, 7000, 1000.25, 500, 400, 300, 5]);
    expect(topContracts[0]).toEqual({
      slug: 'e:UNP%2F1',
      subject: 'Покрив',
      signedAt: '2026-11-05',
      authoritySlug: '100000001',
      authorityName: 'Община Тест',
      bidderSlug: '200000002',
      bidderName: 'БЕТА ТЕСТ ООД и др.',
      offers: 2,
      valueEur: 9000,
      verdict: 'ok',
    });
    expect(topContracts[1]).toMatchObject({ subject: 'Софтуер', verdict: 'value_suspect' });
    // The numbers of offers 0 and NULL are both unknown.
    expect(topContracts.filter((c) => c.offers === null).map((c) => c.slug)).toEqual([
      'doubled',
      'annex',
    ]);
    expect(topAuthorities).toEqual([
      { slug: '100000001', name: 'Община Тест', contracts: 4, valueEur: 10405.25 },
      { slug: '100000002', name: 'Агенция Тест', contracts: 3, valueEur: 7800 },
    ]);
  });

  it('keeps ten in each ranking, equal values in a fixed order', async () => {
    for (let i = 10; i < 22; i++) {
      sqlite.exec(`INSERT INTO authorities (id, name) VALUES ('auth:3000000${i}', 'Служба ${i}');
        INSERT INTO tenders (id, source_id, title, authority_id, procedure_type)
        VALUES ('t:${i}', 'UNP-${i}', 'Поръчка ${i}', 'auth:3000000${i}', 'Открита процедура')`);
      add({ id: `c:${i}`, day: '2026-11-04', tender: `t:${i}` });
    }
    const { topContracts, topAuthorities } = await report();
    const ten = Array.from({ length: 10 }, (_, i) => String(10 + i));
    expect(topContracts.map((c) => c.slug)).toEqual(ten);
    expect(topAuthorities.map((a) => a.slug)).toEqual(ten.map((i) => `3000000${i}`));
  });

  it('compares with the week before, but for the first of the series', async () => {
    everyKind();
    refreshed('2026-12-04 00:00:00');
    expect(await report()).toMatchObject({
      status: 'filling',
      previous: {
        week: { iso: '2026-W44' },
        status: 'final',
        contracts: 1,
        priced: 1,
        valueEur: 1e6,
      },
    });
    expect((await report(parseIsoWeek('2020-W01')!)).previous).toBeNull();
  });

  it('is empty, not absent, for a week without contracts and a database never refreshed', async () => {
    expect(await report()).toMatchObject({
      status: 'unknown',
      asOf: null,
      refreshedAt: null,
      totals: { contracts: 0, priced: 0, valueEur: 0, offers: { single: 0, known: 0, unknown: 0 } },
      days: Array.from({ length: 7 }, (_, i) => ({ date: addDays('2026-11-02', i), contracts: 0 })),
      sectors: [],
      topContracts: [],
      topAuthorities: [],
    });
  });
});

it('lists the latest 26 weeks with the same sums as their reports', async () => {
  everyKind();
  refreshed('2026-12-28 04:00:00');
  const { weeks, refreshedAt } = await getRecentWeeks(d1FromSqlite(sqlite), TODAY);
  expect(refreshedAt).toBe('2026-12-28 04:00:00');
  expect(weeks).toHaveLength(26);
  expect(weeks[0]).toMatchObject({ week: { iso: '2026-W53' }, status: 'running', contracts: 0 });
  expect(weeks[1]).toMatchObject({ week: { iso: '2026-W52' }, status: 'filling' });
  const listed = weeks.find((w) => w.week.iso === WEEK.iso)!;
  const { status, totals } = await report();
  expect(listed).toMatchObject({ status, contracts: totals.contracts, priced: totals.priced });
  expect(listed.valueEur).toBeCloseTo(totals.valueEur, 6);
});

it.each([false, true])(
  'reads only the contracts of the weeks it shows (table statistics: %s)',
  async (analyzed) => {
    // Ten contracts a week over four years, so a scan would be the worse choice for a planner that knows.
    add(
      ...Array.from({ length: 2000 }, (_, i) => ({
        id: `c:${i}`,
        day: addDays('2023-01-02', Math.floor(i * 0.7)),
        tender: `t:${1 + (i % 4)}`,
      })),
    );
    if (analyzed) sqlite.exec('ANALYZE');
    const db = d1FromSqlite(sqlite);
    const statements: string[] = [];
    const prepare = db.prepare;
    db.prepare = (sql) => {
      statements.push(sql);
      return prepare(sql);
    };
    await getWeeklyReport(db, WEEK, TODAY);
    await getRecentWeeks(db, TODAY);
    const plans = statements
      .filter((sql) => sql.includes('contracts c'))
      .map((sql) =>
        sqlite
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(WEEK.monday, WEEK.nextMonday)
          .map((row) => String(row.detail)),
      );
    expect(plans).toHaveLength(7);
    for (const plan of plans) {
      // The invented authorities and bidders are so few that reading them whole is right.
      expect(plan.filter((step) => /^SCAN [ct]\b/.test(step))).toEqual([]);
      expect(
        plan.some((step) => /^SEARCH c USING .*INDEX .*signed_at>\? AND signed_at<\?/.test(step)),
        plan.join('\n'),
      ).toBe(true);
    }
  },
);
