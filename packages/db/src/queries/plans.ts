// Read-only D1 queries for Indicative Annual Procurement Plans (чл. 230а ЗОП) and
// Active Published Tenders from ЦАИС ЕОП (migration 0033).

import {
  EOP_ACTIVE_TENDER_STATUS_CODES,
  cents,
  cleanName,
  entityName,
  eopTenderUrl,
  formatContractType,
  formatDuration,
  formatFundingSource,
  formatProcedureType,
  formatTenderStatus,
  type EopActiveTenderStatusCode,
} from '@sigma/shared';
import { csvResponse } from './csv';
import { companySlug, contractSlug } from './identity';
import { lookup } from './lookup';
import { searchMatchQuery } from './search';

export type PlanSort = 'value_desc' | 'value_asc' | 'date_asc' | 'date_desc';
export type ActiveTenderSort = 'deadline_asc' | 'published_desc' | 'value_desc';

export interface PlanStatBucket {
  bucket: string;
  planCount: number;
  totalValueEur: number;
  authorityCount: number;
  securedCount: number;
  euCount: number;
}

export interface PlansOverview {
  year: number;
  totalPlans: number;
  totalValueEur: number;
  authorityCount: number;
  securedCount: number;
  euCount: number;
  byContractType: PlanStatBucket[];
  byCpvDivision: PlanStatBucket[];
  byMonth: PlanStatBucket[];
  byProcedureType: PlanStatBucket[];
  syncedAt: string | null;
  sourceTotal: number;
}

export interface ProcurementPlanListItem {
  itemId: number;
  planId: number;
  year: number;
  planVersion: number;
  orderNumber: number | null;
  buyerEik: string | null;
  authorityId: string | null;
  authoritySlug: string | null;
  hasAuthorityProfile: boolean;
  buyerName: string;
  buyerBatchNumber: number | null;
  name: string;
  contractType: number | null;
  cpvCode: string | null;
  cpvDivision: string | null;
  procedureType: number | null;
  estimatedValueEur: number | null;
  fundingSource: number | null;
  securedFunding: boolean | null;
  estimatedProcurementDate: string | null;
  estimatedContractDate: string | null;
  estimatedExecutionStartDate: string | null;
  durationValue: number | null;
  durationUnit: number | null;
  confirmationDate: string | null;
  publishedDate: string | null;
  additionalInfo: string | null;
  relatedTenderNumbers: string | null;
}

export interface ListProcurementPlansParams {
  q?: string | null;
  year?: number;
  buyerEik?: string | null;
  contractType?: number | null;
  cpvDivision?: string | null;
  procedureType?: number | null;
  fundingSource?: number | null;
  securedFunding?: boolean | null;
  month?: string | null;
  minValue?: number | null;
  maxValue?: number | null;
  sort?: PlanSort;
  page?: number;
  pageSize?: number;
}

export interface ProcurementPlansPage {
  items: ProcurementPlanListItem[];
  total: number;
  totalValueEur: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface ActiveTenderStatusSummary {
  statusCode: EopActiveTenderStatusCode;
  tenderCount: number;
  totalValueEur: number;
  authorityCount: number;
  euCount: number;
  complainedCount: number;
}

export interface ActiveTendersOverview {
  totalTenders: number;
  totalValueEur: number;
  euCount: number;
  complainedCount: number;
  byStatus: ActiveTenderStatusSummary[];
  syncedAt: string | null;
  sourceTotal: number;
}

export interface ActiveTenderListItem {
  tenderId: number;
  publishedTenderId: number | null;
  specialNumber: string | null;
  buyerEik: string | null;
  authorityId: string | null;
  authoritySlug: string | null;
  hasAuthorityProfile: boolean;
  buyerName: string;
  name: string;
  description: string | null;
  statusCode: number;
  contractType: number | null;
  procedureType: number | null;
  cpvCode: string | null;
  cpvDivision: string | null;
  estimatedValueEur: number | null;
  originalAmount: number | null;
  originalCurrency: string | null;
  publicationDate: string | null;
  offersDeadline: string | null;
  lotCount: number;
  isEuFunded: boolean;
  isComplained: boolean;
  isStrategic: boolean;
  isEco: boolean;
  isSocial: boolean;
  criterion: number | null;
}

export interface ListActiveTendersParams {
  q?: string | null;
  status?: EopActiveTenderStatusCode | 'all' | null;
  buyerEik?: string | null;
  contractType?: number | null;
  cpvDivision?: string | null;
  procedureType?: number | null;
  euOnly?: boolean;
  complainedOnly?: boolean;
  minValue?: number | null;
  maxValue?: number | null;
  sort?: ActiveTenderSort;
  page?: number;
  pageSize?: number;
}

export interface ActiveTendersPage {
  items: ActiveTenderListItem[];
  total: number;
  totalValueEur: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface AuthorityPlansAndActive {
  eik: string;
  year: number;
  activeCount: number;
  activeOpenCount: number;
  /** Null when none of the tenders has a forecast. */
  activeValueEur: number | null;
  upcomingActive: ActiveTenderListItem[];
  planCount: number;
  /** Null when none of the planned items has a forecast. */
  planValueEur: number | null;
  topPlans: ProcurementPlanListItem[];
}

export interface SectorTopContractor {
  bidderId: string;
  eik: string | null;
  name: string;
  contractCount: number;
  totalValueEur: number;
  slug: string;
}

export interface SectorRecentContract {
  id: string;
  slug: string;
  title: string;
  signedAt: string | null;
  amountEur: number | null;
  contractorName: string;
  contractorEik: string | null;
  contractorSlug: string;
}

export interface AuthoritySectorContext {
  authorityId: string;
  cpvDivision: string;
  contractCount: number;
  totalValueEur: number;
  avgValueEur: number | null;
  singleOfferCount: number;
  knownBidsCount: number;
  topContractors: SectorTopContractor[];
  recentContracts: SectorRecentContract[];
}

export interface PlanSummary {
  totalItems: number;
  totalValueEur: number;
}

export interface RelatedActiveTenderSummary {
  tenderId: number;
  specialNumber: string | null;
  name: string;
  statusCode: number;
  estimatedValueEur: number | null;
  offersDeadline: string | null;
}

export interface ProcurementPlanDetail extends Omit<
  ProcurementPlanListItem,
  'relatedTenderNumbers'
> {
  organizationId: number | null;
  administrativeInfo: string | null;
  relatedTenderNumbers: string[];
  syncedAt: string;
  planSummary: PlanSummary;
  siblingItems: ProcurementPlanListItem[];
  relatedActiveTenders: RelatedActiveTenderSummary[];
  sectorContext: AuthoritySectorContext | null;
}

export interface AwardedContractSummary {
  id: string;
  slug: string;
  title: string;
  signedAt: string | null;
  publishedAt: string | null;
  amountEur: number | null;
  contractNumber: string | null;
  contractorName: string;
  contractorEik: string | null;
  contractorSlug: string;
}

export interface RelatedPlanSummary {
  itemId: number;
  planId: number;
  year: number;
  name: string;
  estimatedValueEur: number | null;
  estimatedProcurementDate: string | null;
  buyerName: string;
}

export interface ActiveTenderDetail extends ActiveTenderListItem {
  organizationId: number | null;
  offerCount: number | null;
  isFramework: boolean;
  isJoint: boolean;
  isInnovative: boolean;
  hasPreliminaryControl: boolean;
  euProgramCodes: string | null;
  euProgramText: string | null;
  dossierLinks: string | null;
  parentTenderId: number | null;
  parentTenderNumber: string | null;
  syncedAt: string;
  awardedContracts: AwardedContractSummary[];
  relatedPlans: RelatedPlanSummary[];
  siblingActiveTenders: ActiveTenderListItem[];
  sectorContext: AuthoritySectorContext | null;
}

const PLAN_SORTS: Record<PlanSort, string> = lookup({
  value_desc: 'COALESCE(p.estimated_value_eur, -1) DESC, p.item_id ASC',
  value_asc: 'COALESCE(p.estimated_value_eur, 1e18) ASC, p.item_id ASC',
  date_asc: "COALESCE(p.estimated_procurement_date, '9999-99-99') ASC, p.item_id ASC",
  date_desc: "COALESCE(p.estimated_procurement_date, '') DESC, p.item_id ASC",
});

const ACTIVE_SORTS: Record<ActiveTenderSort, string> = lookup({
  deadline_asc: "COALESCE(t.offers_deadline, '9999-99-99') ASC, t.tender_id ASC",
  published_desc: "COALESCE(t.publication_date, '') DESC, t.tender_id DESC",
  value_desc: 'COALESCE(t.estimated_value_eur, -1) DESC, t.tender_id ASC',
});

export function normalizePlanSort(value: string | null | undefined): PlanSort {
  return value != null && value in PLAN_SORTS ? (value as PlanSort) : 'value_desc';
}

export function normalizeActiveTenderSort(value: string | null | undefined): ActiveTenderSort {
  return value != null && value in ACTIVE_SORTS ? (value as ActiveTenderSort) : 'deadline_asc';
}

function clampPage(page: number | undefined): number {
  return typeof page === 'number' && Number.isInteger(page) && page >= 1 ? page : 1;
}

function clampPageSize(pageSize: number | undefined): number {
  if (typeof pageSize !== 'number' || !Number.isInteger(pageSize) || pageSize < 1) return 25;
  return Math.min(pageSize, 100);
}

interface PlanStatDbRow {
  dimension: string;
  bucket: string;
  plan_count: number;
  total_value_eur: number;
  authority_count: number;
  secured_count: number;
  eu_count: number;
}

interface SyncRow {
  synced_at: string;
  row_count: number;
  source_total: number;
  year: number | null;
}

interface PlanDbRow {
  item_id: number;
  plan_id: number;
  year: number;
  plan_version: number;
  order_number: number | null;
  buyer_eik: string | null;
  authority_id: string | null;
  has_authority: number;
  buyer_name: string;
  buyer_batch_number: number | null;
  name: string;
  contract_type: number | null;
  cpv_code: string | null;
  cpv_division: string | null;
  procedure_type: number | null;
  estimated_value_eur: number | null;
  funding_source: number | null;
  secured_funding: number | null;
  estimated_procurement_date: string | null;
  estimated_contract_date: string | null;
  estimated_execution_start_date: string | null;
  duration_value: number | null;
  duration_unit: number | null;
  confirmation_date: string | null;
  published_date: string | null;
  additional_info: string | null;
  related_tender_numbers: string | null;
}

interface ActiveStatDbRow {
  status_code: number;
  tender_count: number;
  total_value_eur: number;
  authority_count: number;
  eu_count: number;
  complained_count: number;
}

interface ActiveTenderDbRow {
  tender_id: number;
  published_tender_id: number | null;
  special_number: string | null;
  buyer_eik: string | null;
  authority_id: string | null;
  has_authority: number;
  buyer_name: string;
  name: string;
  description: string | null;
  status_code: number;
  contract_type: number | null;
  procedure_type: number | null;
  cpv_code: string | null;
  cpv_division: string | null;
  estimated_value_eur: number | null;
  original_amount: number | null;
  original_currency: string | null;
  publication_date: string | null;
  offers_deadline: string | null;
  lot_count: number;
  is_eu_funded: number;
  is_complained: number;
  is_strategic: number;
  is_eco: number;
  is_social: number;
  criterion: number | null;
}

function toPlanItem(r: PlanDbRow): ProcurementPlanListItem {
  const hasProfile = r.has_authority === 1;
  return {
    itemId: r.item_id,
    planId: r.plan_id,
    year: r.year,
    planVersion: r.plan_version,
    orderNumber: r.order_number,
    buyerEik: r.buyer_eik,
    authorityId: r.authority_id,
    authoritySlug: hasProfile && r.buyer_eik ? r.buyer_eik : null,
    hasAuthorityProfile: hasProfile,
    buyerName: r.buyer_name,
    buyerBatchNumber: r.buyer_batch_number,
    name: r.name,
    contractType: r.contract_type,
    cpvCode: r.cpv_code,
    cpvDivision: r.cpv_division,
    procedureType: r.procedure_type,
    estimatedValueEur: r.estimated_value_eur,
    fundingSource: r.funding_source,
    securedFunding: r.secured_funding === 1 ? true : r.secured_funding === 0 ? false : null,
    estimatedProcurementDate: r.estimated_procurement_date,
    estimatedContractDate: r.estimated_contract_date,
    estimatedExecutionStartDate: r.estimated_execution_start_date,
    durationValue: r.duration_value,
    durationUnit: r.duration_unit,
    confirmationDate: r.confirmation_date,
    publishedDate: r.published_date,
    additionalInfo: r.additional_info,
    relatedTenderNumbers: r.related_tender_numbers,
  };
}

function toActiveTenderItem(r: ActiveTenderDbRow): ActiveTenderListItem {
  const hasProfile = r.has_authority === 1;
  return {
    tenderId: r.tender_id,
    publishedTenderId: r.published_tender_id,
    specialNumber: r.special_number,
    buyerEik: r.buyer_eik,
    authorityId: r.authority_id,
    authoritySlug: hasProfile && r.buyer_eik ? r.buyer_eik : null,
    hasAuthorityProfile: hasProfile,
    buyerName: r.buyer_name,
    name: r.name,
    description: r.description,
    statusCode: r.status_code,
    contractType: r.contract_type,
    procedureType: r.procedure_type,
    cpvCode: r.cpv_code,
    cpvDivision: r.cpv_division,
    estimatedValueEur: r.estimated_value_eur,
    originalAmount: r.original_amount,
    originalCurrency: r.original_currency,
    publicationDate: r.publication_date,
    offersDeadline: r.offers_deadline,
    lotCount: r.lot_count,
    isEuFunded: r.is_eu_funded === 1,
    isComplained: r.is_complained === 1,
    isStrategic: r.is_strategic === 1,
    isEco: r.is_eco === 1,
    isSocial: r.is_social === 1,
    criterion: r.criterion,
  };
}

function toPlanBucket(r: PlanStatDbRow): PlanStatBucket {
  return {
    bucket: r.bucket,
    planCount: r.plan_count,
    totalValueEur: r.total_value_eur,
    authorityCount: r.authority_count,
    securedCount: r.secured_count,
    euCount: r.eu_count,
  };
}

const byValueDesc = (a: PlanStatBucket, b: PlanStatBucket): number =>
  b.totalValueEur - a.totalValueEur || b.planCount - a.planCount;

/** Precomputed KPI & breakdown rollups for the /plans overview page (<2ms D1 read). */
export async function getPlansOverview(db: D1Database, year = 2027): Promise<PlansOverview> {
  const [statRes, syncRow] = await Promise.all([
    db
      .prepare(
        `SELECT dimension, bucket, plan_count, total_value_eur, authority_count, secured_count, eu_count
         FROM procurement_plan_stats
         WHERE year = ?`,
      )
      .bind(year)
      .all<PlanStatDbRow>(),
    db
      .prepare(
        `SELECT synced_at, row_count, source_total, year
         FROM eop_catalog_sync
         WHERE kind = 'procurement_plans'`,
      )
      .first<SyncRow>(),
  ]);

  let allRow: PlanStatDbRow | null = null;
  const byContractType: PlanStatBucket[] = [];
  const byCpvDivision: PlanStatBucket[] = [];
  const byMonth: PlanStatBucket[] = [];
  const byProcedureType: PlanStatBucket[] = [];

  for (const row of statRes.results) {
    if (row.dimension === 'all') allRow = row;
    else if (row.dimension === 'contract_type') byContractType.push(toPlanBucket(row));
    else if (row.dimension === 'cpv_division') byCpvDivision.push(toPlanBucket(row));
    else if (row.dimension === 'month') byMonth.push(toPlanBucket(row));
    else if (row.dimension === 'procedure_type') byProcedureType.push(toPlanBucket(row));
  }

  byContractType.sort(byValueDesc);
  byCpvDivision.sort(byValueDesc);
  byProcedureType.sort(byValueDesc);
  byMonth.sort((a, b) =>
    a.bucket === 'unspecified'
      ? 1
      : b.bucket === 'unspecified'
        ? -1
        : a.bucket.localeCompare(b.bucket),
  );

  return {
    year,
    totalPlans: allRow?.plan_count ?? 0,
    totalValueEur: allRow?.total_value_eur ?? 0,
    authorityCount: allRow?.authority_count ?? 0,
    securedCount: allRow?.secured_count ?? 0,
    euCount: allRow?.eu_count ?? 0,
    byContractType,
    byCpvDivision,
    byMonth,
    byProcedureType,
    syncedAt:
      syncRow && (syncRow.year === null || syncRow.year === year) ? syncRow.synced_at : null,
    sourceTotal:
      syncRow && (syncRow.year === null || syncRow.year === year) ? syncRow.source_total : 0,
  };
}

export const PLANS_CSV_MAX_ROWS = 10_000;

function buildPlansWhere(params: ListProcurementPlansParams): {
  year: number;
  where: string[];
  binds: unknown[];
} {
  const year = params.year ?? 2027;
  const where: string[] = ['p.year = ?'];
  const binds: unknown[] = [year];

  if (params.buyerEik) {
    where.push('p.buyer_eik = ?');
    binds.push(params.buyerEik.trim());
  }
  if (typeof params.contractType === 'number' && Number.isInteger(params.contractType)) {
    where.push('p.contract_type = ?');
    binds.push(params.contractType);
  }
  if (params.cpvDivision) {
    where.push('p.cpv_division = ?');
    binds.push(params.cpvDivision.trim().slice(0, 2));
  }
  if (typeof params.procedureType === 'number' && Number.isInteger(params.procedureType)) {
    where.push('p.procedure_type = ?');
    binds.push(params.procedureType);
  }
  if (typeof params.fundingSource === 'number' && Number.isInteger(params.fundingSource)) {
    where.push('p.funding_source = ?');
    binds.push(params.fundingSource);
  }
  if (params.securedFunding === true) {
    where.push('p.secured_funding = 1');
  } else if (params.securedFunding === false) {
    where.push('p.secured_funding = 0');
  }
  if (params.month === 'unspecified') {
    const minDate = `${String(year - 1).padStart(4, '0')}-01-01`;
    const maxDate = `${String(year + 3).padStart(4, '0')}-01-01`;
    where.push(
      "(p.estimated_procurement_date IS NULL OR p.estimated_procurement_date < ? OR p.estimated_procurement_date >= ? OR substr(p.estimated_procurement_date, 6, 2) NOT BETWEEN '01' AND '12')",
    );
    binds.push(minDate, maxDate);
  } else if (params.month && /^\d{4}-\d{2}$/.test(params.month)) {
    const [y, m] = params.month.split('-').map(Number) as [number, number];
    if (m >= 1 && m <= 12) {
      where.push('p.estimated_procurement_date >= ? AND p.estimated_procurement_date < ?');
      const nextMonth =
        m === 12
          ? `${String(y + 1).padStart(4, '0')}-01-01`
          : `${String(y).padStart(4, '0')}-${String(m + 1).padStart(2, '0')}-01`;
      binds.push(`${params.month}-01`, nextMonth);
    }
  }
  if (typeof params.minValue === 'number' && Number.isFinite(params.minValue)) {
    where.push('p.estimated_value_eur >= ?');
    binds.push(params.minValue);
  }
  if (typeof params.maxValue === 'number' && Number.isFinite(params.maxValue)) {
    where.push('p.estimated_value_eur <= ?');
    binds.push(params.maxValue);
  }
  const match = searchMatchQuery(params.q ?? '');
  if (match) {
    where.push(
      'p.item_id IN (SELECT rowid FROM procurement_plans_fts WHERE procurement_plans_fts MATCH ?)',
    );
    binds.push(match);
  }
  return { year, where, binds };
}

/** Paginated, filterable list of indicative procurement plan items with FTS5 search. */
export async function listProcurementPlans(
  db: D1Database,
  params: ListProcurementPlansParams = {},
): Promise<ProcurementPlansPage> {
  const page = clampPage(params.page);
  const pageSize = clampPageSize(params.pageSize);
  const offset = (page - 1) * pageSize;
  const sortSql = PLAN_SORTS[normalizePlanSort(params.sort)];
  const { where, binds } = buildPlansWhere(params);
  const whereSql = `WHERE ${where.join(' AND ')}`;

  const [countRow, rowsRes] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(p.estimated_value_eur), 0) AS total_value_eur
         FROM procurement_plans p
         ${whereSql}`,
      )
      .bind(...binds)
      .first<{ total: number; total_value_eur: number }>(),
    db
      .prepare(
        `SELECT p.item_id, p.plan_id, p.year, p.plan_version, p.order_number,
                p.buyer_eik, p.authority_id, CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END AS has_authority,
                p.buyer_name, p.buyer_batch_number, p.name, p.contract_type,
                p.cpv_code, p.cpv_division, p.procedure_type, p.estimated_value_eur,
                p.funding_source, p.secured_funding, p.estimated_procurement_date,
                p.estimated_contract_date, p.estimated_execution_start_date,
                p.duration_value, p.duration_unit, p.confirmation_date, p.published_date,
                p.additional_info, p.related_tender_numbers
         FROM procurement_plans p
         LEFT JOIN authorities a ON a.id = p.authority_id
         ${whereSql}
         ORDER BY ${sortSql}
         LIMIT ? OFFSET ?`,
      )
      .bind(...binds, pageSize, offset)
      .all<PlanDbRow>(),
  ]);

  const total = countRow!.total;
  return {
    items: rowsRes.results.map(toPlanItem),
    total,
    totalValueEur: countRow!.total_value_eur,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

/** Precomputed per-status counts & totals for active published tenders. */
export async function getActiveTendersOverview(db: D1Database): Promise<ActiveTendersOverview> {
  const [statRes, syncRow] = await Promise.all([
    db
      .prepare(
        `SELECT status_code, tender_count, total_value_eur, authority_count, eu_count, complained_count
         FROM active_tender_stats`,
      )
      .all<ActiveStatDbRow>(),
    db
      .prepare(
        `SELECT synced_at, row_count, source_total, year
         FROM eop_catalog_sync
         WHERE kind = 'active_tenders'`,
      )
      .first<SyncRow>(),
  ]);

  const map = new Map(statRes.results.map((r) => [r.status_code, r]));
  const byStatus: ActiveTenderStatusSummary[] = EOP_ACTIVE_TENDER_STATUS_CODES.map((code) => {
    const row = map.get(code);
    return {
      statusCode: code,
      tenderCount: row?.tender_count ?? 0,
      totalValueEur: row?.total_value_eur ?? 0,
      authorityCount: row?.authority_count ?? 0,
      euCount: row?.eu_count ?? 0,
      complainedCount: row?.complained_count ?? 0,
    };
  });

  return {
    totalTenders: byStatus.reduce((s, x) => s + x.tenderCount, 0),
    totalValueEur: byStatus.reduce((s, x) => s + x.totalValueEur, 0),
    euCount: byStatus.reduce((s, x) => s + x.euCount, 0),
    complainedCount: byStatus.reduce((s, x) => s + x.complainedCount, 0),
    byStatus,
    syncedAt: syncRow?.synced_at ?? null,
    sourceTotal: syncRow?.source_total ?? 0,
  };
}

function buildActiveTendersWhere(params: ListActiveTendersParams): {
  where: string[];
  binds: unknown[];
} {
  const where: string[] = [];
  const binds: unknown[] = [];

  if (params.status != null && params.status !== 'all') {
    where.push('t.status_code = ?');
    binds.push(params.status);
  }
  if (params.buyerEik) {
    where.push('t.buyer_eik = ?');
    binds.push(params.buyerEik.trim());
  }
  if (typeof params.contractType === 'number' && Number.isInteger(params.contractType)) {
    where.push('t.contract_type = ?');
    binds.push(params.contractType);
  }
  if (params.cpvDivision) {
    where.push('t.cpv_division = ?');
    binds.push(params.cpvDivision.trim().slice(0, 2));
  }
  if (typeof params.procedureType === 'number' && Number.isInteger(params.procedureType)) {
    where.push('t.procedure_type = ?');
    binds.push(params.procedureType);
  }
  if (params.euOnly) {
    where.push('t.is_eu_funded = 1');
  }
  if (params.complainedOnly) {
    where.push('t.is_complained = 1');
  }
  if (typeof params.minValue === 'number' && Number.isFinite(params.minValue)) {
    where.push('t.estimated_value_eur >= ?');
    binds.push(params.minValue);
  }
  if (typeof params.maxValue === 'number' && Number.isFinite(params.maxValue)) {
    where.push('t.estimated_value_eur <= ?');
    binds.push(params.maxValue);
  }

  const rawQ = (params.q ?? '').trim();
  const match = searchMatchQuery(rawQ);
  if (match) {
    where.push(
      '(t.special_number = ? OR t.tender_id IN (SELECT rowid FROM active_tenders_fts WHERE active_tenders_fts MATCH ?))',
    );
    binds.push(rawQ, match);
  }

  return { where, binds };
}

/** Paginated, filterable list of active published tenders with FTS5 / УНП search. */
export async function listActiveTenders(
  db: D1Database,
  params: ListActiveTendersParams = {},
): Promise<ActiveTendersPage> {
  const page = clampPage(params.page);
  const pageSize = clampPageSize(params.pageSize);
  const offset = (page - 1) * pageSize;
  const sortSql = ACTIVE_SORTS[normalizeActiveTenderSort(params.sort)];
  const { where, binds } = buildActiveTendersWhere(params);
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const [countRow, rowsRes] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS total, COALESCE(SUM(t.estimated_value_eur), 0) AS total_value_eur
         FROM active_tenders t
         ${whereSql}`,
      )
      .bind(...binds)
      .first<{ total: number; total_value_eur: number }>(),
    db
      .prepare(
        `SELECT t.tender_id, t.published_tender_id, t.special_number, t.buyer_eik, t.authority_id,
                CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END AS has_authority,
                t.buyer_name, t.name, t.description, t.status_code, t.contract_type,
                t.procedure_type, t.cpv_code, t.cpv_division, t.estimated_value_eur,
                t.original_amount, t.original_currency, t.publication_date, t.offers_deadline,
                t.lot_count, t.is_eu_funded, t.is_complained, t.is_strategic, t.is_eco,
                t.is_social, t.criterion
         FROM active_tenders t
         LEFT JOIN authorities a ON a.id = t.authority_id
         ${whereSql}
         ORDER BY ${sortSql}
         LIMIT ? OFFSET ?`,
      )
      .bind(...binds, pageSize, offset)
      .all<ActiveTenderDbRow>(),
  ]);

  const total = countRow!.total;
  return {
    items: rowsRes.results.map(toActiveTenderItem),
    total,
    totalValueEur: countRow!.total_value_eur,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  };
}

/** Summary + top 5 upcoming active tenders + top 5 planned items for /authorities/:eik. */
export async function getAuthorityPlansAndActive(
  db: D1Database,
  eik: string,
  year = 2027,
): Promise<AuthorityPlansAndActive> {
  const cleanEik = eik.trim();
  if (!cleanEik) {
    return {
      eik: '',
      year,
      activeCount: 0,
      activeOpenCount: 0,
      activeValueEur: 0,
      upcomingActive: [],
      planCount: 0,
      planValueEur: 0,
      topPlans: [],
    };
  }

  const [activeAgg, activeRows, planAgg, planRows] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS n,
                COALESCE(SUM(CASE WHEN status_code = 1 THEN 1 ELSE 0 END), 0) AS open_n,
                SUM(estimated_value_eur) AS total_eur
         FROM active_tenders
         WHERE buyer_eik = ?`,
      )
      .bind(cleanEik)
      .first<{ n: number; open_n: number; total_eur: number | null }>(),
    db
      .prepare(
        `SELECT t.tender_id, t.published_tender_id, t.special_number, t.buyer_eik, t.authority_id,
                CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END AS has_authority,
                t.buyer_name, t.name, t.description, t.status_code, t.contract_type,
                t.procedure_type, t.cpv_code, t.cpv_division, t.estimated_value_eur,
                t.original_amount, t.original_currency, t.publication_date, t.offers_deadline,
                t.lot_count, t.is_eu_funded, t.is_complained, t.is_strategic, t.is_eco,
                t.is_social, t.criterion
         FROM active_tenders t
         LEFT JOIN authorities a ON a.id = t.authority_id
         WHERE t.buyer_eik = ?
         ORDER BY CASE t.status_code WHEN 1 THEN 0 WHEN 5 THEN 1 WHEN 2 THEN 2 ELSE 3 END ASC,
                  COALESCE(t.offers_deadline, '9999-99-99') ASC,
                  t.tender_id ASC
         LIMIT 5`,
      )
      .bind(cleanEik)
      .all<ActiveTenderDbRow>(),
    db
      .prepare(
        `SELECT COUNT(*) AS n, SUM(estimated_value_eur) AS total_eur
         FROM procurement_plans
         WHERE buyer_eik = ? AND year = ?`,
      )
      .bind(cleanEik, year)
      .first<{ n: number; total_eur: number | null }>(),
    db
      .prepare(
        `SELECT p.item_id, p.plan_id, p.year, p.plan_version, p.order_number,
                p.buyer_eik, p.authority_id, CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END AS has_authority,
                p.buyer_name, p.buyer_batch_number, p.name, p.contract_type,
                p.cpv_code, p.cpv_division, p.procedure_type, p.estimated_value_eur,
                p.funding_source, p.secured_funding, p.estimated_procurement_date,
                p.estimated_contract_date, p.estimated_execution_start_date,
                p.duration_value, p.duration_unit, p.confirmation_date, p.published_date,
                p.additional_info, p.related_tender_numbers
         FROM procurement_plans p
         LEFT JOIN authorities a ON a.id = p.authority_id
         WHERE p.buyer_eik = ? AND p.year = ?
         ORDER BY COALESCE(p.estimated_value_eur, -1) DESC,
                  COALESCE(p.estimated_procurement_date, '9999-99-99') ASC,
                  p.item_id ASC
         LIMIT 5`,
      )
      .bind(cleanEik, year)
      .all<PlanDbRow>(),
  ]);

  return {
    eik: cleanEik,
    year,
    activeCount: activeAgg!.n,
    activeOpenCount: activeAgg!.open_n,
    activeValueEur: activeAgg!.n > 0 ? activeAgg!.total_eur : 0,
    upcomingActive: activeRows.results.map(toActiveTenderItem),
    planCount: planAgg!.n,
    planValueEur: planAgg!.n > 0 ? planAgg!.total_eur : 0,
    topPlans: planRows.results.map(toPlanItem),
  };
}

function parseRelatedTenderNumbers(raw: string | null | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,;\s]+/)) {
    const token = part.trim();
    if (token && !seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function formatBidderName(name: string, kind: string | null | undefined): string {
  const normalizedKind = kind === 'consortium' || kind === 'framework_parties' ? kind : 'company';
  return cleanName(entityName(name, normalizedKind));
}

interface SectorSummaryDbRow {
  contract_count: number;
  total_value_eur: number;
  single_offer_count: number;
  known_bids_count: number;
}

interface SectorTopContractorDbRow {
  bidder_id: string;
  eik: string | null;
  name: string;
  kind: string | null;
  contract_count: number;
  total_value_eur: number;
}

interface SectorRecentContractDbRow {
  id: string;
  title: string;
  signed_at: string | null;
  amount_eur: number | null;
  bidder_id: string;
  contractor_name: string;
  contractor_eik: string | null;
  contractor_kind: string | null;
}

async function getAuthoritySectorContext(
  db: D1Database,
  authorityId: string | null,
  cpvDivision: string | null,
): Promise<AuthoritySectorContext | null> {
  if (!authorityId || !cpvDivision || !/^\d{2}$/.test(cpvDivision)) return null;
  const cpvPrefix = `${cpvDivision}%`;

  const [summaryRow, topContractorsRes, recentContractsRes] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS contract_count,
                COALESCE(SUM(c.amount_eur), 0) AS total_value_eur,
                COALESCE(SUM(CASE WHEN c.bids_received = 1 THEN 1 ELSE 0 END), 0) AS single_offer_count,
                COALESCE(SUM(CASE WHEN c.bids_received IS NOT NULL AND c.bids_received > 0 THEN 1 ELSE 0 END), 0) AS known_bids_count
         FROM tenders t
         JOIN contracts c ON c.tender_id = t.id
         WHERE t.authority_id = ?
           AND t.cpv_code LIKE ?
           AND c.amount_eur IS NOT NULL`,
      )
      .bind(authorityId, cpvPrefix)
      .first<SectorSummaryDbRow>(),
    db
      .prepare(
        `SELECT c.bidder_id,
                b.eik_normalized AS eik,
                b.name,
                b.kind,
                COUNT(*) AS contract_count,
                COALESCE(SUM(c.amount_eur), 0) AS total_value_eur
         FROM tenders t
         JOIN contracts c ON c.tender_id = t.id
         JOIN bidders b ON b.id = c.bidder_id
         WHERE t.authority_id = ?
           AND t.cpv_code LIKE ?
           AND c.amount_eur IS NOT NULL
         GROUP BY c.bidder_id, b.eik_normalized, b.name, b.kind
         ORDER BY total_value_eur DESC, contract_count DESC, c.bidder_id ASC
         LIMIT 5`,
      )
      .bind(authorityId, cpvPrefix)
      .all<SectorTopContractorDbRow>(),
    db
      .prepare(
        `SELECT c.id,
                COALESCE(NULLIF(TRIM(c.contract_subject), ''), t.title) AS title,
                c.signed_at,
                c.amount_eur,
                c.bidder_id,
                b.name AS contractor_name,
                b.eik_normalized AS contractor_eik,
                b.kind AS contractor_kind
         FROM tenders t
         JOIN contracts c ON c.tender_id = t.id
         JOIN bidders b ON b.id = c.bidder_id
         WHERE t.authority_id = ?
           AND t.cpv_code LIKE ?
           AND c.amount_eur IS NOT NULL
         ORDER BY COALESCE(c.signed_at, c.published_at, '') DESC, c.id ASC
         LIMIT 5`,
      )
      .bind(authorityId, cpvPrefix)
      .all<SectorRecentContractDbRow>(),
  ]);

  const contractCount = summaryRow!.contract_count;
  const totalValueEur = summaryRow!.total_value_eur;

  return {
    authorityId,
    cpvDivision,
    contractCount,
    totalValueEur,
    avgValueEur: contractCount > 0 ? Math.round((totalValueEur / contractCount) * 100) / 100 : null,
    singleOfferCount: summaryRow!.single_offer_count,
    knownBidsCount: summaryRow!.known_bids_count,
    topContractors: topContractorsRes.results.map((r) => ({
      bidderId: r.bidder_id,
      eik: r.eik,
      name: formatBidderName(r.name, r.kind),
      contractCount: r.contract_count,
      totalValueEur: r.total_value_eur,
      slug: companySlug(r.bidder_id),
    })),
    recentContracts: recentContractsRes.results.map((r) => ({
      id: r.id,
      slug: contractSlug(r.id),
      title: r.title,
      signedAt: r.signed_at,
      amountEur: r.amount_eur,
      contractorName: formatBidderName(r.contractor_name, r.contractor_kind),
      contractorEik: r.contractor_eik,
      contractorSlug: companySlug(r.bidder_id),
    })),
  };
}

interface PlanDetailDbRow extends PlanDbRow {
  organization_id: number | null;
  administrative_info: string | null;
  synced_at: string;
}

interface RelatedActiveTenderDbRow {
  tender_id: number;
  special_number: string | null;
  name: string;
  status_code: number;
  estimated_value_eur: number | null;
  offers_deadline: string | null;
}

/** Rich detail view for a single indicative procurement plan item (/plans/item/:itemId). */
export async function getProcurementPlanDetail(
  db: D1Database,
  itemId: number,
): Promise<ProcurementPlanDetail | null> {
  if (!Number.isInteger(itemId) || itemId <= 0) return null;

  const row = await db
    .prepare(
      `SELECT p.item_id, p.plan_id, p.year, p.plan_version, p.order_number,
              p.organization_id, p.buyer_eik, p.authority_id,
              CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END AS has_authority,
              p.buyer_name, p.buyer_batch_number, p.name, p.contract_type,
              p.cpv_code, p.cpv_division, p.procedure_type, p.estimated_value_eur,
              p.funding_source, p.secured_funding, p.estimated_procurement_date,
              p.estimated_contract_date, p.estimated_execution_start_date,
              p.duration_value, p.duration_unit, p.confirmation_date, p.published_date,
              p.additional_info, p.administrative_info, p.related_tender_numbers, p.synced_at
       FROM procurement_plans p
       LEFT JOIN authorities a ON a.id = p.authority_id
       WHERE p.item_id = ?`,
    )
    .bind(itemId)
    .first<PlanDetailDbRow>();

  if (!row) return null;

  const base = toPlanItem(row);
  const relatedTenderNumbers = parseRelatedTenderNumbers(row.related_tender_numbers);
  const lookupNumbers = relatedTenderNumbers.slice(0, 20);

  const [summaryRow, siblingsRes, relatedTendersRes, sectorContext] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS total_items, COALESCE(SUM(estimated_value_eur), 0) AS total_value_eur
         FROM procurement_plans
         WHERE plan_id = ? AND year = ?`,
      )
      .bind(row.plan_id, row.year)
      .first<{ total_items: number; total_value_eur: number }>(),
    db
      .prepare(
        `SELECT p.item_id, p.plan_id, p.year, p.plan_version, p.order_number,
                p.buyer_eik, p.authority_id, CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END AS has_authority,
                p.buyer_name, p.buyer_batch_number, p.name, p.contract_type,
                p.cpv_code, p.cpv_division, p.procedure_type, p.estimated_value_eur,
                p.funding_source, p.secured_funding, p.estimated_procurement_date,
                p.estimated_contract_date, p.estimated_execution_start_date,
                p.duration_value, p.duration_unit, p.confirmation_date, p.published_date,
                p.additional_info, p.related_tender_numbers
         FROM procurement_plans p
         LEFT JOIN authorities a ON a.id = p.authority_id
         WHERE p.plan_id = ? AND p.year = ? AND p.item_id != ?
         ORDER BY COALESCE(p.estimated_value_eur, -1) DESC, p.item_id ASC
         LIMIT 6`,
      )
      .bind(row.plan_id, row.year, row.item_id)
      .all<PlanDbRow>(),
    lookupNumbers.length > 0
      ? db
          .prepare(
            `SELECT tender_id, special_number, name, status_code, estimated_value_eur, offers_deadline
             FROM active_tenders
             WHERE special_number IN (${lookupNumbers.map(() => '?').join(', ')})
             ORDER BY tender_id ASC`,
          )
          .bind(...lookupNumbers)
          .all<RelatedActiveTenderDbRow>()
      : Promise.resolve({ results: [] as RelatedActiveTenderDbRow[] }),
    getAuthoritySectorContext(
      db,
      base.hasAuthorityProfile ? row.authority_id : null,
      row.cpv_division,
    ),
  ]);

  return {
    ...base,
    organizationId: row.organization_id,
    administrativeInfo: row.administrative_info,
    relatedTenderNumbers,
    syncedAt: row.synced_at,
    planSummary: {
      totalItems: summaryRow!.total_items,
      totalValueEur: summaryRow!.total_value_eur,
    },
    siblingItems: siblingsRes.results.map(toPlanItem),
    relatedActiveTenders: relatedTendersRes.results.map((t) => ({
      tenderId: t.tender_id,
      specialNumber: t.special_number,
      name: t.name,
      statusCode: t.status_code,
      estimatedValueEur: t.estimated_value_eur,
      offersDeadline: t.offers_deadline,
    })),
    sectorContext,
  };
}

interface ActiveTenderDetailDbRow extends ActiveTenderDbRow {
  organization_id: number | null;
  offer_count: number | null;
  is_framework: number;
  is_joint: number;
  is_innovative: number;
  has_preliminary_control: number;
  eu_program_codes: string | null;
  eu_program_text: string | null;
  dossier_links: string | null;
  parent_tender_id: number | null;
  parent_tender_number: string | null;
  synced_at: string;
}

interface AwardedContractDbRow {
  id: string;
  title: string;
  signed_at: string | null;
  published_at: string | null;
  amount_eur: number | null;
  contract_number: string | null;
  bidder_id: string;
  contractor_name: string;
  contractor_eik: string | null;
  contractor_kind: string | null;
}

interface RelatedPlanDbRow {
  item_id: number;
  plan_id: number;
  year: number;
  name: string;
  estimated_value_eur: number | null;
  estimated_procurement_date: string | null;
  buyer_name: string;
  related_tender_numbers: string | null;
}

/** Rich detail view for a single active published procedure (/plans/tender/:tenderId). */
export async function getActiveTenderDetail(
  db: D1Database,
  tenderId: number,
): Promise<ActiveTenderDetail | null> {
  if (!Number.isInteger(tenderId) || tenderId <= 0) return null;

  const row = await db
    .prepare(
      `SELECT t.tender_id, t.published_tender_id, t.special_number, t.organization_id,
              t.buyer_eik, t.authority_id,
              CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END AS has_authority,
              t.buyer_name, t.name, t.description, t.status_code, t.contract_type,
              t.procedure_type, t.cpv_code, t.cpv_division, t.estimated_value_eur,
              t.original_amount, t.original_currency, t.publication_date, t.offers_deadline,
              t.lot_count, t.offer_count, t.is_eu_funded, t.is_complained, t.is_strategic,
              t.is_eco, t.is_social, t.is_framework, t.is_joint, t.is_innovative,
              t.has_preliminary_control, t.criterion, t.eu_program_codes, t.eu_program_text,
              t.dossier_links, t.parent_tender_id, t.parent_tender_number, t.synced_at
       FROM active_tenders t
       LEFT JOIN authorities a ON a.id = t.authority_id
       WHERE t.tender_id = ?`,
    )
    .bind(tenderId)
    .first<ActiveTenderDetailDbRow>();

  if (!row) return null;

  const base = toActiveTenderItem(row);
  const specialNumber = row.special_number;

  const [awardedRes, relatedPlansRes, siblingsRes, sectorContext] = await Promise.all([
    specialNumber
      ? db
          .prepare(
            `SELECT c.id,
                    COALESCE(NULLIF(TRIM(c.contract_subject), ''), t.title) AS title,
                    c.signed_at,
                    c.published_at,
                    c.amount_eur,
                    c.contract_number,
                    c.bidder_id,
                    b.name AS contractor_name,
                    b.eik_normalized AS contractor_eik,
                    b.kind AS contractor_kind
             FROM contracts c
             JOIN tenders t ON t.id = c.tender_id
             JOIN bidders b ON b.id = c.bidder_id
             WHERE t.source_id = ?
             ORDER BY COALESCE(c.signed_at, c.published_at, '') DESC, c.id ASC
             LIMIT 10`,
          )
          .bind(specialNumber)
          .all<AwardedContractDbRow>()
      : Promise.resolve({ results: [] as AwardedContractDbRow[] }),
    specialNumber
      ? db
          .prepare(
            `SELECT p.item_id, p.plan_id, p.year, p.name, p.estimated_value_eur,
                    p.estimated_procurement_date, p.buyer_name, p.related_tender_numbers
             FROM procurement_plans p
             WHERE p.related_tender_numbers IS NOT NULL
               AND p.related_tender_numbers LIKE ? ESCAPE '\\'
             ORDER BY p.year DESC, p.item_id ASC
             LIMIT 15`,
          )
          .bind(`%${escapeLike(specialNumber)}%`)
          .all<RelatedPlanDbRow>()
      : Promise.resolve({ results: [] as RelatedPlanDbRow[] }),
    row.buyer_eik
      ? db
          .prepare(
            `SELECT t.tender_id, t.published_tender_id, t.special_number, t.buyer_eik, t.authority_id,
                    CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END AS has_authority,
                    t.buyer_name, t.name, t.description, t.status_code, t.contract_type,
                    t.procedure_type, t.cpv_code, t.cpv_division, t.estimated_value_eur,
                    t.original_amount, t.original_currency, t.publication_date, t.offers_deadline,
                    t.lot_count, t.is_eu_funded, t.is_complained, t.is_strategic, t.is_eco,
                    t.is_social, t.criterion
             FROM active_tenders t
             LEFT JOIN authorities a ON a.id = t.authority_id
             WHERE t.buyer_eik = ? AND t.tender_id != ?
             ORDER BY CASE t.status_code WHEN 1 THEN 0 WHEN 5 THEN 1 WHEN 2 THEN 2 ELSE 3 END ASC,
                      COALESCE(t.offers_deadline, '9999-99-99') ASC,
                      COALESCE(t.estimated_value_eur, -1) DESC,
                      t.tender_id ASC
             LIMIT 5`,
          )
          .bind(row.buyer_eik, row.tender_id)
          .all<ActiveTenderDbRow>()
      : Promise.resolve({ results: [] as ActiveTenderDbRow[] }),
    getAuthoritySectorContext(
      db,
      base.hasAuthorityProfile ? row.authority_id : null,
      row.cpv_division,
    ),
  ]);

  const matchedPlans: RelatedPlanSummary[] = specialNumber
    ? relatedPlansRes.results
        .filter((p) => parseRelatedTenderNumbers(p.related_tender_numbers).includes(specialNumber))
        .slice(0, 5)
        .map((p) => ({
          itemId: p.item_id,
          planId: p.plan_id,
          year: p.year,
          name: p.name,
          estimatedValueEur: p.estimated_value_eur,
          estimatedProcurementDate: p.estimated_procurement_date,
          buyerName: p.buyer_name,
        }))
    : [];

  return {
    ...base,
    organizationId: row.organization_id,
    offerCount: row.offer_count,
    isFramework: row.is_framework === 1,
    isJoint: row.is_joint === 1,
    isInnovative: row.is_innovative === 1,
    hasPreliminaryControl: row.has_preliminary_control === 1,
    euProgramCodes: row.eu_program_codes,
    euProgramText: row.eu_program_text,
    dossierLinks: row.dossier_links,
    parentTenderId: row.parent_tender_id,
    parentTenderNumber: row.parent_tender_number,
    syncedAt: row.synced_at,
    awardedContracts: awardedRes.results.map((c) => ({
      id: c.id,
      slug: contractSlug(c.id),
      title: c.title,
      signedAt: c.signed_at,
      publishedAt: c.published_at,
      amountEur: c.amount_eur,
      contractNumber: c.contract_number,
      contractorName: formatBidderName(c.contractor_name, c.contractor_kind),
      contractorEik: c.contractor_eik,
      contractorSlug: companySlug(c.bidder_id),
    })),
    relatedPlans: matchedPlans,
    siblingActiveTenders: siblingsRes.results.map(toActiveTenderItem),
    sectorContext,
  };
}

/** Stream filtered indicative procurement plans as UTF-8 BOM CSV, safely bounded by maxRows. */
export function streamProcurementPlansCsv(
  db: D1Database,
  params: ListProcurementPlansParams = {},
  maxRows = PLANS_CSV_MAX_ROWS,
): Response {
  const { year, where, binds } = buildPlansWhere(params);
  const cols = [
    'item_id',
    'plan_id',
    'year',
    'name',
    'buyer_name',
    'buyer_eik',
    'contract_type',
    'procedure_type',
    'cpv_code',
    'estimated_value_eur',
    'funding_source',
    'secured_funding',
    'estimated_procurement_date',
    'estimated_contract_date',
    'estimated_execution_start_date',
    'duration',
    'related_tender_numbers',
  ];
  const CHUNK = 1000;
  let afterId = 0;
  let remaining = Math.max(0, maxRows);
  const conds = [...where, 'p.item_id > ?'].join(' AND ');

  return csvResponse(
    cols,
    CHUNK,
    async () => {
      if (remaining <= 0) return [];
      const limit = Math.min(CHUNK, remaining);
      const { results } = await db
        .prepare(
          `SELECT p.item_id, p.plan_id, p.year, p.name, p.buyer_name, p.buyer_eik,
                  p.contract_type, p.procedure_type, p.cpv_code, p.estimated_value_eur,
                  p.funding_source, p.secured_funding, p.estimated_procurement_date,
                  p.estimated_contract_date, p.estimated_execution_start_date,
                  p.duration_value, p.duration_unit, p.related_tender_numbers
           FROM procurement_plans p
           WHERE ${conds}
           ORDER BY p.item_id ASC
           LIMIT ?`,
        )
        .bind(...binds, afterId, limit)
        .all<PlanDbRow>();
      if (results.length) {
        afterId = results[results.length - 1]!.item_id;
        remaining -= results.length;
      }
      return results;
    },
    (r) => [
      r.item_id,
      r.plan_id,
      r.year,
      r.name,
      r.buyer_name,
      r.buyer_eik,
      r.contract_type != null ? formatContractType(r.contract_type) : null,
      r.procedure_type != null ? formatProcedureType(r.procedure_type) : null,
      r.cpv_code,
      cents(r.estimated_value_eur),
      r.funding_source != null ? formatFundingSource(r.funding_source) : null,
      r.secured_funding === 1 ? 'да' : r.secured_funding === 0 ? 'не' : null,
      r.estimated_procurement_date,
      r.estimated_contract_date,
      r.estimated_execution_start_date,
      r.duration_value != null && r.duration_unit != null
        ? formatDuration(r.duration_value, r.duration_unit)
        : null,
      r.related_tender_numbers,
    ],
    `sigma-plans-${year}.csv`,
  );
}

/** Stream filtered active published tenders as UTF-8 BOM CSV, safely bounded by maxRows. */
export function streamActiveTendersCsv(
  db: D1Database,
  params: ListActiveTendersParams = {},
  maxRows = PLANS_CSV_MAX_ROWS,
): Response {
  const { where, binds } = buildActiveTendersWhere(params);
  const cols = [
    'tender_id',
    'special_number',
    'status',
    'name',
    'buyer_name',
    'buyer_eik',
    'contract_type',
    'procedure_type',
    'cpv_code',
    'estimated_value_eur',
    'original_amount',
    'original_currency',
    'publication_date',
    'offers_deadline',
    'lot_count',
    'is_eu_funded',
    'is_complained',
    'is_eco',
    'is_social',
    'is_strategic',
    'eop_url',
  ];
  const CHUNK = 1000;
  let afterId = 0;
  let remaining = Math.max(0, maxRows);
  const conds = [...where, 't.tender_id > ?'].join(' AND ');

  return csvResponse(
    cols,
    CHUNK,
    async () => {
      if (remaining <= 0) return [];
      const limit = Math.min(CHUNK, remaining);
      const { results } = await db
        .prepare(
          `SELECT t.tender_id, t.special_number, t.status_code, t.name, t.buyer_name, t.buyer_eik,
                  t.contract_type, t.procedure_type, t.cpv_code, t.estimated_value_eur,
                  t.original_amount, t.original_currency, t.publication_date, t.offers_deadline,
                  t.lot_count, t.is_eu_funded, t.is_complained, t.is_eco, t.is_social, t.is_strategic
           FROM active_tenders t
           WHERE ${conds}
           ORDER BY t.tender_id ASC
           LIMIT ?`,
        )
        .bind(...binds, afterId, limit)
        .all<ActiveTenderDbRow>();
      if (results.length) {
        afterId = results[results.length - 1]!.tender_id;
        remaining -= results.length;
      }
      return results;
    },
    (r) => [
      r.tender_id,
      r.special_number,
      formatTenderStatus(r.status_code),
      r.name,
      r.buyer_name,
      r.buyer_eik,
      r.contract_type != null ? formatContractType(r.contract_type) : null,
      r.procedure_type != null ? formatProcedureType(r.procedure_type) : null,
      r.cpv_code,
      cents(r.estimated_value_eur),
      cents(r.original_amount),
      r.original_currency,
      r.publication_date,
      r.offers_deadline,
      r.lot_count,
      r.is_eu_funded === 1 ? 'да' : 'не',
      r.is_complained === 1 ? 'да' : 'не',
      r.is_eco === 1 ? 'да' : 'не',
      r.is_social === 1 ? 'да' : 'не',
      r.is_strategic === 1 ? 'да' : 'не',
      eopTenderUrl(r.tender_id),
    ],
    'sigma-active-tenders.csv',
  );
}
