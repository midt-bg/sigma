/// <reference types="node" />
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { d1FromSqlite } from '@sigma/test-support';
import { listContracts, streamContractsCsv } from './contracts';
import { getContract } from './details';

// Row-narrowing integration test for the contract list filters (issue #138). The unit tests in
// contracts.test.ts run against a fake D1 that ignores WHERE clauses, so they prove the plumbing
// (URL → params → classifier) but not that a filter actually narrows rows — deleting the
// `if (p.bids === 'one')` branch in buildFilters left the whole suite green while #138 silently
// reopened. This runs listContracts/streamContractsCsv against a REAL SQLite built from the
// production migration (node:sqlite, no external dependency), seeded with bids_received ∈
// {NULL, 0, 1, 2}, and asserts `bids: 'one'` returns exactly the single-bid row.

// Apply the WHOLE migration chain (like src/migrations.test.ts), so a future 000N migration
// that adds a column read by the export SELECT can't fail this test confusingly.
const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../migrations');
const migrations = readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort();

// One contract per bids_received bucket: NULL (not reported), 0, 1 (the single-offer row), 2.
const FIXTURE = `
INSERT INTO authorities (id, name, bulstat, type_group) VALUES
  ('auth:100000001', 'Институция А', '100000001', 'община');
INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES
  ('eik:200000002', 'Фирма Х', '200000002', '200000002', 1, 'company');
INSERT INTO tenders (id, source_id, title, authority_id, cpv_code, procedure_type, status) VALUES
  ('t:A', 'UNP-A', 'Поръчка А', 'auth:100000001', '45000000', 'открита процедура', 'awarded');
INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, bids_received, value_flag, amount_eur) VALUES
  ('c:NULL', 't:A', 'eik:200000002', 100, 'EUR', '2024-01-01', NULL, 'ok', 100),
  ('c:ZERO', 't:A', 'eik:200000002', 200, 'EUR', '2024-01-02', 0,    'ok', 200),
  ('c:ONE',  't:A', 'eik:200000002', 300, 'EUR', '2024-01-03', 1,    'ok', 300),
  ('c:TWO',  't:A', 'eik:200000002', 400, 'EUR', '2024-01-04', 2,    'ok', 400);
`;

let open: DatabaseSync | null = null;

function realDb(): D1Database {
  const db = new DatabaseSync(':memory:');
  for (const m of migrations) db.exec(readFileSync(resolve(migrationsDir, m), 'utf8'));
  db.exec(FIXTURE);
  open = db;
  return d1FromSqlite(db);
}

afterEach(() => {
  open?.close();
  open = null;
});

async function csvDataRows(res: Response): Promise<string[]> {
  const text = await res.text();
  return text.trim().split('\n').slice(1); // drop the BOM+header line
}

describe('contract filters against a real SQLite engine (#138)', () => {
  it('bids=one narrows the list to exactly the single-bid row', async () => {
    const db = realDb();

    const all = await listContracts(db, { pageSize: 10 });
    expect(all.total).toBe(4); // the seed really covers NULL/0/1/2

    const single = await listContracts(db, { bids: 'one', pageSize: 10 });
    expect(single.total).toBe(1);
    expect(single.items).toHaveLength(1);
    expect(single.items[0]!.bidsReceived).toBe(1);
    expect(single.items[0]!.valueEur).toBe(300);
  });

  it('bids=one narrows the CSV export to exactly the single-bid row', async () => {
    const db = realDb();

    const allRows = await csvDataRows(streamContractsCsv(db, {}));
    expect(allRows).toHaveLength(4);

    const singleRows = await csvDataRows(streamContractsCsv(db, { bids: 'one' }));
    expect(singleRows).toHaveLength(1);
    const cells = singleRows[0]!.split(',');
    // bids_received of the single-bid row, the (empty) framework_ceiling_eur of an ordinary contract, its flag,
    // the CPV code and the description the tender lacks
    expect(cells.slice(-5)).toEqual(['1', '', 'ok', '45000000', '']);
    expect(cells).toContain('300'); // the € 300 single-bid contract, not any other row
  });

  it('bids=one composes with other filters instead of replacing them', async () => {
    const db = realDb();

    // year 2024 matches all four rows; adding bids=one must still narrow to the single-bid row.
    const page = await listContracts(db, { years: ['2024'], bids: 'one', pageSize: 10 });
    expect(page.total).toBe(1);
    expect(page.items[0]!.bidsReceived).toBe(1);
  });
});

describe('the CPV columns of the CSV export (#505)', () => {
  // The code and the description of each tender, and the last two cells the file must hold for them.
  const TENDERS: [code: string | null, description: string | null, cells: string][] = [
    ['03110000', 'Селскостопански култури', '03110000,Селскостопански култури'],
    ['45000000-7', 'Строеж, ремонт', '45000000-7,"Строеж, ремонт"'],
    ['45000000', 'Обект „А“ и "Б"', '45000000,"Обект „А“ и ""Б"""'],
    ['45000000', 'Първи ред\nвтори ред', '45000000,"Първи ред\nвтори ред"'],
    ['45000000', '=1+1', `45000000,"'=1+1"`],
    ['45000000', null, '45000000,'],
    [null, null, ','],
    ['', '', ','],
  ];

  function cpvDb(): D1Database {
    const db = realDb();
    const tender = open!.prepare(
      `INSERT INTO tenders (id, source_id, title, authority_id, cpv_code, cpv_description, procedure_type)
       VALUES (?, ?, 'Поръчка', 'auth:100000001', ?, ?, 'открита процедура')`,
    );
    const contract = open!.prepare(
      `INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, amount_eur)
       VALUES (?, ?, 'eik:200000002', 100, 'EUR', '2023-01-01', 100)`,
    );
    TENDERS.forEach(([code, description], i) => {
      tender.run(`t:cpv-${i}`, `UNP-CPV-${i}`, code, description);
      contract.run(`c:cpv-${i}`, `t:cpv-${i}`);
    });
    return db;
  }

  it('writes both last, safely quoted, the same in the full and in a filtered file', async () => {
    const db = cpvDb();
    const full = await streamContractsCsv(db, {}).text();
    const filtered = await streamContractsCsv(db, { years: ['2023'] }).text();
    const header = (csv: string) => csv.slice(0, csv.indexOf('\n'));
    expect(header(full).split(',').slice(-3)).toEqual([
      'value_flag',
      'cpv_code',
      'cpv_description',
    ]);
    expect(header(filtered)).toBe(header(full));
    TENDERS.forEach(([code, , cells], i) => {
      const row = `cpv-${i},UNP-CPV-${i},Поръчка,Институция А,100000001,Фирма Х,200000002,company,${code?.slice(0, 2) ?? ''},Неизвестна,2023-01-01,100,,,,ok,${cells}\n`;
      expect(full, `full ${i}`).toContain(row);
      expect(filtered, `filtered ${i}`).toContain(row);
    });
  });

  it('takes them from where the contract page does, in the one query of the page of rows', async () => {
    const db = cpvDb();
    const prepare = vi.spyOn(db, 'prepare');
    await streamContractsCsv(db, { years: ['2023'] }).text();
    expect(prepare).toHaveBeenCalledTimes(1);

    const [code, description] = TENDERS[0]!;
    expect(await getContract(db, 'c:cpv-0')).toMatchObject({
      cpvCode: code,
      cpvDescription: description,
    });
  });
});
