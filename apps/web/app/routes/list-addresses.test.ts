/// <reference types="node" />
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
import { listDatabase } from './fixtures/lists';

// One address, one set of rows: what the page says it found is what its CSV holds. Both loaders run over a real
// SQLite built from every migration, with the rollups of scripts/precompute.sql. The numbers are written out, so
// a change of what an old address means has to be made here in the open.

let DB: D1Database;
beforeAll(() => {
  DB = d1FromSqlite(listDatabase());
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

async function rowsOf(
  list: string,
  query: string,
  env = { DB, CSV_CACHE: bucket() },
): Promise<{ html: number; csv: number }> {
  const args = (path: string) =>
    ({
      request: new Request(`https://example.test/${path}${query}`),
      context: { cloudflare: { env } },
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
  ['companies', '?year=unknown', 0, 1, 'the contract without a date was not found'],
  ['companies', '?year=1999,unknown', 0, 1, 'the contract without a date was not found'],
  ['authorities', '?year=unknown', 0, 1, 'the contract without a date was not found'],
  ['authorities', '?year=2024,unknown', 3, 4, 'the contract without a date was not found'],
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
  it.each(cases)(
    '$list $query: $rows on the page and in the CSV',
    async ({ list, query, rows }) => {
      expect(await rowsOf(list, query)).toEqual({ html: rows, csv: rows });
      // The page's own download link writes the address anew (withParams): it has to ask for the same rows.
      const link = withParams(new URLSearchParams(query), { cursor: null, page: null });
      expect((await rowsOf(list, link)).csv).toBe(rows);
    },
  );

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

// Between two refreshes there is no date to store a file under. One stored then used to be served as the whole export
// the next time the date was missing.
it.each([
  ['contracts', '?value=bogus', 9, 9],
  ['companies', '?count=bogus', 0, 5],
  ['authorities', '?eu=bogus', 0, 7],
] as const)('the whole export of %s across a refresh', async (list, query, during, after) => {
  const CSV_CACHE = bucket();
  const before = { DB: d1FromSqlite(listDatabase({ refreshed: false })), CSV_CACHE };
  const missing = listDatabase();
  missing.exec('DELETE FROM home_totals');
  expect((await rowsOf(list, '', before)).csv).toBe(during);
  expect((await rowsOf(list, query, { DB: d1FromSqlite(missing), CSV_CACHE })).csv).toBe(after);
  expect(await rowsOf(list, query, { DB, CSV_CACHE })).toEqual({ html: after, csv: after });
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
