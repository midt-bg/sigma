import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { DATA_TRAPS } from './describe-schema';
import { ALLOWED_FUNCTIONS, ALLOWED_TABLES, guardSelect } from './sql-ast-guard';
import { assertReadOnlySelect, type GuardResult } from './sql-guard';
import { CANONICAL_QUERIES } from './describe-schema';

describe('guardSelect', () => {
  it('accepts every canonical query and bounds it with a LIMIT', () => {
    for (const q of CANONICAL_QUERIES) {
      // Feed it through the structural guard first, exactly as run_sql composes the two layers.
      const structural = assertReadOnlySelect(q.sql);
      expect(structural.ok, q.intent).toBe(true);
      if (structural.ok) {
        const r = guardSelect(structural.sql);
        expect(r.ok, q.intent).toBe(true);
        if (r.ok) expect(r.sql, q.intent).toMatch(/\blimit\b/i);
      }
    }
  });

  it('accepts a WITH…SELECT over allowlisted tables (CTE name is not a real table)', () => {
    const sql =
      'WITH top AS (SELECT authority_id, spent_eur FROM authority_totals ORDER BY spent_eur DESC LIMIT 10) ' +
      'SELECT a.name, top.spent_eur FROM top JOIN authorities a ON a.id = top.authority_id';
    expect(guardSelect(sql).ok).toBe(true);
  });

  it('rejects write statements and stacked statements', () => {
    expect(guardSelect('UPDATE contracts SET amount_eur = 0').ok).toBe(false);
    expect(guardSelect('SELECT 1; DROP TABLE contracts').ok).toBe(false);
  });

  it('rejects multiple read statements and a negative OFFSET explicitly', () => {
    const stacked = guardSelect('SELECT 1; SELECT 2');
    expect(stacked).toEqual({ ok: false, reason: 'only a single statement is allowed' });

    const offset = guardSelect('SELECT name FROM authorities LIMIT 5 OFFSET -1');
    expect(offset.ok).toBe(false);
    if (!offset.ok) expect(offset.reason).toMatch(/negative LIMIT\/OFFSET/i);
  });

  it('fails closed on anything it cannot parse', () => {
    const r = guardSelect('SELECT FROM WHERE )(');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/could not be parsed/);
  });

  // The dictionary is procurement only: no person, declaration or link table is in it, and the guard is
  // what keeps it that way. A model that asks for them — in FROM, in a JOIN, in a sub-query, behind a
  // CTE alias or through UNION — must be refused, because these carry the declared-interest surface and
  // `related_persons_internal` carries names the site never publishes at all (ADR-0032).
  it('refuses every route to the person and declaration tables', () => {
    for (const sql of [
      'SELECT * FROM persons',
      'SELECT * FROM related_persons_internal',
      'SELECT * FROM interest_links',
      'SELECT * FROM declarations',
      'SELECT c.id FROM contracts c JOIN interest_links il ON il.eik = c.id',
      'SELECT (SELECT COUNT(*) FROM persons) FROM contracts',
      'WITH p AS (SELECT * FROM persons) SELECT * FROM p',
      'SELECT id FROM contracts UNION SELECT person_id FROM interest_links',
      'SELECT * FROM person_relatives',
      'SELECT * FROM declared_interests',
    ]) {
      const r = guardSelect(sql);
      expect(r.ok, sql).toBe(false);
      if (!r.ok) expect(r.reason, sql).toMatch(/table not allowed|not a single read-only SELECT/i);
    }
  });

  it('rejects a non-allowlisted table (sqlite_master enumeration)', () => {
    const r = guardSelect('SELECT name, sql FROM sqlite_master');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/table not allowed: sqlite_master/);
  });

  it('keeps raw OCDS evidence and publication state outside the assistant', () => {
    for (const sql of [
      'SELECT * FROM raw_serving_ocds_parties',
      'SELECT * FROM raw_serving_contract_authorities',
      'SELECT * FROM ocds_supplier_appearances',
      'WITH b AS (SELECT * FROM ocds_tender_buyers) SELECT * FROM b',
      'SELECT p.party_key FROM parties p JOIN raw_ocds_parties r ON p.party_id = r.source_party_id',
    ]) {
      expect(guardSelect(sql).ok, sql).toBe(false);
    }
  });

  it('rejects comma cross-joins (Cartesian product a LIMIT cannot bound)', () => {
    const r = guardSelect('SELECT COUNT(*) FROM contracts a, contracts b, contracts c');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/cross-join/);
  });

  it('rejects a 3×+ self-join even with valid ONs (low-cardinality ~N³ DoW; review #80, follow-up)', () => {
    // Each ON has 2 distinct qualifiers so the anti-tautology check passes, but on a boolean column this
    // is a near-Cartesian scan an aggregate/ORDER BY hides past the LIMIT — caught by the self-join cap.
    const r = guardSelect(
      'SELECT COUNT(*) FROM contracts c1 JOIN contracts c2 ON c1.eu_funded = c2.eu_funded JOIN contracts c3 ON c2.eu_funded = c3.eu_funded',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/self-join/);
    // a legitimate 3-way join over DISTINCT tables is still accepted
    expect(
      guardSelect(
        'SELECT a.name, t.id, c.amount_eur FROM contracts c JOIN tenders t ON t.id = c.tender_id JOIN authorities a ON a.id = t.authority_id',
      ).ok,
    ).toBe(true);
  });

  it('rejects WITH RECURSIVE (unbounded recursion)', () => {
    const r = guardSelect(
      'WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r) SELECT x FROM r',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/recursive/);
  });

  it('injects an outer LIMIT and is not fooled by a string-literal LIMIT', () => {
    const r = guardSelect("SELECT 'LIMIT 1' AS note FROM contracts");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.sql).toMatch(/LIMIT 500$/);
  });

  it('does not treat a sub-query LIMIT as the outer bound', () => {
    const r = guardSelect(
      'SELECT id FROM contracts WHERE id IN (SELECT id FROM contracts LIMIT 1)',
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.sql).toMatch(/LIMIT 500$/); // an outer LIMIT is still appended
  });

  it('clamps an oversized outer LIMIT to the row cap', () => {
    const r = guardSelect('SELECT name FROM authorities LIMIT 100000');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.sql).toMatch(/LIMIT 500/);
  });

  it('rejects LIMIT offset, count form (fools the regex-based enforceLimit — review #80 L1)', () => {
    const r = guardSelect('SELECT name FROM authorities LIMIT 5, 10000');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/LIMIT offset, count/);
  });

  it('accepts the standard LIMIT n OFFSET m form and clamps only the count (review #80 L1)', () => {
    // The OFFSET form parses to the same value.length as the rejected comma form; distinguishing by
    // `seperator` lets this through. A within-bounds count is untouched; OFFSET must survive intact and
    // no second LIMIT may be appended (that would be a SQLite syntax error).
    const within = guardSelect('SELECT name FROM authorities LIMIT 100 OFFSET 20');
    expect(within.ok).toBe(true);
    if (within.ok) {
      expect(within.sql).toMatch(/LIMIT 100 OFFSET 20/i);
      expect((within.sql.match(/\blimit\b/gi) ?? []).length).toBe(1); // no double LIMIT
    }
    // An oversized count is clamped to the row cap while OFFSET is preserved.
    const oversized = guardSelect('SELECT name FROM authorities LIMIT 100000 OFFSET 20');
    expect(oversized.ok).toBe(true);
    if (oversized.ok) expect(oversized.sql).toMatch(/LIMIT 500 OFFSET 20/i);
  });

  it('rejects table-valued functions in FROM (pragma_/json_each schema-enum + amplification, review #80)', () => {
    // tableList() returns [] for the function form, so the table allowlist never sees these — fail closed.
    for (const sql of [
      "SELECT * FROM pragma_table_info('contracts')",
      "SELECT * FROM json_each('[1,2,3]')",
      "SELECT c.id FROM contracts c JOIN json_each('[1,2]') ON 1 = 1",
    ]) {
      expect(guardSelect(sql).ok, sql).toBe(false);
    }
  });

  it('rejects an explicit JOIN / CROSS JOIN with no ON/USING (Cartesian product, review #80)', () => {
    expect(guardSelect('SELECT * FROM contracts JOIN bidders').ok).toBe(false);
    expect(guardSelect('SELECT * FROM contracts CROSS JOIN bidders').ok).toBe(false);
    // a JOIN that DOES carry a condition is accepted
    expect(guardSelect('SELECT * FROM contracts c JOIN bidders b ON b.id = c.bidder_id').ok).toBe(
      true,
    );
  });

  it('rejects a table-valued function nested in a sub-query or WHERE-IN (review #80, ydimitrof H1)', () => {
    // tableList() is blind to TVFs and the FROM source looks like a legit sub-query; the deep FROM walk
    // catches the TVF (and the same-class nested ON-less cross-join) at any depth.
    expect(
      guardSelect(
        "SELECT contract_id FROM (SELECT value AS contract_id FROM json_each('[1,2,3]')) x",
      ).ok,
    ).toBe(false);
    expect(
      guardSelect("SELECT id FROM contracts WHERE id IN (SELECT value FROM json_each('[1,2,3]'))")
        .ok,
    ).toBe(false);
    expect(
      guardSelect('SELECT x.n FROM (SELECT a.id AS n FROM contracts a JOIN bidders b) x').ok,
    ).toBe(false);
    // a legitimate nested sub-query over allowlisted tables still passes
    expect(
      guardSelect('SELECT x.id FROM (SELECT id FROM contracts WHERE amount_eur IS NOT NULL) x').ok,
    ).toBe(true);
  });

  it('allowlists a CTE declared inside a sub-query (nested WITH), but still catches a bad table there', () => {
    // inner_cte is a CTE, not a real table — must not be rejected as "table not allowed"
    expect(
      guardSelect(
        'SELECT x.id FROM (WITH inner_cte AS (SELECT id FROM contracts) SELECT id FROM inner_cte) x',
      ).ok,
    ).toBe(true);
    // a disallowed table inside the nested sub-query is still caught
    const bad = guardSelect(
      'SELECT x.name FROM (WITH t AS (SELECT name FROM sqlite_master) SELECT name FROM t) x',
    );
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toMatch(/table not allowed: sqlite_master/);
  });

  it('rejects CTE-name poisoning of the allowlist — an out-of-scope CTE cannot exempt a real table (review #80)', () => {
    // SQLite scopes CTEs lexically, so a throwaway CTE named like a disallowed table, declared inside an
    // UNRELATED sub-query, does NOT shadow the outer real reference. A global CTE-name set let these
    // enumerate the schema; the scoped walk rejects them.
    expect(
      guardSelect(
        'WITH dummy AS (WITH sqlite_master AS (SELECT 1 AS k) SELECT 1 AS k) SELECT name FROM sqlite_master',
      ).ok,
    ).toBe(false);
    expect(
      guardSelect(
        'WITH dummy AS (WITH fx_rates AS (SELECT 1 AS k) SELECT 1 AS k) SELECT a.name FROM authorities a JOIN fx_rates f ON 1 = 1',
      ).ok,
    ).toBe(false);
  });

  it.each([
    'SELECT name FROM main.persons',
    'SELECT name FROM "main"."persons"',
    'SELECT name FROM `main`.`persons`',
    'SELECT name FROM [main].[persons]',
    "SELECT name FROM 'main'.persons",
    'SELECT name FROM MAIN . Persons',
    'SELECT x.name FROM (SELECT name FROM main.persons) x',
    'SELECT (SELECT name FROM main.persons) AS name',
    'SELECT a.name FROM authorities a JOIN main.persons p ON a.id = p.id',
    'SELECT name FROM authorities UNION SELECT name FROM main.persons',
  ])('rejects a CTE that lends its name to the real table behind it: %s', (select) => {
    // SQLite reads `main.persons` from the database even inside `WITH persons AS (…)`.
    const cte = 'WITH persons AS (SELECT 1 AS id, 2 AS name) ';
    expect(guardSelect(cte + select).ok).toBe(false);
    // The CTE itself and an allowed table with its full name both stay readable.
    expect(guardSelect(cte + 'SELECT name FROM persons').ok).toBe(true);
    expect(guardSelect('SELECT name FROM main.authorities').ok).toBe(true);
  });

  // Each of these CTEs has one name for the parser and another for SQLite, which then reads the real table.
  it.each([
    [String.raw`"\u0070ersons"`, 'persons'],
    ['`person\\u0073`', 'persons'],
    [String.raw`'\u0070ersons'`, 'persons'],
    [String.raw`"\u0072elated_persons_internal"`, 'related_persons_internal'],
    [String.raw`"pragma_table_\u006cist"`, 'pragma_table_list'],
    [String.raw`"\u0063ontracts"`, 'contracts'], // the columns the public projection leaves out
    ['"interest_lin\u212as"', 'interest_links'], // the Kelvin sign
    ['interest_lin\u212as', 'interest_links'],
    ['"persons"', 'persons'], // the same name for both, but no quoted name is worth telling apart
  ])('rejects a CTE called %s, which SQLite could read differently', (name, table) => {
    for (const sql of [
      `WITH ${name} AS (SELECT 1 AS a) SELECT * FROM ${table}`,
      `WITH ok AS (SELECT 1 AS a), ${name} AS (SELECT 1 AS a) SELECT * FROM ${table}`,
      `SELECT * FROM (WITH ${name} AS (SELECT 1 AS a) SELECT * FROM ${table}) x`,
    ]) {
      expect(guardSelect(sql), sql).toMatchObject({ ok: false });
    }
  });

  // `x IN name` reads a table outside FROM. In quotes the parser takes the name for a text.
  it.each([
    'id IN "persons"',
    "id IN 'persons'",
    'id IN persons',
    'id NOT IN "persons"',
    '(id, name) in\n"persons"',
    `id = 1 OR ('a')IN"persons"`,
    'id IN "json_each"(name)',
    `name = 'it''s' AND id IN "persons"`,
    'id IN (SELECT id FROM bidders WHERE id IN "persons")',
  ])('rejects a table named after IN: %s', (condition) => {
    for (const sql of [
      `SELECT id FROM authorities WHERE ${condition}`,
      `SELECT (${condition}) AS found FROM authorities`,
      `SELECT a.id FROM authorities a JOIN bidders b ON a.id = b.id AND ${condition}`,
    ]) {
      expect(guardSelect(sql), sql).toMatchObject({ ok: false });
    }
  });

  it('accepts IN with a list or a sub-query, and the word itself in a text or a name', () => {
    for (const condition of [
      `id IN ('a', 'b')`,
      `id NOT IN('a')`,
      'id in\n (SELECT id FROM bidders)',
      `name = 'внос IN "persons"' OR name LIKE '% in %'`,
    ]) {
      const sql = `SELECT id, name AS in_name FROM authorities WHERE ${condition}`;
      expect(guardSelect(sql), sql).toMatchObject({ ok: true });
    }
  });

  it('tells the model how to name a CTE', () => {
    expect(guardSelect('WITH "по години" AS (SELECT 1 AS a) SELECT a FROM "по години"')).toEqual({
      ok: false,
      reason: 'name a CTE with Latin letters, digits and "_" only, without quotes',
    });
    expect(guardSelect('WITH By_Year2 AS (SELECT 1 AS a) SELECT a FROM by_year2').ok).toBe(true);
  });

  it('rejects duplicate output column names; aliasing resolves it (review #80)', () => {
    expect(
      guardSelect('SELECT t.id, c.id FROM contracts c JOIN tenders t ON t.id = c.tender_id').ok,
    ).toBe(false);
    expect(
      guardSelect(
        'SELECT t.id AS tid, c.id AS cid FROM contracts c JOIN tenders t ON t.id = c.tender_id',
      ).ok,
    ).toBe(true);
  });

  it('still allowlists tables referenced inside a sub-query in FROM', () => {
    expect(guardSelect('SELECT x.id FROM (SELECT id FROM contracts) x').ok).toBe(true);
    const bad = guardSelect('SELECT x.name FROM (SELECT name FROM sqlite_master) x');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toMatch(/table not allowed: sqlite_master/);
  });

  it('blocks schema enumeration through the other arm of a UNION', () => {
    const r = guardSelect('SELECT name FROM authorities UNION SELECT sql FROM sqlite_master');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/table not allowed: sqlite_master/);
  });

  it('clamps a compound (UNION) outer LIMIT without emitting a double LIMIT (review #80)', () => {
    const r = guardSelect(
      'SELECT id FROM contracts UNION ALL SELECT id FROM authority_totals LIMIT 100000',
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.sql).toMatch(/LIMIT 500\b/);
      expect(r.sql).not.toMatch(/LIMIT\s+\d+\s+LIMIT/i); // not `… LIMIT 100000 LIMIT 500` (SQLite syntax error)
    }
  });

  it('rejects a recursive CTE even without the RECURSIVE keyword (DoW — review #80, C1)', () => {
    // SQLite does not require `RECURSIVE`; a self-referencing CTE loops unbounded feeding an aggregate.
    const r = guardSelect(
      'WITH r(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r) SELECT max(x) AS m FROM r',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/recursive/i);
    // a non-recursive CTE (body references only real tables) still passes
    expect(
      guardSelect('WITH t AS (SELECT spent_eur FROM authority_totals) SELECT * FROM t LIMIT 5').ok,
    ).toBe(true);
  });

  it('rejects a tautological / single-side JOIN ON as a cross-join (DoW — review #80, C2)', () => {
    expect(guardSelect('SELECT * FROM contracts c JOIN bidders b ON 1=1').ok).toBe(false);
    expect(guardSelect('SELECT * FROM contracts c JOIN bidders b ON 1 = 1').ok).toBe(false);
    // a single-side predicate (only references table c) is still a Cartesian product over b
    expect(guardSelect('SELECT * FROM contracts c JOIN bidders b ON c.id = c.tender_id').ok).toBe(
      false,
    );
    // a real connecting condition passes
    expect(guardSelect('SELECT * FROM contracts c JOIN bidders b ON c.bidder_id = b.id').ok).toBe(
      true,
    );
  });

  it('rejects a JOIN whose ON connects only via a sub-query qualifier (Cartesian bypass — review #80, ultra)', () => {
    // qualifiers harvested from a sub-query INSIDE the ON must not count as connecting the two tables
    expect(
      guardSelect(
        'SELECT c.id FROM contracts c JOIN bidders b ON c.bidder_id = (SELECT x.id FROM authorities x LIMIT 1)',
      ).ok,
    ).toBe(false);
    expect(
      guardSelect(
        'SELECT a.id FROM authorities a JOIN contracts b ON a.id = (SELECT max(d.id) FROM bidders d)',
      ).ok,
    ).toBe(false);
    // a genuinely connecting ON that ALSO carries a sub-query filter still passes
    expect(
      guardSelect(
        'SELECT c.id FROM contracts c JOIN bidders b ON c.bidder_id = b.id AND b.id IN (SELECT bidder_id FROM company_totals)',
      ).ok,
    ).toBe(true);
  });

  it('rejects a negative LIMIT (LIMIT -1 = unbounded in SQLite — review #80)', () => {
    const r = guardSelect('SELECT name FROM authorities LIMIT -1');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/negative LIMIT/i);
  });

  it('rejects a non-integer LIMIT literal the regex cannot clamp (LIMIT 1e9 / 1.5 — review #80, ydimitrof)', () => {
    // The AST accepts `1e9` (type 'bigint') and `1.5`, but enforceLimit's `\d+` regex does not, so it
    // would emit `LIMIT 1e9 LIMIT 500` (a SQLite syntax error that only fails closed by accident).
    for (const sql of [
      'SELECT name FROM authorities LIMIT 1e9',
      'SELECT name FROM authorities LIMIT 1.5',
    ]) {
      const r = guardSelect(sql);
      expect(r.ok, sql).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(/integer/i);
    }
    // a plain integer LIMIT (even a large one) is still accepted and clamped to the row cap
    const ok = guardSelect('SELECT name FROM authorities LIMIT 1000000');
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.sql).toMatch(/LIMIT 500/);
  });
});

describe('guardSelect — joins and CTEs below the top level', () => {
  it('accepts a JOIN … USING, which connects the tables by construction', () => {
    const r = guardSelect(
      'SELECT a.name FROM authorities a JOIN authority_totals t USING (authority_id)',
    );
    expect(r).toEqual({
      ok: true,
      sql: 'SELECT a.name FROM authorities a JOIN authority_totals t USING (authority_id) LIMIT 500',
    });
  });

  it('rejects a self-referencing CTE declared inside a sub-query', () => {
    const r = guardSelect('SELECT n FROM (WITH r AS (SELECT n FROM r) SELECT n FROM r) sub');
    expect(r).toEqual({ ok: false, reason: 'recursive CTE "r" is not allowed' });
  });
});

// The dictionary IS the allow-list, so a table listed there is a table the model can read. Every table
// naming a person is absent on purpose — the assistant answers about institutions, companies and
// contracts, never about named individuals. `search_index` quietly broke that: its rows carry kinds
// 'official' and 'person', i.e. declarants by name with their post and their linked money.
// The line is what the site publishes, not whether a row names a person: `search_index` holds the very
// profiles the site serves, so the assistant reaching them is the same search by another door. The
// tables below are the ones behind that door — the declared-interest surface and the internal names the
// site never shows (ADR-0032) — and no route to them is allowed.
it('reaches the published search index, and no table behind what the site publishes', () => {
  expect(ALLOWED_TABLES.has('search_index')).toBe(true);
  expect(guardSelect('SELECT title FROM search_index LIMIT 1').ok).toBe(true);
  for (const table of [
    'persons',
    'declarations',
    'declared_interests',
    'interest_links',
    'interest_link_observations',
    'person_registry_links',
    'person_entities',
    'person_sources',
    'registry_persons',
    'registry_roles',
    'person_relatives',
  ]) {
    expect(ALLOWED_TABLES.has(table), table).toBe(false);
    const verdict = guardSelect(`SELECT * FROM ${table} LIMIT 1`);
    expect(verdict.ok, table).toBe(false);
    expect(verdict.ok === false && verdict.reason, table).toMatch(/table not allowed/);
  }
});

// Both layers in the order run_sql composes them.
function guard(sql: string): GuardResult {
  const structural = assertReadOnlySelect(sql);
  return structural.ok ? guardSelect(structural.sql) : structural;
}

describe('the function allowlist (issue #227)', () => {
  it('refuses a function outside the list in every part of a statement', () => {
    for (const sql of [
      'SELECT hex(name) FROM bidders',
      'SELECT "hex"(name) FROM bidders',
      'SELECT `hex`(name) FROM bidders',
      'SELECT HeX/* */(name) FROM bidders',
      'SELECT upper(lower(hex(name))) FROM bidders',
      'SELECT id FROM bidders WHERE length(hex(name)) > 3',
      'SELECT id FROM bidders WHERE id IN (hex(1), 2)',
      'SELECT id FROM bidders ORDER BY hex(name)',
      'SELECT kind FROM bidders GROUP BY kind HAVING max(hex(name)) > 1',
      'SELECT CASE WHEN hex(name) = 1 THEN 1 END AS n FROM bidders',
      'SELECT CAST(hex(name) AS TEXT) AS n FROM bidders',
      'SELECT sum(amount_eur) OVER (PARTITION BY hex(id)) AS n FROM contracts',
      'SELECT b.id FROM bidders b JOIN contracts c ON c.bidder_id = b.id AND hex(b.id) = c.id',
      'SELECT x.n FROM (SELECT hex(name) AS n FROM bidders) x',
      'WITH x AS (SELECT hex(name) AS n FROM bidders) SELECT n FROM x',
      'SELECT id FROM bidders WHERE id IN (SELECT hex(id) FROM contracts)',
      'SELECT id FROM bidders WHERE EXISTS (SELECT hex(id) FROM contracts)',
      'SELECT (SELECT hex(id) FROM contracts) AS n FROM bidders',
      'SELECT id FROM bidders UNION SELECT hex(id) FROM contracts',
    ]) {
      expect(guard(sql), sql).toEqual({ ok: false, reason: 'function not allowed: hex' });
    }
  });

  it.each(['->', '->>'])('refuses the operator %s, a JSON function by another name', (operator) => {
    const sql = `SELECT name ${operator} '$.a' AS a FROM authorities`;
    expect(guardSelect(sql)).toEqual({ ok: false, reason: `function not allowed: ${operator}` });
  });

  it('refuses what the old blocklist named, what it missed, and names nobody has heard of', () => {
    for (const call of [
      "load_extension('x')",
      'randomblob(9)',
      'zeroblob(9)',
      "printf('%9d', id)",
      "format('%9d', id)",
      'group_concat(id)',
      'string_agg(id, 1)',
      'json_group_array(id)',
      'quote(id)',
      'concat(id, id)',
      'made_up(id)',
    ]) {
      expect(guard(`SELECT ${call} AS n FROM contracts`), call).toEqual({
        ok: false,
        reason: `function not allowed: ${call.slice(0, call.indexOf('('))}`,
      });
    }
  });

  it('tells the model about the functions it is likely to try', () => {
    const rule = DATA_TRAPS.find((trap) => trap.includes('`group_concat`')) ?? '';
    const named = [...rule.matchAll(/`([a-z_]+)`/g)].map(([, name]) => name!);
    const functions = named.filter((name) => name !== 'run_sql');
    expect(functions.length).toBeGreaterThan(5);
    expect(functions.filter((name) => ALLOWED_FUNCTIONS.has(name))).toEqual([]);
    expect(rule).toContain('`json_*`');
    expect([...ALLOWED_FUNCTIONS].filter((name) => name.startsWith('json_'))).toEqual([]);
  });

  it('refuses table-valued functions through the FROM check', () => {
    for (const sql of [
      "SELECT * FROM pragma_table_info('contracts')",
      "SELECT value FROM json_each('[1,2,3]')",
      "SELECT x.id FROM (SELECT value AS id FROM json_each('[1,2,3]')) x",
      'SELECT * FROM generate_series(1, 100)',
    ]) {
      expect(guard(sql).ok, sql).toBe(false);
    }
  });

  it('accepts the same names as text, as an alias or as a column', () => {
    for (const sql of [
      "SELECT id FROM contracts WHERE contract_subject LIKE '%printf(%'",
      "SELECT id FROM contracts WHERE contract_subject = 'format (A4), hex(1), json_each(x)'",
      "SELECT 'pragma_table_info' AS hex, id AS quote FROM contracts",
    ]) {
      expect(guard(sql).ok, sql).toBe(true);
    }
  });

  it('accepts the usual sums, dates, text and window functions, and SQLite knows every one', () => {
    for (const expression of [
      'count(*)',
      'COUNT(DISTINCT bidder_id)',
      'round(sum(amount_eur) / 1000.0, 2)',
      'round(avg(amount_eur))',
      'max(signed_at)',
      'total(amount_eur)',
      'coalesce(nullif(amount_eur, 0), ifnull(signing_value_eur, 1))',
      "strftime('%Y', signed_at)",
      "date('now', '-1 year')",
      "CAST(julianday('now') - julianday(signed_at) AS INTEGER)",
      'CURRENT_DATE',
      "timediff('now', signed_at)",
      'octet_length(contract_subject)',
      "replace(lower(trim(contract_subject)), 'а', 'a')",
      "instr(upper(contract_subject), 'X') > 0",
      'rank() OVER (PARTITION BY currency ORDER BY amount_eur)',
      'lag(amount_eur) OVER (PARTITION BY currency ORDER BY signed_at)',
      'EXISTS (SELECT 1 FROM bidders)',
    ]) {
      const r = guard(`SELECT ${expression} AS n FROM contracts`);
      expect(r.ok, expression).toBe(true);
    }
    const db = new DatabaseSync(':memory:');
    const known = db.prepare('SELECT DISTINCT name FROM pragma_function_list').all();
    db.close();
    const names = new Set(known.map((row) => String(row.name)));
    // Syntax, not a function of its own.
    expect([...ALLOWED_FUNCTIONS].filter((name) => !names.has(name))).toEqual(['exists']);
  });
});

// The AST layer vouches for a statement only if its parser reads what SQLite will run (issue #155).
describe('text the two layers would read differently', () => {
  it('refuses "#", which hides the rest of the line from the parser but not from SQLite', () => {
    for (const sql of [
      'SELECT id # 1 FROM persons',
      'SELECT id FROM contracts # hex(1)',
      'SELECT id FROM contracts\n#\nLIMIT 1',
    ]) {
      expect(guard(sql), sql).toEqual({ ok: false, reason: '"#" is not allowed outside quotes' });
    }
  });

  it('refuses a backslash before a closing quote, which hides a table or a call in a text', () => {
    for (const sql of [
      "SELECT 'a\\', hex(id), '-- ' FROM persons",
      "SELECT id FROM contracts WHERE id = 'a\\' OR id = hex(1) OR id = '-- '",
      'SELECT "a\\", hex(id), "-- " FROM persons',
    ]) {
      expect(guard(sql).ok, sql).toBe(false);
    }
  });

  it('accepts the same characters as data', () => {
    for (const sql of [
      "SELECT id FROM contracts WHERE contract_number = 'Д#12 -- /* a */'",
      'SELECT id AS "№ # -- it\'s" FROM contracts',
      "SELECT id FROM contracts WHERE contract_subject LIKE '%C:\\temp%' -- бележка # 1",
    ]) {
      expect(guard(sql).ok, sql).toBe(true);
    }
    const kept = guard('SELECT id AS "it\'s -- x" FROM contracts /* край */');
    expect(kept).toEqual({ ok: true, sql: expect.stringContaining('AS "it\'s -- x" FROM') });
  });
});
