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

it('tells an empty database from one whose search index is not filled yet', async () => {
  const db = d1FromSqlite(sqlite);
  expect(await corpusState(db)).toEqual({ hasContracts: false, hasSearch: false });

  sqlite.exec(`INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, value_flag)
               VALUES ('c:1', 't:1', 'eik:200000001', 1, 'EUR', 'ok')`);
  expect(await corpusState(db)).toEqual({ hasContracts: true, hasSearch: false });
});

it('fails rather than call a database without an answer empty', async () => {
  const { db } = fakeD1([{ when: ['contracts', 'search_index'], first: null }]);
  await expect(corpusState(db)).rejects.toThrow('did not say');
});
