import { corpusState } from '@sigma/db';
import type { AppLoadContext } from 'react-router';

/**
 * Why a page has less on it than usual:
 *   ready — nothing is missing; an empty list is the answer to the filters;
 *   empty — the database holds no contract;
 *   totals-missing — it holds contracts, but not the totals a refresh builds from them;
 *   search-missing — the same for the search index, so a search finds nothing;
 *   unavailable — there was no telling: the check itself failed.
 */
export type DataState = 'ready' | 'empty' | 'totals-missing' | 'search-missing' | 'unavailable';

/** Whether a number that came out as zero is not one: it is missing, and is shown so. */
export const isUnknown = (state: DataState) => state !== 'ready' && state !== 'empty';

/**
 * Asks the database only when the page has a reason to doubt what it read: `noTotals`, totals that came back
 * empty, or `noMatch`, a search without a result. The page stands without the answer, so a failure here never
 * fails it. A page that is not complete is kept at the edge only briefly (workers/edge-entry.ts), or the notice
 * would outlive the load that ends it.
 */
export async function dataState(
  db: D1Database,
  context: Pick<AppLoadContext, 'markDegraded'>,
  { noTotals, noMatch = false }: { noTotals: boolean; noMatch?: boolean },
): Promise<DataState> {
  if (!noTotals && !noMatch) return 'ready';
  let state: DataState = 'ready';
  try {
    const { hasContracts, hasSearch } = await corpusState(db);
    if (!hasContracts) state = 'empty';
    else if (noMatch && !hasSearch) state = 'search-missing';
    else if (noTotals) state = 'totals-missing';
  } catch (error) {
    console.warn('[dataState] check failed:', error instanceof Error ? error.message : error);
    state = 'unavailable';
  }
  if (state !== 'ready') context.markDegraded?.('data');
  return state;
}
