// Official ЦАИС ЕОП public JSON catalog client & normalizers for:
//   1. Indicative Annual Procurement Plans (чл. 230а ЗОП)
//   2. Active Published Tenders (status codes 1=Open, 5=Paused, 2=Closed, 6=Complex)
//
// Pure fetch + data transforms, Worker-safe (no Node APIs). Used by both the CLI snapshot loader
// (scripts/eop/sync-eop-catalog.mjs) and the ETL Worker (apps/etl/src/eop-catalog.ts).

import {
  EOP_ACTIVE_TENDER_STATUS_CODES,
  formatCurrencyCode,
  type EopActiveTenderStatusCode,
} from '@sigma/shared';
import { assertSameFinalHost, discardBody } from './fx.ts';

export { EOP_ACTIVE_TENDER_STATUS_CODES, type EopActiveTenderStatusCode };

export const EOP_SERVICE_BASE_URL = 'https://service.eop.bg';
export const EOP_ANNUAL_PLANS_PATH = '/api/v1/Search/GetAnnualProcurementPlansAdvancedSearchResult';
export const EOP_ACTIVE_TENDERS_PATH = '/api/v1/Search/GetPublishedTendersAdvancedSearchResult';
export const EOP_CATALOG_PAGE_SIZE = 1000;
export const BGN_EUR_PEG = 1.95583;

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_PACE_MS = 150;

export interface RawAnnualPlanItem {
  AnnualProcurementPlanItemId?: number | null;
  AnnualProcurementPlanId?: number | null;
  OrganizationId?: number | null;
  Year?: number | null;
  PlanVersion?: number | null;
  BuyerName?: string | null;
  BuyerRegistryNumber?: string | null;
  BuyerBatchNumber?: number | null;
  ConfirmationDate?: string | null;
  PublishedDate?: string | null;
  OrderNumber?: number | null;
  Name?: string | null;
  TypeOfContract?: number | null;
  CpvCodeText?: string | null;
  EstimatedValue?: number | null;
  FundingSource?: number | null;
  SecuredFunding?: boolean | null;
  ProcedureType?: number | null;
  EstimatedProcurementDate?: string | null;
  EstimatedContractDate?: string | null;
  EstimatedExecutionStartDate?: string | null;
  EstimatedExecutionDurationValue?: number | null;
  EstimatedExecutionDurationUnit?: number | null;
  AdditionalInformation?: string | null;
  AdministrativeInformation?: string | null;
  RelatedTenderSpecialNumbers?: string | string[] | null;
}

export interface RawActiveTenderSpecialty {
  IsAppealProceedingsInstituted?: boolean | null;
  IsEUFunded?: boolean | null;
  IsSocialService?: boolean | null;
  IsSecurityAndDefense?: boolean | null;
  HasGreenCriteria?: boolean | null;
  HasStrategicRequirements?: boolean | null;
  HasProtectedJobs?: boolean | null;
}

export interface RawActiveTenderItem {
  TenderId?: number | null;
  PublishedTenderId?: number | null;
  PublishedTenderGuid?: string | null;
  OrganizationId?: number | null;
  SpecialNumber?: string | null;
  ParentTenderId?: number | null;
  ParentTenderSpecialNumber?: string | null;
  TenderName?: string | null;
  TenderDescription?: string | null;
  OrganizationName?: string | null;
  OwnerRegistryNumber?: string | null;
  TenderStatus?: number | null;
  PublishedTenderParticipationStatus?: number | null;
  TypeOfContract?: number | null;
  ProcedureType?: number | null;
  TenderMainCpv?: string | null;
  TenderAmount?: number | null;
  TenderCurrency?: number | null;
  PublicationDate?: string | null;
  OffersReceivingDeadline?: string | null;
  Deadline?: string | null;
  LotCount?: number | null;
  OfferCount?: number | null;
  Criterion?: number | null;
  Specialty?: RawActiveTenderSpecialty | null;
  IsComplainedAbout?: boolean | null;
  IsStrategicTender?: boolean | null;
  IsEcoTender?: boolean | null;
  IsSocialTender?: boolean | null;
  IsInnovativeTender?: boolean | null;
  IsFrameworkAgreement?: boolean | null;
  IsJointProcurement?: boolean | null;
  HasPreliminaryControl?: boolean | null;
  HasEuropeanProgramCode?: boolean | null;
  EuropeanProgramCodes?: string | string[] | null;
  EuropeanProgramText?: string | null;
  DossierLinks?: string | string[] | null;
}

export interface ProcurementPlanRow {
  item_id: number;
  plan_id: number;
  year: number;
  plan_version: number;
  order_number: number | null;
  organization_id: number | null;
  buyer_eik: string | null;
  authority_id: string | null;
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
  administrative_info: string | null;
  related_tender_numbers: string | null;
  synced_at: string;
}

export interface ActiveTenderRow {
  tender_id: number;
  published_tender_id: number | null;
  special_number: string | null;
  organization_id: number | null;
  buyer_eik: string | null;
  authority_id: string | null;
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
  offer_count: number | null;
  is_eu_funded: number;
  is_complained: number;
  is_strategic: number;
  is_eco: number;
  is_social: number;
  is_framework: number;
  is_joint: number;
  is_innovative: number;
  has_preliminary_control: number;
  criterion: number | null;
  eu_program_codes: string | null;
  eu_program_text: string | null;
  dossier_links: string | null;
  parent_tender_id: number | null;
  parent_tender_number: string | null;
  synced_at: string;
}

export interface ProcurementPlanStatRow {
  year: number;
  dimension: 'all' | 'contract_type' | 'cpv_division' | 'month' | 'procedure_type';
  bucket: string;
  plan_count: number;
  total_value_eur: number;
  authority_count: number;
  secured_count: number;
  eu_count: number;
}

export interface ActiveTenderStatRow {
  status_code: number;
  tender_count: number;
  total_value_eur: number;
  authority_count: number;
  eu_count: number;
  complained_count: number;
}

export const PROCUREMENT_PLAN_COLS = [
  'item_id',
  'plan_id',
  'year',
  'plan_version',
  'order_number',
  'organization_id',
  'buyer_eik',
  'authority_id',
  'buyer_name',
  'buyer_batch_number',
  'name',
  'contract_type',
  'cpv_code',
  'cpv_division',
  'procedure_type',
  'estimated_value_eur',
  'funding_source',
  'secured_funding',
  'estimated_procurement_date',
  'estimated_contract_date',
  'estimated_execution_start_date',
  'duration_value',
  'duration_unit',
  'confirmation_date',
  'published_date',
  'additional_info',
  'administrative_info',
  'related_tender_numbers',
  'synced_at',
] as const;

export const PROCUREMENT_PLAN_STAT_COLS = [
  'year',
  'dimension',
  'bucket',
  'plan_count',
  'total_value_eur',
  'authority_count',
  'secured_count',
  'eu_count',
] as const;

export const ACTIVE_TENDER_COLS = [
  'tender_id',
  'published_tender_id',
  'special_number',
  'organization_id',
  'buyer_eik',
  'authority_id',
  'buyer_name',
  'name',
  'description',
  'status_code',
  'contract_type',
  'procedure_type',
  'cpv_code',
  'cpv_division',
  'estimated_value_eur',
  'original_amount',
  'original_currency',
  'publication_date',
  'offers_deadline',
  'lot_count',
  'offer_count',
  'is_eu_funded',
  'is_complained',
  'is_strategic',
  'is_eco',
  'is_social',
  'is_framework',
  'is_joint',
  'is_innovative',
  'has_preliminary_control',
  'criterion',
  'eu_program_codes',
  'eu_program_text',
  'dossier_links',
  'parent_tender_id',
  'parent_tender_number',
  'synced_at',
] as const;

export const ACTIVE_TENDER_STAT_COLS = [
  'status_code',
  'tender_count',
  'total_value_eur',
  'authority_count',
  'eu_count',
  'complained_count',
] as const;

export interface EopCatalogPageProgress {
  page: number;
  startIndex: number;
  endIndex: number;
  received: number;
  total: number;
}

export interface EopCatalogFetchOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  maxAttempts?: number;
  baseDelayMs?: number;
  paceMs?: number;
  pageSize?: number;
  /** Max allowed drift between fetched rows and latest ResultsCount (0 = strict exact match). */
  countTolerance?: number;
  sleep?: (ms: number) => Promise<void>;
  onPage?: (info: EopCatalogPageProgress) => void;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function finiteInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

const VALID_BUYER_EIK_RE = /^\d{9}(?:\d{4})?$/;

/**
 * Normalize a Bulgarian 9- or 13-digit contracting-authority EIK, or return null if invalid/absent.
 * Joint procurements may contain comma- or semicolon-separated EIKs; returns the first valid one.
 */
export function normalizeBuyerEik(raw: unknown): string | null {
  const trimmed = cleanText(raw);
  if (!trimmed) return null;
  for (const part of trimmed.split(/[,;]+/)) {
    const token = part.trim();
    if (VALID_BUYER_EIK_RE.test(token)) return token;
  }
  return null;
}

function normalizeCpvCode(raw: unknown): { code: string | null; division: string | null } {
  const trimmed = cleanText(raw);
  if (!trimmed) return { code: null, division: null };
  const digits = trimmed.match(/^(\d{2,8})/)?.[1] ?? null;
  if (!digits) return { code: trimmed, division: null };
  return { code: digits, division: digits.slice(0, 2) };
}

function normalizeIsoDate(raw: unknown): string | null {
  const trimmed = cleanText(raw);
  if (!trimmed) return null;
  const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1]! : null;
}

function normalizeIsoTimestamp(raw: unknown): string | null {
  const trimmed = cleanText(raw);
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(trimmed)) return trimmed;
  const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1]! : null;
}

function normalizeListText(raw: unknown): string | null {
  if (Array.isArray(raw)) {
    const cleaned = raw.map(cleanText).filter((v): v is string => v !== null);
    return cleaned.length > 0 ? cleaned.join(',') : null;
  }
  return cleanText(raw);
}

/** Normalize one raw annual procurement plan item into a D1 row, or null if structurally invalid. */
export function normalizeAnnualPlan(
  raw: RawAnnualPlanItem,
  syncedAt: string,
): ProcurementPlanRow | null {
  const itemId = positiveInt(raw.AnnualProcurementPlanItemId);
  const planId = positiveInt(raw.AnnualProcurementPlanId);
  const year = positiveInt(raw.Year);
  const buyerName = cleanText(raw.BuyerName);
  const name = cleanText(raw.Name);
  if (itemId === null || planId === null || year === null || !buyerName || !name) return null;

  const buyerEik = normalizeBuyerEik(raw.BuyerRegistryNumber);
  const { code: cpvCode, division: cpvDivision } = normalizeCpvCode(raw.CpvCodeText);
  const estValue = nonNegativeNumber(raw.EstimatedValue);

  return {
    item_id: itemId,
    plan_id: planId,
    year,
    plan_version: positiveInt(raw.PlanVersion) ?? 1,
    order_number: finiteInt(raw.OrderNumber),
    organization_id: positiveInt(raw.OrganizationId),
    buyer_eik: buyerEik,
    authority_id: buyerEik ? `auth:${buyerEik}` : null,
    buyer_name: buyerName,
    buyer_batch_number: finiteInt(raw.BuyerBatchNumber),
    name,
    contract_type: positiveInt(raw.TypeOfContract),
    cpv_code: cpvCode,
    cpv_division: cpvDivision,
    procedure_type: positiveInt(raw.ProcedureType),
    estimated_value_eur: estValue === null ? null : round2(estValue),
    funding_source: positiveInt(raw.FundingSource),
    secured_funding: raw.SecuredFunding === true ? 1 : raw.SecuredFunding === false ? 0 : null,
    estimated_procurement_date: normalizeIsoDate(raw.EstimatedProcurementDate),
    estimated_contract_date: normalizeIsoDate(raw.EstimatedContractDate),
    estimated_execution_start_date: normalizeIsoDate(raw.EstimatedExecutionStartDate),
    duration_value: positiveInt(raw.EstimatedExecutionDurationValue),
    duration_unit: positiveInt(raw.EstimatedExecutionDurationUnit),
    confirmation_date: normalizeIsoDate(raw.ConfirmationDate),
    published_date: normalizeIsoDate(raw.PublishedDate),
    additional_info: cleanText(raw.AdditionalInformation),
    administrative_info: cleanText(raw.AdministrativeInformation),
    related_tender_numbers: normalizeListText(raw.RelatedTenderSpecialNumbers),
    synced_at: syncedAt,
  };
}

/** Normalize one raw published tender into an active_tenders row, or null if structurally invalid. */
export function normalizeActiveTender(
  raw: RawActiveTenderItem,
  syncedAt: string,
  fallbackStatusCode?: EopActiveTenderStatusCode,
): ActiveTenderRow | null {
  const tenderId = positiveInt(raw.TenderId);
  const statusCode = positiveInt(raw.TenderStatus) ?? fallbackStatusCode ?? null;
  const buyerName = cleanText(raw.OrganizationName);
  const name = cleanText(raw.TenderName);
  if (tenderId === null || statusCode === null || !buyerName || !name) return null;

  const buyerEik = normalizeBuyerEik(raw.OwnerRegistryNumber);
  const { code: cpvCode, division: cpvDivision } = normalizeCpvCode(raw.TenderMainCpv);
  const originalAmount = nonNegativeNumber(raw.TenderAmount);
  const originalCurrency = formatCurrencyCode(raw.TenderCurrency);

  let estimatedValueEur: number | null = null;
  if (originalAmount !== null) {
    if (raw.TenderCurrency === 1) estimatedValueEur = round2(originalAmount);
    else if (raw.TenderCurrency === 3) estimatedValueEur = round2(originalAmount / BGN_EUR_PEG);
  }

  const specialty = raw.Specialty ?? null;
  const lotCount = finiteInt(raw.LotCount);

  return {
    tender_id: tenderId,
    published_tender_id: positiveInt(raw.PublishedTenderId),
    special_number: cleanText(raw.SpecialNumber),
    organization_id: positiveInt(raw.OrganizationId),
    buyer_eik: buyerEik,
    authority_id: buyerEik ? `auth:${buyerEik}` : null,
    buyer_name: buyerName,
    name,
    description: cleanText(raw.TenderDescription),
    status_code: statusCode,
    contract_type: positiveInt(raw.TypeOfContract),
    procedure_type: positiveInt(raw.ProcedureType),
    cpv_code: cpvCode,
    cpv_division: cpvDivision,
    estimated_value_eur: estimatedValueEur,
    original_amount: originalAmount === null ? null : round2(originalAmount),
    original_currency: originalCurrency,
    publication_date: normalizeIsoDate(raw.PublicationDate),
    offers_deadline: normalizeIsoTimestamp(raw.OffersReceivingDeadline ?? raw.Deadline),
    lot_count: lotCount !== null && lotCount >= 0 ? lotCount : 0,
    offer_count: nonNegativeInt(raw.OfferCount),
    is_eu_funded: specialty?.IsEUFunded || raw.HasEuropeanProgramCode ? 1 : 0,
    is_complained: raw.IsComplainedAbout || specialty?.IsAppealProceedingsInstituted ? 1 : 0,
    is_strategic: raw.IsStrategicTender || specialty?.HasStrategicRequirements ? 1 : 0,
    is_eco: raw.IsEcoTender || specialty?.HasGreenCriteria ? 1 : 0,
    is_social: raw.IsSocialTender || specialty?.IsSocialService ? 1 : 0,
    is_framework: raw.IsFrameworkAgreement ? 1 : 0,
    is_joint: raw.IsJointProcurement ? 1 : 0,
    is_innovative: raw.IsInnovativeTender ? 1 : 0,
    has_preliminary_control: raw.HasPreliminaryControl ? 1 : 0,
    criterion: positiveInt(raw.Criterion),
    eu_program_codes: normalizeListText(raw.EuropeanProgramCodes),
    eu_program_text: cleanText(raw.EuropeanProgramText),
    dossier_links: normalizeListText(raw.DossierLinks),
    parent_tender_id: positiveInt(raw.ParentTenderId),
    parent_tender_number: cleanText(raw.ParentTenderSpecialNumber),
    synced_at: syncedAt,
  };
}

interface PlanBucketAcc {
  year: number;
  dimension: ProcurementPlanStatRow['dimension'];
  bucket: string;
  planCount: number;
  totalValueEur: number;
  authorities: Set<string>;
  securedCount: number;
  euCount: number;
}

function planMonthBucket(date: string | null, planYear: number): string {
  if (!date) return 'unspecified';
  const match = date.match(/^(\d{4})-(\d{2})/);
  if (!match) return 'unspecified';
  const y = Number(match[1]);
  const m = Number(match[2]);
  if (y < planYear - 1 || y > planYear + 2 || m < 1 || m > 12) return 'unspecified';
  return `${match[1]}-${match[2]}`;
}

/** Deterministically precompute KPI & filter rollups for procurement_plan_stats. */
export function computePlanStats(plans: readonly ProcurementPlanRow[]): ProcurementPlanStatRow[] {
  const buckets = new Map<string, PlanBucketAcc>();

  const add = (
    plan: ProcurementPlanRow,
    dimension: ProcurementPlanStatRow['dimension'],
    bucket: string,
  ): void => {
    const key = `${plan.year}|${dimension}|${bucket}`;
    let acc = buckets.get(key);
    if (!acc) {
      acc = {
        year: plan.year,
        dimension,
        bucket,
        planCount: 0,
        totalValueEur: 0,
        authorities: new Set<string>(),
        securedCount: 0,
        euCount: 0,
      };
      buckets.set(key, acc);
    }
    acc.planCount += 1;
    if (plan.estimated_value_eur !== null) acc.totalValueEur += plan.estimated_value_eur;
    acc.authorities.add(plan.buyer_eik ?? plan.buyer_name);
    if (plan.secured_funding === 1) acc.securedCount += 1;
    if (plan.funding_source === 1) acc.euCount += 1;
  };

  for (const plan of plans) {
    add(plan, 'all', 'all');
    if (plan.contract_type !== null) add(plan, 'contract_type', String(plan.contract_type));
    if (plan.cpv_division !== null) add(plan, 'cpv_division', plan.cpv_division);
    add(plan, 'month', planMonthBucket(plan.estimated_procurement_date, plan.year));
    if (plan.procedure_type !== null) add(plan, 'procedure_type', String(plan.procedure_type));
  }

  return [...buckets.values()]
    .sort(
      (a, b) =>
        a.year - b.year ||
        a.dimension.localeCompare(b.dimension) ||
        a.bucket.localeCompare(b.bucket),
    )
    .map((acc) => ({
      year: acc.year,
      dimension: acc.dimension,
      bucket: acc.bucket,
      plan_count: acc.planCount,
      total_value_eur: round2(acc.totalValueEur),
      authority_count: acc.authorities.size,
      secured_count: acc.securedCount,
      eu_count: acc.euCount,
    }));
}

interface ActiveBucketAcc {
  statusCode: number;
  tenderCount: number;
  totalValueEur: number;
  authorities: Set<string>;
  euCount: number;
  complainedCount: number;
}

/** Deterministically precompute per-status KPI rollups for active_tender_stats. */
export function computeActiveTenderStats(
  tenders: readonly ActiveTenderRow[],
): ActiveTenderStatRow[] {
  const byStatus = new Map<number, ActiveBucketAcc>();

  for (const tender of tenders) {
    let acc = byStatus.get(tender.status_code);
    if (!acc) {
      acc = {
        statusCode: tender.status_code,
        tenderCount: 0,
        totalValueEur: 0,
        authorities: new Set<string>(),
        euCount: 0,
        complainedCount: 0,
      };
      byStatus.set(tender.status_code, acc);
    }
    acc.tenderCount += 1;
    if (tender.estimated_value_eur !== null) acc.totalValueEur += tender.estimated_value_eur;
    acc.authorities.add(tender.buyer_eik ?? tender.buyer_name);
    if (tender.is_eu_funded === 1) acc.euCount += 1;
    if (tender.is_complained === 1) acc.complainedCount += 1;
  }

  return [...byStatus.values()]
    .sort((a, b) => a.statusCode - b.statusCode)
    .map((acc) => ({
      status_code: acc.statusCode,
      tender_count: acc.tenderCount,
      total_value_eur: round2(acc.totalValueEur),
      authority_count: acc.authorities.size,
      eu_count: acc.euCount,
      complained_count: acc.complainedCount,
    }));
}

interface SearchPagePayload<T> {
  ResultsCount?: unknown;
  CurrentPageResults?: unknown;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

async function postSearchPage<T>(
  path: string,
  requestBody: Record<string, unknown>,
  label: string,
  opts: EopCatalogFetchOptions,
): Promise<{ resultsCount: number; items: T[] }> {
  const baseUrl = (opts.baseUrl ?? EOP_SERVICE_BASE_URL).replace(/\/+$/, '');
  const url = `${baseUrl}${path}`;
  const fetcher = opts.fetch ?? fetch;
  const maxAttempts = Math.max(1, opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const baseDelayMs = Math.max(0, opts.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
  const sleep = opts.sleep ?? defaultSleep;

  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetcher(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ Request: requestBody }),
      });
      try {
        assertSameFinalHost(url, res.url, 'EOP catalog');
      } catch (err) {
        discardBody(res);
        throw err;
      }
      if (!res.ok) {
        discardBody(res);
        const err = new Error(`${label}: HTTP ${res.status}`);
        if (isRetryableStatus(res.status) && attempt < maxAttempts) {
          await sleep(baseDelayMs * 2 ** (attempt - 1));
          continue;
        }
        throw err;
      }
      const payload = (await res.json()) as SearchPagePayload<T>;
      if (
        !payload ||
        typeof payload !== 'object' ||
        typeof payload.ResultsCount !== 'number' ||
        !Number.isInteger(payload.ResultsCount) ||
        payload.ResultsCount < 0 ||
        !Array.isArray(payload.CurrentPageResults)
      ) {
        throw new Error(`${label}: malformed EOP catalog response payload`);
      }
      return {
        resultsCount: payload.ResultsCount,
        items: payload.CurrentPageResults as T[],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Do not retry non-retryable HTTP 4xx, redirect blocks, or malformed JSON contracts.
      if (
        msg.startsWith('blocked redirected ') ||
        msg.includes('malformed EOP catalog response payload') ||
        /HTTP 4(?!29)\d\d/.test(msg)
      ) {
        throw err;
      }
      if (attempt < maxAttempts) {
        await sleep(baseDelayMs * 2 ** (attempt - 1));
        continue;
      }
      throw err;
    }
  }
}

async function fetchAllPages<T>(
  label: string,
  fetchPage: (
    startIndex: number,
    endIndex: number,
  ) => Promise<{ resultsCount: number; items: T[] }>,
  opts: EopCatalogFetchOptions,
): Promise<{ sourceTotal: number; items: T[] }> {
  const pageSize = Math.max(1, opts.pageSize ?? EOP_CATALOG_PAGE_SIZE);
  const paceMs = Math.max(0, opts.paceMs ?? DEFAULT_PACE_MS);
  const tolerance = Math.max(0, opts.countTolerance ?? 0);
  const sleep = opts.sleep ?? defaultSleep;

  const items: T[] = [];
  let sourceTotal = 0;
  let page = 0;
  let startIndex = 1;

  for (;;) {
    if (page > 0 && paceMs > 0) await sleep(paceMs);
    page += 1;
    const endIndex = startIndex + pageSize - 1;
    const res = await fetchPage(startIndex, endIndex);
    sourceTotal = res.resultsCount;
    items.push(...res.items);
    opts.onPage?.({
      page,
      startIndex,
      endIndex,
      received: items.length,
      total: sourceTotal,
    });

    if (sourceTotal === 0) break;
    if (res.items.length === 0) {
      if (items.length + tolerance < sourceTotal) {
        throw new Error(`${label}: incomplete paging — got ${items.length} of ${sourceTotal}`);
      }
      break;
    }
    if (endIndex >= sourceTotal) break;
    startIndex += pageSize;
  }

  if (Math.abs(items.length - sourceTotal) > tolerance) {
    throw new Error(
      `${label}: total count mismatch — fetched ${items.length}, expected ${sourceTotal}`,
    );
  }
  return { sourceTotal, items };
}

export async function fetchAnnualPlansPage(
  opts: {
    year: number;
    startIndex: number;
    endIndex: number;
    orderColumn?: string;
  } & EopCatalogFetchOptions,
): Promise<{ resultsCount: number; items: RawAnnualPlanItem[] }> {
  return postSearchPage<RawAnnualPlanItem>(
    EOP_ANNUAL_PLANS_PATH,
    {
      Year: opts.year,
      StartIndex: opts.startIndex,
      EndIndex: opts.endIndex,
      OrderColumn: opts.orderColumn ?? 'EstimatedProcurementDate',
    },
    `annual plans ${opts.year} [${opts.startIndex}..${opts.endIndex}]`,
    opts,
  );
}

export async function fetchAllAnnualPlans(
  opts: { year: number; orderColumn?: string } & EopCatalogFetchOptions,
): Promise<{ sourceTotal: number; items: RawAnnualPlanItem[] }> {
  return fetchAllPages(
    `annual plans ${opts.year}`,
    (startIndex, endIndex) => fetchAnnualPlansPage({ ...opts, startIndex, endIndex }),
    opts,
  );
}

export async function fetchActiveTendersPage(
  opts: {
    status: EopActiveTenderStatusCode;
    startIndex: number;
    endIndex: number;
    orderColumn?: string;
  } & EopCatalogFetchOptions,
): Promise<{ resultsCount: number; items: RawActiveTenderItem[] }> {
  return postSearchPage<RawActiveTenderItem>(
    EOP_ACTIVE_TENDERS_PATH,
    {
      ProcurementStatus: String(opts.status),
      StartIndex: opts.startIndex,
      EndIndex: opts.endIndex,
      OrderColumn: opts.orderColumn ?? 'PublicationDate',
    },
    `active tenders status=${opts.status} [${opts.startIndex}..${opts.endIndex}]`,
    opts,
  );
}

export async function fetchAllActiveTendersForStatus(
  opts: { status: EopActiveTenderStatusCode; orderColumn?: string } & EopCatalogFetchOptions,
): Promise<{
  status: EopActiveTenderStatusCode;
  sourceTotal: number;
  items: RawActiveTenderItem[];
}> {
  const res = await fetchAllPages(
    `active tenders status=${opts.status}`,
    (startIndex, endIndex) => fetchActiveTendersPage({ ...opts, startIndex, endIndex }),
    opts,
  );
  return { status: opts.status, ...res };
}

export async function fetchAllActiveTenders(
  opts: {
    statuses?: readonly EopActiveTenderStatusCode[];
    orderColumn?: string;
  } & EopCatalogFetchOptions = {},
): Promise<{
  sourceTotal: number;
  byStatus: Record<number, number>;
  items: Array<{ status: EopActiveTenderStatusCode; raw: RawActiveTenderItem }>;
}> {
  const statuses = opts.statuses ?? EOP_ACTIVE_TENDER_STATUS_CODES;
  const paceMs = Math.max(0, opts.paceMs ?? DEFAULT_PACE_MS);
  const sleep = opts.sleep ?? defaultSleep;

  const allItems: Array<{ status: EopActiveTenderStatusCode; raw: RawActiveTenderItem }> = [];
  const byStatus: Record<number, number> = {};
  let sourceTotal = 0;

  for (let i = 0; i < statuses.length; i++) {
    if (i > 0 && paceMs > 0) await sleep(paceMs);
    const status = statuses[i]!;
    const res = await fetchAllActiveTendersForStatus({ ...opts, status });
    sourceTotal += res.sourceTotal;
    byStatus[status] = res.items.length;
    for (const raw of res.items) allItems.push({ status, raw });
  }

  return { sourceTotal, byStatus, items: allItems };
}
