import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { d1FromSqlite } from '@sigma/test-support';
import type { RawActiveTenderItem } from '@sigma/ingest';
import {
  finalizeActiveTendersSyncToD1,
  syncActiveTendersForStatusToD1,
  syncActiveTendersToD1,
} from './eop-catalog';

const migrationsDir = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../packages/db/migrations',
);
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

function rawTender(overrides: Partial<RawActiveTenderItem> = {}): RawActiveTenderItem {
  return {
    TenderId: 1001,
    PublishedTenderId: 2001,
    OrganizationId: 500,
    SpecialNumber: '99901-2026-0001',
    TenderName: 'Тестова процедура за ремонт',
    TenderDescription: 'Описание на тестова процедура',
    OrganizationName: 'Община Тест',
    OwnerRegistryNumber: '999000101',
    TenderStatus: 1,
    TypeOfContract: 3,
    ProcedureType: 2,
    TenderMainCpv: '45000000',
    TenderAmount: 195583,
    TenderCurrency: 3,
    PublicationDate: '2026-11-28T00:00:00Z',
    OffersReceivingDeadline: '2026-12-20T21:59:59Z',
    LotCount: 1,
    OfferCount: 3,
    IsFrameworkAgreement: true,
    IsJointProcurement: false,
    IsInnovativeTender: true,
    HasPreliminaryControl: true,
    EuropeanProgramCodes: 'BG16FFPR002',
    EuropeanProgramText: 'Тестова оперативна програма',
    DossierLinks: 'http://reg.cpc.bg/Dossier.aspx?DossID=9990001',
    ParentTenderId: 999,
    ParentTenderSpecialNumber: '99901-2025-0009',
    Criterion: 1,
    Specialty: { IsEUFunded: true },
    ...overrides,
  };
}

afterEach(() => {
  while (openDbs.length) openDbs.pop()!.close();
});

describe('apps/etl active tenders sync', () => {
  it('syncs all statuses, rebuilds FTS5, recomputes active_tender_stats, and stamps eop_catalog_sync', async () => {
    const { sqlite, db } = createTestDb();
    const sleeps: number[] = [];

    const result = await syncActiveTendersToD1(db, {
      now: () => '2026-12-01T12:00:00Z',
      pageSize: 1,
      batchSize: 1,
      paceMs: 10,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      fetchPage: async ({ status, startIndex }) => {
        if (status === 1) {
          return {
            resultsCount: 2,
            items: [
              rawTender({
                TenderId: startIndex === 1 ? 1001 : 1002,
                TenderName: startIndex === 1 ? 'Ремонт на мост' : 'Доставка на техника',
                TenderStatus: 1,
                TenderAmount: startIndex === 1 ? 10000 : 20000,
                TenderCurrency: 1,
              }),
            ],
          };
        }
        if (status === 5) {
          return {
            resultsCount: 1,
            items: [
              rawTender({
                TenderId: 1005,
                TenderStatus: 5,
                IsComplainedAbout: true,
                Specialty: { IsEUFunded: false },
                TenderAmount: 5000,
                TenderCurrency: 1,
              }),
            ],
          };
        }
        return { resultsCount: 0, items: [] };
      },
    });

    expect(result).toEqual({
      syncedAt: '2026-12-01T12:00:00Z',
      written: 3,
      sourceTotal: 3,
      byStatus: { 1: 2, 5: 1, 2: 0, 6: 0 },
    });
    expect(sleeps).toEqual([10]);

    // Enriched 0034 detail columns are persisted cleanly
    const detailRow = sqlite
      .prepare(
        `SELECT organization_id, offer_count, is_framework, is_joint, is_innovative,
                has_preliminary_control, eu_program_codes, eu_program_text, dossier_links,
                parent_tender_id, parent_tender_number
         FROM active_tenders
         WHERE tender_id = 1001`,
      )
      .get();
    expect(detailRow).toEqual({
      organization_id: 500,
      offer_count: 3,
      is_framework: 1,
      is_joint: 0,
      is_innovative: 1,
      has_preliminary_control: 1,
      eu_program_codes: 'BG16FFPR002',
      eu_program_text: 'Тестова оперативна програма',
      dossier_links: 'http://reg.cpc.bg/Dossier.aspx?DossID=9990001',
      parent_tender_id: 999,
      parent_tender_number: '99901-2025-0009',
    });

    // FTS5 index is rebuilt and searchable
    const ftsHits = sqlite
      .prepare("SELECT rowid FROM active_tenders_fts WHERE active_tenders_fts MATCH 'мост*'")
      .all() as { rowid: number }[];
    expect(ftsHits.map((r) => r.rowid)).toEqual([1001]);

    // Stats rollup matches inserted rows
    const stats = sqlite
      .prepare(
        'SELECT status_code, tender_count, total_value_eur, authority_count, eu_count, complained_count FROM active_tender_stats ORDER BY status_code',
      )
      .all();
    expect(stats).toEqual([
      {
        status_code: 1,
        tender_count: 2,
        total_value_eur: 30000,
        authority_count: 1,
        eu_count: 2,
        complained_count: 0,
      },
      {
        status_code: 5,
        tender_count: 1,
        total_value_eur: 5000,
        authority_count: 1,
        eu_count: 0,
        complained_count: 1,
      },
    ]);

    // eop_catalog_sync is stamped cleanly
    const syncRow = sqlite
      .prepare(
        "SELECT kind, synced_at, row_count, source_total, year FROM eop_catalog_sync WHERE kind = 'active_tenders'",
      )
      .get();
    expect(syncRow).toEqual({
      kind: 'active_tenders',
      synced_at: '2026-12-01T12:00:00Z',
      row_count: 3,
      source_total: 3,
      year: null,
    });
  });

  it('replaces stale rows for a status and handles transitions across statuses via INSERT OR REPLACE', async () => {
    const { sqlite, db } = createTestDb();
    await syncActiveTendersForStatusToD1(db, 1, {
      syncedAt: '2026-12-01T10:00:00Z',
      fetchPage: async () => ({
        resultsCount: 2,
        items: [
          rawTender({ TenderId: 1001, TenderStatus: 1 }),
          rawTender({ TenderId: 1002, TenderStatus: 1 }),
        ],
      }),
    });

    // Tender 1001 transitions to status 2 while status 1 is still present
    await syncActiveTendersForStatusToD1(db, 2, {
      syncedAt: '2026-12-01T11:00:00Z',
      fetchPage: async () => ({
        resultsCount: 1,
        items: [rawTender({ TenderId: 1001, TenderStatus: 2 })],
      }),
    });
    await finalizeActiveTendersSyncToD1(db, {
      syncedAt: '2026-12-01T11:00:00Z',
      sourceTotal: 2,
    });

    const rows = sqlite
      .prepare('SELECT tender_id, status_code FROM active_tenders ORDER BY tender_id')
      .all();
    expect(rows).toEqual([
      { tender_id: 1001, status_code: 2 },
      { tender_id: 1002, status_code: 1 },
    ]);
  });

  it('preserves existing D1 rows when upstream fetch fails or returns incomplete pages', async () => {
    const { sqlite, db } = createTestDb();
    await syncActiveTendersForStatusToD1(db, 1, {
      syncedAt: '2026-12-01T10:00:00Z',
      fetchPage: async () => ({
        resultsCount: 1,
        items: [rawTender({ TenderId: 1001, TenderStatus: 1 })],
      }),
    });

    await expect(
      syncActiveTendersForStatusToD1(db, 1, {
        syncedAt: '2026-12-01T11:00:00Z',
        fetchPage: async () => ({ resultsCount: 5, items: [] }),
      }),
    ).rejects.toThrow(/incomplete paging/);

    await expect(
      syncActiveTendersForStatusToD1(db, 1, {
        syncedAt: '2026-12-01T11:00:00Z',
        fetchPage: async () => ({ resultsCount: 3, items: [rawTender({ TenderId: 9999 })] }),
      }),
    ).rejects.toThrow(/total count mismatch/);

    // Original row is still intact
    expect(sqlite.prepare('SELECT tender_id FROM active_tenders').all()).toEqual([
      { tender_id: 1001 },
    ]);
  });

  it('uses fetchActiveTendersPage by default when fetchPage is omitted', async () => {
    const { db } = createTestDb();
    const fakeFetch = vi.fn(async () =>
      Response.json({
        ResultsCount: 1,
        CurrentPageResults: [rawTender({ TenderId: 3001, TenderStatus: 1 })],
      }),
    ) as unknown as typeof fetch;

    const res = await syncActiveTendersForStatusToD1(db, 1, {
      baseUrl: 'https://service.eop.bg',
      syncedAt: '2026-12-01T12:00:00Z',
      fetch: fakeFetch,
      sleep: async () => {},
    });
    expect(res).toEqual({ status: 1, sourceTotal: 1, written: 1 });
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });

  it('supports default clock/sleep and countTolerance on trailing empty page', async () => {
    const { db } = createTestDb();
    let call = 0;
    const res = await syncActiveTendersToD1(db, {
      statuses: [1],
      pageSize: 1,
      paceMs: 1,
      countTolerance: 1,
      fetchPage: async () => {
        call += 1;
        if (call === 1) return { resultsCount: 2, items: [rawTender({ TenderId: 4001 })] };
        return { resultsCount: 2, items: [] };
      },
    });
    expect(res.written).toBe(1);
    expect(res.sourceTotal).toBe(2);
    expect(res.syncedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});
