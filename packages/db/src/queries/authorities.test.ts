/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fakeD1, type FakeD1 } from '@sigma/test-support';
import {
  getAuthorityFacets,
  getAuthorityName,
  listAuthorities,
  normalizeAuthoritySort,
  streamAuthoritiesCsv,
} from './authorities';
import { AUTHORITY_TYPES } from '@sigma/config';

const authorityRow = {
  authority_id: 'auth:123456786',
  bulstat: '123456786',
  name: 'Тестово министерство',
  type_group: 'министерство',
  settlement: 'София',
  region: 'Столична',
  spent_eur: 1000000,
  contracts: 100,
  suppliers: 30,
  avg_eur: 10000,
  primary_sector: '45',
  eu_eur: 200000,
  first_date: '2020-01-01',
  last_date: '2024-12-31',
  sort_value: 1000000,
};

// listAuthorities chooses its FROM clause from the active filters (see authorities.ts `needsBase`):
// the precomputed `authority_totals` rollup for a plain leaderboard, a scoped base aggregation over
// `contracts` once a sector/year/EU cross-cut is set. There's no real D1 here, so the branch-selection
// tests pin that choice by matching the table source in the prepared SQL. Naming the two markers keeps
// the assertions reading as intent rather than raw query text, and localises any future table rename.
const usesRollup = (sql: string) => sql.includes('FROM authority_totals');
const usesBaseAggregation = (sql: string) => sql.includes('FROM contracts c');

function fakeDb(): D1Database {
  return fakeD1([
    { when: ['type_group', 'GROUP BY'], all: [{ type_group: 'министерство', n: 10 }] },
    { when: 'sector_totals', all: [{ division: '45', value_eur: 500000 }] },
    { when: 'FROM authority_totals', all: [authorityRow] },
    { when: 'FROM (', all: [authorityRow] },
    { when: 'COUNT(*) AS n', first: { n: 1 } },
  ]).db;
}

// A SQL-recording fake for the branch-selection tests: it answers either table source with one
// authority row, so the assertion is about *which* source ran. Deliberately not fakeDb() above — its
// facet route would hijack the base-aggregation page query (which also carries `type_group` +
// `GROUP BY`) and feed back a facet-shaped row that toAuthorityListItem cannot map.
function spyDb(): FakeD1 {
  return fakeD1([
    { when: 'FROM authority_totals', all: [authorityRow] },
    { when: 'FROM (', all: [authorityRow] },
    { when: 'COUNT(*) AS n', first: { n: 1 } },
  ]);
}

describe('listAuthorities', () => {
  it('returns a page with items and total for an unfiltered request', async () => {
    const page = await listAuthorities(fakeDb(), { pageSize: 10 });

    expect(page.items).toHaveLength(1);
    expect(page.total).toBe(1);
    expect(page.items[0]!.slug).toBe('123456786');
    expect(page.items[0]!.spentEur).toBe(1000000);
  });

  it('defaults the page size and tolerates a missing total row', async () => {
    const db = fakeD1([
      { when: 'FROM authority_totals', all: [authorityRow] },
      { when: 'FROM (', all: [authorityRow] },
      { when: 'COUNT(*) AS n', first: null }, // COUNT(*) row absent
    ]).db;
    const page = await listAuthorities(db, {}); // no pageSize → default of 25
    expect(page.items).toHaveLength(1);
    expect(page.total).toBe(0); // null total row → 0
  });

  it('falls back to the default sort instead of throwing for an invalid sort key', async () => {
    await expect(
      listAuthorities(fakeDb(), { sort: 'invalid' as never, pageSize: 10 }),
    ).resolves.toBeDefined();
  });

  it('uses the base aggregation source when sector filters are present', async () => {
    const { db, sql } = spyDb();

    await listAuthorities(db, { sectors: ['45'], pageSize: 10 });

    expect(sql.some(usesBaseAggregation)).toBe(true);
  });

  it('uses the authority_totals rollup when no cross-cut filters are set', async () => {
    const { db, sql } = spyDb();

    await listAuthorities(db, { pageSize: 10 });

    expect(sql.some(usesRollup)).toBe(true);
    expect(sql.every((s) => !usesBaseAggregation(s))).toBe(true);
  });
});

describe('getAuthorityFacets', () => {
  it('returns type and sector facets', async () => {
    const facets = await getAuthorityFacets(fakeDb());

    expect(facets.types).toHaveLength(1);
    expect(facets.types[0]!.value).toBe('министерство');
    expect(facets.types[0]!.count).toBe(10);
  });

  it('only returns sectors that have a non-zero value from sector_totals', async () => {
    const facets = await getAuthorityFacets(fakeDb());

    expect(facets.sectors.length).toBeGreaterThanOrEqual(1);
    expect(facets.sectors.every((s) => s.count > 0)).toBe(true);
  });

  it('includes a valid CPV sector code and label in the sectors facet', async () => {
    const facets = await getAuthorityFacets(fakeDb());
    const sector45 = facets.sectors.find((s) => s.value === '45');

    expect(sector45).toBeDefined();
    expect(typeof sector45?.label).toBe('string');
  });
});

describe('streamAuthoritiesCsv', () => {
  it.each([{}, { years: ['2024'] }])(
    'uses the database identifier for CSV with %o',
    async (params) => {
      const rows = [
        {
          ...authorityRow,
          authority_id: 'auth:TEST-ROUTING-KEY',
          bulstat: '123456786',
          name: 'Test Registered Buyer',
        },
        {
          ...authorityRow,
          authority_id: 'ocds-auth:74657374',
          bulstat: null,
          name: 'Test Scoped Buyer',
        },
      ];
      const db = fakeD1([
        { when: 'FROM authority_totals', all: rows },
        { when: 'FROM (', all: rows },
      ]).db;
      const body = await streamAuthoritiesCsv(db, params).text();
      expect(
        body
          .split('\n')
          .slice(1, 3)
          .map((line) => line.split(',').slice(0, 2)),
      ).toEqual([
        ['123456786', 'Test Registered Buyer'],
        ['', 'Test Scoped Buyer'],
      ]);
    },
  );

  it('returns a Response with CSV content-type and attachment disposition', () => {
    const db = fakeD1([
      { when: 'FROM authority_totals', all: [] },
      { when: 'FROM (', all: [] },
    ]).db;

    const response = streamAuthoritiesCsv(db, {});

    expect(response).toBeInstanceOf(Response);
    expect(response.headers.get('Content-Type')).toContain('text/csv');
    expect(response.headers.get('Content-Disposition')).toContain('attachment');
    expect(response.headers.get('Content-Disposition')).toContain('sigma-authorities.csv');
  });
});

describe('listAuthorities — base-source and entity-where branches', () => {
  it('adds year, EU, and single-sector predicates to the base aggregation', async () => {
    const { db, sql } = spyDb();
    await listAuthorities(db, { sectors: ['45'], years: ['2024'], eu: 'eu', pageSize: 10 });
    const base = sql.find(usesBaseAggregation)!;
    expect(base).toContain("(t.cpv_code >= ? AND t.cpv_code < '46')");
    expect(base).toContain("(c.signed_at >= ? AND c.signed_at < '2025')");
    expect(base).toContain('c.eu_funded = 1');
    expect(base).toContain('? AS primary_sector'); // single sector → bound value, not NULL
  });

  it('uses NULL primary_sector for a multi-sector filter', async () => {
    const { db, sql } = spyDb();
    await listAuthorities(db, { sectors: ['45', '33'], pageSize: 10 });
    expect(sql.find(usesBaseAggregation)).toContain('NULL AS primary_sector');
  });

  it('uses the national (non-EU) funding predicate', async () => {
    const { db, sql } = spyDb();
    await listAuthorities(db, { eu: 'national', pageSize: 10 });
    expect(sql.find(usesBaseAggregation)).toContain('c.eu_funded IS NULL OR c.eu_funded = 0');
  });

  it('applies a strict-subset type filter and a text query to the entity WHERE', async () => {
    const { db, sql } = spyDb();
    await listAuthorities(db, { types: ['министерство', 'община'], q: 'софия', pageSize: 10 });
    const page = sql.find((s) => s.includes('sort_value'))!;
    expect(page).toContain('type_group IN');
    expect(page).toContain('search_index MATCH');
  });

  it('knows exactly the kinds that a load and a refresh file institutions under', () => {
    const script = (name: string) =>
      readFileSync(resolve(import.meta.dirname, '../../../../scripts', name), 'utf8');
    for (const name of ['normalize-raw.sql', 'refresh-slice.sql'])
      expect(script(name)).toMatch(
        /SELECT authority_id, type_group FROM raw_authority_categories\b/,
      );
    const rule = script('work-staging-schema.sql')
      .split('CREATE VIEW IF NOT EXISTS raw_authority_categories AS')[1]!
      .split('END AS type_group')[0]!;
    const kinds = [...rule.matchAll(/(?:THEN|ELSE) '([^']+)'/g)].map((match) => match[1]!);
    expect([...new Set(kinds)].sort()).toEqual(Object.keys(AUTHORITY_TYPES).sort());
  });

  it('does not filter by type when all 7 buckets are selected', async () => {
    const { db, sql } = spyDb();
    await listAuthorities(db, { types: Object.keys(AUTHORITY_TYPES), pageSize: 10 });
    expect(sql.every((s) => !s.includes('type_group IN'))).toBe(true);
  });

  it('slices to pageSize and reports a next cursor when the query overflows the page', async () => {
    // results.length > pageSize is the hasMore signal: the extra row is dropped from `items` but drives
    // pagination. Two rows with a pageSize of one exercises that branch and the forward-cursor assembly.
    const rows = [
      { ...authorityRow, authority_id: 'auth:1', sort_value: 200 },
      { ...authorityRow, authority_id: 'auth:2', sort_value: 100 },
    ];
    const db = fakeD1([
      { when: 'FROM authority_totals', all: rows },
      { when: 'FROM (', all: rows },
      { when: 'COUNT(*) AS n', first: { n: 5 } },
    ]).db;
    const page = await listAuthorities(db, { pageSize: 1 });
    expect(page.items).toHaveLength(1); // the overflow row is not emitted
    expect(page.total).toBe(5);
    expect(page.nextCursor).toBeTruthy(); // hasMore → a forward cursor is produced
  });
});

describe('listAuthorities — a cross-cut in one pass', () => {
  it('takes the total from the page, without a second aggregation', async () => {
    const fake = fakeD1([{ when: 'FROM (', all: [{ ...authorityRow, total: 7 }] }]);
    const page = await listAuthorities(fake.db, { years: ['2024'], pageSize: 10 });
    expect(page.total).toBe(7);
    expect(fake.sql).toHaveLength(1);
    expect(fake.sql[0]).toContain('WITH scoped AS MATERIALIZED');
  });

  it('counts an empty first page as none, and opens the first page for a cursor past the end', async () => {
    const empty = fakeD1([{ when: 'AS sort_value', all: [] }]);
    expect((await listAuthorities(empty.db, { years: ['2024'] })).total).toBe(0);
    expect(empty.sql).toHaveLength(1);

    const rows = [
      { ...authorityRow, authority_id: 'auth:1', sort_value: 200 },
      { ...authorityRow, authority_id: 'auth:2', sort_value: 100 },
    ];
    const first = await listAuthorities(fakeD1([{ when: 'FROM (', all: rows }]).db, {
      years: ['2024'],
      pageSize: 1,
    });
    // The rows after the cursor are gone: the first page is read instead, not an empty one without a way back.
    const past = fakeD1([
      { when: 'WHERE (spent_eur', all: [] },
      { when: 'AS sort_value', all: [{ ...rows[0]!, total: 3 }] },
      { when: 'COUNT(*) AS n', first: { n: 3 } },
    ]);
    const page = await listAuthorities(past.db, {
      years: ['2024'],
      pageSize: 1,
      cursor: first.nextCursor,
    });
    expect(page.items).toHaveLength(1);
    expect(page.total).toBe(3);
    expect(page.prevCursor).toBeNull();
  });
});

describe('listAuthorities — backward pagination', () => {
  it('emits a backward page in reversed fetch order (before-cursor → reverse)', async () => {
    // 3 rows, pageSize 2 → a FULL page (pageSize 1 would make slice+reverse a no-op and hide a broken
    // reverse). Walk forward to mint a before-cursor, feed it back: keyset sets reverse=true and the
    // page is emitted in reversed fetch order. Asserting the order flip guards `rows.reverse()` itself.
    const rows = [
      { ...authorityRow, authority_id: 'auth:1', sort_value: 300 },
      { ...authorityRow, authority_id: 'auth:2', sort_value: 200 },
      { ...authorityRow, authority_id: 'auth:3', sort_value: 100 },
    ];
    const db = fakeD1([
      { when: 'FROM authority_totals', all: rows },
      { when: 'FROM (', all: rows },
      { when: 'COUNT(*) AS n', first: { n: 3 } },
    ]).db;
    const fwd = await listAuthorities(db, { pageSize: 2 });
    const mid = await listAuthorities(db, { pageSize: 2, cursor: fwd.nextCursor! });
    expect(mid.prevCursor).toBeTruthy();
    const back = await listAuthorities(db, { pageSize: 2, cursor: mid.prevCursor! });
    expect(back.items.map((i) => i.slug)).toEqual(
      [...fwd.items].reverse().map((i) => i.slug), // reversed vs the forward page
    );
    expect(back.items).toHaveLength(2);
  });
});

describe('normalizeAuthoritySort', () => {
  it('passes through a known sort key and collapses everything else to „spent"', () => {
    expect(normalizeAuthoritySort('count')).toBe('count');
    expect(normalizeAuthoritySort('avg')).toBe('avg');
    expect(normalizeAuthoritySort('name')).toBe('name');
    expect(normalizeAuthoritySort('spent')).toBe('spent');
    expect(normalizeAuthoritySort('bogus')).toBe('spent'); // unknown → default
    expect(normalizeAuthoritySort(null)).toBe('spent'); // null → default
    expect(normalizeAuthoritySort(undefined)).toBe('spent'); // undefined → default
    // A prototype key must not slip through the `in` check as a real sort.
    expect(normalizeAuthoritySort('toString')).toBe('spent');
  });
});

describe('getAuthorityFacets — sector sort', () => {
  it('orders the sector facets by descending value', async () => {
    // Two non-zero sectors returned out of value-order forces the `.sort((a,b) => b.count - a.count)`
    // comparator to actually reorder (a single row would never invoke it).
    const db = fakeD1([
      { when: ['type_group', 'GROUP BY'], all: [] },
      {
        when: 'sector_totals',
        all: [
          { division: '45', value_eur: 100 }, // smaller first → must be reordered below
          { division: '33', value_eur: 900 },
        ],
      },
    ]).db;
    const facets = await getAuthorityFacets(db);
    expect(facets.sectors.map((s) => s.value)).toEqual(['33', '45']); // 900 before 100
  });
});

describe('getAuthorityFacets — unmapped type label', () => {
  it('labels an unrecognised type_group as „друго"', async () => {
    // A NULL that leaks past the SQL COALESCE(type_group,'друго') → typeLabel(null) is null → the
    // `?? 'друго'` fallback owns the label. (Defensive; the real query can't emit NULL here.)
    const db = fakeD1([
      { when: ['type_group', 'GROUP BY'], all: [{ type_group: null, n: 4 }] },
      { when: 'sector_totals', all: [] },
    ]).db;
    const facets = await getAuthorityFacets(db);
    expect(facets.types[0]).toMatchObject({ value: null, label: 'друго', count: 4 });
    expect(facets.sectors).toEqual([]); // no sector_totals rows
  });
});

describe('streamAuthoritiesCsv — streamed body', () => {
  it('streams a BOM header + one row per authority (identifier, rounded average) and closes', async () => {
    const rows = [
      {
        authority_id: 'auth:123456786',
        bulstat: '123456786',
        name: 'Тестово министерство',
        type_group: 'министерство',
        settlement: 'София',
        region: 'Столична',
        spent_eur: 1000000,
        contracts: 100,
        suppliers: 30,
        avg_eur: 10000.7,
      },
    ];
    let served = false;
    const serve = () => {
      if (served) return [];
      served = true;
      return rows;
    };
    const db = fakeD1([
      { when: 'FROM authority_totals', all: serve },
      { when: 'FROM (', all: serve },
    ]).db;
    // The BOM lives in the bytes for Excel; Response.text()'s UTF-8 decode strips a leading BOM, so
    // assert it at the byte layer and read the content from the (BOM-stripped) decoded text.
    const bytes = new Uint8Array(await streamAuthoritiesCsv(db, {}).arrayBuffer());
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]); // UTF-8 BOM
    const csv = new TextDecoder().decode(bytes);
    expect(csv.startsWith('eik,name,type_group')).toBe(true);
    expect(csv).toContain('123456786'); // database identifier
    expect(csv).toContain('10001'); // avg_eur rounded
    expect(csv.endsWith('\n')).toBe(true);
  });

  it('closes immediately when there are no rows', async () => {
    const db = fakeD1([
      { when: 'FROM authority_totals', all: [] },
      { when: 'FROM (', all: [] },
    ]).db;
    const bytes = new Uint8Array(await streamAuthoritiesCsv(db, {}).arrayBuffer());
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]); // BOM still emitted
    expect(new TextDecoder().decode(bytes)).toBe(
      'eik,name,type_group,settlement,region,spent_eur,contracts,suppliers,avg_eur\n',
    );
  });

  it('paginates across the CHUNK boundary and folds a type filter into the WHERE', async () => {
    // A full first chunk (results.length === CHUNK) must NOT terminate the stream — the pull loop has to
    // fetch again. The type filter proves ew.sql is joined into the keyset conditions for the CSV source.
    const CHUNK = 2000;
    const first = Array.from({ length: CHUNK }, (_, i) => ({
      authority_id: `auth:${String(i).padStart(6, '0')}`,
      name: 'Ведомство',
      type_group: 'министерство',
      settlement: 'София',
      region: 'Столична',
      spent_eur: 1,
      contracts: 1,
      suppliers: 1,
      avg_eur: 1,
    }));
    let calls = 0;
    const page = () => (calls++ === 0 ? first : []);
    const fake = fakeD1([
      { when: 'FROM authority_totals', all: page },
      { when: 'FROM (', all: page },
    ]);
    const db = fake.db;
    const csv = await streamAuthoritiesCsv(db, { types: ['министерство'] }).text();
    expect(csv.match(/\n/g)!).toHaveLength(CHUNK + 1); // header + CHUNK rows
    expect(calls).toBe(2); // the === CHUNK page did not close; a second pull ran
    expect(fake.sql.some((s) => s.includes('type_group IN'))).toBe(true); // ew.sql folded in
  });
});

describe('getAuthorityName', () => {
  it('names a body by id, and says null for an id that names none', async () => {
    const known = fakeD1([
      { when: 'SELECT name FROM authorities WHERE id', first: { name: 'ОБЩИНА ТЕСТ' } },
    ]);
    expect(await getAuthorityName(known.db, 'auth:1')).toBe('ОБЩИНА ТЕСТ');
    expect(known.calls[0]!.binds).toEqual(['auth:1']);
    const unknown = fakeD1([{ when: 'SELECT name FROM authorities WHERE id', first: null }]);
    expect(await getAuthorityName(unknown.db, 'auth:x')).toBeNull();
  });
});
