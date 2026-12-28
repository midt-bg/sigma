// URLSearchParams ⇄ typed filter state. All list/sort/page state lives in the query string so every
// view has a shareable, reproducible address (a methodology principle). Formatting helpers live in
// @sigma/shared; this module is only about reading/writing the URL.

import {
  AUTHORITY_TYPES,
  CPV_CATEGORIES,
  CPV_SECTORS,
  PROCEDURE_GROUPS,
  categoryForDivision,
} from '@sigma/config';
import type { EntityKind } from '@sigma/api-contract';
import { normalizeAuthoritySort, normalizeCompanySort, normalizeContractSort } from '@sigma/db';
import type { CpvCategory } from '@sigma/config';
import type { FilterCategory, FilterGroup, FilterOption } from '../components/FilterRail';
import { CANONICAL_QUERY_PARAMS } from './query-params';

export const PAGE_SIZE = { contracts: 15, companies: 25, authorities: 25 } as const;
export const MAX_MULTI_VALUES = 50;

// Each value is a bound parameter and D1 takes at most 100 per query. The lists' sector (≤ 45 known),
// procedure (≤ 7 groups, 21 types) and these caps keep the widest list query under it. Sixteen years is
// far more than the coverage window offers; there are seven authority types.
const MAX_VALUES: Record<string, number> = { year: 16, type: 7 };

const KNOWN_SECTORS = new Set(CPV_SECTORS.map((s) => s.code));
const KNOWN_PROCEDURES = new Set<string>(PROCEDURE_GROUPS.map((g) => g.key));

function allowedMulti(key: string, value: string): boolean {
  if (key === 'sector') return KNOWN_SECTORS.has(value);
  if (key === 'procedure') return KNOWN_PROCEDURES.has(value);
  if (key === 'year') return value === 'unknown' || /^\d{4}$/.test(value);
  return true;
}

// The kinds a list can be narrowed to. A value outside them is kept, after the known ones: alone it matches
// nothing, as it always did, and dropping it would turn an old address with no rows into the whole list. Known
// first, so that a flood of unknown values never pushes a real one past the cap.
const KNOWN_KINDS: Record<string, ReadonlySet<string>> = {
  kind: new Set<EntityKind>(['company', 'consortium', 'framework_parties']),
  type: new Set(Object.keys(AUTHORITY_TYPES)),
};

function knownFirst(key: string, values: string[]): string[] {
  const known = KNOWN_KINDS[key];
  if (!known) return values;
  return [...values.filter((v) => known.has(v)), ...values.filter((v) => !known.has(v))];
}

/** Every value the address gives a multi-value param, once each, before any of them is checked. */
export function rawMulti(params: URLSearchParams, key: string): string[] {
  const all = params
    .getAll(key)
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter(Boolean);
  return Array.from(new Set(all));
}

/** Parse a repeated/CSV multi-value param (`?year=2025&year=2024` or `?year=2025,2024`) to a string[]. */
export function getMulti(params: URLSearchParams, key: string): string[] {
  return knownFirst(key, rawMulti(params, key))
    .filter((v) => allowedMulti(key, v))
    .slice(0, MAX_VALUES[key] ?? MAX_MULTI_VALUES);
}

/**
 * The address without its empty values, which is how every link a list builds writes it (withParams). A list has to
 * read it so as well: of `?value=&value=lt100k` it used to take the empty value, while its own CSV link asked for
 * the other one.
 */
export function filledParams(sp: URLSearchParams): URLSearchParams {
  return new URLSearchParams([...sp].filter(([, value]) => value !== ''));
}

export interface Choice {
  value: string;
  label: string;
}

export const CONTRACT_VALUE_BUCKETS: readonly Choice[] = [
  { value: 'lt100k', label: 'Под 100 хил. €' },
  { value: '100k-1m', label: '100 хил. – 1 млн. €' },
  { value: '1m-10m', label: '1 – 10 млн. €' },
  { value: '10m-100m', label: '10 – 100 млн. €' },
  { value: 'gt100m', label: 'Над 100 млн. €' },
];

export const COMPANY_COUNT_BUCKETS: readonly Choice[] = [
  { value: '1', label: '1 договор' },
  { value: '2-5', label: '2–5' },
  { value: '6-20', label: '6–20' },
  { value: '21-100', label: '21–100' },
  { value: '100+', label: '100+' },
];

/** The param's value when it is one of the choices. The first one counts; anything else is no filter. */
function oneOf(value: string | null, choices: readonly Choice[]): string | null {
  return choices.some((choice) => choice.value === value) ? value : null;
}

function euFilter(sp: URLSearchParams): 'eu' | 'national' | null {
  const value = sp.get('eu');
  return value === 'eu' || value === 'national' ? value : null;
}

/**
 * The contracts list filter set read from the URL — the SINGLE source of truth shared by the HTML
 * list loader (/contracts) and the CSV export loader (/contracts.csv). They previously parsed the URL
 * independently and drifted: the CSV bag silently dropped `bids`, so a „само една оферта" list
 * exported every contract (issue #138). Both routes must spread this so they can never diverge again;
 * the only route-specific extras are pagination (`cursor`, `pageSize`), which the CSV does not use.
 * Keep the keys aligned with @sigma/db CONTRACT_FILTER_KEYS (the csv-export cache classifier guards it).
 */
export function contractListFilters(params: URLSearchParams) {
  const sp = filledParams(params);
  return {
    sort: normalizeContractSort(sp.get('sort')),
    years: getMulti(sp, 'year'),
    sectors: getMulti(sp, 'sector'),
    procedureGroups: getMulti(sp, 'procedure'),
    valueBucket: oneOf(sp.get('value'), CONTRACT_VALUE_BUCKETS),
    eu: euFilter(sp),
    authority: sp.get('authority'),
    bidder: sp.get('bidder'),
    q: sp.get('q'),
    bids: (sp.get('bids') === '1' ? 'one' : null) as 'one' | null,
  };
}

/**
 * The authorities list filter set — the single source of truth shared by /authorities and
 * /authorities.csv (same #138 drift-prevention rationale as contractListFilters). Only pagination is
 * route-specific. Keep aligned with @sigma/db AUTHORITY_FILTER_KEYS.
 */
export function authorityListFilters(params: URLSearchParams) {
  const sp = filledParams(params);
  return {
    sort: normalizeAuthoritySort(sp.get('sort')),
    types: getMulti(sp, 'type'),
    sectors: getMulti(sp, 'sector'),
    years: getMulti(sp, 'year'),
    eu: euFilter(sp),
    q: sp.get('q'),
  };
}

/**
 * The companies list filter set — the single source of truth shared by /companies and
 * /companies.csv (same #138 drift-prevention rationale as contractListFilters). Only pagination is
 * route-specific. Keep aligned with @sigma/db COMPANY_FILTER_KEYS.
 */
export function companyListFilters(params: URLSearchParams) {
  const sp = filledParams(params);
  return {
    sort: normalizeCompanySort(sp.get('sort')),
    kinds: getMulti(sp, 'kind') as EntityKind[],
    countBucket: oneOf(sp.get('count'), COMPANY_COUNT_BUCKETS),
    sectors: getMulti(sp, 'sector'),
    years: getMulti(sp, 'year'),
    eu: euFilter(sp),
    q: sp.get('q'),
  };
}

export interface SingleSelectFilters {
  sector: string | null;
  year: string | null;
  funding: 'all' | 'eu' | 'national';
  top: number;
  unknownSector: boolean;
  unknownYear: boolean;
}

/**
 * Single-select explorer filters (sector / year / funding / top) shared by the visual pages
 * (/flows, /competition, /map, /trends). A bogus ?sector or ?year is flagged and dropped from the
 * params, so the page can show an explicit empty state instead of silently filtering everything out.
 * `years` is the valid set for the current coverage window; omit it on pages with no year filter
 * (e.g. /trends), where `unknownYear` is then always false.
 */
export function singleSelectFilters(
  sp: URLSearchParams,
  years: string[] = [],
): SingleSelectFilters {
  const sector = sp.get('sector');
  const year = sp.get('year');
  const unknownSector = Boolean(sector) && !KNOWN_SECTORS.has(sector!);
  const unknownYear = years.length > 0 && Boolean(year) && !years.includes(year!);
  const funding = sp.get('funding');
  return {
    sector: unknownSector ? null : sector,
    year: unknownYear ? null : year,
    funding: funding === 'eu' || funding === 'national' ? funding : 'all',
    top: sp.get('top') === '50' ? 50 : 20,
    unknownSector,
    unknownYear,
  };
}

/** Every sector, for a rail whose own list of them is not there while the totals are missing. */
export const ALL_SECTORS: readonly Choice[] = CPV_SECTORS.map((s) => ({
  value: s.code,
  label: s.short ?? s.label,
}));

interface SectorFacet {
  value: string;
  label: string;
  count?: number;
}

export function buildSectorGroup(
  facetSectors: readonly SectorFacet[],
  selected: string[],
): FilterGroup {
  const optionsByCategory = new Map<string, FilterOption[]>();

  for (const sector of facetSectors) {
    const category = categoryForDivision(sector.value);
    if (!category) continue;

    const options = optionsByCategory.get(category.key) ?? [];
    options.push({
      value: sector.value,
      label: sector.label,
      ...(sector.count != null ? { count: sector.count } : {}),
    });
    optionsByCategory.set(category.key, options);
  }

  const categories = CPV_CATEGORIES.flatMap((category: CpvCategory): FilterCategory[] => {
    const options = optionsByCategory.get(category.key);
    if (!options?.length) return [];

    const allCountsPresent = options.every((option) => option.count != null);
    const count = allCountsPresent
      ? options.reduce((sum, option) => sum + (option.count ?? 0), 0)
      : undefined;

    return [
      {
        key: category.key,
        label: category.label,
        ...(count != null ? { count } : {}),
        options,
      },
    ];
  });

  return {
    key: 'sector',
    label: 'Сектор (CPV)',
    type: 'checkbox',
    selected,
    categories,
  };
}

// Canonical serialization order so the same logical state always yields the same URL string —
// good for history/bookmarks/caching. Filter facets first, then search/sort, then the paging cursor
// markers. Link param order (cosmetic). Every entry must be in CANONICAL_QUERY_PARAMS (asserted in
// filters.test.ts); withParams drops unknown params entirely, and a known param not listed here sorts last.
export const PARAM_ORDER = [
  'q',
  'type',
  'kind',
  'sector',
  'g', // trends granularity (month/year)
  'year',
  'procedure',
  'funding',
  'eu',
  'bids', // /contracts single-bid filter
  'value',
  'source', // /conflicts
  'buyer', // /conflicts
  'include', // /conflicts
  'institution', // /conflicts
  'stake', // /conflicts (old address)
  'role', // /conflicts (old address)
  'signal', // /conflicts (old address)
  'authority',
  'bidder',
  'center', // /network focus entity
  'top',
  'count',
  'sort',
  'cursor',
  'page',
  'p', // sitemap-contracts page
];

/**
 * Build a query string from `base` + overrides, dropping empty values and unknown params, then
 * serializing in a stable key order. Dropping unknown params is load-bearing: `base` is the live URL
 * (useSearchParams), so a stray `?x=poison` must not ride a generated link into the edge cache (#197).
 */
export function withParams(
  base: URLSearchParams,
  overrides: Record<string, string | number | string[] | null | undefined>,
): string {
  const next = new URLSearchParams(base);
  for (const [key, value] of Object.entries(overrides)) {
    next.delete(key);
    if (value == null || value === '') continue;
    if (Array.isArray(value)) {
      for (const v of value) if (v) next.append(key, v);
    } else {
      next.set(key, String(value));
    }
  }
  const order = (key: string) => {
    const i = PARAM_ORDER.indexOf(key);
    return i === -1 ? PARAM_ORDER.length : i;
  };

  const isKnown = (key: string) => CANONICAL_QUERY_PARAMS.has(key);

  const keys = Array.from(new Set(next.keys()))
    .filter(isKnown)
    .sort((a, b) => order(a) - order(b));

  const canonical = new URLSearchParams();
  for (const key of keys) {
    for (const v of next.getAll(key)) if (v !== '') canonical.append(key, v);
  }
  const s = canonical.toString();
  return s ? `?${s}` : '';
}

/** A href with the `sort` swapped (and cursor/page reset — a new sort starts at page 1). */
export function sortHref(base: URLSearchParams, sort: string): string {
  return withParams(base, { sort, cursor: null, page: null });
}

/** A href with the search `q` set/cleared (and cursor/page reset — a new search starts at page 1). */
export function searchHref(base: URLSearchParams, q: string): string {
  return withParams(base, { q: q.trim() || null, cursor: null, page: null });
}

export interface PageNav {
  page: number; // 1-based, for display
  pageCount: number;
  prevHref: string | null;
  nextHref: string | null;
}

export function leaderboardRankOffset(page: number, pageSize: number): number {
  return (page - 1) * pageSize;
}

/** Compute Prev/Next hrefs + page display from keyset cursors and the URL's `page` marker. */
export function pageNav(opts: {
  base: URLSearchParams;
  total: number;
  pageSize: number;
  nextCursor: string | null;
  prevCursor: string | null;
}): PageNav {
  const { base, total, pageSize, nextCursor, prevCursor } = opts;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  // ?page is a display/rank marker; real data is cursor-driven. Without a cursor the rows are the
  // first page, so force page 1. The same holds when there is no previous page: the cursor was
  // malformed, stale or bound to another sort and the list fell back to its start, or a „before" walk
  // reached it. Otherwise clamp to the valid range to avoid impossible "N от M".
  const page =
    !base.get('cursor') || !prevCursor
      ? 1
      : Math.min(Math.max(1, Math.floor(Number(base.get('page') ?? '1')) || 1), pageCount);
  return {
    page,
    pageCount,
    prevHref:
      page > 1 && prevCursor ? withParams(base, { cursor: prevCursor, page: page - 1 }) : null,
    // Gate Next on both the cursor and the display bound so it disables on the shown last page and
    // the "N от M" counter + "#" rank can't freeze at pageCount while the cursor walks past it (#87).
    nextHref:
      nextCursor && page < pageCount
        ? withParams(base, { cursor: nextCursor, page: page + 1 })
        : null,
  };
}
