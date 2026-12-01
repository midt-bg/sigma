// Shared URLSearchParams parser and URL builder for /plans and /plans.csv.
// Both the HTML route and the CSV export consume the exact same filter parser so they can never drift.

import { CPV_SECTORS } from '@sigma/config';
import {
  normalizeActiveTenderSort,
  normalizePlanSort,
  type ActiveTenderSort,
  type ListActiveTendersParams,
  type ListProcurementPlansParams,
  type PlanSort,
} from '@sigma/db';
import {
  EOP_ACTIVE_TENDER_STATUS_CODES,
  EOP_CONTRACT_TYPES,
  EOP_FUNDING_SOURCES,
  EOP_PROCEDURE_TYPES,
  monthYear,
  type EopActiveTenderStatusCode,
} from '@sigma/shared';

export type PlansTab = 'active' | 'plans';
export const PLANS_PAGE_SIZE = 25;
export const DEFAULT_PLAN_YEAR = 2027;

const VALID_EIK_RE = /^\d{9}(?:\d{4})?$/;
const VALID_CPV_DIV_RE = /^\d{2}$/;
const VALID_MONTH_RE = /^(\d{4})-(\d{2})$/;
const VALID_STATUS_SET = new Set<number>(EOP_ACTIVE_TENDER_STATUS_CODES);
const CPV_SECTOR_MAP = new Map(CPV_SECTORS.map((s) => [s.code, s]));

export interface ParsedActiveFilters extends Omit<ListActiveTendersParams, 'pageSize'> {
  status: EopActiveTenderStatusCode | 'all';
  q: string | null;
  buyerEik: string | null;
  contractType: number | null;
  cpvDivision: string | null;
  procedureType: number | null;
  euOnly: boolean;
  complainedOnly: boolean;
  minValue: number | null;
  maxValue: number | null;
  sort: ActiveTenderSort;
  page: number;
}

export interface ParsedPlanFilters extends Omit<ListProcurementPlansParams, 'pageSize'> {
  year: number;
  q: string | null;
  buyerEik: string | null;
  contractType: number | null;
  cpvDivision: string | null;
  procedureType: number | null;
  fundingSource: number | null;
  securedFunding: boolean | null;
  month: string | null;
  minValue: number | null;
  maxValue: number | null;
  sort: PlanSort;
  page: number;
}

function trimOrNull(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseIntInTable(
  raw: string | null,
  table: Readonly<Record<number, string>>,
): number | null {
  const s = trimOrNull(raw);
  if (!s || !/^\d+$/.test(s)) return null;
  const n = Number(s);
  return Object.hasOwn(table, n) ? n : null;
}

function parseNonNegativeNumber(raw: string | null): number | null {
  const s = trimOrNull(raw);
  if (!s) return null;
  const normalized = s.replace(/\s+/g, '').replace(',', '.');
  const n = Number(normalized);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parsePage(raw: string | null): number {
  const s = trimOrNull(raw);
  if (!s || !/^\d+$/.test(s)) return 1;
  const n = Number(s);
  return Number.isSafeInteger(n) && n >= 1 ? n : 1;
}

function parseBuyerEik(raw: string | null): string | null {
  const s = trimOrNull(raw);
  return s && VALID_EIK_RE.test(s) ? s : null;
}

function parseCpvDivision(raw: string | null): string | null {
  const s = trimOrNull(raw);
  return s && VALID_CPV_DIV_RE.test(s) ? s : null;
}

function parsePlanMonth(raw: string | null): string | null {
  const s = trimOrNull(raw);
  if (!s) return null;
  if (s === 'unspecified') return 'unspecified';
  const match = VALID_MONTH_RE.exec(s);
  if (!match) return null;
  const m = Number(match[2]);
  return m >= 1 && m <= 12 ? s : null;
}

function parsePlanYear(raw: string | null): number {
  const s = trimOrNull(raw);
  if (!s || !/^\d{4}$/.test(s)) return DEFAULT_PLAN_YEAR;
  const n = Number(s);
  return n >= 2020 && n <= 2035 ? n : DEFAULT_PLAN_YEAR;
}

export function parsePlansTab(sp: URLSearchParams): PlansTab {
  return sp.get('tab') === 'plans' ? 'plans' : 'active';
}

export function parseActiveTendersFilters(sp: URLSearchParams): ParsedActiveFilters {
  const rawStatus = trimOrNull(sp.get('status'));
  let status: EopActiveTenderStatusCode | 'all' = 1;
  if (rawStatus === 'all') {
    status = 'all';
  } else if (rawStatus && /^\d+$/.test(rawStatus)) {
    const code = Number(rawStatus);
    if (VALID_STATUS_SET.has(code)) status = code as EopActiveTenderStatusCode;
  }

  return {
    status,
    q: trimOrNull(sp.get('q')),
    buyerEik: parseBuyerEik(sp.get('buyerEik')),
    contractType: parseIntInTable(sp.get('contractType'), EOP_CONTRACT_TYPES),
    cpvDivision: parseCpvDivision(sp.get('cpvDivision')),
    procedureType: parseIntInTable(sp.get('procedureType'), EOP_PROCEDURE_TYPES),
    euOnly: sp.get('euOnly') === '1',
    complainedOnly: sp.get('complainedOnly') === '1',
    minValue: parseNonNegativeNumber(sp.get('minValue')),
    maxValue: parseNonNegativeNumber(sp.get('maxValue')),
    sort: normalizeActiveTenderSort(sp.get('sort')),
    page: parsePage(sp.get('page')),
  };
}

export function parseProcurementPlansFilters(sp: URLSearchParams): ParsedPlanFilters {
  const rawSecured = trimOrNull(sp.get('securedFunding'));
  const securedFunding = rawSecured === '1' ? true : rawSecured === '0' ? false : null;

  return {
    year: parsePlanYear(sp.get('year')),
    q: trimOrNull(sp.get('q')),
    buyerEik: parseBuyerEik(sp.get('buyerEik')),
    contractType: parseIntInTable(sp.get('contractType'), EOP_CONTRACT_TYPES),
    cpvDivision: parseCpvDivision(sp.get('cpvDivision')),
    procedureType: parseIntInTable(sp.get('procedureType'), EOP_PROCEDURE_TYPES),
    fundingSource: parseIntInTable(sp.get('fundingSource'), EOP_FUNDING_SOURCES),
    securedFunding,
    month: parsePlanMonth(sp.get('month')),
    minValue: parseNonNegativeNumber(sp.get('minValue')),
    maxValue: parseNonNegativeNumber(sp.get('maxValue')),
    sort: normalizePlanSort(sp.get('sort')),
    page: parsePage(sp.get('page')),
  };
}

export function buildActiveHref(
  basePath: '/plans' | '/plans.csv',
  filters: ParsedActiveFilters,
  overrides: Partial<ParsedActiveFilters> = {},
): string {
  const f = { ...filters, ...overrides };
  const qs = new URLSearchParams();
  if (basePath === '/plans.csv') qs.set('tab', 'active');
  if (f.status !== 1 || basePath === '/plans.csv') qs.set('status', String(f.status));
  if (f.q) qs.set('q', f.q);
  if (f.buyerEik) qs.set('buyerEik', f.buyerEik);
  if (f.contractType != null) qs.set('contractType', String(f.contractType));
  if (f.cpvDivision) qs.set('cpvDivision', f.cpvDivision);
  if (f.procedureType != null) qs.set('procedureType', String(f.procedureType));
  if (f.euOnly) qs.set('euOnly', '1');
  if (f.complainedOnly) qs.set('complainedOnly', '1');
  if (f.minValue != null) qs.set('minValue', String(f.minValue));
  if (f.maxValue != null) qs.set('maxValue', String(f.maxValue));
  if (f.sort !== 'deadline_asc' && basePath !== '/plans.csv') qs.set('sort', f.sort);
  if (f.page > 1 && basePath !== '/plans.csv') qs.set('page', String(f.page));
  const encoded = qs.toString();
  return encoded ? `${basePath}?${encoded}` : basePath;
}

export function buildPlansHref(
  basePath: '/plans' | '/plans.csv',
  filters: ParsedPlanFilters,
  overrides: Partial<ParsedPlanFilters> = {},
): string {
  const f = { ...filters, ...overrides };
  const qs = new URLSearchParams();
  qs.set('tab', 'plans');
  if (f.year !== DEFAULT_PLAN_YEAR) qs.set('year', String(f.year));
  if (f.q) qs.set('q', f.q);
  if (f.buyerEik) qs.set('buyerEik', f.buyerEik);
  if (f.contractType != null) qs.set('contractType', String(f.contractType));
  if (f.cpvDivision) qs.set('cpvDivision', f.cpvDivision);
  if (f.procedureType != null) qs.set('procedureType', String(f.procedureType));
  if (f.fundingSource != null) qs.set('fundingSource', String(f.fundingSource));
  if (f.securedFunding === true) qs.set('securedFunding', '1');
  else if (f.securedFunding === false) qs.set('securedFunding', '0');
  if (f.month) qs.set('month', f.month);
  if (f.minValue != null) qs.set('minValue', String(f.minValue));
  if (f.maxValue != null) qs.set('maxValue', String(f.maxValue));
  if (f.sort !== 'value_desc' && basePath !== '/plans.csv') qs.set('sort', f.sort);
  if (f.page > 1 && basePath !== '/plans.csv') qs.set('page', String(f.page));
  const encoded = qs.toString();
  return encoded ? `${basePath}?${encoded}` : basePath;
}

export function formatPlanMonthBucket(bucket: string): string {
  if (bucket === 'unspecified') return 'Неуточнен месец';
  return monthYear(bucket);
}

export function cpvDivisionLabel(code: string | null | undefined): string | null {
  if (!code) return null;
  const sector = CPV_SECTOR_MAP.get(code.slice(0, 2));
  return sector ? (sector.short ?? sector.label) : null;
}

export function formatTenderDeadline(iso: string | null | undefined): string {
  if (!iso) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(iso);
  if (!m) return iso;
  const datePart = `${m[3]}.${m[2]}.${m[1]}`;
  return m[4] && m[5] ? `${datePart} ${m[4]}:${m[5]}` : datePart;
}

export function tenderStatusPillClass(code: number): string {
  if (code === 1) return 'plans-pill plans-pill--open';
  if (code === 5) return 'plans-pill plans-pill--accent';
  return 'plans-pill';
}

export function parsePositiveIntParam(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function splitProseParagraphs(text: string): string[] {
  return text
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}
