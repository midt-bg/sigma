// Active ЦАИС ЕОП tenders sync into D1 for the scheduled ETL Worker.
// Keeps each status fetch + upsert bounded so Cloudflare Workers CPU and D1 batch limits hold.

import {
  ACTIVE_TENDER_COLS,
  EOP_ACTIVE_TENDER_STATUS_CODES,
  EOP_CATALOG_PAGE_SIZE,
  fetchActiveTendersPage,
  normalizeActiveTender,
  type ActiveTenderRow,
  type EopActiveTenderStatusCode,
  type EopCatalogFetchOptions,
  type RawActiveTenderItem,
} from '@sigma/ingest';

const DEFAULT_BATCH_SIZE = 100;
const INSERT_ACTIVE_TENDER_SQL = `INSERT OR REPLACE INTO active_tenders (${ACTIVE_TENDER_COLS.join(', ')}) VALUES (${ACTIVE_TENDER_COLS.map(() => '?').join(', ')})`;

export type ActiveTenderPageFetcher = (opts: {
  status: EopActiveTenderStatusCode;
  startIndex: number;
  endIndex: number;
}) => Promise<{ resultsCount: number; items: RawActiveTenderItem[] }>;

export interface SyncActiveStatusOptions {
  baseUrl?: string;
  syncedAt: string;
  fetchPage?: ActiveTenderPageFetcher;
  fetch?: typeof fetch;
  pageSize?: number;
  paceMs?: number;
  sleep?: (ms: number) => Promise<void>;
  batchSize?: number;
  countTolerance?: number;
}

export interface SyncActiveStatusResult {
  status: EopActiveTenderStatusCode;
  sourceTotal: number;
  written: number;
}

export interface SyncActiveTendersOptions {
  baseUrl?: string;
  statuses?: readonly EopActiveTenderStatusCode[];
  fetchPage?: ActiveTenderPageFetcher;
  fetch?: typeof fetch;
  now?: () => string;
  pageSize?: number;
  paceMs?: number;
  sleep?: (ms: number) => Promise<void>;
  batchSize?: number;
  countTolerance?: number;
}

export interface SyncActiveTendersResult {
  syncedAt: string;
  written: number;
  sourceTotal: number;
  byStatus: Record<number, number>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function dedupeTenders(rows: readonly ActiveTenderRow[]): ActiveTenderRow[] {
  const byId = new Map<number, ActiveTenderRow>();
  for (const row of rows) byId.set(row.tender_id, row);
  return [...byId.values()];
}

function bindTenderInsert(db: D1Database, row: ActiveTenderRow): D1PreparedStatement {
  const record = row as unknown as Record<string, unknown>;
  return db.prepare(INSERT_ACTIVE_TENDER_SQL).bind(...ACTIVE_TENDER_COLS.map((col) => record[col]));
}

/**
 * Fetch all pages for one official active-tender status and replace its rows in D1.
 * Fetches completely before touching D1 so a transient upstream outage preserves existing rows.
 */
export async function syncActiveTendersForStatusToD1(
  db: D1Database,
  status: EopActiveTenderStatusCode,
  opts: SyncActiveStatusOptions,
): Promise<SyncActiveStatusResult> {
  const pageSize = Math.max(1, opts.pageSize ?? EOP_CATALOG_PAGE_SIZE);
  const paceMs = Math.max(0, opts.paceMs ?? 150);
  const batchSize = Math.max(1, opts.batchSize ?? DEFAULT_BATCH_SIZE);
  const tolerance = Math.max(0, opts.countTolerance ?? 0);
  const sleep = opts.sleep ?? defaultSleep;

  const fetchOpts: EopCatalogFetchOptions = {
    baseUrl: opts.baseUrl,
    fetch: opts.fetch,
    sleep,
  };
  const getPage: ActiveTenderPageFetcher =
    opts.fetchPage ??
    ((req) =>
      fetchActiveTendersPage({
        ...fetchOpts,
        status: req.status,
        startIndex: req.startIndex,
        endIndex: req.endIndex,
      }));

  const rawItems: RawActiveTenderItem[] = [];
  let sourceTotal = 0;
  let startIndex = 1;
  let page = 0;

  for (;;) {
    if (page > 0 && paceMs > 0) await sleep(paceMs);
    page += 1;
    const endIndex = startIndex + pageSize - 1;
    const res = await getPage({ status, startIndex, endIndex });
    sourceTotal = res.resultsCount;
    rawItems.push(...res.items);

    if (sourceTotal === 0) break;
    if (res.items.length === 0) {
      if (rawItems.length + tolerance < sourceTotal) {
        throw new Error(
          `active tenders status=${status}: incomplete paging — got ${rawItems.length} of ${sourceTotal}`,
        );
      }
      break;
    }
    if (endIndex >= sourceTotal) break;
    startIndex += pageSize;
  }

  if (Math.abs(rawItems.length - sourceTotal) > tolerance) {
    throw new Error(
      `active tenders status=${status}: total count mismatch — fetched ${rawItems.length}, expected ${sourceTotal}`,
    );
  }

  const rows = dedupeTenders(
    rawItems
      .map((raw) => normalizeActiveTender(raw, opts.syncedAt, status))
      .filter((row): row is ActiveTenderRow => row !== null),
  );

  const deleteStmt = db.prepare('DELETE FROM active_tenders WHERE status_code = ?').bind(status);
  if (rows.length === 0) {
    await db.batch([deleteStmt]);
    return { status, sourceTotal, written: 0 };
  }

  for (let i = 0; i < rows.length; i += batchSize) {
    const stmts = rows.slice(i, i + batchSize).map((row) => bindTenderInsert(db, row));
    if (i === 0) stmts.unshift(deleteStmt);
    await db.batch(stmts);
  }

  return { status, sourceTotal, written: rows.length };
}

/**
 * Rebuild active_tenders_fts, recompute active_tender_stats from active_tenders, and stamp
 * eop_catalog_sync ('active_tenders') in one atomic D1 batch.
 */
export async function finalizeActiveTendersSyncToD1(
  db: D1Database,
  { syncedAt, sourceTotal }: { syncedAt: string; sourceTotal: number },
): Promise<void> {
  await db.batch([
    db.prepare(`INSERT INTO active_tenders_fts(active_tenders_fts) VALUES('rebuild')`),
    db.prepare('DELETE FROM active_tender_stats'),
    db.prepare(
      `INSERT INTO active_tender_stats (
         status_code, tender_count, total_value_eur, authority_count, eu_count, complained_count
       )
       SELECT status_code,
              COUNT(*),
              ROUND(COALESCE(SUM(estimated_value_eur), 0), 2),
              COUNT(DISTINCT COALESCE(buyer_eik, buyer_name)),
              COALESCE(SUM(is_eu_funded), 0),
              COALESCE(SUM(is_complained), 0)
       FROM active_tenders
       GROUP BY status_code`,
    ),
    db
      .prepare(
        `INSERT OR REPLACE INTO eop_catalog_sync (kind, synced_at, row_count, source_total, year, manifest_sha256)
         VALUES ('active_tenders', ?, (SELECT COUNT(*) FROM active_tenders), ?, NULL, NULL)`,
      )
      .bind(syncedAt, sourceTotal),
  ]);
}

/** Full active-tenders refresh across all official statuses (1, 5, 2, 6) + FTS/stats/sync stamp. */
export async function syncActiveTendersToD1(
  db: D1Database,
  opts: SyncActiveTendersOptions = {},
): Promise<SyncActiveTendersResult> {
  const syncedAt = (opts.now ?? (() => new Date().toISOString()))();
  const statuses = opts.statuses ?? EOP_ACTIVE_TENDER_STATUS_CODES;
  const byStatus: Record<number, number> = {};
  let written = 0;
  let sourceTotal = 0;

  for (const status of statuses) {
    const res = await syncActiveTendersForStatusToD1(db, status, {
      baseUrl: opts.baseUrl,
      syncedAt,
      fetchPage: opts.fetchPage,
      fetch: opts.fetch,
      pageSize: opts.pageSize,
      paceMs: opts.paceMs,
      sleep: opts.sleep,
      batchSize: opts.batchSize,
      countTolerance: opts.countTolerance,
    });
    byStatus[status] = res.written;
    written += res.written;
    sourceTotal += res.sourceTotal;
  }

  await finalizeActiveTendersSyncToD1(db, { syncedAt, sourceTotal });
  return { syncedAt, written, sourceTotal, byStatus };
}
