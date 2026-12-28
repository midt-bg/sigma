import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { d1FromSqlite } from '@sigma/test-support';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loader as authorityLoader } from './authority';
import { loader as companyLoader } from './company';

// The two profiles while the rollups have no row for them, over the real migrations and queries: the totals are
// then counted live by one more statement, which is retried like every other. Every name is invented.

const root = resolve(import.meta.dirname, '../../../..');
const migrations = resolve(root, 'packages/db/migrations');

let sqlite: DatabaseSync;
let db: D1Database;

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  for (const name of readdirSync(migrations)
    .filter((n) => n.endsWith('.sql'))
    .sort())
    sqlite.exec(readFileSync(resolve(migrations, name), 'utf8'));
  sqlite.exec(`
    INSERT INTO authorities (id, name, bulstat) VALUES ('auth:000000101', 'Община Тест', '000000101');
    INSERT INTO bidders (id, name, eik_normalized, eik_valid, kind) VALUES
      ('eik:000000201', 'ТЕСТ ГРУП ЕООД', '000000201', 1, 'company');
    INSERT INTO tenders (id, source_id, title, authority_id, procedure_type) VALUES
      ('t:1', 'T-1', 'Поръчка 1', 'auth:000000101', 'открита процедура');
    INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, amount_eur) VALUES
      ('c:1', 't:1', 'eik:000000201', 3000, 'EUR', '2024-01-10', 3000);
    INSERT INTO flow_pairs (authority_id, authority_name, bidder_id, bidder_name, bidder_kind, won_eur, contracts)
      VALUES ('auth:000000101', 'Община Тест', 'eik:000000201', 'ТЕСТ ГРУП ЕООД', 'company', 3000, 1);`);
  db = d1FromSqlite(sqlite);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  sqlite.close();
});

interface Profile {
  company?: { wonEur: number };
  authority?: { spentEur: number };
  tieLayout: { nodes: { center: boolean; valueEur: number }[] } | null;
}

const open = async (kind: 'company' | 'authority', eik: string): Promise<Profile> => {
  const loader = kind === 'company' ? companyLoader : authorityLoader;
  const result = await loader({
    params: { eik },
    request: new Request(`https://example.invalid/${eik}`),
    context: { cloudflare: { env: { DB: db } } },
  } as never);
  return ('data' in result ? result.data : result) as unknown as Profile;
};

/** Makes the statement that counts the totals live fail the first `times` times. */
const failLiveTotals = (error: string, times: number) => {
  const prepare = db.prepare.bind(db);
  let asked = 0;
  vi.spyOn(db, 'prepare').mockImplementation((sql) => {
    if (sql.includes('AS primary_sector') && ++asked <= times) throw new Error(error);
    return prepare(sql);
  });
  return () => asked;
};

describe.each([
  ['company', '000000201'],
  ['authority', '000000101'],
] as const)('the %s profile without a row in the rollups', (kind, eik) => {
  it('names one sum in its facts and at the centre of its ties', async () => {
    const page = await open(kind, eik);
    expect(page.company?.wonEur ?? page.authority?.spentEur).toBe(3000);
    // The scheme of an authority without a row is left out, never drawn with a zero.
    const center = page.tieLayout?.nodes.find((n) => n.center);
    expect(center?.valueEur).toBe(kind === 'company' ? 3000 : undefined);
  });

  it('asks for the live totals again after a passing fault', async () => {
    const asked = failLiveTotals('D1_ERROR: Network connection lost.', 1);
    const page = await open(kind, eik);
    expect(page.company?.wonEur ?? page.authority?.spentEur).toBe(3000);
    expect(asked()).toBe(2);
  });

  it('does not ask for them again when D1 refuses', async () => {
    const refused = failLiveTotals('D1_ERROR: D1 DB is overloaded.', Infinity);
    await expect(open(kind, eik)).rejects.toMatchObject({ status: 503 });
    expect(refused()).toBe(1);
  });
});
