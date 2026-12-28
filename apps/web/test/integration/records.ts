// The records the lane looks for. The first ones are the invented samples of scripts/seed.sql; the batch is
// added to them, because three contracts do not fill a page.

export const SAMPLE = {
  id: 'c-conflict-01',
  subject: 'Строителен надзор на общински обекти',
  unp: 'AOP-2022-0101',
  signedAt: '2022-03-14',
  valueEur: 429_000,
  authority: { name: 'Община Пример', eik: '999000155' },
  company: { name: 'АЛФА СТРОЙ ООД', eik: '999000113' },
};

export interface ListedContract {
  id: string;
  signedAt: string | null;
  valueEur: number | null;
}

const SAMPLES: ListedContract[] = [
  SAMPLE,
  { id: 'c-conflict-02', signedAt: '2022-06-20', valueEur: 190_000 },
  { id: 'c-conflict-03', signedAt: '2022-08-02', valueEur: 120_000 },
];

// Values and dates repeat in runs of four, so a page of 15 always ends inside one: there the cursor has only
// the id to tell the rows apart. The last contract has neither a usable value nor a date.
const BATCH: ListedContract[] = Array.from({ length: 32 }, (_, i) => {
  const run = Math.floor(i / 4) + 1;
  return {
    id: `test-${String(i + 1).padStart(2, '0')}`,
    signedAt: i === 31 ? null : `2021-0${run}-15`,
    valueEur: i === 31 ? null : run * 1000,
  };
});

/** Every contract in the database. */
export const CONTRACTS: readonly ListedContract[] = [...SAMPLES, ...BATCH];

const quoted = (value: string | null) => (value === null ? 'NULL' : `'${value}'`);
export const BATCH_SQL = `INSERT INTO contracts
  (id, tender_id, bidder_id, amount, currency, signed_at, contract_subject, amount_eur, value_flag)
VALUES ${BATCH.map(
  ({ id, signedAt, valueEur }) =>
    `('c:${id}', 't-build-01', 'eik:999000120', ${valueEur ?? 1}, 'EUR', ${quoted(signedAt)},
      'Тестова позиция ${id}', ${valueEur ?? 'NULL'}, '${valueEur === null ? 'value_suspect' : 'ok'}')`,
).join(',\n')};`;

/** The header row of /contracts.csv. The one place the lane spells it out. */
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
  'framework_ceiling_eur',
  'value_flag',
];
