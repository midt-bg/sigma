// The header line of /contracts.csv. Apart from contracts.ts and without imports, so that plain Node can load it
// too: scripts/post-deploy-check.mjs compares the served file with it.

// The unfiltered file is stored: a change of the columns or of how a cell is written needs a new number in
// FORMATS (apps/web/app/lib/csv-export.ts), or the old file is served until the next refresh.
export const CONTRACTS_CSV_COLUMNS = [
  'id',
  'unp',
  'subject',
  'authority',
  'authority_eik',
  'contractor',
  'contractor_eik',
  'kind',
  'sector_code',
  'procedure',
  'signed_at',
  'value_eur',
  'eu_funded',
  'bids_received',
  // The record of a framework agreement has an empty value_eur on purpose: this is its ceiling instead.
  'framework_ceiling_eur',
  // The same quality verdict as the JSON's value.flag: `ok`, or why the value is not to be trusted.
  'value_flag',
  // New columns go last, so a reader that counts positions keeps working.
  'cpv_code',
  'cpv_description',
] as const;
