/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from '@sigma/api-contract';
import { d1FromSqlite } from '@sigma/test-support';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listAuthorities, type AuthorityListParams } from './authorities';
import { listCompanies, type CompanyListParams } from './companies';
import { listContracts, type ContractListParams } from './contracts';
import { encodeCursor, filterSignature, keyset } from './keyset';

// A link to a later page outlives the rows it was made for: the filters start to mean something else, or the data
// changes. It must never open a page without rows and without a way back.

let sqlite: DatabaseSync;
let db: D1Database;
beforeEach(() => {
  sqlite = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  const root = resolve(import.meta.dirname, '../../../..');
  const migrations = resolve(root, 'packages/db/migrations');
  for (const file of readdirSync(migrations).sort())
    if (file.endsWith('.sql')) sqlite.exec(readFileSync(resolve(migrations, file), 'utf8'));
  for (let i = 1; i <= 7; i++)
    sqlite.exec(`
      INSERT INTO authorities (id, name, bulstat, type_group)
        VALUES ('auth:${i}', 'Община Тест ${i}', '${i}', 'община');
      INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind)
        VALUES ('eik:${i}', 'ТЕСТ ГРУП ${i} ЕООД', '${i}', '${i}', 1, '${i > 5 ? 'consortium' : 'company'}');
      INSERT INTO tenders (id, source_id, title, authority_id, cpv_code, procedure_type, status)
        VALUES ('t:${i}', 'UNP-${i}', 'Поръчка ${i}', 'auth:${i}', '45000000', 'Открита процедура', 'awarded');
      INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, value_flag, amount_eur)
        VALUES ('c:${i}', 't:${i}', 'eik:${i}', ${i * 100}, 'EUR', '2024-01-0${i}', 'ok', ${i * 100})`);
  sqlite.exec(readFileSync(resolve(root, 'scripts/precompute.sql'), 'utf8'));
  db = d1FromSqlite(sqlite);
});
afterEach(() => sqlite.close());

describe('a cursor made before the filters changed their meaning', () => {
  /** The place after the last of `total` rows, signed as the code before this change signed it: with the
   *  values of the address, and without the filters it did not have. */
  const old = (sortCol: string, idCol: string, filters: object) =>
    encodeCursor(
      'after',
      0,
      '',
      keyset({ sortCol, idCol, dir: 'desc', filterSignature: filterSignature({ ...filters }) })
        .cursorToken,
    );

  it.each<CompanyListParams>([
    { kinds: ['company', 'bogus' as never] },
    { kinds: ['company', 'framework_parties'] },
    { kinds: ['company'] },
    { years: ['2024', 'unknown'] },
  ])('opens the first page of the companies: %j', async (params) => {
    const first = await listCompanies(db, { ...params, pageSize: 2 });
    expect(first.items).toHaveLength(2);
    const cursor = old('won_eur', 'bidder_id', { ...params });
    expect(await listCompanies(db, { ...params, pageSize: 2, cursor })).toEqual(first);
    // Not because no row is after it: the token itself is refused.
    const inside = cursor.replace(/:.*/, '') + ':' + encodeInside(cursor);
    expect(await listCompanies(db, { ...params, pageSize: 2, cursor: inside })).toEqual(first);
  });

  it('opens the first page of the authorities', async () => {
    const params: AuthorityListParams = { types: ['община', 'bogus'], pageSize: 2 };
    const first = await listAuthorities(db, params);
    const cursor = old('spent_eur', 'authority_id', { types: params.types });
    expect(
      await listAuthorities(db, { ...params, cursor: `after:${encodeInside(cursor)}` }),
    ).toEqual(first);
  });

  /** The same token at a place with rows after it. */
  function encodeInside(cursor: string): string {
    const [, payload] = cursor.split(':');
    const [, , token] = JSON.parse(Buffer.from(payload!, 'base64url').toString()) as string[];
    return Buffer.from(JSON.stringify([400, 'zzz', token])).toString('base64url');
  }

  it('is the same cursor however the same filter is written', async () => {
    const cursor = (await listCompanies(db, { kinds: ['company', 'consortium'], pageSize: 2 }))
      .nextCursor;
    const second = await listCompanies(db, { cursor, pageSize: 2 });
    expect(second.items.map((item) => item.eik)).toEqual(['5', '4']);
    expect(second.prevCursor).not.toBeNull();
  });
});

type List = (params: { cursor?: string | null; pageSize: number }) => Promise<Page<unknown>>;
const lists: [name: string, list: List][] = [
  ['companies', (p) => listCompanies(db, p)],
  ['companies of a year', (p) => listCompanies(db, { ...p, years: ['2024'] })],
  ['companies by name', (p) => listCompanies(db, { ...p, sort: 'name' })],
  ['authorities', (p) => listAuthorities(db, p)],
  ['authorities of a sector', (p) => listAuthorities(db, { ...p, sectors: ['45'] })],
  ...(['value-desc', 'value-asc', 'date-desc', 'date-asc'] as const).map((sort): [string, List] => [
    `contracts by ${sort}`,
    (p) => listContracts(db, { ...p, sort } satisfies ContractListParams),
  ]),
];

describe.each(lists)('%s', (_, list) => {
  const rebuild = (changes: string) => {
    sqlite.exec(changes);
    const root = resolve(import.meta.dirname, '../../../..');
    sqlite.exec(readFileSync(resolve(root, 'scripts/precompute.sql'), 'utf8'));
  };
  const last = async () => {
    let page = await list({ pageSize: 3 });
    while (page.nextCursor) page = await list({ pageSize: 3, cursor: page.nextCursor });
    return page;
  };

  it('opens the first page when nothing is left after the cursor', async () => {
    const second = await list({ pageSize: 3, cursor: (await list({ pageSize: 3 })).nextCursor });
    const { nextCursor } = second;
    expect(nextCursor).not.toBeNull();
    // Everything after the second page goes, whichever end of the sort that is.
    const kept = [...(await list({ pageSize: 3 })).items, ...second.items] as {
      eik?: string;
      slug?: string;
      id?: string;
    }[];
    const numbers = kept.map((item) => `'${item.eik ?? item.slug ?? item.id}'`);
    rebuild(`DELETE FROM contracts WHERE substr(id, 3) NOT IN (${numbers.join()})`);
    const first = await list({ pageSize: 3 });
    expect(first.total).toBe(6);
    expect(await list({ pageSize: 3, cursor: nextCursor })).toEqual(first);
  });

  it('opens the first page when nothing, or less than a page, is left before the cursor', async () => {
    const { prevCursor } = await last();
    expect(prevCursor).not.toBeNull();
    const rows = (await list({ pageSize: 7 })).items as {
      eik?: string;
      slug?: string;
      id?: string;
    }[];
    const numbers = rows.map((item) => `'${item.eik ?? item.slug ?? item.id}'`);
    // One row before the cursor stays, and three come after it.
    rebuild(`DELETE FROM contracts WHERE substr(id, 3) IN (${numbers.slice(1, 6).join()})`);
    const first = await list({ pageSize: 1 });
    expect(first.total).toBe(2);
    expect(await list({ pageSize: 3, cursor: prevCursor })).toMatchObject({
      total: 2,
      prevCursor: null,
      nextCursor: null,
      items: { length: 2 },
    });
  });
});
