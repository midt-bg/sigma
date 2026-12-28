import { describe, expect, it } from 'vitest';
import { fakeD1, type FakeD1 } from '@sigma/test-support';
import {
  contractsSummary,
  getContractFacets,
  listContracts,
  listSingleOfferContracts,
  normalizeContractSort,
  streamContractsCsv,
} from './contracts';

describe('normalizeContractSort', () => {
  it('passes known sort keys through', () => {
    expect(normalizeContractSort('date-asc')).toBe('date-asc');
    expect(normalizeContractSort('value-desc')).toBe('value-desc');
  });
  it('collapses unknown / missing / prototype keys to the default', () => {
    expect(normalizeContractSort(null)).toBe('value-desc');
    expect(normalizeContractSort('')).toBe('value-desc');
    expect(normalizeContractSort('../../etc')).toBe('value-desc');
    expect(normalizeContractSort('__proto__')).toBe('value-desc');
    expect(normalizeContractSort('toString')).toBe('value-desc');
  });
});

const contractRow = {
  id: 'c:1',
  subject: 'Subject',
  unp: 'UNP-1',
  cpv_code: '45000000',
  eu_funded: 0,
  authority_id: 'auth:123456786',
  authority_name: 'Authority',
  bidder_id: 'eik:111111113',
  bidder_name: 'Bidder',
  bidder_kind: 'company' as const,
  procedure_type: 'Открита процедура',
  signed_at: '2024-01-01',
  bids_received: 3,
  amount_eur: 1000,
  sort_value: 1000,
};

/** The list page and the COUNT/SUM aggregate that goes with it, as two separately breakable routes. */
function listDb(
  rows: object[] = [contractRow],
  summary: { total: number; eur: number; suspect: number } | null = {
    total: 1,
    eur: 1000,
    suspect: 0,
  },
): FakeD1 {
  // `1=0` is the guard the list query uses for an input it could not decode — the page it returns
  // must be empty, and the count that goes with it zero. Its routes come first so the guard wins.
  return fakeD1([
    // An empty contract_rollup (no all-open row): the headline is counted live, as these tests expect.
    { when: 'contract_rollup', first: null },
    { when: '1=0', all: [] },
    { when: '1=0', first: { total: 0, eur: 0, suspect: 0 } },
    { when: 'COUNT(*) AS total', first: summary },
    { when: 'FROM contracts c', all: rows },
  ]);
}

function fakeDb(): D1Database {
  return listDb().db;
}

// The three facet reads: the precomputed rollup, the CPV-division count, and the signed-year buckets.
const FACET_ROLLUP = 'FROM facet_counts';
const FACET_SECTORS = 'substr(t.cpv_code, 1, 2)';
const FACET_YEARS = 'GROUP BY key';

/** The three facet reads, each answerable — and therefore breakable — on its own. */
function facetDb(parts: { rollup?: unknown[]; sectors?: unknown[]; years?: unknown[] }): FakeD1 {
  return fakeD1([
    { when: FACET_ROLLUP, all: parts.rollup ?? [] },
    { when: FACET_SECTORS, all: parts.sectors ?? [] },
    { when: FACET_YEARS, all: parts.years ?? [] },
  ]);
}

describe('listContracts', () => {
  it('returns no rows for an undecodable bidder slug', async () => {
    const page = await listContracts(fakeDb(), { bidder: 'n%', pageSize: 10 });

    expect(page.items).toEqual([]);
    expect(page.total).toBe(0);
  });

  it('falls back to the default sort instead of throwing (sort=toString)', async () => {
    await expect(
      listContracts(fakeDb(), { sort: 'toString' as never, pageSize: 10 }),
    ).resolves.toBeDefined();
  });

  it('ignores a reserved value-bucket key instead of a destructure TypeError (value=toString)', async () => {
    await expect(
      listContracts(fakeDb(), { valueBucket: 'toString', pageSize: 10 }),
    ).resolves.toBeDefined();
  });

  it('accepts a caller-supplied summary override without a COUNT/SUM scan', async () => {
    // No aggregate route at all: with an override the COUNT/SUM scan must never run, so a double
    // that throws on it asserts the skip more directly than counting first() calls would.
    const fake = fakeD1([{ when: 'FROM contracts c', all: [contractRow] }]);
    const page = await listContracts(
      fake.db,
      { pageSize: 10 },
      { total: 42, valueEur: 999, suspect: 3 },
    );
    expect(page.total).toBe(42);
    expect(page.valueEur).toBe(999);
    expect(page.suspect).toBe(3);
    expect(fake.sql.every((sql) => !sql.includes('COUNT(*) AS total'))).toBe(true);
  });

  it('slices to pageSize and emits a next cursor when the page overflows', async () => {
    const rows = [
      { ...contractRow, id: 'c:1', sort_value: 200 },
      { ...contractRow, id: 'c:2', sort_value: 100 },
    ];
    const db = listDb(rows, { total: 2, eur: 2000, suspect: 0 }).db;
    const page = await listContracts(db, { pageSize: 1 });
    expect(page.items).toHaveLength(1); // overflow row dropped
    expect(page.nextCursor).toBeTruthy();
  });
});

// A SQL-recording double over the standard list rows — for asserting which predicates buildFilters
// emits. `listDb()` already records every statement, so the spy is just its FakeD1 handle.
const spyDb = (): FakeD1 => listDb();

describe('buildFilters (via listContracts)', () => {
  it('emits every filter predicate for a fully-specified query', async () => {
    const { db, sql } = spyDb();
    await listContracts(db, {
      years: ['2024', 'unknown'], // real years OR the unknown-date complement
      sectors: ['45'],
      procedureGroups: ['open'],
      valueBucket: '100k-1m', // bounded → two-sided predicate
      eu: 'eu',
      bids: 'one',
      authority: '123456789',
      bidder: '111111111', // a bare ЕИК decodes to eik:…
      q: 'ремонт',
      pageSize: 10,
    });
    const page = sql.find((s) => s.includes('sort_value'))!;
    expect(page).toContain('substr(c.signed_at, 1, 4) IN'); // real year
    expect(page).toContain('c.signed_at IS NULL OR NOT'); // unknown-date complement
    expect(page).toContain('substr(t.cpv_code, 1, 2) IN'); // sector
    expect(page).toContain('t.procedure_type IN'); // procedure group expanded to types
    expect(page).toContain('c.amount_eur >= ? AND c.amount_eur < ?'); // bounded value bucket
    expect(page).toContain('c.eu_funded = 1'); // EU
    expect(page).toContain('c.bids_received = 1'); // single-offer
    expect(page).toContain('t.authority_id = ?'); // authority
    expect(page).toContain('c.bidder_id = ?'); // decoded bidder
    expect(page).toContain('search_index MATCH'); // full-text
  });

  it('emits an open-ended predicate for the top value bucket and the national EU predicate', async () => {
    const { db, sql } = spyDb();
    await listContracts(db, { valueBucket: 'gt100m', eu: 'national', pageSize: 10 });
    const page = sql.find((s) => s.includes('sort_value'))!;
    expect(page).toContain('c.amount_eur >= ?');
    expect(page).not.toContain('c.amount_eur < ?'); // no upper bound
    expect(page).toContain('c.eu_funded IS NULL OR c.eu_funded = 0');
  });

  it('drops a procedure group with no mapped types without emitting an IN ()', async () => {
    const { db, sql } = spyDb();
    await listContracts(db, { procedureGroups: ['not-a-real-group'], pageSize: 10 });
    expect(sql.every((s) => !s.includes('t.procedure_type IN'))).toBe(true);
  });

  it('produces a WHERE-less query when no filters are set', async () => {
    const { db, sql } = spyDb();
    await listContracts(db, { pageSize: 10 });
    // The page query still has a keyset ORDER BY, but no filter WHERE fragment.
    const page = sql.find((s) => s.includes('sort_value'))!;
    expect(page).not.toContain('substr(t.cpv_code');
  });

  it('filters to the unknown-date bucket alone (no real-year clause)', async () => {
    const { db, sql } = spyDb();
    await listContracts(db, { years: ['unknown'], pageSize: 10 });
    const page = sql.find((s) => s.includes('sort_value'))!;
    expect(page).toContain('c.signed_at IS NULL OR NOT');
    expect(page).not.toContain('substr(c.signed_at, 1, 4) IN'); // realYears empty → no IN clause
  });

  it('maps a CPV-less row to a null sector and defaults the page size', async () => {
    const db = listDb([{ ...contractRow, cpv_code: null }]).db;
    const page = await listContracts(db, {}); // no pageSize → default of 15
    expect(page.items[0]!.sectorCode).toBeNull(); // r.cpv_code ? … : null
  });

  it('marks a framework agreement row with its ceiling and leaves an order under it as a plain row', async () => {
    const db = listDb([
      {
        ...contractRow,
        id: 'c:agreement',
        amount_eur: null,
        framework: 2,
        signing_value_eur: 1_000_000,
        bidder_kind: 'framework_parties',
        // a ceiling flagged too low is still a ceiling, never an unverified value
        value_flag: 'value_low',
      },
      { ...contractRow, id: 'c:order', framework: 1, signing_value_eur: 1000 },
    ]).db;
    const [agreement, order] = (await listContracts(db, {})).items;
    expect(agreement).toMatchObject({
      valueEur: null,
      valueUnverified: false,
      frameworkAgreement: true,
      frameworkCeilingEur: 1_000_000,
      bidderKind: 'framework_parties',
      isConsortium: false,
    });
    expect(order).toMatchObject({
      valueEur: 1000,
      frameworkAgreement: false,
      frameworkCeilingEur: null,
    });
  });

  it('emits a backward page in reversed fetch order (before-cursor → reverse)', async () => {
    // 3 rows, pageSize 2 → a full page so the reverse is observable (pageSize 1 would hide it).
    const rows = [
      { ...contractRow, id: 'c:1', sort_value: 300 },
      { ...contractRow, id: 'c:2', sort_value: 200 },
      { ...contractRow, id: 'c:3', sort_value: 100 },
    ];
    const db = listDb(rows, { total: 3, eur: 1000, suspect: 0 }).db;
    const fwd = await listContracts(db, { pageSize: 2 });
    const mid = await listContracts(db, { pageSize: 2, cursor: fwd.nextCursor! });
    expect(mid.prevCursor).toBeTruthy();
    const back = await listContracts(db, { pageSize: 2, cursor: mid.prevCursor! });
    expect(back.items.map((i) => i.id)).toEqual([...fwd.items].reverse().map((i) => i.id));
    expect(back.items).toHaveLength(2);
  });
});

describe('contractsSummary', () => {
  it('returns zeroed totals when the aggregate row is missing', async () => {
    const db = fakeD1([
      { when: 'contract_rollup', first: null },
      { when: 'COUNT(*) AS total', first: null }, // no aggregate row
    ]).db;
    const summary = await contractsSummary(db, {});
    expect(summary).toEqual({ total: 0, valueEur: 0, suspect: 0 });
  });

  // A database that predates contract_rollup counts live; any other failure is a real one and surfaces.
  const failing = (message: string) => () => {
    throw new Error(message);
  };

  it('counts live while contract_rollup does not exist', async () => {
    const db = fakeD1([
      { when: 'contract_rollup', first: failing('D1_ERROR: no such table: contract_rollup') },
      { when: 'COUNT(*) AS total', first: { total: 4, eur: 40, suspect: 1 } },
    ]).db;
    expect(await contractsSummary(db, { years: ['2024'] })).toEqual({
      total: 4,
      valueEur: 40,
      suspect: 1,
    });
  });

  it('does not mistake another rollup failure for a missing table', async () => {
    const db = fakeD1([
      { when: 'contract_rollup', first: failing('D1_ERROR: database is locked') },
    ]).db;
    await expect(contractsSummary(db, { years: ['2024'] })).rejects.toThrow('database is locked');
  });
});

describe('listContracts — the page of a sparse filter without its rollup', () => {
  // A headline the caller already holds (the route counts it first) can come from the live count while the
  // rollup is missing; the page then asks the rollup whether to start from candidates, and must walk.
  const sparse = { years: ['2019'], sectors: ['45'], pageSize: 10 };
  const summary = { total: 3, valueEur: 30, suspect: 0 };

  it('walks the sort index when contract_rollup does not exist', async () => {
    const fake = fakeD1([
      {
        when: 'contract_rollup',
        first: () => {
          throw new Error('no such table: contract_rollup');
        },
      },
      { when: 'FROM contracts c', all: [contractRow] },
    ]);
    const page = await listContracts(fake.db, sparse, summary);
    expect(page.items).toHaveLength(1);
    const query = fake.sql.find((s) => s.includes('sort_value'))!;
    expect(query).not.toContain('WITH cand');
  });

  it('surfaces any other failure of the rollup', async () => {
    const fake = fakeD1([
      {
        when: 'contract_rollup',
        first: () => {
          throw new Error('D1_ERROR: database is locked');
        },
      },
      { when: 'FROM contracts c', all: [contractRow] },
    ]);
    await expect(listContracts(fake.db, sparse, summary)).rejects.toThrow('database is locked');
  });
});

describe('listSingleOfferContracts', () => {
  it('orders by value in value mode and by date in recent mode', async () => {
    const capture = (): FakeD1 => fakeD1([{ when: 'FROM contracts c', all: [contractRow] }]);
    const v = capture();
    const items = await listSingleOfferContracts(v.db, 'value', 5);
    expect(items).toHaveLength(1);
    expect(v.sql[0]).toContain('ORDER BY c.amount_eur DESC');
    expect(v.sql[0]).toContain('LIMIT ?');
    expect(v.calls[0]!.binds).toEqual([5]); // the explicit limit reaches the LIMIT placeholder

    const r = capture();
    await listSingleOfferContracts(r.db, 'recent');
    expect(r.sql[0]).toContain('ORDER BY COALESCE(c.signed_at, c.published_at) DESC');
    expect(r.calls[0]!.binds).toEqual([10]); // default limit
  });
});

describe('getContractFacets — procedure folding and EU counts', () => {
  it('folds procedure facet rows into config groups, sorts sectors, and splits EU counts', async () => {
    const db = facetDb({
      rollup: [
        { facet: 'procedure', key: 'Открита процедура', contracts: 5 }, // → 'open'
        { facet: 'eu', key: '1', contracts: 8 },
        { facet: 'eu', key: '0', contracts: 2 },
      ],
      sectors: [
        { division: '45', contracts: 3 }, // out of order → must be resorted below
        { division: '72', contracts: 9 },
      ],
    }).db;
    const facets = await getContractFacets(db);
    expect(facets.procedures.find((p) => p.value === 'open')?.count).toBe(5);
    expect(facets.sectors.map((s) => s.value)).toEqual(['72', '45']); // 9 before 3
    expect(facets.eu).toEqual({ all: 10, eu: 8, national: 2 });
  });

  it('sorts real years newest-first and sinks the unknown bucket to the end', async () => {
    const db = facetDb({
      years: [
        { key: '2022', contracts: 1 },
        { key: '2024', contracts: 2 },
        { key: 'unknown', contracts: 3 },
      ],
    }).db;
    const facets = await getContractFacets(db);
    // localeCompare orders the real years descending; both `a === unknown` and `b === unknown`
    // comparator arms fire to push the unknown bucket last.
    expect(facets.years.map((y) => y.value)).toEqual(['2024', '2022', 'unknown']);
  });
});

describe('streamContractsCsv', () => {
  /** The keyset walk pulls a chunk at a time; each call serves the next page, then nothing. */
  function csvDb(pages: Record<string, unknown>[][]): FakeD1 {
    let call = 0;
    return fakeD1([{ when: 'FROM contracts c', all: () => pages[call++] ?? [] }]);
  }

  const csvRow = {
    ...contractRow,
    rowid: 1,
    authority_eik: '123456789',
    contractor_eik: '111111111',
    value_flag: 'ok',
  };

  it('streams a BOM header then one CSV row per contract with the raw (unescaped) id', async () => {
    const bytes = new Uint8Array(
      await streamContractsCsv(csvDb([[csvRow], []]).db, {}).arrayBuffer(),
    );
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]); // UTF-8 BOM
    const csv = new TextDecoder().decode(bytes);
    expect(csv.split('\n')[0]).toBe(
      'id,unp,subject,authority,authority_eik,contractor,contractor_eik,kind,sector_code,procedure,signed_at,value_eur,eu_funded,bids_received,framework_ceiling_eur,value_flag,cpv_code,cpv_description',
    );
    expect(csv).toContain('UNP-1');
    expect(csv).toContain('123456789'); // authority_eik column
  });

  it('gives a framework agreement an empty value_eur and its ceiling in a column of its own', async () => {
    const agreement = {
      ...csvRow,
      amount_eur: null,
      framework: 2,
      signing_value_eur: 1_000_000,
      bids_received: 3,
    };
    const order = { ...csvRow, amount_eur: 2000, framework: 1, signing_value_eur: 2000 };
    const lines = (await streamContractsCsv(csvDb([[agreement, order], []]).db, {}).text())
      .split('\n')
      .filter(Boolean);
    // …,value_eur,eu_funded,bids_received,framework_ceiling_eur,value_flag,cpv_code,cpv_description
    expect(lines[1]).toMatch(/,,0,3,1000000,ok,45000000,$/); // no summed value; the ceiling stands apart
    expect(lines[2]).toMatch(/,2000,0,3,,ok,45000000,$/); // an order under it is an ordinary, summed contract
  });

  it('rounds money to the cent and carries the value-quality flag the site shows', async () => {
    const converted = { ...csvRow, amount_eur: 32138.785068231904, value_flag: 'ok' };
    const unverified = { ...csvRow, amount_eur: 0.0051129, value_flag: 'value_low' };
    const lines = (await streamContractsCsv(csvDb([[converted, unverified], []]).db, {}).text())
      .split('\n')
      .filter(Boolean);
    expect(lines[1]).toMatch(/,32138\.79,0,3,,ok,45000000,$/);
    expect(lines[2]).toMatch(/,0\.01,0,3,,value_low,45000000,$/);
  });

  it.each([
    { eu_funded: null, expected: '' },
    { eu_funded: 0, expected: '0' },
    { eu_funded: 1, expected: '1' },
  ])('exports eu_funded=$eu_funded as "$expected"', async ({ eu_funded, expected }) => {
    const row = { ...csvRow, eu_funded };
    const lines = (await streamContractsCsv(csvDb([[row], []]).db, {}).text())
      .trimEnd()
      .split('\n');
    const column = lines[0]!.split(',').indexOf('eu_funded');
    expect(column).toBeGreaterThanOrEqual(0);
    expect(lines).toHaveLength(2);
    expect(lines[1]!.split(',')[column]).toBe(expected);
  });

  it('emits only the header when the filtered set is empty', async () => {
    const csv = await streamContractsCsv(csvDb([[]]).db, { authority: '999999999' }).text();
    expect(csv.split('\n').filter(Boolean)).toHaveLength(1); // header row only
  });

  it('renders a blank sector cell and eu flag „1" for a CPV-less EU-funded row', async () => {
    const row = { ...csvRow, cpv_code: null, eu_funded: 1, amount_eur: 1000, bids_received: 3 };
    const csv = await streamContractsCsv(csvDb([[row], []]).db, {}).text();
    // …,sector_code,procedure,… is blank; from value_eur on: 1000,1,3, no ceiling, no flag, no CPV
    expect(csv).toMatch(/,company,,Открита,2024-01-01,1000,1,3,,ok,,\n$/);
  });

  it('folds the filter WHERE into the keyset walk and continues past a full chunk', async () => {
    const CHUNK = 1000;
    const first = Array.from({ length: CHUNK }, (_, i) => ({
      ...csvRow,
      id: `c:${i}`,
      rowid: i + 1,
    }));
    const fake = csvDb([first, []]);
    const csv = await streamContractsCsv(fake.db, { eu: 'eu' }).text();
    expect(csv.match(/\n/g)!).toHaveLength(CHUNK + 1); // header + CHUNK rows
    expect(fake.sql.some((s) => s.includes('c.eu_funded = 1 AND c.rowid > ?'))).toBe(true);
    expect(fake.sql).toHaveLength(2); // === CHUNK page did not close; a second pull ran
  });
});

describe('getContractFacets — precomputed sector and year rows', () => {
  it('reads sector and year from facet_counts without scanning contracts', async () => {
    const fake = facetDb({
      rollup: [
        { facet: 'eu', key: '1', contracts: 3 },
        { facet: 'sector', key: '45', contracts: 7 },
        { facet: 'sector', key: '72', contracts: 9 },
        { facet: 'sector', key: '', contracts: 1 }, // CPV-less contracts: counted, never a sector
        { facet: 'year', key: '2024', contracts: 6 },
        { facet: 'year', key: 'unknown', contracts: 2 },
        { facet: 'year', key: '2025', contracts: 5 },
      ],
      // A live answer that would be wrong: reading it would show in the counts below.
      sectors: [{ division: '45', contracts: 999 }],
      years: [{ key: '2024', contracts: 999 }],
    });
    const facets = await getContractFacets(fake.db);
    expect(fake.sql).toEqual([expect.stringContaining('FROM facet_counts')]);
    expect(facets.sectors.map((s) => [s.value, s.count])).toEqual([
      ['72', 9],
      ['45', 7],
    ]);
    expect(facets.years.map((y) => [y.value, y.count])).toEqual([
      ['2025', 5],
      ['2024', 6],
      ['unknown', 2],
    ]);
  });

  it('counts live only the facet a not-yet-refreshed database lacks', async () => {
    const fake = facetDb({
      rollup: [{ facet: 'sector', key: '45', contracts: 7 }],
      years: [{ key: '2023', contracts: 4 }],
    });
    const facets = await getContractFacets(fake.db);
    expect(fake.sql.some((sql) => sql.includes('JOIN tenders t ON t.id = c.tender_id'))).toBe(
      false,
    );
    expect(fake.sql.some((sql) => sql.includes('GROUP BY key'))).toBe(true);
    expect(facets.sectors).toEqual([expect.objectContaining({ value: '45', count: 7 })]);
    expect(facets.years).toEqual([expect.objectContaining({ value: '2023', count: 4 })]);
  });
});

describe('getContractFacets — sector, year and authority facets', () => {
  it('counts sectors from the same CPV division expression used by list filters', async () => {
    const fake = facetDb({ sectors: [{ division: '45', contracts: 7 }] });
    const db = fake.db;
    const facets = await getContractFacets(db);

    expect(fake.sql.some((sql) => sql.includes('JOIN tenders t ON t.id = c.tender_id'))).toBe(true);
    expect(facets.sectors.find((sector) => sector.value === '45')?.count).toBe(7);
  });

  it('folds future signed-year buckets into unknown without hiding the rows', async () => {
    const currentYear = new Date().getUTCFullYear();
    const futureYear = String(currentYear + 3);
    const db = facetDb({
      years: [
        { key: String(currentYear), contracts: 4 },
        { key: futureYear, contracts: 1 },
        { key: 'unknown', contracts: 2 },
      ],
    }).db;
    const facets = await getContractFacets(db);

    expect(facets.years.find((year) => year.value === String(currentYear))?.count).toBe(4);
    expect(facets.years.find((year) => year.value === futureYear)).toBeUndefined();
    expect(facets.years.find((year) => year.value === 'unknown')).toMatchObject({
      label: 'Неизвестна',
      count: 3,
    });
  });

  it('always sinks the „Неизвестна" bucket below real years, whatever the row order', async () => {
    // Multiple buckets with „unknown" NOT last force the comparator to evaluate `a.key === YEAR_UNKNOWN`
    // (its first arm) as well as the `b` arm — real years descend, unknown always sorts to the bottom.
    const db = facetDb({
      years: [
        { key: '2020', contracts: 1 },
        { key: 'unknown', contracts: 2 },
        { key: '2024', contracts: 3 },
        { key: '2022', contracts: 4 },
      ],
    }).db;
    const facets = await getContractFacets(db);
    const values = facets.years.map((y) => y.value);
    expect(values[values.length - 1]).toBe('unknown'); // unknown always last
    expect(values.slice(0, -1)).toEqual(['2024', '2022', '2020']); // real years descend
  });
});
