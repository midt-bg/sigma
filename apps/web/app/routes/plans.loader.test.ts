import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { d1FromSqlite } from '@sigma/test-support';
import {
  buildActiveHref,
  buildPlansHref,
  cpvDivisionLabel,
  formatPlanMonthBucket,
  formatTenderDeadline,
  parseActiveTendersFilters,
  parsePlansTab,
  parseProcurementPlansFilters,
} from '../lib/plans-filters';
import { headers, loader } from './plans';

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
    INSERT INTO authorities (id, name, bulstat) VALUES
      ('auth:999000101', 'Община Тест', '999000101');

    INSERT INTO procurement_plans (
      item_id, plan_id, year, plan_version, order_number, buyer_eik, authority_id, buyer_name,
      buyer_batch_number, name, contract_type, cpv_code, cpv_division, procedure_type,
      estimated_value_eur, funding_source, secured_funding, estimated_procurement_date,
      estimated_contract_date, estimated_execution_start_date, duration_value, duration_unit,
      confirmation_date, published_date, additional_info, related_tender_numbers, synced_at
    ) VALUES
      (1, 10, 2027, 1, 1, '999000101', 'auth:999000101', 'Община Тест', 100,
       'Строителство на тестова детска градина', 3, '45214100', '45', 2,
       500000, 1, 1, '2027-03-15', '2027-05-01', '2027-06-01', 12, 2,
       '2026-11-15', '2026-11-20', NULL, '00999-2026-0001', '2026-12-01T08:00:00Z'),
      (2, 10, 2027, 1, 2, '9990001010001', 'auth:9990001010001', 'Клон Тест', 101,
       'Доставка на тестови компютри', 2, '30213000', '30', 12,
       80000, 2, 0, NULL, NULL, NULL, 6, 2,
       '2026-11-15', '2026-11-20', NULL, NULL, '2026-12-01T08:00:00Z');

    INSERT INTO procurement_plans_fts(procurement_plans_fts) VALUES('rebuild');

    INSERT INTO procurement_plan_stats (
      year, dimension, bucket, plan_count, total_value_eur, authority_count, secured_count, eu_count
    ) VALUES
      (2027, 'all', 'all', 2, 580000, 2, 1, 1),
      (2027, 'contract_type', '3', 1, 500000, 1, 1, 1),
      (2027, 'contract_type', '2', 1, 80000, 1, 0, 0),
      (2027, 'month', '2027-03', 1, 500000, 1, 1, 1),
      (2027, 'month', 'unspecified', 1, 80000, 1, 0, 0);

    INSERT INTO active_tenders (
      tender_id, published_tender_id, special_number, buyer_eik, authority_id, buyer_name,
      name, description, status_code, contract_type, procedure_type, cpv_code, cpv_division,
      estimated_value_eur, original_amount, original_currency, publication_date, offers_deadline,
      lot_count, is_eu_funded, is_complained, is_strategic, is_eco, is_social, criterion, synced_at
    ) VALUES
      (501, 601, '00999-2026-0001', '999000101', 'auth:999000101', 'Община Тест',
       'Ремонт на тестово училище', 'Енергийна ефективност', 1, 3, 2, '45214200', '45',
       350000, 350000, 'EUR', '2026-11-25', '2026-12-18T21:59:59Z',
       2, 1, 0, 1, 1, 0, 1, '2026-12-01T08:00:00Z'),
      (502, 602, '00999-2026-0002', '9990001010001', 'auth:9990001010001', 'Клон Тест',
       'Доставка на тестово гориво', 'Бензин и дизел', 5, 2, 12, '09130000', '09',
       120000, 234699.6, 'BGN', '2026-11-20', '2026-12-10T21:59:59Z',
       0, 0, 1, 0, 0, 0, 2, '2026-12-01T08:00:00Z');

    INSERT INTO active_tenders_fts(active_tenders_fts) VALUES('rebuild');

    INSERT INTO active_tender_stats (
      status_code, tender_count, total_value_eur, authority_count, eu_count, complained_count
    ) VALUES
      (1, 1, 350000, 1, 1, 0),
      (5, 1, 120000, 1, 0, 1);

    INSERT INTO eop_catalog_sync (kind, synced_at, row_count, source_total, year, manifest_sha256) VALUES
      ('procurement_plans', '2026-12-01T08:00:00Z', 2, 2, 2027, 'sha-plans'),
      ('active_tenders', '2026-12-01T08:00:00Z', 2, 2, NULL, 'sha-active');
  `);
  return d1FromSqlite(sqlite);
}

afterEach(() => {
  while (openDbs.length) openDbs.pop()!.close();
});

describe('plans-filters helpers', () => {
  it('parses active and plans filter params safely with validation and defaults', () => {
    expect(parsePlansTab(new URLSearchParams())).toBe('active');
    expect(parsePlansTab(new URLSearchParams('tab=plans'))).toBe('plans');
    expect(parsePlansTab(new URLSearchParams('tab=bogus'))).toBe('active');

    const active = parseActiveTendersFilters(
      new URLSearchParams(
        'status=5&q= гориво &buyerEik=9990001010001&contractType=2&cpvDivision=09&procedureType=12&euOnly=1&complainedOnly=1&minValue=1000,5&maxValue=250000&sort=value_desc&page=2',
      ),
    );
    expect(active).toEqual({
      status: 5,
      q: 'гориво',
      buyerEik: '9990001010001',
      contractType: 2,
      cpvDivision: '09',
      procedureType: 12,
      euOnly: true,
      complainedOnly: true,
      minValue: 1000.5,
      maxValue: 250000,
      sort: 'value_desc',
      page: 2,
    });

    const invalidActive = parseActiveTendersFilters(
      new URLSearchParams(
        'status=99&q=   &buyerEik=abc&contractType=99&cpvDivision=9&procedureType=999&minValue=-5&maxValue=NaN&page=0',
      ),
    );
    expect(invalidActive.status).toBe(1);
    expect(invalidActive.q).toBeNull();
    expect(invalidActive.buyerEik).toBeNull();
    expect(invalidActive.contractType).toBeNull();
    expect(invalidActive.cpvDivision).toBeNull();
    expect(invalidActive.procedureType).toBeNull();
    expect(invalidActive.minValue).toBeNull();
    expect(invalidActive.maxValue).toBeNull();
    expect(invalidActive.page).toBe(1);

    const plans = parseProcurementPlansFilters(
      new URLSearchParams(
        'tab=plans&year=2028&q=градина&buyerEik=999000101&contractType=3&cpvDivision=45&procedureType=2&fundingSource=1&securedFunding=0&month=unspecified&minValue=5000&maxValue=900000&sort=date_asc&page=3',
      ),
    );
    expect(plans).toEqual({
      year: 2028,
      q: 'градина',
      buyerEik: '999000101',
      contractType: 3,
      cpvDivision: '45',
      procedureType: 2,
      fundingSource: 1,
      securedFunding: false,
      month: 'unspecified',
      minValue: 5000,
      maxValue: 900000,
      sort: 'date_asc',
      page: 3,
    });

    const badPlans = parseProcurementPlansFilters(
      new URLSearchParams('year=1800&month=2027-13&securedFunding=1'),
    );
    expect(badPlans.year).toBe(2027);
    expect(badPlans.month).toBeNull();
    expect(badPlans.securedFunding).toBe(true);
    expect(parseProcurementPlansFilters(new URLSearchParams('month=2027-03')).month).toBe(
      '2027-03',
    );
    expect(parseProcurementPlansFilters(new URLSearchParams('month=not-a-month')).month).toBeNull();

    expect(buildActiveHref('/plans', invalidActive)).toBe('/plans');
    expect(buildActiveHref('/plans', active)).toContain('sort=value_desc&page=2');
    expect(buildActiveHref('/plans.csv', active)).toContain('/plans.csv?tab=active&status=5');
    expect(buildPlansHref('/plans', plans)).toContain('tab=plans&year=2028');
    expect(buildPlansHref('/plans', plans)).toContain('sort=date_asc&page=3');
    expect(buildPlansHref('/plans.csv', plans)).not.toContain('page=3');
    expect(buildPlansHref('/plans', badPlans)).toContain('securedFunding=1');
  });

  it('formats plan months, CPV labels, and tender deadlines cleanly', () => {
    expect(formatPlanMonthBucket('unspecified')).toBe('Неуточнен месец');
    expect(formatPlanMonthBucket('2027-03')).toBe('март 2027');
    expect(cpvDivisionLabel('45')).toBe('Строителство');
    expect(cpvDivisionLabel('99')).toBeNull();
    expect(cpvDivisionLabel(null)).toBeNull();
    expect(formatTenderDeadline('2026-12-18T21:59:59Z')).toBe('18.12.2026 21:59');
    expect(formatTenderDeadline('2026-12-18')).toBe('18.12.2026');
    expect(formatTenderDeadline('raw-text')).toBe('raw-text');
    expect(formatTenderDeadline(null)).toBe('—');
  });
});

describe('/plans loader (real SQLite D1)', () => {
  it('loads default active tenders (status=1) and supports status=all + filters', async () => {
    const db = createRealD1();
    const call = (url: string) =>
      loader({
        request: new Request(url),
        context: { cloudflare: { env: { DB: db } } },
      } as never);

    const def = await call('https://sigma.test/plans');
    expect(def.tab).toBe('active');
    expect(def.activeFilters.status).toBe(1);
    expect(def.activeOverview.totalTenders).toBe(2);
    expect(def.plansOverview.totalPlans).toBe(2);
    expect(def.activePage?.items.map((t) => t.tenderId)).toEqual([501]);
    expect(def.plansPage).toBeNull();

    const all = await call('https://sigma.test/plans?status=all&complainedOnly=1');
    expect(all.activePage?.items.map((t) => t.tenderId)).toEqual([502]);
  });

  it('loads plans tab with month=unspecified and 13-digit buyerEik filtering', async () => {
    const db = createRealD1();
    const res = await loader({
      request: new Request(
        'https://sigma.test/plans?tab=plans&month=unspecified&buyerEik=9990001010001',
      ),
      context: { cloudflare: { env: { DB: db } } },
    } as never);

    expect(res.tab).toBe('plans');
    expect(res.activePage).toBeNull();
    expect(res.plansPage?.items.map((p) => p.itemId)).toEqual([2]);
    expect(res.plansOverview.byMonth.map((b) => b.bucket)).toEqual(['2027-03', 'unspecified']);
  });

  it('sets public CDN Cache-Control headers', () => {
    expect(headers()['Cache-Control']).toContain('s-maxage=900');
  });
});
