// Authorities (contracting bodies) — leaderboard + facets + CSV. Default sort/filter reads the
// authority_totals rollup; sector/year/EU cross-cuts fall back to a scoped base aggregation. Detail
// page (getAuthority) is added in phase 2.

import type { AuthorityListItem, FacetCount, Page } from '@sigma/api-contract';
import { AUTHORITY_TYPES, CPV_SECTORS } from '@sigma/config';
import { cents } from '@sigma/shared';
import { csvResponse } from './csv';
import { assertCovers } from './filter-guard';
import { filterSignature, keyset, pageCursors, pastTheList } from './keyset';
import { countedLive, normalizeEu, signedIn } from './list-filters';
import { lookup } from './lookup';
import { NAME_KEY, withNameKey } from './name-sort';
import { prefixIn } from './prefix-in';
import { pageSql } from './scoped-page';
import { toAuthorityListItem, typeLabel, type AuthorityTotalsRow } from './rows';
import { searchMatchQuery } from './search';

export type AuthoritySort = 'spent' | 'count' | 'avg' | 'name';

export interface AuthorityListParams {
  sort?: AuthoritySort;
  types?: string[]; // type_group values
  sectors?: string[];
  years?: string[];
  eu?: 'eu' | 'national' | null;
  q?: string | null;
  cursor?: string | null;
  pageSize?: number;
}

export const AUTHORITY_FILTER_KEYS = [
  'types',
  'sectors',
  'years',
  'eu',
  'q',
] as const satisfies readonly (keyof AuthorityListParams)[];

// Compile-time completeness guard (issue #138 bug class) — see filter-guard.ts. If this line
// errors, add the new filter key to AUTHORITY_FILTER_KEYS.
assertCovers<AuthorityListParams, typeof AUTHORITY_FILTER_KEYS>();

const SORTS: Record<AuthoritySort, { col: string; dir: 'asc' | 'desc' }> = lookup({
  spent: { col: 'spent_eur', dir: 'desc' },
  count: { col: 'contracts', dir: 'desc' },
  avg: { col: 'avg_eur', dir: 'desc' },
  name: { col: NAME_KEY, dir: 'asc' }, // Bulgarian order, quotes ignored (name-sort.ts)
});

// Collapse an untrusted ?sort value to a known key before it reaches any cache key. See
// normalizeContractSort in contracts.ts for the rationale.
export function normalizeAuthoritySort(value: string | null | undefined): AuthoritySort {
  return value != null && value in SORTS ? (value as AuthoritySort) : 'spent';
}

const qs = (n: number) => Array.from({ length: n }, () => '?').join(', ');

const COLS = `authority_id, name, type_group, settlement, region, spent_eur, contracts, suppliers, avg_eur, primary_sector, eu_eur, first_date, last_date`;

function source(p: AuthorityListParams): { from: string; params: unknown[] } {
  // Keep consumed filter keys in sync with AUTHORITY_FILTER_KEYS and authorityFilterSignature().
  if (!countedLive(p)) return { from: 'authority_totals', params: [] };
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
    SELECT a.id AS authority_id, a.name, a.type_group, a.settlement, a.region,
           SUM(c.amount_eur) AS spent_eur, COUNT(*) AS contracts, COUNT(DISTINCT c.bidder_id) AS suppliers,
           SUM(c.amount_eur) / COUNT(*) AS avg_eur, ${single ? '?' : 'NULL'} AS primary_sector,
           SUM(CASE WHEN c.eu_funded = 1 THEN c.amount_eur ELSE 0 END) AS eu_eur,
           MIN(c.signed_at) AS first_date, MAX(c.signed_at) AS last_date
    FROM contracts c JOIN tenders t ON t.id = c.tender_id JOIN authorities a ON a.id = t.authority_id
    WHERE ${where.join(' AND ')}
    GROUP BY a.id
  )`;
  return { from, params: single ? [single, ...params] : params };
}

/**
 * The kinds the list is narrowed to, or null for all of them. Every kind chosen is no filter. Told by the kinds
 * themselves, not by how many values there are: seven values with an unknown one among them are not all of them.
 */
function appliedTypes(p: AuthorityListParams): string[] | null {
  const types = p.types ?? [];
  if (!types.length || Object.keys(AUTHORITY_TYPES).every((type) => types.includes(type)))
    return null;
  return types;
}

function entityWhere(p: AuthorityListParams): { sql: string; params: unknown[] } {
  // Keep consumed filter keys in sync with AUTHORITY_FILTER_KEYS and authorityFilterSignature().
  const where: string[] = [];
  const params: unknown[] = [];
  const types = appliedTypes(p);
  if (types) {
    where.push(`type_group IN (${qs(types.length)})`);
    params.push(...types);
  }
  const match = searchMatchQuery(p.q ?? '');
  if (match) {
    where.push(
      `authority_id IN (SELECT ref FROM search_index WHERE kind = 'authority' AND search_index MATCH ?)`,
    );
    params.push(match);
  }
  return { sql: where.join(' AND '), params };
}

function authorityFilterSignature(p: AuthorityListParams): string {
  const filters = {
    // What the list applies, not what the address says: a cursor is a place in the rows, not in the words.
    types: appliedTypes(p),
    sectors: p.sectors,
    years: p.years,
    eu: normalizeEu(p.eu),
    q: searchMatchQuery(p.q ?? ''),
  } satisfies Record<(typeof AUTHORITY_FILTER_KEYS)[number], unknown>;
  // Raise `v` when the same filters start to mean other rows: a cursor from before then opens the first page.
  return filterSignature({ ...filters, v: 2 });
}

export async function listAuthorities(
  db: D1Database,
  p: AuthorityListParams,
): Promise<Page<AuthorityListItem>> {
  const sort = SORTS[p.sort as keyof typeof SORTS] ?? SORTS['spent'];
  const pageSize = p.pageSize ?? 25;
  const src = source(p);
  const ew = entityWhere(p);
  const signature = authorityFilterSignature(p);
  const ks = keyset({
    sortCol: sort.col,
    idCol: 'authority_id',
    dir: sort.dir,
    cursor: p.cursor,
    filterSignature: signature,
    allowedSortCols: Object.values(SORTS).map((s) => s.col),
  });
  const scoped = countedLive(p);
  const sql = pageSql({ cols: COLS, sortCol: sort.col, from: src.from, scoped, where: ew.sql, ks });
  const binds = [...src.params, ...ew.params, ...ks.params, pageSize + 1];
  type Row = AuthorityTotalsRow & { sort_value: string | number; total?: number };
  const count = async () =>
    (
      await db
        .prepare(`SELECT COUNT(*) AS n FROM ${src.from}${ew.sql ? ' WHERE ' + ew.sql : ''}`)
        .bind(...src.params, ...ew.params)
        .first<{ n: number }>()
    )?.n ?? 0;
  // As in listCompanies: the rollup and its count side by side, a scoped aggregation in one pass.
  const [pageRows, counted] = await Promise.all([
    db
      .prepare(sql)
      .bind(...binds)
      .all<Row>(),
    scoped ? null : count(),
  ]);
  const { results } = pageRows;
  const total = counted ?? results[0]?.total ?? (p.cursor ? await count() : 0);

  if (pastTheList(ks.cursor, results.length, total, pageSize))
    return listAuthorities(db, { ...p, cursor: null });

  const hasMore = results.length > pageSize;
  let rows = results.slice(0, pageSize);
  if (ks.reverse) rows = rows.reverse();

  const cursors = pageCursors({
    rows: rows.map((r) => ({ sortValue: r.sort_value, id: r.authority_id })),
    hasMore,
    incomingCursor: p.cursor,
    cursor: ks.cursor,
    sortToken: ks.cursorToken,
  });
  return { items: rows.map(toAuthorityListItem), total, ...cursors };
}

export interface AuthorityFacets {
  types: FacetCount[]; // friendly type buckets, count-desc
  sectors: FacetCount[];
}

export async function getAuthorityFacets(db: D1Database): Promise<AuthorityFacets> {
  const typeRows = await db
    .prepare(
      `SELECT COALESCE(type_group, 'друго') AS type_group, COUNT(*) AS n FROM authority_totals GROUP BY COALESCE(type_group, 'друго') ORDER BY n DESC`,
    )
    .all<{ type_group: string; n: number }>();
  const sectorRows = await db
    .prepare(`SELECT division, value_eur FROM sector_totals`)
    .all<{ division: string; value_eur: number }>();

  const types: FacetCount[] = typeRows.results.map((r) => ({
    value: r.type_group,
    label: typeLabel(r.type_group) ?? 'друго',
    count: r.n,
  }));
  const byCode = new Map(sectorRows.results.map((r) => [r.division, r.value_eur]));
  const sectors: FacetCount[] = CPV_SECTORS.map((s) => ({
    value: s.code,
    label: s.short ?? s.label,
    count: byCode.get(s.code) ?? 0,
  }))
    .filter((f) => f.count > 0)
    .sort((a, b) => b.count - a.count);
  return { types, sectors };
}

/** Streamed CSV of the authority leaderboard (rollup; honours the type filter). */
export function streamAuthoritiesCsv(db: D1Database, p: AuthorityListParams): Response {
  const src = source(p);
  const ew = entityWhere(p);
  const cols = [
    'eik',
    'name',
    'type_group',
    'settlement',
    'region',
    'spent_eur',
    'contracts',
    'suppliers',
    'avg_eur',
  ];
  const CHUNK = 2000;
  let afterId = '';
  const conds = [ew.sql, 'authority_id > ?'].filter(Boolean).join(' AND ');
  return csvResponse(
    cols,
    CHUNK,
    async () => {
      const { results } = await db
        .prepare(
          `SELECT ${COLS}, (SELECT a.bulstat FROM authorities a WHERE a.id = totals.authority_id) AS bulstat
           FROM ${src.from} AS totals WHERE ${conds} ORDER BY authority_id LIMIT ?`,
        )
        .bind(...src.params, ...ew.params, afterId, CHUNK)
        .all<AuthorityTotalsRow & { bulstat: string | null }>();
      if (results.length) afterId = results[results.length - 1]!.authority_id;
      return results;
    },
    (r) => [
      r.bulstat,
      r.name,
      r.type_group,
      r.settlement,
      r.region,
      cents(r.spent_eur),
      r.contracts,
      r.suppliers,
      Math.round(r.avg_eur),
    ],
    'sigma-authorities.csv',
  );
}

/** An institution's name by id — for a page about something else that only needs to say whose it is (the
 *  /conflicts list narrowed to one body). Null when the id names no institution. */
export async function getAuthorityName(
  db: D1Database,
  authorityId: string,
): Promise<string | null> {
  const r = await db
    .prepare('SELECT name FROM authorities WHERE id = ?')
    .bind(authorityId)
    .first<{ name: string }>();
  return r?.name ?? null;
}
