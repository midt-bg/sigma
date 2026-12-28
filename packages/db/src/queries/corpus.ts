/**
 * What the database holds at all, for a page that found nothing where there is normally something: an empty
 * database, or contracts whose totals or search index are not there yet. Two rows read, at most one of each table.
 */
export async function corpusState(
  db: D1Database,
): Promise<{ hasContracts: boolean; hasSearch: boolean }> {
  const row = await db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM contracts) AS contracts, EXISTS (SELECT 1 FROM search_index) AS search`,
    )
    .first<{ contracts: number; search: number }>();
  if (!row) throw new Error('The database did not say what it holds.');
  return { hasContracts: row.contracts === 1, hasSearch: row.search === 1 };
}
