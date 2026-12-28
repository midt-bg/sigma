import { describe, expect, it } from 'vitest';
import {
  assertReadOnlySelect,
  capRows,
  CELL_BYTE_CAP,
  enforceLimit,
  MAX_ROWS,
  RESULT_BYTE_CAP,
} from './sql-guard';

describe('assertReadOnlySelect', () => {
  it('accepts a plain SELECT and a WITH…SELECT CTE', () => {
    expect(assertReadOnlySelect('SELECT * FROM contracts').ok).toBe(true);
    expect(assertReadOnlySelect('WITH t AS (SELECT 1 AS n) SELECT n FROM t').ok).toBe(true);
  });

  it('rejects write / DDL / dangerous statements', () => {
    for (const q of [
      'UPDATE contracts SET amount_eur = 0',
      'DELETE FROM contracts',
      'DROP TABLE contracts',
      'INSERT INTO contracts VALUES (1)',
      'PRAGMA table_info(contracts)',
      'ATTACH DATABASE x AS y',
      'CREATE TABLE t (a)',
    ]) {
      expect(assertReadOnlySelect(q).ok, q).toBe(false);
    }
  });

  it('rejects stacked statements even when the first is a SELECT', () => {
    const r = assertReadOnlySelect('SELECT 1; DROP TABLE contracts');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/single statement/);
  });

  it('accepts a semicolon inside a string literal (not a stacked statement, review #80)', () => {
    expect(assertReadOnlySelect("SELECT ';' AS note FROM contracts").ok).toBe(true);
    // a genuine stacked statement that merely contains a quoted ; is still rejected
    expect(assertReadOnlySelect("SELECT ';' AS note FROM contracts; DROP TABLE contracts").ok).toBe(
      false,
    );
  });

  it('treats a doubled-quote escape inside a literal as data (review #80)', () => {
    // SQLite escapes a quote by doubling it: 'O''Brien; Co' is the single value "O'Brien; Co",
    // so the embedded ; must not be read as a statement separator.
    expect(assertReadOnlySelect("SELECT 'O''Brien; Co' AS name FROM contracts").ok).toBe(true);
    // …and a real stacked statement following an escaped-quote literal is still rejected.
    expect(
      assertReadOnlySelect("SELECT 'O''Brien' AS name FROM contracts; DROP TABLE contracts").ok,
    ).toBe(false);
  });

  it('defeats comment-hidden injection (comments stripped before checks)', () => {
    expect(assertReadOnlySelect('SELECT 1 /* ; DROP TABLE contracts */').ok).toBe(true); // comment is inert
    expect(assertReadOnlySelect('SELECT 1; DROP/**/TABLE contracts').ok).toBe(false); // unmasked → rejected
    expect(assertReadOnlySelect('-- harmless\nSELECT 1').ok).toBe(true);
  });

  it('rejects a non-SELECT leading token', () => {
    expect(assertReadOnlySelect('EXPLAIN SELECT 1').ok).toBe(false);
  });

  it('allows the scalar REPLACE() function, still blocks the REPLACE INTO write (review #80)', () => {
    // REPLACE() is a safe read-only string function (e.g. Cyrillic↔Latin normalisation) — it must pass
    // the structural layer (the AST guard then confirms it is a SELECT).
    expect(assertReadOnlySelect("SELECT REPLACE(name, 'а', 'a') AS n FROM bidders").ok).toBe(true);
    // the bare REPLACE INTO write is still rejected — by the leading-token check (only SELECT/WITH lead).
    const w = assertReadOnlySelect('REPLACE INTO contracts VALUES (1)');
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.reason).toMatch(/SELECT or WITH/);
  });

  it('strips comments without corrupting string literals (review #80, follow-up)', () => {
    // A `/* */` or `--` INSIDE a single-quoted literal is data, not a comment: a literal-unaware strip
    // changed `'a/*b*/c'` to `'a c'` (wrong rows) and truncated `'x -- y'` (fail-closed false-deny).
    const a = assertReadOnlySelect("SELECT id FROM bidders WHERE name = 'a/*b*/c'");
    expect(a.ok).toBe(true);
    if (a.ok) expect(a.sql).toContain("'a/*b*/c'");
    const b = assertReadOnlySelect("SELECT 'cost -- est' AS label, id FROM contracts");
    expect(b.ok).toBe(true);
    if (b.ok) expect(b.sql).toContain("'cost -- est'");
    // a REAL trailing line comment is still stripped (single statement, leading SELECT preserved)
    expect(assertReadOnlySelect('SELECT id FROM contracts -- top earners').ok).toBe(true);
  });

  it('rejects an empty or comment-only query', () => {
    const empty = assertReadOnlySelect('');
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.reason).toMatch(/empty/);
    expect(assertReadOnlySelect('   /* nothing */  ').ok).toBe(false);
    expect(assertReadOnlySelect('-- only a comment').ok).toBe(false);
  });

  it('rejects a forbidden keyword hidden inside a single SELECT/WITH statement', () => {
    // A CTE prefix keeps it a single statement that passes the leading-token check, so the cheap
    // whole-word keyword layer (not just the AST guard) has to catch the trailing write.
    const r = assertReadOnlySelect('WITH x AS (SELECT 1 AS n) DELETE FROM contracts');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/forbidden keyword/);
  });

  it('rejects the sqlite_master / sqlite_schema catalog tables', () => {
    const r = assertReadOnlySelect('SELECT name FROM sqlite_master');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/catalog/);
    expect(assertReadOnlySelect('SELECT * FROM sqlite_schema').ok).toBe(false);
  });
});

describe('enforceLimit', () => {
  it('appends a LIMIT when none is present', () => {
    expect(enforceLimit('SELECT * FROM contracts')).toBe(
      `SELECT * FROM contracts LIMIT ${MAX_ROWS}`,
    );
  });
  it('leaves a within-bounds LIMIT untouched', () => {
    expect(enforceLimit('SELECT * FROM contracts LIMIT 10')).toBe(
      'SELECT * FROM contracts LIMIT 10',
    );
  });
  it('clamps an oversized LIMIT', () => {
    expect(enforceLimit('SELECT * FROM contracts LIMIT 999999')).toBe(
      `SELECT * FROM contracts LIMIT ${MAX_ROWS}`,
    );
  });
});

describe('capRows', () => {
  it('returns all rows when under the byte cap', () => {
    const { rows, truncated } = capRows(
      [
        [1, 'a'],
        [2, 'b'],
      ],
      10_000,
    );
    expect(rows).toHaveLength(2);
    expect(truncated).toBe(false);
  });
  it('truncates and flags when the byte budget is exceeded', () => {
    const big = Array.from({ length: 1000 }, (_, i) => [i, 'x'.repeat(100)]);
    const { rows, truncated } = capRows(big, 1024);
    expect(truncated).toBe(true);
    expect(rows.length).toBeLessThan(big.length);
  });
  it('keeps the first row even if it alone exceeds the cap (review #80, ultra #11)', () => {
    const huge = 'x'.repeat(200_000);
    const { rows, truncated } = capRows(
      [
        [1, huge],
        [2, 'b'],
      ],
      1024,
    );
    // First row kept — not dropped to [] (a row:0 ref would then error) — with its text cut to fit, so
    // the rows after it survive too.
    expect(rows).toEqual([
      [1, expect.stringMatching(/^x+ … \[текстът е отрязан\]$/)],
      [2, 'b'],
    ]);
    expect(truncated).toBe(true);
  });

  const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

  it('keeps a result with one oversized cell under the cap and marks the cut (issue #227)', () => {
    const { rows, truncated } = capRows([
      [1, 'ю'.repeat(200_000), 7],
      [2, 'кратко', 8],
    ]);
    expect(truncated).toBe(true);
    expect(rows.map((row) => row[0])).toEqual([1, 2]); // the rows after it are still there
    expect(rows[0]![1]).toMatch(/^ю+ … \[текстът е отрязан\]$/);
    // The note fits in the limit of the cell, and less than one more character would.
    const cellBytes = new TextEncoder().encode(String(rows[0]![1])).length;
    expect(cellBytes).toBeLessThanOrEqual(CELL_BYTE_CAP);
    expect(cellBytes).toBeGreaterThan(CELL_BYTE_CAP - 2);
    expect(rows[1]).toEqual([2, 'кратко', 8]);
    expect(bytes(rows)).toBeLessThanOrEqual(RESULT_BYTE_CAP);
  });

  it('fits a first row made only of long texts, without touching its numbers', () => {
    const row = Array.from({ length: 100 }, (_, i) => (i % 2 ? 1234567.89 + i : '"'.repeat(9000)));
    const { rows, truncated } = capRows([row]);
    expect(truncated).toBe(true);
    expect(bytes(rows)).toBeLessThanOrEqual(RESULT_BYTE_CAP);
    row.forEach((cell, i) => {
      if (typeof cell === 'number') expect(rows[0]![i]).toBe(cell);
      else expect(rows[0]![i]).toMatch(/^"+ … \[текстът е отрязан\]$/);
    });
  });

  it('never splits a character and leaves a cell at the limit whole', () => {
    const whole = 'x'.repeat(CELL_BYTE_CAP);
    expect(capRows([[whole, null, -0.5]])).toEqual({
      rows: [[whole, null, -0.5]],
      truncated: false,
    });
    const [[cut]] = capRows([['x' + '😀'.repeat(CELL_BYTE_CAP)]]).rows as [[string]];
    expect(cut).toMatch(/^x(😀)+ … \[текстът е отрязан\]$/u); // no lone surrogate at the cut
  });
});
