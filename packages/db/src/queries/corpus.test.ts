import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { d1FromSqlite, fakeD1 } from '@sigma/test-support';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { corpusState } from './corpus';

let sqlite: DatabaseSync;
beforeEach(() => {
  sqlite = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  const migrations = resolve(import.meta.dirname, '../../migrations');
  for (const file of readdirSync(migrations).sort())
    if (file.endsWith('.sql')) sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
});
afterEach(() => sqlite.close());

const NOTHING = {
  hasContracts: false,
  hasPriced: false,
  lacksValue: false,
  hasCompanyTotals: false,
  hasListedCompanies: false,
  hasAuthorityTotals: false,
  hasSearch: false,
};

it('tells an empty database from what its totals and its search index still lack', async () => {
  const db = d1FromSqlite(sqlite);
  expect(await corpusState(db)).toEqual(NOTHING);

  const contract = (id: string, eur: string) =>
    sqlite.exec(`INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, value_flag, amount_eur)
                 VALUES ('${id}', 't:1', 'eik:200000001', 1, 'EUR', 'ok', ${eur})`);
  contract('c:1', 'NULL');
  expect(await corpusState(db)).toEqual({ ...NOTHING, hasContracts: true });
  contract('c:2', '0');
  const held = { ...NOTHING, hasContracts: true, hasPriced: true, lacksValue: true };
  expect(await corpusState(db)).toEqual(held);

  // A zero is the total of what adds up to it, and only of that.
  sqlite.exec(`INSERT INTO home_totals (id, contracts, value_eur, authorities, bidders, suspect, refreshed_at)
               VALUES (1, 2, 0, 0, 0, 0, '2026-10-01')`);
  contract('c:3', '5');
  expect(await corpusState(db)).toEqual(held);
  contract('c:4', '-5');
  expect(await corpusState(db)).toEqual({ ...held, lacksValue: false });
  sqlite.exec('DELETE FROM home_totals');

  const company = (id: string, kind: string) =>
    sqlite.exec(`INSERT INTO company_totals (bidder_id, name, kind, won_eur, contracts, authorities)
                 VALUES ('${id}', 'ТЕСТ ГРУП ЕООД', '${kind}', 5, 1, 1)`);
  company('eik:1', 'unknown');
  expect(await corpusState(db)).toEqual({ ...held, hasCompanyTotals: true });
  company('eik:2', 'company');
  sqlite.exec(`INSERT INTO authority_totals (authority_id, name, spent_eur, contracts, suppliers, avg_eur)
               VALUES ('auth:1', 'Община Тест', 5, 1, 1, 5)`);
  sqlite.exec(
    `INSERT INTO search_index (ref, kind, title, subtitle) VALUES ('c:1', 'contract', 'а', '')`,
  );
  expect(Object.values(await corpusState(db))).toEqual(Array(7).fill(true));
});

it('fails rather than call a database without an answer empty', async () => {
  const { db } = fakeD1([{ when: ['contracts', 'search_index'], first: null }]);
  await expect(corpusState(db)).rejects.toThrow('did not say');
});
