import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { d1FromSqlite } from '@sigma/test-support';
import { afterEach, describe, expect, it } from 'vitest';
import { getContract } from './queries/details';

// Where the value rule (scripts/work-staging-schema.sql) turns, in the full build and in the daily refresh, and
// what the contract page still shows on each side. It records the rule as it is: the low values of #26, the
// values about 100 times an estimate of #247 and a rate that arrives after the contract (#264). Every record is
// invented, in EUR unless the case is about a currency.

const root = resolve(import.meta.dirname, '../../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');
const migrationDir = 'packages/db/migrations';
const handles: DatabaseSync[] = [];

afterEach(() => {
  for (const db of handles.splice(0)) db.close();
});

interface Signing {
  value: number;
  own?: number;
  procedure?: number;
  currency?: string;
  frameworkNotice?: number;
}

function fill(db: DatabaseSync, signings: Record<string, Signing>) {
  for (const kind of ['view', 'table'])
    for (const { name } of db
      .prepare("SELECT name FROM sqlite_schema WHERE type = ? AND name GLOB 'raw_*'")
      .all(kind))
      db.exec(`DROP ${kind} "${String(name)}"`);
  db.exec(read('scripts/work-staging-schema.sql'));
  for (const [unp, s] of Object.entries(signings)) {
    db.prepare(
      `INSERT INTO raw_tenders (source, fetched_at, unp, authority_eik, authority_name, estimated_value, currency)
       VALUES ('eop:tenders:2026-06-01', '2026-06-01', ?, 'TEST-ORG', 'Община Тест', ?, 'EUR')`,
    ).run(unp, s.procedure ?? null);
    db.prepare(
      `INSERT INTO raw_contracts (source, fetched_at, unp, authority_eik, authority_name, contract_number,
         contract_date, signing_value, currency, estimated_value, procurement_currency, contractor_name,
         framework_notice)
       VALUES ('eop:contracts:2026-06-01', '2026-06-01', ?, 'TEST-ORG', 'Община Тест', 'Д-1', '2026-06-02',
         ?, ?, ?, 'EUR', 'ТЕСТ ГРУП ЕООД', ?)`,
    ).run(unp, s.value, s.currency ?? 'EUR', s.own ?? null, s.frameworkNotice ?? null);
  }
}

function full(db: DatabaseSync) {
  for (const name of [
    'resolve-amendment-contracts',
    'derive-amendments',
    'normalize-raw',
    'promote-amendments',
    'precompute',
  ])
    db.exec(read(`scripts/${name}.sql`));
}

const daily = (db: DatabaseSync) => db.exec(read('scripts/refresh-slice.sql'));

function freshDb() {
  const db = new DatabaseSync(':memory:');
  handles.push(db);
  for (const name of readdirSync(resolve(root, migrationDir))
    .filter((file) => file.endsWith('.sql'))
    .sort())
    db.exec(read(`${migrationDir}/${name}`));
  db.exec(read('scripts/seed-authority-registers.sql'));
  return db;
}

function build(run: (db: DatabaseSync) => void, signings: Record<string, Signing>) {
  const db = freshDb();
  fill(db, signings);
  run(db);
  return db;
}

/** Per contract: the verdict, the amount that enters the sums, the signing value and the mark on its page. */
async function shown(db: DatabaseSync) {
  const rows = db.prepare('SELECT id, tender_id, value_flag, amount_eur FROM contracts').all() as {
    id: string;
    tender_id: string;
    value_flag: string;
    amount_eur: number | null;
  }[];
  const out: Record<string, unknown[]> = {};
  for (const r of rows) {
    const page = await getContract(d1FromSqlite(db), r.id);
    out[r.tender_id.slice(2)] = [
      r.value_flag,
      r.amount_eur,
      page?.value.signingEur,
      page?.value.suspect,
    ];
  }
  return out;
}

describe.each([
  ['full build', full],
  ['daily refresh', daily],
])('value rule boundaries, %s', (_, run) => {
  it('calls a signing low under 5 % of its own estimate and under 1 000 €, and keeps the number (#26)', async () => {
    const db = build(run, {
      'UNDER-5': { value: 499, own: 10_000 },
      'EXACTLY-5': { value: 500, own: 10_000 },
      'UNDER-1000': { value: 999.99, own: 1_000_000 },
      'EXACTLY-1000': { value: 1_000, own: 1_000_000 },
      // Only the row's own estimate counts: neither its absence nor a procedure estimate makes a value low.
      'NO-ESTIMATE': { value: 7 },
      'PROCEDURE-ONLY': { value: 7, procedure: 100_000 },
      ZERO: { value: 0 },
      NEGATIVE: { value: -50 },
    });
    expect(await shown(db)).toEqual({
      'UNDER-5': ['value_low', 499, 499, true],
      'EXACTLY-5': ['ok', 500, 500, false],
      'UNDER-1000': ['value_low', 999.99, 999.99, true],
      'EXACTLY-1000': ['ok', 1_000, 1_000, false],
      'NO-ESTIMATE': ['ok', 7, 7, false],
      'PROCEDURE-ONLY': ['ok', 7, 7, false],
      ZERO: ['value_low', 0, 0, true],
      NEGATIVE: ['value_low', -50, -50, true],
    });
  });

  it('counts the procedure estimate from 95 to 105 times and over 200 times it, and shows the submitted number (#247)', async () => {
    const at = (times: number): Signing => ({ value: times * 10_000, procedure: 10_000 });
    const db = build(run, {
      X90: at(90),
      X95: at(95),
      X105: at(105),
      X106: at(106),
      X200: at(200),
      X201: at(201),
    });
    expect(await shown(db)).toEqual({
      X90: ['review', 900_000, 900_000, true],
      X95: ['value_suspect', 10_000, 950_000, true],
      X105: ['value_suspect', 10_000, 1_050_000, true],
      X106: ['review', 1_060_000, 1_060_000, true],
      X200: ['review', 2_000_000, 2_000_000, true],
      X201: ['value_suspect', 10_000, 2_010_000, true],
    });
  });

  it('measures a lot against its own estimate only from 95 to 105 times (#247)', async () => {
    // The procedure estimate is five times the lot's, so 200 times the lot is 40 times the procedure.
    const at = (times: number): Signing => ({
      value: times * 10_000,
      own: 10_000,
      procedure: 50_000,
    });
    const db = build(run, { X90: at(90), X95: at(95), X105: at(105), X200: at(200) });
    expect(await shown(db)).toEqual({
      X90: ['review', 900_000, 900_000, true],
      X95: ['value_suspect', 50_000, 950_000, true],
      X105: ['value_suspect', 50_000, 1_050_000, true],
      X200: ['review', 2_000_000, 2_000_000, true],
    });
  });
});

describe('a rate that arrives after the contract (#264)', () => {
  const signings: Record<string, Signing> = {
    ORDINARY: { value: 10_000, currency: 'USD', own: 9_000 },
    AGREEMENT: { value: 50_000, currency: 'USD', frameworkNotice: 1 },
    SUSPECT: { value: 1_250_000, currency: 'USD', procedure: 10_000 },
  };
  const amounts = (db: DatabaseSync) =>
    Object.fromEntries(
      db
        .prepare('SELECT tender_id, value_flag, amount_eur, signing_value_eur FROM contracts')
        .all()
        .map((r) => [
          String(r.tender_id).slice(2),
          [r.value_flag, r.amount_eur, r.signing_value_eur],
        ]),
    );

  it('is applied by the next full build under the same rule for every contract', () => {
    const missing = build(full, signings);
    // Without a rate the value is missing, never zero.
    expect(amounts(missing)).toEqual({
      ORDINARY: ['ok', null, null],
      AGREEMENT: ['ok', null, null],
      SUSPECT: ['ok', null, null],
    });

    const db = freshDb();
    db.exec("INSERT INTO fx_rates VALUES ('USD', '2026-06-01', 0.8, 'test', '2026-06-01')");
    fill(db, signings);
    full(db);
    expect(amounts(db)).toEqual({
      ORDINARY: ['ok', 8_000, 8_000],
      // The ceiling of a framework agreement gets its value but stays out of the sums.
      AGREEMENT: ['ok', null, 40_000],
      // 100 times the procedure estimate, known only once there is a rate.
      SUSPECT: ['value_suspect', 10_000, null],
    });
  });
});
