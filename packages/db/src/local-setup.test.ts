/// <reference types="node" />
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { d1FromSqlite } from '@sigma/test-support';
import { setup } from '../../../scripts/setup.mjs';
import { listAuthorities } from './queries/authorities';
import { listCompanies } from './queries/companies';
import { listContracts } from './queries/contracts';
import { getAuthority, getCompany, getContract } from './queries/details';
import { getHomeData } from './queries/home';
import { authorityIdFromSlug, bidderIdFromSlug, contractIdFromSlug } from './queries/identity';

// What `pnpm run setup` leaves in the local database: setup's own steps, with SQLite in place of wrangler,
// read back through the queries of the site.

const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../migrations');
const script = (name: string) =>
  readFileSync(resolve(migrationsDir, '../../../scripts', name), 'utf8');
let db: DatabaseSync;
let warnings: string[];
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  warnings = [];
});
afterEach(() => db.close());

const migrated = new WeakSet<DatabaseSync>();
function migrate(): void {
  if (migrated.has(db)) return; // wrangler's ledger
  migrated.add(db);
  for (const file of readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort())
    db.exec(readFileSync(resolve(migrationsDir, file), 'utf8'));
}

function runSetup(): void {
  setup(
    (args: string[], cwd: string, { capture = false } = {}) => {
      if (args.includes('migrations')) migrate();
      if (!args.includes('--file')) return '';
      const sql = readFileSync(resolve(cwd, args[args.indexOf('--file') + 1]!), 'utf8');
      if (capture) return JSON.stringify([{ results: db.prepare(sql).all(), success: true }]);
      db.exec(sql);
      return '';
    },
    (message: string) => warnings.push(message),
  );
}

const totals = async () => (await getHomeData(d1FromSqlite(db))).totals;
const SAMPLES = { contracts: 3, valueEur: 739_000, authorities: 3, bidders: 3 };

it('fills the home page, and every address in the lists opens its record', async () => {
  runSetup();
  expect(warnings).toEqual([]);
  expect(await totals()).toMatchObject(SAMPLES);

  const d1 = d1FromSqlite(db);
  const contracts = (await listContracts(d1, {})).items;
  const authorities = (await listAuthorities(d1, {})).items;
  const companies = (await listCompanies(d1, {})).items;
  expect([contracts.length, authorities.length, companies.length]).toEqual([3, 3, 3]);
  for (const c of contracts)
    expect(await getContract(d1, contractIdFromSlug(c.id)), c.id).toMatchObject({ id: c.id });
  for (const a of authorities)
    expect(await getAuthority(d1, authorityIdFromSlug(a.slug)), a.slug).toMatchObject({
      name: a.name,
      contracts: 1,
    });
  for (const c of companies)
    expect(await getCompany(d1, bidderIdFromSlug(c.slug)!), c.slug).toMatchObject({
      name: c.name,
      contracts: 1,
    });
});

it('changes neither the count nor the sum when it runs again', async () => {
  runSetup();
  runSetup();
  expect(warnings).toEqual([]);
  expect(await totals()).toMatchObject(SAMPLES);
  expect((await listContracts(d1FromSqlite(db), {})).total).toBe(3);
});

/** Every row of the tables that setup or an import fills, so an added or a deleted one shows. */
const rows = () =>
  [
    'authorities',
    'tenders',
    'bidders',
    'contracts',
    'persons',
    'declarations',
    'interest_links',
    'amendments',
    'home_totals',
    'fx_rates',
    'nuts_regions',
    'state_owned_eik',
  ].map((table) => db.prepare(`SELECT * FROM ${table}`).all());

const contractIds = () =>
  db
    .prepare('SELECT id FROM contracts ORDER BY id')
    .all()
    .map((r) => r.id);

it('warns on a database with the unprefixed samples of an older setup, and leaves its rows as they are', () => {
  migrate();
  db.exec(`INSERT INTO authorities (id, name) VALUES ('auth-sofia', 'Община Тест');
    INSERT INTO tenders (id, source_id, title, authority_id, procedure_type, status)
      VALUES ('t-conflict-02', 'TEST-1', 'Тест', 'auth-sofia', 'открита процедура', 'closed');
    INSERT INTO bidders (id, name) VALUES ('eik:999000120', 'ТЕСТ ГРУП ЕООД');
    INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, amount_eur)
      VALUES ('c-conflict-02', 't-conflict-02', 'eik:999000120', 1000, 'EUR', 1000);`);
  runSetup();
  expect(contractIds()).toEqual(['c-conflict-02']);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatch(/Nothing was deleted/);
  expect(warnings[0]).toMatch(/pnpm teardown, then pnpm run setup/);
  expect(warnings[0]).toMatch(/erases ALL local state/);
});

const AUTHORITY = `INSERT INTO authorities (id, name) VALUES ('auth:999000001', 'Община Тест');`;
// Each shape an import can leave when it stops halfway, and the finished one. Foreign keys are off for the
// single rows, as the import defers them.
it.each([
  ['an authority', AUTHORITY],
  [
    'the authority a sample shares its key with, under its published name',
    `INSERT INTO authorities (id, name) VALUES ('auth:000696327', 'ОБЩИНА ТЕСТ');`,
  ],
  [
    'a tender',
    `INSERT INTO tenders (id, source_id, title, authority_id, procedure_type, status)
      VALUES ('t:1', 'TEST-1', 'Тест', 'auth:999000155', 'открита процедура', 'closed');`,
  ],
  ['a bidder', `INSERT INTO bidders (id, name) VALUES ('eik:999000002', 'ТЕСТ ГРУП ЕООД');`],
  ['a person', `INSERT INTO persons (id, name) VALUES ('person:ТЕСТ|ТЕСТ', 'Тест');`],
  ['an annex', `INSERT INTO amendments (id, natural_key, source) VALUES ('am:1', 'am:1', 'test');`],
  [
    'a contract',
    `INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, amount_eur)
      VALUES ('c:1', 't-conflict-01', 'eik:999000120', 1000, 'EUR', 1000);`,
  ],
  ['the regions, before any record', script('load-nuts.sql')],
  ['the state-owned list, before any record', script('seed-state-owned.sql')],
  [
    'an exchange rate, before any record',
    `INSERT INTO fx_rates (base_currency, rate_date, eur_per_unit, source, fetched_at)
      VALUES ('USD', '2026-01-02', 0.9, 'test', '2026-01-02');`,
  ],
  ['its staging tables, killed before it could drop them', script('work-staging-schema.sql')],
])('keeps the samples out of a database where an import left %s', (_, sql) => {
  migrate();
  db.exec(`PRAGMA foreign_keys = OFF; ${sql}`);
  const before = rows();
  runSetup();
  expect(rows()).toEqual(before);
  expect(warnings).toEqual([
    expect.stringMatching(/Nothing was deleted.*sample data was left out/s),
  ]);
});

it('finishes a setup of its own that stopped anywhere in the sample data or before the rollups', async () => {
  const statements = script('seed.sql').split(/;\n(?=\n|INSERT)/);
  expect(statements.length).toBeGreaterThan(10);
  for (let done = 1; done <= statements.length; done++) {
    db.close();
    db = new DatabaseSync(':memory:');
    migrate();
    for (const statement of statements.slice(0, done)) db.exec(statement);
    runSetup();
    expect(warnings, `after ${done} statements`).toEqual([]);
    expect(await totals()).toMatchObject(SAMPLES);
  }
});

it('knows exactly the keys that the sample data holds', () => {
  migrate();
  db.exec(script('seed.sql'));
  const lists = [
    ...script('setup-state.sql').matchAll(/FROM (\w+)\s+WHERE (\w+) NOT IN \(([^()]*'[^()]*)\)/g),
  ];
  expect(lists.map(([, table]) => table)).toEqual([
    'authorities',
    'tenders',
    'bidders',
    'contracts',
    'persons',
    'declarations',
    'declared_interests',
  ]);
  for (const [, table, column, keys] of lists) {
    const seeded = db.prepare(`SELECT DISTINCT ${column} AS k FROM ${table}`).all();
    expect([...keys!.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort(), table).toEqual(
      seeded.map((row) => row.k).sort(),
    );
  }
});
