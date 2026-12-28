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
// the id to tell the rows apart. The last contract has neither a value nor a date: it is a framework agreement.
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

/** The last of the batch fills the columns that are empty or zero for SAMPLE. */
const FRAMEWORK = {
  id: 'test-32',
  unp: 'TEST-2021-0001',
  bids: 4,
  ceilingEur: 50_000,
  cpv: { code: '03110000', description: 'Селскостопански култури' },
};

const quoted = (value: string | null) => (value === null ? 'NULL' : `'${value}'`);
export const BATCH_SQL = `INSERT INTO tenders
  (id, source_id, title, authority_id, cpv_code, cpv_description, procedure_type)
VALUES ('t-test-framework', '${FRAMEWORK.unp}', 'Тестово рамково споразумение', 'auth:999000166',
  '${FRAMEWORK.cpv.code}', '${FRAMEWORK.cpv.description}', 'Открита процедура');
INSERT INTO contracts
  (id, tender_id, bidder_id, amount, currency, signed_at, contract_subject, amount_eur, value_flag)
VALUES ${BATCH.map(
  ({ id, signedAt, valueEur }) =>
    `('c:${id}', 't-build-01', 'eik:999000120', ${valueEur ?? 1}, 'EUR', ${quoted(signedAt)},
      'Тестова позиция ${id}', ${valueEur ?? 'NULL'}, '${valueEur === null ? 'value_low' : 'ok'}')`,
).join(',\n')};
UPDATE contracts SET tender_id = 't-test-framework', framework = 2, eu_funded = 1,
  bids_received = ${FRAMEWORK.bids}, signing_value = ${FRAMEWORK.ceilingEur}
WHERE id = 'c:${FRAMEWORK.id}';`;

/**
 * The columns of /contracts.csv, in order, each with its value for SAMPLE and for FRAMEWORK. The one place the
 * lane spells them out. No two columns are equal in both rows, so a swapped pair of values cannot pass.
 */
const CONTRACTS_CSV: [column: string, sample: string, framework: string][] = [
  ['id', SAMPLE.id, FRAMEWORK.id],
  ['unp', SAMPLE.unp, FRAMEWORK.unp],
  ['subject', SAMPLE.subject, `Тестова позиция ${FRAMEWORK.id}`],
  ['authority', SAMPLE.authority.name, 'Министерство на тестовото развитие'],
  ['authority_eik', SAMPLE.authority.eik, '999000166'],
  ['contractor', SAMPLE.company.name, 'БЕТА КОНСУЛТ ЕООД'],
  ['contractor_eik', SAMPLE.company.eik, '999000120'],
  ['kind', 'company', 'company'],
  ['sector_code', '71', '03'],
  // seed.sql writes the procedure in lower case, which is not one of the published types.
  ['procedure', 'Неизвестна', 'Открита'],
  ['signed_at', SAMPLE.signedAt, ''],
  ['value_eur', String(SAMPLE.valueEur), ''],
  // seed.sql leaves the funding of SAMPLE unknown.
  ['eu_funded', '', '1'],
  ['bids_received', '', String(FRAMEWORK.bids)],
  ['framework_ceiling_eur', '', String(FRAMEWORK.ceilingEur)],
  ['value_flag', 'ok', 'value_low'],
  ['cpv_code', '71520000', FRAMEWORK.cpv.code],
  // seed.sql gives SAMPLE no description.
  ['cpv_description', '', FRAMEWORK.cpv.description],
];
export const CONTRACTS_CSV_COLUMNS = CONTRACTS_CSV.map(([column]) => column);
export const CONTRACTS_CSV_ROWS = [
  CONTRACTS_CSV.map(([, sample]) => sample),
  CONTRACTS_CSV.map(([, , framework]) => framework),
];
