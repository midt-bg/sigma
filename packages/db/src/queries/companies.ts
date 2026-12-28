// Companies (winning bidders) — leaderboard + facets + CSV. The default sort/filter reads the
// company_totals rollup (one indexed scan). A sector/year/EU cross-cut falls back to a scoped base
// aggregation (the documented rare path). The detail page (getCompany) is added in phase 2.

import type { CompanyListItem, EntityKind, FacetCount, Page } from '@sigma/api-contract';
import { CPV_SECTORS, ENTITY_TYPES } from '@sigma/config';
import { cents } from '@sigma/shared';
import { csvResponse } from './csv';
import { assertCovers } from './filter-guard';
import { filterSignature, keyset, pageCursors, pastTheList } from './keyset';
import { countedLive, normalizeEu, signedIn } from './list-filters';
import { lookup } from './lookup';
import { NAME_KEY, withNameKey } from './name-sort';
import { prefixIn } from './prefix-in';
import { pageSql } from './scoped-page';
import { toCompanyListItem, type CompanyTotalsRow } from './rows';
import { searchMatchQuery } from './search';

export type CompanySort = 'won' | 'count' | 'authorities' | 'name';

export interface CompanyListParams {
  sort?: CompanySort;
  kinds?: EntityKind[];
  countBucket?: string | null;
  sectors?: string[];
  years?: string[];
  eu?: 'eu' | 'national' | null;
  q?: string | null;
  cursor?: string | null;
  pageSize?: number;
}

export const COMPANY_FILTER_KEYS = [
  'kinds',
  'countBucket',
  'sectors',
  'years',
  'eu',
  'q',
] as const satisfies readonly (keyof CompanyListParams)[];

// Compile-time completeness guard (issue #138 bug class) — see filter-guard.ts. If this line
// errors, add the new filter key to COMPANY_FILTER_KEYS.
assertCovers<CompanyListParams, typeof COMPANY_FILTER_KEYS>();

const SORTS: Record<CompanySort, { col: string; dir: 'asc' | 'desc' }> = lookup({
  won: { col: 'won_eur', dir: 'desc' },
  count: { col: 'contracts', dir: 'desc' },
  authorities: { col: 'authorities', dir: 'desc' },
  name: { col: NAME_KEY, dir: 'asc' }, // Bulgarian order, quotes ignored (name-sort.ts)
});

// Collapse an untrusted ?sort value to a known key before it reaches any cache key. See
// normalizeContractSort in contracts.ts for the rationale.
export function normalizeCompanySort(value: string | null | undefined): CompanySort {
  return value != null && value in SORTS ? (value as CompanySort) : 'won';
}

const COUNT_BUCKETS: Record<string, string> = lookup({
  '1': 'contracts = 1',
  '2-5': 'contracts BETWEEN 2 AND 5',
  '6-20': 'contracts BETWEEN 6 AND 20',
  '21-100': 'contracts BETWEEN 21 AND 100',
  '100+': 'contracts > 100',
});

const COLS = `bidder_id, name, kind, ownership_kind, eik, eik_valid, settlement, won_eur, contracts, authorities, primary_sector, eu_eur, first_date, last_date`;

/**
 * The FROM source: the rollup table, or a scoped base-aggregation CTE for sector/year/EU cross-cuts.
 * Keep consumed filter keys in sync with COMPANY_FILTER_KEYS and companyFilterSignature().
 */
function source(p: CompanyListParams): { from: string; params: unknown[] } {
  if (!countedLive(p)) return { from: 'company_totals', params: [] };
  const where: string[] = ['c.amount_eur IS NOT NULL'];
  const params: unknown[] = [];
  if (p.sectors?.length) {
    const sectors = prefixIn('t.cpv_code', 2, p.sectors);
    where.push(sectors.sql);
    params.push(...sectors.params);
  }
  if (p.years?.length) {
    const years = signedIn(p.years);
    where.push(years.sql);
    params.push(...years.params);
  }
  const eu = normalizeEu(p.eu);
  if (eu === 'eu') where.push('c.eu_funded = 1');
  else if (eu === 'national') where.push('(c.eu_funded IS NULL OR c.eu_funded = 0)');
  const single = p.sectors?.length === 1 ? p.sectors[0]! : null;
  const from = `(
    SELECT b.id AS bidder_id, b.name, b.kind, b.ownership_kind, b.eik_normalized AS eik, b.eik_valid, b.settlement,
           SUM(c.amount_eur) AS won_eur, COUNT(*) AS contracts, COUNT(DISTINCT t.authority_id) AS authorities,
           ${single ? '?' : 'NULL'} AS primary_sector,
           SUM(CASE WHEN c.eu_funded = 1 THEN c.amount_eur ELSE 0 END) AS eu_eur,
           MIN(c.signed_at) AS first_date, MAX(c.signed_at) AS last_date
    FROM contracts c JOIN bidders b ON b.id = c.bidder_id JOIN tenders t ON t.id = c.tender_id
    WHERE ${where.join(' AND ')}
    GROUP BY b.id
  )`;
  return { from, params: single ? [single, ...params] : params };
}

/** The kinds the list is narrowed to, or null for all of them: a company and a consortium are the whole list. */
function appliedKinds(p: CompanyListParams): EntityKind[] | null {
  const kinds = p.kinds ?? [];
  return !kinds.length || (kinds.includes('company') && kinds.includes('consortium'))
    ? null
    : kinds;
}

/**
 * Entity-level WHERE (kind, contract-count bucket) applied on top of the source.
 * Keep consumed filter keys in sync with COMPANY_FILTER_KEYS and companyFilterSignature().
 */
function entityWhere(p: CompanyListParams): { sql: string; params: unknown[] } {
  const where: string[] = [`kind <> 'unknown'`];
  const params: unknown[] = [];
  const kinds = appliedKinds(p);
  if (kinds) {
    where.push(`kind IN (${kinds.map(() => '?').join(', ')})`);
    params.push(...kinds);
  }
  if (p.countBucket && COUNT_BUCKETS[p.countBucket]) where.push(COUNT_BUCKETS[p.countBucket]!);
  const match = searchMatchQuery(p.q ?? '');
  if (match) {
    where.push(
      `bidder_id IN (SELECT ref FROM search_index WHERE kind = 'company' AND search_index MATCH ?)`,
    );
    params.push(match);
  }
  return { sql: where.join(' AND '), params };
}

function companyFilterSignature(p: CompanyListParams): string {
  const filters = {
    // What the list applies, not what the address says: a cursor is a place in the rows, not in the words.
    kinds: appliedKinds(p),
    countBucket: p.countBucket && COUNT_BUCKETS[p.countBucket] ? p.countBucket : null,
    sectors: p.sectors,
    years: p.years,
    eu: normalizeEu(p.eu),
    q: searchMatchQuery(p.q ?? ''),
  } satisfies Record<(typeof COMPANY_FILTER_KEYS)[number], unknown>;
  // Raise `v` when the same filters start to mean other rows: a cursor from before then opens the first page.
  return filterSignature({ ...filters, v: 2 });
}

export async function listCompanies(
  db: D1Database,
  p: CompanyListParams,
): Promise<Page<CompanyListItem>> {
  const sort = SORTS[p.sort as keyof typeof SORTS] ?? SORTS['won'];
  const pageSize = p.pageSize ?? 25;
  const src = source(p);
  const ew = entityWhere(p);
  const signature = companyFilterSignature(p);
  const ks = keyset({
    sortCol: sort.col,
    idCol: 'bidder_id',
    dir: sort.dir,
    cursor: p.cursor,
    filterSignature: signature,
    allowedSortCols: Object.values(SORTS).map((s) => s.col),
  });
  const scoped = countedLive(p);
  const sql = pageSql({ cols: COLS, sortCol: sort.col, from: src.from, scoped, where: ew.sql, ks });
  const binds = [...src.params, ...ew.params, ...ks.params, pageSize + 1];
  type Row = CompanyTotalsRow & { sort_value: string | number; total?: number };
  // The rollup is an indexed read and its count a cheap one, so they go side by side. A scoped
  // aggregation is the expensive part of both: there the page carries its own total (scoped-page.ts).
  const [pageRows, counted] = await Promise.all([
    db
      .prepare(sql)
      .bind(...binds)
      .all<Row>(),
    scoped ? null : countCompanies(db, src, ew),
  ]);
  const { results } = pageRows;
  const total = counted ?? results[0]?.total ?? (p.cursor ? await countCompanies(db, src, ew) : 0);

  if (pastTheList(ks.cursor, results.length, total, pageSize))
    return listCompanies(db, { ...p, cursor: null });

  const hasMore = results.length > pageSize;
  let rows = results.slice(0, pageSize);
  if (ks.reverse) rows = rows.reverse();

  const cursors = pageCursors({
    rows: rows.map((r) => ({ sortValue: r.sort_value, id: r.bidder_id })),
    hasMore,
    incomingCursor: p.cursor,
    cursor: ks.cursor,
    sortToken: ks.cursorToken,
  });
  return { items: rows.map(toCompanyListItem), total, ...cursors };
}

async function countCompanies(
  db: D1Database,
  src: { from: string; params: unknown[] },
  ew: { sql: string; params: unknown[] },
): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM ${src.from}${ew.sql ? ' WHERE ' + ew.sql : ''}`)
    .bind(...src.params, ...ew.params)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export interface CompanyFacets {
  kinds: FacetCount[];
  sectors: FacetCount[];
}

export async function getCompanyFacets(db: D1Database): Promise<CompanyFacets> {
  const kindRows = await db
    .prepare(`SELECT kind, COUNT(*) AS n FROM company_totals GROUP BY kind`)
    .all<{ kind: EntityKind; n: number }>();
  const sectorRows = await db
    .prepare(`SELECT division, value_eur FROM sector_totals`)
    .all<{ division: string; value_eur: number }>();

  const byKind = new Map(kindRows.results.map((r) => [r.kind, r.n]));
  // The parties to a framework agreement have no summed contract, so no company_totals row to facet.
  const kinds: FacetCount[] = (['company', 'consortium'] as const).map((k) => ({
    value: k,
    label: ENTITY_TYPES[k],
    count: byKind.get(k) ?? 0,
  }));

  const byCode = new Map(sectorRows.results.map((r) => [r.division, r.value_eur]));
  const sectors: FacetCount[] = CPV_SECTORS.map((s) => ({
    value: s.code,
    label: s.short ?? s.label,
    count: byCode.get(s.code) ?? 0,
  }))
    .filter((f) => f.count > 0)
    .sort((a, b) => b.count - a.count);

  return { kinds, sectors };
}

/** Streamed CSV of the company leaderboard (honours the same filters as the list page). */
export function streamCompaniesCsv(db: D1Database, p: CompanyListParams): Response {
  const src = source(p);
  const ew = entityWhere(p);
  const cols = [
    'eik',
    'name',
    'kind',
    'settlement',
    'won_eur',
    'contracts',
    'authorities',
    'primary_sector',
  ];
  const CHUNK = 2000;
  let afterId = '';
  const conds = [ew.sql, 'bidder_id > ?'].filter(Boolean).join(' AND ');
  return csvResponse(
    cols,
    CHUNK,
    async () => {
      const { results } = await db
        .prepare(`SELECT ${COLS} FROM ${src.from} WHERE ${conds} ORDER BY bidder_id LIMIT ?`)
        .bind(...src.params, ...ew.params, afterId, CHUNK)
        .all<CompanyTotalsRow>();
      if (results.length) afterId = results[results.length - 1]!.bidder_id;
      return results;
    },
    (r) => [
      r.eik,
      r.name,
      r.kind,
      r.settlement,
      cents(r.won_eur),
      r.contracts,
      r.authorities,
      r.primary_sector,
    ],
    'sigma-companies.csv',
  );
}
