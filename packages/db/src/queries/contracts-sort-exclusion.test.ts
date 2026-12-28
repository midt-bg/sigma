/// <reference types="node" />
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { d1FromSqlite } from '@sigma/test-support';
import { listContracts, type ContractListParams } from './contracts';

// „стойност ↑“ and „нови“ on a real schema: the rows that would lead those sorts with noise (unverified
// near-0 € values, a signing date in the future) come after all the others, and each is on some page.
const here = dirname(fileURLToPath(import.meta.url));
const migrationsDir = resolve(here, '../../migrations');
const migrations = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.sql'))
  .sort()
  .map((file) => readFileSync(resolve(migrationsDir, file), 'utf8'));

const FIXTURE = `
INSERT INTO authorities (id, name, bulstat, type_group) VALUES ('auth:100000001', 'Община Тест', '100000001', 'община');
INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES
  ('eik:200000001', 'ТЕСТ ГРУП ЕООД', '200000001', '200000001', 1, 'company');
INSERT INTO tenders (id, source_id, title, authority_id, cpv_code, procedure_type, status) VALUES
  ('t:1', 'UNP-1', 'Поръчка', 'auth:100000001', '45000000', 'открита процедура', 'awarded');
INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, value_flag, amount_eur) VALUES
  ('c:zero',   't:1', 'eik:200000001', 0,    'EUR', '2025-03-01', 'value_low', 0),
  ('c:tiny',   't:1', 'eik:200000001', 0.01, 'EUR', '2025-03-02', 'value_low', 0.0051),
  ('c:small',  't:1', 'eik:200000001', 50,   'EUR', '2025-03-03', 'ok',        50),
  ('c:large',  't:1', 'eik:200000001', 9000, 'EUR', '2026-01-01', 'ok',        9000),
  ('c:future', 't:1', 'eik:200000001', 700,  'EUR', '2999-05-14', 'ok',        700),
  ('c:none',   't:1', 'eik:200000001', 1,    'XYZ', NULL,         'ok',        NULL);
`;

let open: DatabaseSync | null = null;
function realDb(): D1Database {
  const sqlite = new DatabaseSync(':memory:');
  for (const migration of migrations) sqlite.exec(migration);
  sqlite.exec(FIXTURE);
  open = sqlite;
  return d1FromSqlite(sqlite);
}
afterEach(() => {
  open?.close();
  open = null;
});

const ids = async (sort: string) =>
  (await listContracts(realDb(), { sort: sort as never, pageSize: 10 })).items.map((i) => i.id);

describe('list sorts that put noise last', () => {
  it('„стойност ↑“ opens with the smallest verified value, not the unverified 0 € rows', async () => {
    expect(await ids('value-asc')).toEqual(['small', 'future', 'large', 'none', 'zero', 'tiny']);
  });

  it('„нови“ opens with the newest real date, not one in the future', async () => {
    expect(await ids('date-desc')).toEqual(['large', 'small', 'tiny', 'zero', 'none', 'future']);
  });

  it('the other sorts and the headline still carry every contract', async () => {
    const page = await listContracts(realDb(), { sort: 'value-desc', pageSize: 10 });
    expect(page.items.map((i) => i.id)).toEqual([
      'large',
      'future',
      'small',
      'tiny',
      'zero',
      'none',
    ]);
    expect(page.total).toBe(6);
    expect(await ids('date-asc')).toEqual(['zero', 'tiny', 'small', 'large', 'future', 'none']);
  });

  const SORTS = ['value-desc', 'value-asc', 'date-desc', 'date-asc'] as const;
  const FILTERS: ContractListParams[] = [
    {},
    { years: ['2025'] },
    { years: ['2999'] },
    { years: ['2025', 'unknown'] },
    { valueBucket: 'lt100k' },
    { bidder: '200000001', q: 'поръчка' },
  ];
  it.each(SORTS.flatMap((sort) => [1, 2, 3, 4, 5, 6].map((size) => [sort, size] as const)))(
    '%s, %i on a page: the links lead to every row the headline counts, and back',
    async (sort, pageSize) => {
      const db = realDb();
      open!.exec(
        `INSERT INTO search_index (ref, kind, title, subtitle) SELECT id, 'contract', 'поръчка', '' FROM contracts`,
      );
      for (const filter of FILTERS) {
        const name = JSON.stringify(filter);
        const read = (cursor?: string | null) =>
          listContracts(db, { ...filter, sort, pageSize, cursor });
        const whole = await listContracts(db, { ...filter, sort, pageSize: 50 });
        expect(whole.items, name).toHaveLength(whole.total);

        const pages = [await read()];
        while (pages.at(-1)!.nextCursor) {
          expect(pages.length, name).toBeLessThan(10);
          pages.push(await read(pages.at(-1)!.nextCursor));
        }
        expect(
          pages.flatMap((page) => page.items.map((item) => item.id)),
          name,
        ).toEqual(whole.items.map((item) => item.id));

        const back = [pages.at(-1)!];
        while (back[0]!.prevCursor) back.unshift(await read(back[0]!.prevCursor));
        expect(
          back.map((page) => page.items),
          name,
        ).toEqual(pages.map((page) => page.items));
      }
    },
  );

  it('asks for the last rows only when the page has room for them', async () => {
    const db = realDb();
    const pages: string[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (sql.includes('sort_value')) pages.push(sql);
      return prepare(sql);
    };
    await listContracts(db, { sort: 'date-desc', pageSize: 3 });
    expect(pages).toHaveLength(1);
    // The year has no date in the future, and the list says so by its count.
    await listContracts(db, { sort: 'date-desc', years: ['2025'], pageSize: 10 });
    expect(pages).toHaveLength(2);
    await listContracts(db, { sort: 'date-desc', pageSize: 10 });
    expect(pages).toHaveLength(4);
  });

  it('opens the first page for a cursor whose rows are gone', async () => {
    const db = realDb();
    const first = await listContracts(db, { sort: 'date-asc', pageSize: 5 });
    open!.exec("DELETE FROM contracts WHERE id = 'c:none'");
    open!
      .exec(`INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, value_flag, amount_eur)
                VALUES ('c:early', 't:1', 'eik:200000001', 1, 'EUR', '2020-01-01', 'ok', 1)`);
    const page = await listContracts(db, {
      sort: 'date-asc',
      pageSize: 5,
      cursor: first.nextCursor,
    });
    expect(page.items[0]!.id).toBe('early');
    expect(page.items).toHaveLength(5);
    expect(page.prevCursor).toBeNull();
  });
});
