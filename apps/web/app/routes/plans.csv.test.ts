import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { d1FromSqlite } from '@sigma/test-support';
import { loader } from './plans.csv';

const migrationsDir = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../packages/db/migrations',
);

const openDbs: DatabaseSync[] = [];

function createRealD1() {
  const sqlite = new DatabaseSync(':memory:');
  openDbs.push(sqlite);
  for (const file of readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    sqlite.exec(readFileSync(resolve(migrationsDir, file), 'utf8'));
  }
  sqlite.exec(`
    INSERT INTO procurement_plans (
      item_id, plan_id, year, plan_version, buyer_eik, authority_id, buyer_name, name,
      contract_type, cpv_code, cpv_division, procedure_type, estimated_value_eur,
      funding_source, secured_funding, estimated_procurement_date, synced_at
    ) VALUES
      (1, 10, 2027, 1, '999000101', 'auth:999000101', 'Община Тест', '=HYPERLINK("x") План',
       3, '45214100', '45', 2, 500000, 1, 1, '2027-03-15', '2026-12-01T08:00:00Z'),
      (2, 10, 2027, 1, '999000202', 'auth:999000202', 'Агенция Пример', 'План без дата',
       2, '30213000', '30', 12, 80000, 2, 0, NULL, '2026-12-01T08:00:00Z');

    INSERT INTO procurement_plans_fts(procurement_plans_fts) VALUES('rebuild');

    INSERT INTO active_tenders (
      tender_id, published_tender_id, special_number, buyer_eik, authority_id, buyer_name,
      name, status_code, contract_type, procedure_type, cpv_code, cpv_division,
      estimated_value_eur, original_amount, original_currency, publication_date, offers_deadline,
      lot_count, is_eu_funded, is_complained, is_strategic, is_eco, is_social, synced_at
    ) VALUES
      (501, 601, '00999-2026-0001', '999000101', 'auth:999000101', 'Община Тест',
       '+1+1 Тестова процедура', 1, 3, 2, '45214200', '45',
       350000, 350000, 'EUR', '2026-11-25', '2026-12-18T21:59:59Z',
       2, 1, 0, 0, 1, 0, '2026-12-01T08:00:00Z'),
      (502, 602, '00999-2026-0002', '999000202', 'auth:999000202', 'Агенция Пример',
       'Спряна процедура', 5, 2, 12, '09130000', '09',
       120000, 234699.6, 'BGN', '2026-11-20', '2026-12-10T21:59:59Z',
       0, 0, 1, 0, 0, 0, '2026-12-01T08:00:00Z');

    INSERT INTO active_tenders_fts(active_tenders_fts) VALUES('rebuild');
  `);
  return d1FromSqlite(sqlite);
}

afterEach(() => {
  while (openDbs.length) openDbs.pop()!.close();
});

describe('/plans.csv loader (real SQLite D1)', () => {
  it('exports filtered active tenders with UTF-8 BOM, noindex, and formula neutralization', async () => {
    const db = createRealD1();
    const res = await loader({
      request: new Request('https://sigma.test/plans.csv?tab=active&status=1'),
      context: { cloudflare: { env: { DB: db } } },
    } as never);

    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('Content-Disposition')).toBe(
      'attachment; filename="sigma-active-tenders.csv"',
    );
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex');

    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(bytes);
    expect(text).toContain('"\'+1+1 Тестова процедура"');
    expect(text).toContain('https://app.eop.bg/today/501');
    expect(text).not.toContain('Спряна процедура');
  });

  it('exports filtered 2027 plans with month=unspecified and formula neutralization', async () => {
    const db = createRealD1();
    const res = await loader({
      request: new Request('https://sigma.test/plans.csv?tab=plans&buyerEik=999000101'),
      context: { cloudflare: { env: { DB: db } } },
    } as never);

    expect(res.headers.get('Content-Disposition')).toBe(
      'attachment; filename="sigma-plans-2027.csv"',
    );
    const text = await res.text();
    expect(text).toContain('"\'=HYPERLINK(""x"") План"');
    expect(text).not.toContain('План без дата');

    const unspecRes = await loader({
      request: new Request('https://sigma.test/plans.csv?tab=plans&month=unspecified'),
      context: { cloudflare: { env: { DB: db } } },
    } as never);
    const unspecText = await unspecRes.text();
    expect(unspecText).toContain('План без дата');
    expect(unspecText).not.toContain('HYPERLINK');
  });
});
