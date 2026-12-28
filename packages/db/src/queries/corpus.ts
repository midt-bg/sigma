export interface CorpusState {
  hasContracts: boolean;
  /** A contract whose value is summed: only such ones make a company or an authority of the lists. */
  hasPriced: boolean;
  /** The contracts have a total value that home_totals does not: it has no row yet, or a zero the sum denies. */
  lacksValue: boolean;
  hasCompanyTotals: boolean;
  /** One the lists show: not the bucket of the winners without an identity. */
  hasListedCompanies: boolean;
  hasAuthorityTotals: boolean;
  hasSearch: boolean;
}

/**
 * What the database holds at all, for a page that found nothing where there is normally something: whether that
 * nothing is the answer, or what would answer is not there yet. One statement; each part stops at its first row,
 * but for the sum, which is read only against a zero in home_totals.
 */
export async function corpusState(db: D1Database): Promise<CorpusState> {
  const row = await db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM contracts) AS hasContracts,
              EXISTS (SELECT 1 FROM contracts WHERE amount_eur IS NOT NULL) AS hasPriced,
              CASE
                WHEN NOT EXISTS (SELECT 1 FROM home_totals)
                  THEN EXISTS (SELECT 1 FROM contracts WHERE amount_eur IS NOT NULL)
                WHEN EXISTS (SELECT 1 FROM home_totals WHERE value_eur = 0)
                  THEN (SELECT ABS(TOTAL(amount_eur)) >= 0.005 FROM contracts)
                ELSE 0
              END AS lacksValue,
              EXISTS (SELECT 1 FROM company_totals) AS hasCompanyTotals,
              EXISTS (SELECT 1 FROM company_totals WHERE kind <> 'unknown') AS hasListedCompanies,
              EXISTS (SELECT 1 FROM authority_totals) AS hasAuthorityTotals,
              EXISTS (SELECT 1 FROM search_index) AS hasSearch`,
    )
    .first<Record<keyof CorpusState, number>>();
  if (!row) throw new Error('The database did not say what it holds.');
  return {
    hasContracts: row.hasContracts === 1,
    hasPriced: row.hasPriced === 1,
    lacksValue: row.lacksValue === 1,
    hasCompanyTotals: row.hasCompanyTotals === 1,
    hasListedCompanies: row.hasListedCompanies === 1,
    hasAuthorityTotals: row.hasAuthorityTotals === 1,
    hasSearch: row.hasSearch === 1,
  };
}
