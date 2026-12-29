import { corpusState, type CorpusState } from '@sigma/db';
import type { AppLoadContext } from 'react-router';

/**
 * Why a page has less on it than usual:
 *   ready — nothing is missing; an empty list is the answer to the filters, and a zero is a zero;
 *   empty — the database holds no contract;
 *   totals-missing — it holds contracts, but not the totals a refresh builds from them;
 *   search-missing — the same for the search index, so a search finds nothing;
 *   unavailable — there was no telling: the check itself failed.
 */
export type DataState = 'ready' | 'empty' | 'totals-missing' | 'search-missing' | 'unavailable';

// When an empty part of a page is missing, and not simply empty: when the database holds what it is made of.
// Contracts without a value make no company and no authority, so with them alone those lists are rightly empty.
const MISSING = {
  contracts: (held) => held.hasContracts,
  value: (held) => held.lacksValue,
  companies: (held) => held.hasPriced && (!held.hasCompanyTotals || held.hasListedCompanies),
  authorities: (held) => held.hasPriced,
  // Only some kinds of authority are ranked on the home page.
  'authority-ranking': (held) => held.hasPriced && !held.hasAuthorityTotals,
  // The date of the refresh in data_freshness, which has none only when it has no contract.
  'refresh-date': (held) => held.hasContracts,
  // Weeks without a contract are rightly empty; what may be wrong is only the whole database.
  weeks: () => false,
} satisfies Record<string, (held: CorpusState) => boolean>;
export type Part = keyof typeof MISSING;

/**
 * Asks the database only when the page has a reason to doubt what it read: `empty`, the parts of it that came out
 * empty or as zero, or `noMatch`, a search without a result. Answers why, and which of `empty` are missing. The
 * page stands without the answer, so a failure here never fails it. A page that is not complete is kept at the
 * edge only briefly (workers/edge-entry.ts), or the notice would outlive the load that ends it.
 */
export async function dataState(
  db: D1Database,
  context: Pick<AppLoadContext, 'markDegraded'>,
  { empty, noMatch = false }: { empty: Part[]; noMatch?: boolean },
): Promise<{ state: DataState; missing: Part[] }> {
  if (!empty.length && !noMatch) return { state: 'ready', missing: [] };
  let state: DataState = 'ready';
  let missing: Part[] = [];
  try {
    const held = await corpusState(db);
    missing = empty.filter((part) => MISSING[part](held));
    if (!held.hasContracts) state = 'empty';
    else if (noMatch && !held.hasSearch) state = 'search-missing';
    else if (missing.length) state = 'totals-missing';
  } catch (error) {
    console.warn('[dataState] check failed:', error instanceof Error ? error.message : error);
    state = 'unavailable';
    missing = empty;
  }
  if (state !== 'ready') context.markDegraded?.('data');
  return { state, missing };
}

/**
 * Whether the total of a list came out as zero because it could not be counted. One counted `live`, from the
 * contracts themselves, needs no totals, only the index of the search when there is one.
 */
export function isTotalUnknown(
  state: DataState,
  { total, live, searched }: { total: number; live: boolean; searched: boolean },
): boolean {
  if (total > 0 || state === 'ready' || state === 'empty') return false;
  return !live || (searched && state !== 'totals-missing');
}
