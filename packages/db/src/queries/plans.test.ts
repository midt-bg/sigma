import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { d1FromSqlite } from '@sigma/test-support';
import {
  getActiveTendersOverview,
  getAuthorityPlansAndActive,
  getPlansOverview,
  listActiveTenders,
  listProcurementPlans,
  normalizeActiveTenderSort,
  normalizePlanSort,
  streamActiveTendersCsv,
  streamProcurementPlansCsv,
} from './plans';

const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../migrations');

const openDbs: DatabaseSync[] = [];

function createTestDb(): { sqlite: DatabaseSync; db: D1Database } {
  const sqlite = new DatabaseSync(':memory:');
  openDbs.push(sqlite);
  for (const file of readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    sqlite.exec(readFileSync(resolve(migrationsDir, file), 'utf8'));
  }
  return { sqlite, db: d1FromSqlite(sqlite) };
}

function seedFixture(sqlite: DatabaseSync): void {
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
       '2026-11-15', '2026-11-20', 'Финансиране по тестова програма', '99901-2027-0001',
       '2026-12-01T08:00:00Z'),
      (2, 10, 2027, 1, 2, '999000101', 'auth:999000101', 'Община Тест', 100,
       'Доставка на тестови компютри', 2, '30213000', '30', 12,
       80000, 2, 0, '2027-12-10', '2028-01-15', '2028-02-01', 6, 2,
       '2026-11-15', '2026-11-20', NULL, NULL, '2026-12-01T08:00:00Z'),
      (3, 20, 2027, 1, 1, '999000202', 'auth:999000202', 'Агенция Пример', 200,
       'Услуги по тестова поддръжка', 1, '72267000', '72', 26,
       NULL, 3, NULL, NULL, NULL, NULL, NULL, NULL,
       '2026-11-18', '2026-11-22', NULL, NULL, '2026-12-01T08:00:00Z');

    INSERT INTO procurement_plans_fts(procurement_plans_fts) VALUES('rebuild');

    INSERT INTO procurement_plan_stats (
      year, dimension, bucket, plan_count, total_value_eur, authority_count, secured_count, eu_count
    ) VALUES
      (2027, 'all', 'all', 3, 580000, 2, 1, 1),
      (2027, 'contract_type', '3', 1, 500000, 1, 1, 1),
      (2027, 'contract_type', '2', 1, 80000, 1, 0, 0),
      (2027, 'cpv_division', '45', 1, 500000, 1, 1, 1),
      (2027, 'cpv_division', '30', 1, 80000, 1, 0, 0),
      (2027, 'month', '2027-12', 1, 80000, 1, 0, 0),
      (2027, 'month', 'unspecified', 1, 0, 1, 0, 0),
      (2027, 'month', '2027-03', 1, 500000, 1, 1, 1),
      (2027, 'procedure_type', '2', 1, 500000, 1, 1, 1),
      (2027, 'procedure_type', '12', 1, 80000, 1, 0, 0);

    INSERT INTO active_tenders (
      tender_id, published_tender_id, special_number, buyer_eik, authority_id, buyer_name,
      name, description, status_code, contract_type, procedure_type, cpv_code, cpv_division,
      estimated_value_eur, original_amount, original_currency, publication_date, offers_deadline,
      lot_count, is_eu_funded, is_complained, is_strategic, is_eco, is_social, criterion, synced_at
    ) VALUES
      (501, 601, '99901-2026-0011', '999000101', 'auth:999000101', 'Община Тест',
       'Ремонт на тестово училище', 'Енергийна ефективност', 1, 3, 2, '45214200', '45',
       350000, 350000, 'EUR', '2026-11-25', '2026-12-18T21:59:59Z',
       2, 1, 0, 1, 1, 0, 1, '2026-12-01T08:00:00Z'),
      (502, 602, '99901-2026-0012', '999000101', 'auth:999000101', 'Община Тест',
       'Доставка на тестово гориво', 'Бензин и дизел', 5, 2, 12, '09130000', '09',
       120000, 234699.6, 'BGN', '2026-11-20', '2026-12-10T21:59:59Z',
       0, 0, 1, 0, 0, 0, 2, '2026-12-01T08:00:00Z'),
      (503, 603, '99902-2026-0099', '999000202', 'auth:999000202', 'Агенция Пример',
       'Софтуерна тестова система', 'Разработка и внедряване', 2, 1, 14, '72200000', '72',
       NULL, 95000, 'USD', '2026-11-10', NULL,
       1, 0, 0, 0, 0, 1, 3, '2026-12-01T08:00:00Z');

    INSERT INTO active_tenders_fts(active_tenders_fts) VALUES('rebuild');

    INSERT INTO active_tender_stats (
      status_code, tender_count, total_value_eur, authority_count, eu_count, complained_count
    ) VALUES
      (1, 1, 350000, 1, 1, 0),
      (5, 1, 120000, 1, 0, 1),
      (2, 1, 0, 1, 0, 0);

    INSERT INTO eop_catalog_sync (kind, synced_at, row_count, source_total, year, manifest_sha256) VALUES
      ('procurement_plans', '2026-12-01T08:00:00Z', 3, 3, 2027, 'sha-plans'),
      ('active_tenders', '2026-12-01T08:00:00Z', 3, 3, NULL, 'sha-active');
  `);
}

afterEach(() => {
  while (openDbs.length) openDbs.pop()!.close();
});

describe('sort normalizers', () => {
  it('normalizes known sort keys and falls back safely on invalid or prototype keys', () => {
    expect(normalizePlanSort('value_asc')).toBe('value_asc');
    expect(normalizePlanSort('date_asc')).toBe('date_asc');
    expect(normalizePlanSort('date_desc')).toBe('date_desc');
    expect(normalizePlanSort('toString')).toBe('value_desc');
    expect(normalizePlanSort(null)).toBe('value_desc');

    expect(normalizeActiveTenderSort('published_desc')).toBe('published_desc');
    expect(normalizeActiveTenderSort('value_desc')).toBe('value_desc');
    expect(normalizeActiveTenderSort('__proto__')).toBe('deadline_asc');
    expect(normalizeActiveTenderSort(undefined)).toBe('deadline_asc');
  });
});

describe('getPlansOverview', () => {
  it('gracefully handles empty tables', async () => {
    const { db } = createTestDb();
    const overview = await getPlansOverview(db, 2027);
    expect(overview).toEqual({
      year: 2027,
      totalPlans: 0,
      totalValueEur: 0,
      authorityCount: 0,
      securedCount: 0,
      euCount: 0,
      byContractType: [],
      byCpvDivision: [],
      byMonth: [],
      byProcedureType: [],
      syncedAt: null,
      sourceTotal: 0,
    });
  });

  it('returns totals, sorted dimension breakdowns, and sync timestamp', async () => {
    const { sqlite, db } = createTestDb();
    seedFixture(sqlite);

    const overview = await getPlansOverview(db, 2027);
    expect(overview.totalPlans).toBe(3);
    expect(overview.totalValueEur).toBe(580000);
    expect(overview.authorityCount).toBe(2);
    expect(overview.securedCount).toBe(1);
    expect(overview.euCount).toBe(1);
    expect(overview.syncedAt).toBe('2026-12-01T08:00:00Z');
    expect(overview.sourceTotal).toBe(3);
    expect(overview.byContractType.map((b) => b.bucket)).toEqual(['3', '2']);
    expect(overview.byCpvDivision.map((b) => b.bucket)).toEqual(['45', '30']);
    expect(overview.byProcedureType.map((b) => b.bucket)).toEqual(['2', '12']);
    expect(overview.byMonth.map((b) => b.bucket)).toEqual(['2027-03', '2027-12', 'unspecified']);

    // Different year has no stats and does not inherit 2027 sync metadata.
    const otherYear = await getPlansOverview(db, 2028);
    expect(otherYear.totalPlans).toBe(0);
    expect(otherYear.syncedAt).toBeNull();

    // Tie-breaker in byValueDesc (equal value, higher plan_count first) and year-agnostic sync row
    sqlite.exec(`
      INSERT INTO procurement_plan_stats (
        year, dimension, bucket, plan_count, total_value_eur, authority_count, secured_count, eu_count
      ) VALUES (2027, 'contract_type', '1', 5, 80000, 1, 0, 0);
      UPDATE eop_catalog_sync SET year = NULL WHERE kind = 'procurement_plans';
    `);
    const tied = await getPlansOverview(db);
    expect(tied.byContractType.map((b) => b.bucket)).toEqual(['3', '1', '2']);
    expect(tied.syncedAt).toBe('2026-12-01T08:00:00Z');
  });
});

describe('listProcurementPlans', () => {
  it('filters by FTS5 query, month (including December rollover), flags, value range, and joins authorities', async () => {
    const { sqlite, db } = createTestDb();
    seedFixture(sqlite);

    const all = await listProcurementPlans(db, { year: 2027, page: 1, pageSize: 10 });
    expect(all.total).toBe(3);
    expect(all.totalValueEur).toBe(580000);
    expect(all.items.map((i) => i.itemId)).toEqual([1, 2, 3]);
    expect(all.items[0]!.hasAuthorityProfile).toBe(true);
    expect(all.items[0]!.authoritySlug).toBe('999000101');
    expect(all.items[0]!.securedFunding).toBe(true);
    expect(all.items[1]!.securedFunding).toBe(false);
    expect(all.items[2]!.hasAuthorityProfile).toBe(false);
    expect(all.items[2]!.authoritySlug).toBeNull();
    expect(all.items[2]!.securedFunding).toBeNull();

    // FTS5 search with Cyrillic prefix
    const fts = await listProcurementPlans(db, { q: 'градина' });
    expect(fts.items.map((i) => i.itemId)).toEqual([1]);

    // Punctuation-only query falls back to unfiltered list without throwing
    const punct = await listProcurementPlans(db, { q: '""*' });
    expect(punct.total).toBe(3);

    // Filter combinations
    const mar = await listProcurementPlans(db, {
      buyerEik: '999000101',
      contractType: 3,
      cpvDivision: '45',
      procedureType: 2,
      fundingSource: 1,
      securedFunding: true,
      month: '2027-03',
      minValue: 100000,
      maxValue: 600000,
    });
    expect(mar.items.map((i) => i.itemId)).toEqual([1]);

    // December month filter rolls over cleanly to next year
    const dec = await listProcurementPlans(db, {
      month: '2027-12',
      securedFunding: false,
    });
    expect(dec.items.map((i) => i.itemId)).toEqual([2]);

    // month='unspecified' matches NULL dates, out-of-range typo years, and invalid months
    sqlite.exec(`
      INSERT INTO procurement_plans (
        item_id, plan_id, year, plan_version, buyer_eik, authority_id, buyer_name, name,
        estimated_procurement_date, synced_at
      ) VALUES
        (4, 21, 2027, 1, '999000202', 'auth:999000202', 'Агенция Пример', 'План със сгрешена година 1899',
         '1899-12-30', '2026-12-01T08:00:00Z'),
        (5, 22, 2027, 1, '999000202', 'auth:999000202', 'Агенция Пример', 'План с далечна година 2031',
         '2031-04-01', '2026-12-01T08:00:00Z'),
        (6, 23, 2027, 1, '999000202', 'auth:999000202', 'Агенция Пример', 'План в допустим прозорец 2026',
         '2026-12-15', '2026-12-01T08:00:00Z');
    `);
    const unspec = await listProcurementPlans(db, { year: 2027, month: 'unspecified' });
    expect(unspec.items.map((i) => i.itemId)).toEqual([3, 4, 5]);
    // Invalid month number (13) is ignored safely
    const badMonth = await listProcurementPlans(db, { year: 2027, month: '2027-13' });
    expect(badMonth.total).toBe(6);
    // Clean up extra test rows so subsequent assertions stay unchanged
    sqlite.exec('DELETE FROM procurement_plans WHERE item_id IN (4, 5, 6);');

    // Sort orders + pagination
    const asc = await listProcurementPlans(db, { sort: 'value_asc', pageSize: 2, page: 1 });
    expect(asc.items.map((i) => i.itemId)).toEqual([2, 1]);
    expect(asc.totalPages).toBe(2);

    const dateAsc = await listProcurementPlans(db, { sort: 'date_asc', page: 0, pageSize: 200 });
    expect(dateAsc.page).toBe(1);
    expect(dateAsc.pageSize).toBe(100);
    expect(dateAsc.items.map((i) => i.itemId)).toEqual([1, 2, 3]);

    const dateDesc = await listProcurementPlans(db, { sort: 'date_desc' });
    expect(dateDesc.items.map((i) => i.itemId)).toEqual([2, 1, 3]);

    // Default arguments work cleanly
    const defaults = await listProcurementPlans(db);
    expect(defaults.total).toBe(3);
  });
});

describe('getActiveTendersOverview and listActiveTenders', () => {
  it('gracefully handles empty active_tenders tables', async () => {
    const { db } = createTestDb();
    const overview = await getActiveTendersOverview(db);
    expect(overview.totalTenders).toBe(0);
    expect(overview.syncedAt).toBeNull();
    expect(overview.byStatus.map((s) => s.statusCode)).toEqual([1, 5, 2, 6]);
    expect(overview.byStatus.every((s) => s.tenderCount === 0)).toBe(true);
  });

  it('returns per-status rollups and supports all filters, FTS5/special_number search, and sorts', async () => {
    const { sqlite, db } = createTestDb();
    seedFixture(sqlite);

    const overview = await getActiveTendersOverview(db);
    expect(overview.totalTenders).toBe(3);
    expect(overview.totalValueEur).toBe(470000);
    expect(overview.euCount).toBe(1);
    expect(overview.complainedCount).toBe(1);
    expect(overview.syncedAt).toBe('2026-12-01T08:00:00Z');
    expect(overview.byStatus).toEqual([
      {
        statusCode: 1,
        tenderCount: 1,
        totalValueEur: 350000,
        authorityCount: 1,
        euCount: 1,
        complainedCount: 0,
      },
      {
        statusCode: 5,
        tenderCount: 1,
        totalValueEur: 120000,
        authorityCount: 1,
        euCount: 0,
        complainedCount: 1,
      },
      {
        statusCode: 2,
        tenderCount: 1,
        totalValueEur: 0,
        authorityCount: 1,
        euCount: 0,
        complainedCount: 0,
      },
      {
        statusCode: 6,
        tenderCount: 0,
        totalValueEur: 0,
        authorityCount: 0,
        euCount: 0,
        complainedCount: 0,
      },
    ]);

    const all = await listActiveTenders(db, { status: 'all', sort: 'deadline_asc' });
    expect(all.total).toBe(3);
    expect(all.items.map((t) => t.tenderId)).toEqual([502, 501, 503]);
    expect(all.items[1]!.hasAuthorityProfile).toBe(true);
    expect(all.items[1]!.authoritySlug).toBe('999000101');
    expect(all.items[2]!.hasAuthorityProfile).toBe(false);
    expect(all.items[2]!.authoritySlug).toBeNull();

    const bySpecial = await listActiveTenders(db, { q: '99902-2026-0099' });
    expect(bySpecial.items.map((t) => t.tenderId)).toEqual([503]);

    const byText = await listActiveTenders(db, { q: 'енергийна' });
    expect(byText.items.map((t) => t.tenderId)).toEqual([501]);

    const filtered = await listActiveTenders(db, {
      status: 1,
      buyerEik: '999000101',
      contractType: 3,
      cpvDivision: '45',
      procedureType: 2,
      euOnly: true,
      minValue: 100000,
      maxValue: 400000,
      sort: 'value_desc',
    });
    expect(filtered.items.map((t) => t.tenderId)).toEqual([501]);

    const complained = await listActiveTenders(db, {
      complainedOnly: true,
      sort: 'published_desc',
    });
    expect(complained.items.map((t) => t.tenderId)).toEqual([502]);

    const defaults = await listActiveTenders(db);
    expect(defaults.total).toBe(3);
  });
});

describe('getAuthorityPlansAndActive', () => {
  it('returns empty structure for blank EIK and aggregated top-5 slices for a matching authority', async () => {
    const { sqlite, db } = createTestDb();
    seedFixture(sqlite);

    const blank = await getAuthorityPlansAndActive(db, '  ');
    expect(blank.activeCount).toBe(0);
    expect(blank.planCount).toBe(0);
    expect(blank.upcomingActive).toEqual([]);
    expect(blank.topPlans).toEqual([]);

    const summary = await getAuthorityPlansAndActive(db, '999000101', 2027);
    expect(summary.activeCount).toBe(2);
    expect(summary.activeOpenCount).toBe(1);
    expect(summary.activeValueEur).toBe(470000);
    // Open status (1) ranks before Paused status (5)
    expect(summary.upcomingActive.map((t) => t.tenderId)).toEqual([501, 502]);
    expect(summary.planCount).toBe(2);
    expect(summary.planValueEur).toBe(580000);
    // Sorted by estimated_value_eur DESC
    expect(summary.topPlans.map((p) => p.itemId)).toEqual([1, 2]);
  });
});

describe('streamProcurementPlansCsv and streamActiveTendersCsv', () => {
  it('streams UTF-8 BOM CSV with formula-injection protection, filters, and row cap', async () => {
    const { sqlite, db } = createTestDb();
    seedFixture(sqlite);
    sqlite.exec(`
      UPDATE procurement_plans SET name = '=SUM(1,2) Тест' WHERE item_id = 1;
      UPDATE active_tenders SET name = '+CMD("calc") Тест' WHERE tender_id = 501;
    `);

    const plansRes = streamProcurementPlansCsv(db, { year: 2027, buyerEik: '999000101' });
    expect(plansRes.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(plansRes.headers.get('Content-Disposition')).toBe(
      'attachment; filename="sigma-plans-2027.csv"',
    );
    const plansBuf = new Uint8Array(await plansRes.arrayBuffer());
    expect([...plansBuf.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const plansText = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(plansBuf);
    expect(plansText.startsWith('\uFEFFitem_id,plan_id,year,')).toBe(true);
    expect(plansText).toContain('"\'=SUM(1,2) Тест"');
    const plansLines = plansText.trim().split('\n');
    expect(plansLines).toHaveLength(3); // header + 2 rows

    // Row cap is respected cleanly (including 0)
    const cappedPlans = await streamProcurementPlansCsv(db, { year: 2027 }, 1).text();
    expect(cappedPlans.trim().split('\n')).toHaveLength(2);
    const emptyPlans = await streamProcurementPlansCsv(db, { year: 2027 }, 0).text();
    expect(emptyPlans.trim().split('\n')).toHaveLength(1);

    const activeRes = streamActiveTendersCsv(db, { status: 1 });
    expect(activeRes.headers.get('Content-Disposition')).toBe(
      'attachment; filename="sigma-active-tenders.csv"',
    );
    const activeBuf = new Uint8Array(await activeRes.arrayBuffer());
    expect([...activeBuf.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const activeText = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(
      activeBuf,
    );
    expect(activeText.startsWith('\uFEFFtender_id,special_number,status,')).toBe(true);
    expect(activeText).toContain('"\'+CMD(""calc"") Тест"');
    expect(activeText).toContain('https://app.eop.bg/today/501');
    expect(activeText.trim().split('\n')).toHaveLength(2); // header + 1 open tender

    const allActive = await streamActiveTendersCsv(db, { status: 'all' }, 2).text();
    expect(allActive.trim().split('\n')).toHaveLength(3); // header + 2 capped rows
    const zeroActive = await streamActiveTendersCsv(db, { status: 'all' }, 0).text();
    expect(zeroActive.trim().split('\n')).toHaveLength(1);

    // Full export covers nullable columns (contract_type, procedure_type, funding_source, duration, is_social) and empty match
    sqlite.exec(`
      UPDATE procurement_plans SET contract_type = NULL, procedure_type = NULL, funding_source = NULL WHERE item_id = 3;
      UPDATE active_tenders SET contract_type = NULL, procedure_type = NULL WHERE tender_id = 503;
    `);
    const fullPlans = await streamProcurementPlansCsv(db).text();
    expect(fullPlans.trim().split('\n')).toHaveLength(4);
    const noPlans = await streamProcurementPlansCsv(db, { buyerEik: '000000000' }).text();
    expect(noPlans.trim().split('\n')).toHaveLength(1);

    const fullActive = await streamActiveTendersCsv(db).text();
    expect(fullActive.trim().split('\n')).toHaveLength(4);
    const noActive = await streamActiveTendersCsv(db, { buyerEik: '000000000' }).text();
    expect(noActive.trim().split('\n')).toHaveLength(1);
  });
});
