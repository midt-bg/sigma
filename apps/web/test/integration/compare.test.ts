import { beforeAll, describe, expect, it } from 'vitest';
import { links, useSite } from './site';

// One address is one set of rows, however it is asked for: every page of the list, reached by its own links, the
// data a click in the browser fetches for each of them, and the CSV. Random addresses, from a seed so that a
// failure can be repeated. More of them, with a line for each:
//   SIGMA_COMPARE_CASES=100 SIGMA_COMPARE_SEED=7 pnpm test:integration compare
const CASES = Number(process.env.SIGMA_COMPARE_CASES ?? 8);
const SEED = Number(process.env.SIGMA_COMPARE_SEED ?? 20261228);

function randomFrom(seed: number) {
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
  return { next, pick };
}

const AUTHORITIES = 60;
const COMPANIES = 60;
const CONTRACTS = 90;
const authority = (i: number) => String(100000000 + i);
const company = (i: number) => String(200000000 + i);

/** Invented records with every kind of gap: no date, a wrong or a future one, no value, an unverified one, ties. */
function records(): string {
  const { next, pick } = randomFrom(1);
  const sql: string[] = [];
  const types = ['община', 'агенция', 'болница', 'министерство', 'образование', 'друго'];
  for (let i = 0; i < AUTHORITIES; i++)
    sql.push(`INSERT INTO authorities (id, name, bulstat, type_group) VALUES
      ('auth:${authority(i)}', 'Възложител Тест ${i % 7}', '${authority(i)}', '${pick(types)}')`);
  for (let i = 0; i < COMPANIES; i++)
    sql.push(`INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind) VALUES
      ('eik:${company(i)}', '„ТЕСТ ГРУП ${i % 9}“ ЕООД', '${company(i)}', '${company(i)}', 1,
       '${pick(['company', 'company', 'company', 'consortium', 'framework_parties'])}')`);
  const procedures = ['Открита процедура', 'Публично състезание', 'Договаряне без обявление'];
  for (let i = 0; i < CONTRACTS; i++) {
    const cpv = pick(['45000000', '45233120', '72000000', '33000000', null]);
    sql.push(`INSERT INTO tenders (id, source_id, title, authority_id, cpv_code, procedure_type) VALUES
      ('t:cmp-${i}', 'CMP-${i}', 'Тестова ${pick(['доставка', 'услуга'])} ${i}',
       'auth:${authority(i < AUTHORITIES ? i : Math.floor(next() * AUTHORITIES))}',
       ${cpv ? `'${cpv}'` : 'NULL'}, '${pick(procedures)}')`);
    const date = pick(['2021-05-01', '2023-05-01', '2024-02-29', '2024-12-31', '2999-01-01', null]);
    const [eur, flag] = pick<[number | null, string]>([
      [50_000, 'ok'],
      [50_000, 'ok'],
      [250_000, 'ok'],
      [5_000_000, 'ok'],
      [0, 'value_low'],
      [0.51, 'value_low'],
      [null, 'value_suspect'],
    ]);
    sql.push(`INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, bids_received,
        eu_funded, value_flag, amount_eur) VALUES
      ('c:cmp-${i}', 't:cmp-${i}',
       'eik:${company(i < COMPANIES ? i : Math.floor(next() * COMPANIES))}', ${eur ?? 1}, 'EUR',
       ${date ? `'${date}'` : 'NULL'}, ${pick([1, 2, 3])}, ${pick(['0', '1', 'NULL'])}, '${flag}',
       ${eur ?? 'NULL'})`);
  }
  return sql.join(';\n') + ';';
}

const LISTS = {
  contracts: {
    keys: ['year', 'sector', 'procedure', 'value', 'eu', 'bids', 'authority', 'bidder', 'q'],
  },
  companies: { keys: ['year', 'sector', 'kind', 'count', 'eu', 'q'] },
  authorities: { keys: ['year', 'sector', 'type', 'eu', 'q'] },
} as const;
type List = keyof typeof LISTS;

const VALUES: Record<string, readonly string[]> = {
  year: ['2024', '2023', '2024,2021', 'unknown', '2024,unknown', '2999', '1999', 'abcd', ''],
  sector: ['45', '72', '45,33', '03', '99', ''],
  procedure: ['open', 'open,direct', 'bogus'],
  value: ['lt100k', '100k-1m', '1m-10m', 'gt100m', 'bogus', ''],
  eu: ['eu', 'national', 'bogus', ''],
  bids: ['1', '2', ''],
  authority: [authority(3), authority(61)],
  bidder: [company(5), 'nope'],
  q: ['тестова', 'тест', 'услуга', 'а', 'несъществуващо', ''],
  kind: [
    'company',
    'consortium',
    'company,consortium',
    'company,bogus',
    'bogus',
    'framework_parties',
  ],
  count: ['1', '2-5', 'bogus', ''],
  type: ['община', 'община,болница', 'bogus,община', 'bogus', 'x,y'],
};
const SORTS: Record<List, readonly string[]> = {
  contracts: ['value-desc', 'value-asc', 'date-desc', 'date-asc', 'bogus'],
  companies: ['won', 'count', 'authorities', 'name', 'bogus'],
  authorities: ['spent', 'count', 'avg', 'name', 'bogus'],
};

function addresses(list: List, state: string): string[] {
  const { next, pick } = randomFrom(SEED + list.length * 1000 + state.length);
  // Every sort of the whole list first: that is where the most pages are.
  const found = SORTS[list].map((sort) => `?sort=${sort}`);
  while (found.length < SORTS[list].length + CASES) {
    const sp = new URLSearchParams();
    const wanted = next() < 0.5 ? 1 : next() < 0.7 ? 2 : 3;
    for (let i = 0; i < wanted; i++) {
      const key = pick(LISTS[list].keys);
      sp.append(key, pick(VALUES[key]!));
      if (next() < 0.1) sp.append(key, pick(VALUES[key]!));
    }
    if (next() < 0.8) sp.set('sort', pick(SORTS[list]));
    const query = `?${sp}`;
    if (!found.includes(query)) found.push(query);
  }
  return found;
}

const TOTALS = ['home_totals', 'company_totals', 'authority_totals', 'sector_totals'];
const STATES: Record<string, string> = {
  'the whole database': '',
  'the totals missing': [...TOTALS, 'contract_rollup', 'facet_counts']
    .map((table) => `DELETE FROM ${table}`)
    .join(';\n'),
  'only contracts without a value': 'UPDATE contracts SET amount_eur = NULL',
};

describe.each(Object.entries(STATES))('%s', (state, change) => {
  const { get, run, refresh } = useSite();
  let known: Record<List, Set<string>>;
  beforeAll(async () => {
    await run(records());
    if (state === 'only contracts without a value') await run(change + ';');
    await refresh();
    if (state === 'the totals missing') await run(change + ';');
    const ids = async (list: List) => {
      const csv = await get(`/${list}.csv?sort=known`);
      return new Set(rowsOf(csv.body).map((row) => row[0]!));
    };
    known = {
      contracts: await ids('contracts'),
      companies: new Set(Array.from({ length: COMPANIES }, (_, i) => company(i))),
      authorities: new Set(Array.from({ length: AUTHORITIES }, (_, i) => authority(i))),
    };
    // The samples of the seed are in the lists too.
    for (const list of ['companies', 'authorities'] as const)
      for (const id of await ids(list)) known[list].add(id);
  });

  // No field of the test data holds a comma or a quote but the names, which come after the id.
  const rowsOf = (csv: string) =>
    csv
      .trimEnd()
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.split(','));

  async function read(list: List, path: string) {
    const page = await get(path);
    expect(page.status, path).toBe(200);
    const shown = links(page.body);
    const ids = shown
      .filter((link) => link.href?.startsWith(`/${list}/`))
      .map((link) => link.href!.slice(list.length + 2))
      .filter((id) => known[list].has(id));
    const headline = /<strong>([\d\s—]+)<\/strong> (?:договор|намерен)/.exec(
      page.body.replace(/<!-- -->/g, ''),
    )?.[1];
    const link = (rel: string) => shown.find((a) => a.rel === rel)?.href;
    return {
      path,
      ids,
      total: headline === '—' ? null : Number(headline?.replace(/\s/g, '')),
      next: link('next'),
      prev: link('prev'),
    };
  }

  async function dataIds(list: List, path: string): Promise<string[]> {
    const data = await get(path.replace(`/${list}`, `/${list}.data`));
    expect(data.status, path).toBe(200);
    const strings = [...data.body.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => match[1]!);
    return [...new Set(strings)].filter((id) => known[list].has(id));
  }

  it.each(Object.keys(LISTS) as List[])('%s: the pages, their data and the CSV', async (list) => {
    for (const query of addresses(list, state)) {
      const pages = [await read(list, `/${list}${query}`)];
      while (pages.at(-1)!.next) {
        expect(pages.length, `${query}: the links go round`).toBeLessThan(20);
        pages.push(await read(list, pages.at(-1)!.next!));
      }
      const ids = pages.flatMap((page) => page.ids);
      const csv = rowsOf((await get(`/${list}.csv${query}`)).body).map((row) => row[0]!);
      expect(new Set(ids).size, `${query}: a row shown twice`).toBe(ids.length);
      expect([...ids].sort(), `${query}: the pages and the CSV`).toEqual([...csv].sort());
      for (const page of pages) {
        // A dash is for a total that could not be read, and then there are no rows either.
        expect(page.total ?? 0, `${page.path}: the headline`).toBe(csv.length);
        expect([...(await dataIds(list, page.path))].sort(), page.path).toEqual(
          [...page.ids].sort(),
        );
      }
      const back = [pages.at(-1)!];
      while (back[0]!.prev) back.unshift(await read(list, back[0]!.prev!));
      expect(
        back.map((page) => page.ids),
        `${query}: the way back`,
      ).toEqual(pages.map((page) => page.ids));
      if (process.env.SIGMA_COMPARE_CASES)
        console.log(
          `${state} | /${list}${decodeURIComponent(query)} | ${pages.length} pages | html ${ids.length} = data ${ids.length} = csv ${csv.length} | headline ${pages[0]!.total ?? '—'}`,
        );
    }
  });

  // A company is on the list for its summed contracts, so the two lists have to agree on which contracts a filter means.
  it('the companies and the authorities are those of the contracts found', async () => {
    for (const query of [
      '',
      '?year=unknown',
      '?year=2024,unknown',
      '?sector=45',
      '?eu=national&year=2023',
    ]) {
      const contracts = rowsOf((await get(`/contracts.csv${query}`)).body).filter((row) => row[11]);
      const total = state === 'the totals missing' && query === '' ? [] : contracts;
      for (const [list, column] of [
        ['authorities', 4],
        ['companies', 6],
      ] as const) {
        const listed = rowsOf((await get(`/${list}.csv${query}`)).body).map((row) => row[0]!);
        expect(listed.sort(), `${list}${query}`).toEqual(
          [...new Set(total.map((row) => row[column]!))].sort(),
        );
      }
    }
  });
});
