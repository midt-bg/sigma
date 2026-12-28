/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeAll, describe, expect, it } from 'vitest';
import { d1FromSqlite } from '@sigma/test-support';
import type { FilterGroup } from '../components/FilterRail';
import { activeFilters } from '../lib/active-filters';
import {
  COMPANY_COUNT_BUCKETS,
  companyListFilters,
  CONTRACT_VALUE_BUCKETS,
  withParams,
} from '../lib/filters';
import { loader as authorities } from './authorities';
import { loader as authoritiesCsv } from './authorities.csv';
import { loader as companies } from './companies';
import { loader as companiesCsv } from './companies.csv';
import { loader as contracts } from './contracts';
import { loader as contractsCsv } from './contracts.csv';

// One address, one set of rows: what the page says it found is what its CSV holds. Both loaders run over a real
// SQLite built from every migration, with the rollups of scripts/precompute.sql. The numbers are written out, so
// a change of what an old address means has to be made here in the open.

const root = resolve(import.meta.dirname, '../../../..');
const read = (path: string) => readFileSync(resolve(root, path), 'utf8');

// Seven authorities, one of each kind; four companies, a consortium and the parties to a framework agreement,
// whose contract has no summed value and so is in no leaderboard.
const FIXTURE = `
INSERT INTO authorities (id, name, bulstat, type_group) VALUES
  ('auth:100000001', 'Община Тест', '100000001', 'община'),
  ('auth:100000002', 'Агенция Тест', '100000002', 'агенция'),
  ('auth:100000003', 'Болница Тест', '100000003', 'болница'),
  ('auth:100000004', 'Министерство Тест', '100000004', 'министерство'),
  ('auth:100000005', 'Училище Тест', '100000005', 'образование'),
  ('auth:100000006', 'Предприятие Тест', '100000006', 'държавна компания'),
  ('auth:100000007', 'Служба Тест', '100000007', 'друго');
INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES
  ('eik:200000001', 'АЛФА ТЕСТ ЕООД', '200000001', '200000001', 1, 'company'),
  ('eik:200000002', 'БЕТА ТЕСТ ООД', '200000002', '200000002', 1, 'company'),
  ('eik:200000003', 'ВЕГА ТЕСТ АД', '200000003', '200000003', 1, 'company'),
  ('eik:200000004', 'ГАМА ТЕСТ ЕООД', '200000004', '200000004', 1, 'company'),
  ('eik:200000005', 'ДЗЗД ДЕЛТА ТЕСТ', '200000005', '200000005', 1, 'consortium'),
  ('eik:200000006', 'СТРАНИ ТЕСТ', NULL, NULL, 0, 'framework_parties');
INSERT INTO tenders (id, source_id, title, authority_id, cpv_code, procedure_type, status) VALUES
  ('t:1', 'UNP-1', 'Поръчка 1', 'auth:100000001', '45000000', 'Открита процедура', 'awarded'),
  ('t:2', 'UNP-2', 'Поръчка 2', 'auth:100000002', '45233120', 'Открита процедура', 'awarded'),
  ('t:3', 'UNP-3', 'Поръчка 3', 'auth:100000003', '72000000', 'Публично състезание', 'awarded'),
  ('t:4', 'UNP-4', 'Поръчка 4', 'auth:100000004', '45000000', 'Открита процедура', 'awarded'),
  ('t:5', 'UNP-5', 'Поръчка 5', 'auth:100000005', '72000000', 'Открита процедура', 'awarded'),
  ('t:6', 'UNP-6', 'Поръчка 6', 'auth:100000006', '72000000', 'Открита процедура', 'awarded'),
  ('t:7', 'UNP-7', 'Поръчка 7', 'auth:100000007', NULL, 'Открита процедура', 'awarded');
INSERT INTO contracts
  (id, tender_id, bidder_id, amount, currency, signed_at, bids_received, eu_funded, value_flag, amount_eur)
VALUES
  ('c:01', 't:1', 'eik:200000001', 50000, 'EUR', '2024-01-01', 1, 1, 'ok', 50000),
  ('c:02', 't:1', 'eik:200000001', 500000, 'EUR', '2024-12-31', 2, 0, 'ok', 500000),
  ('c:03', 't:2', 'eik:200000002', 60000, 'EUR', '2023-12-31', 1, 0, 'ok', 60000),
  ('c:04', 't:3', 'eik:200000003', 70000, 'EUR', '2023-05-01', 3, NULL, 'ok', 70000),
  ('c:05', 't:4', 'eik:200000004', 80000, 'EUR', '2024-06-15', 1, 0, 'ok', 80000),
  ('c:06', 't:5', 'eik:200000005', 90000, 'EUR', '2024-03-01', 2, 0, 'ok', 90000),
  ('c:07', 't:6', 'eik:200000003', 2000000, 'EUR', '2023-03-01', 2, 1, 'ok', 2000000),
  ('c:08', 't:7', 'eik:200000001', 55000, 'EUR', NULL, 2, 0, 'ok', 55000),
  ('c:09', 't:1', 'eik:200000006', 40000, 'EUR', '2024-02-02', 4, 0, 'ok', NULL);
`;

let DB: D1Database;
beforeAll(() => {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  const migrations = 'packages/db/migrations';
  for (const file of readdirSync(resolve(root, migrations)).sort())
    if (file.endsWith('.sql')) db.exec(read(`${migrations}/${file}`));
  db.exec(FIXTURE);
  db.exec(read('scripts/precompute.sql'));
  DB = d1FromSqlite(db);
});

/** The least of R2 an unfiltered export asks of its bucket. */
function bucket(): R2Bucket {
  const files = new Map<string, Uint8Array>();
  return {
    get: async (key: string) =>
      files.has(key)
        ? { body: new Response(files.get(key)! as BodyInit).body, size: files.get(key)!.length }
        : null,
    createMultipartUpload: async (key: string) => {
      const parts: Uint8Array[] = [];
      return {
        uploadPart: async (_: number, part: Uint8Array) => parts.push(part.slice()),
        complete: async () => void files.set(key, Buffer.concat(parts)),
      };
    },
  } as unknown as R2Bucket;
}

type Loader = (args: never) => Promise<unknown>;
const lists: Record<string, { page: Loader; csv: Loader }> = {
  contracts: { page: contracts as Loader, csv: contractsCsv as Loader },
  companies: { page: companies as Loader, csv: companiesCsv as Loader },
  authorities: { page: authorities as Loader, csv: authoritiesCsv as Loader },
};

async function rowsOf(list: string, query: string): Promise<{ html: number; csv: number }> {
  const args = (path: string) =>
    ({
      request: new Request(`https://example.test/${path}${query}`),
      context: { cloudflare: { env: { DB, CSV_CACHE: bucket() } } },
    }) as never;
  const data = (await lists[list]!.page(args(list))) as {
    page?: { total: number };
    result?: { total: number };
  };
  const csv = await ((await lists[list]!.csv(args(`${list}.csv`))) as Response).text();
  return { html: (data.page ?? data.result)!.total, csv: csv.trimEnd().split(/\r?\n/).length - 1 };
}

// address → rows. SAME gave the same number before one parser read the address for the page and the export;
// CHANGED did not, and says why.
const SAME: [list: string, query: string, rows: number][] = [
  ['companies', '', 5],
  ['companies', '?kind=company', 4],
  ['companies', '?kind=consortium', 1],
  ['companies', '?kind=framework_parties', 0],
  ['companies', '?kind=company&kind=consortium', 5],
  ['companies', '?kind=company,company', 4],
  ['companies', '?kind=company,consortium,bogus', 5],
  // A value no list has a name for matches nothing. It must not turn into the whole list.
  ['companies', '?kind=bogus', 0],
  ['companies', '?kind=unknown', 0],
  ['companies', '?kind=', 5],
  ['companies', '?count=1', 3],
  ['companies', '?count=bogus', 5],
  ['companies', '?count=1&count=2-5', 3],
  ['companies', '?year=1999', 0],
  ['companies', '?year=2024,unknown', 3],
  ['companies', '?year=abcd', 5],
  ['companies', '?sector=03', 0],
  ['companies', '?sector=45,99', 3],
  ['companies', `?q=${encodeURIComponent('алфа')}`, 1],
  ['authorities', '', 7],
  ['authorities', '?type=община,болница', 2],
  ['authorities', '?type=община,bogus', 1],
  ['authorities', '?type=bogus', 0],
  ['authorities', '?type=министерство,община,агенция,болница,образование,друго', 6],
  [
    'authorities',
    '?type=министерство,община,агенция,болница,образование,друго,държавна компания',
    7,
  ],
  ['authorities', '?eu=bogus', 7],
  ['contracts', '', 9],
  ['contracts', '?value=lt100k', 6],
  ['contracts', '?value=bogus', 9],
  ['contracts', '?value=bogus&value=lt100k', 9],
  ['contracts', '?eu=eu&eu=national', 2],
  ['contracts', '?bids=1', 3],
  ['contracts', '?bids=2', 9],
  ['contracts', '?authority=100000001', 3],
  ['contracts', '?bidder=nope', 0],
  ['contracts', '?year=2024,unknown', 6],
  ['contracts', '?year=1999', 0],
  ['contracts', '?year=abcd', 9],
  ['contracts', '?procedure=open,bogus', 8],
  ['contracts', '?sort=date-desc&eu=eu', 2],
];

const CHANGED: [list: string, query: string, before: number, rows: number, why: string][] = [
  ['companies', '?kind=company,bogus', 5, 4, 'two values were taken for both kinds'],
  ['companies', '?kind=company,framework_parties', 5, 4, 'two values were taken for both kinds'],
  ['companies', '?kind=bogus,other', 5, 0, 'two values were taken for both kinds'],
  ['authorities', '?type=община,a,b,c,d,e,f', 7, 1, 'seven values were taken for all seven kinds'],
  ['authorities', '?type=a,b,c,d,e,f,g,община', 7, 1, 'the cap cut off the known kind'],
  ['authorities', '?type=a,b,c,d,e,f,g', 7, 0, 'seven values were taken for all seven kinds'],
  ['companies', '?count=&count=1', 5, 3, 'the empty value hid the other'],
  ['authorities', '?eu=&eu=national', 7, 6, 'the empty value hid the other'],
  ['contracts', '?value=&value=lt100k', 9, 6, 'the empty value hid the other'],
  ['contracts', '?bids=&bids=1', 9, 3, 'the empty value hid the other'],
  ['contracts', '?authority=&authority=100000001', 9, 3, 'the empty value hid the other'],
];

describe('an address of a list', () => {
  const cases = [
    ...SAME.map(([list, query, rows]) => ({ list, query, rows })),
    ...CHANGED.map(([list, query, , rows]) => ({ list, query, rows })),
  ];
  it.each(cases)('$list$query: $rows on the page and in the CSV', async ({ list, query, rows }) => {
    expect(await rowsOf(list, query)).toEqual({ html: rows, csv: rows });
    // The page's own download link writes the address anew (withParams): it has to ask for the same rows.
    const link = withParams(new URLSearchParams(query), { cursor: null, page: null });
    expect((await rowsOf(list, link)).csv).toBe(rows);
  });

  // Every choice in the rail is one the query knows: an unknown one would answer with the whole list.
  it.each([
    ['contracts', 'value', CONTRACT_VALUE_BUCKETS, 8],
    ['companies', 'count', COMPANY_COUNT_BUCKETS, 5],
  ])('the choices of %s %s share out the priced rows', async (list, key, choices, rows) => {
    const found = await Promise.all(
      choices.map(({ value }) => rowsOf(list, `?${new URLSearchParams({ [key]: value })}`)),
    );
    expect(found.reduce((sum, { html }) => sum + html, 0)).toBe(rows);
  });
});

describe('the links that take a filter off', () => {
  const group = (key: string, selected: string[]): FilterGroup => ({
    key,
    label: key,
    type: 'checkbox',
    selected,
    options: [],
  });

  it('leaves the rows as they are when the value was not applied', async () => {
    for (const [query, key] of [
      ['?kind=company,bogus&eu=national', 'kind'],
      ['?year=2024,abcd&eu=national', 'year'],
    ] as const) {
      const sp = new URLSearchParams(query);
      const { kinds, years } = companyListFilters(sp);
      const { ignored } = activeFilters(sp, [group(key, key === 'kind' ? kinds : years)]);
      expect(ignored).toHaveLength(1);
      const cleaned = await rowsOf('companies', ignored[0]!.removeHref);
      expect(cleaned).toEqual(await rowsOf('companies', query));
      expect(ignored[0]!.removeHref).toContain('eu=national');
    }
  });
});
