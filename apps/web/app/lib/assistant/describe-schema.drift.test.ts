import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CANONICAL_QUERIES,
  DATA_TRAPS,
  PUBLIC_FIELDS,
  publicProjection,
  TABLES,
  type PublicTable,
  type TableDoc,
} from './describe-schema';

// The dictionary is handed to the model in every prompt, so a column it names but the database does
// not have becomes SQL that fails at run time. This suite applies ALL migrations to an in-memory
// SQLite and checks every name in the dictionary against the result: a migration that drops or renames
// a listed column, or a typo in the dictionary, is a red build. It proves that what is named exists —
// not that a note is accurate, nor that a new column has been described.

let db: DatabaseSync;

beforeAll(() => {
  db = new DatabaseSync(':memory:');
  const migrations = resolve(import.meta.dirname, '../../../../../packages/db/migrations');
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    db.exec(readFileSync(resolve(migrations, file), 'utf8'));
  }
});

afterAll(() => db.close());

function realTables(): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all();
  return new Set(rows.map((row) => String(row.name)));
}

function realColumns(table: string): Set<string> {
  const rows = db.prepare('SELECT name FROM pragma_table_info(?)').all(table);
  return new Set(rows.map((row) => String(row.name)));
}

/**
 * The columns a dictionary entry names: the leading identifier of each top-level comma-separated
 * segment. Notes in parentheses are skipped, as is the `…` ellipsis. Quoted and non-ASCII names are
 * kept — SQLite allows both, and skipping one would exempt it from the check.
 */
function namedColumns(columns: string): string[] {
  const segments = [''];
  let depth = 0;
  for (const ch of columns) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) segments.push('');
    else segments[segments.length - 1] += ch;
    if (depth < 0) break;
  }
  // After an unclosed '(' no further comma is top-level, so the rest of the entry would go unchecked.
  if (depth !== 0) throw new Error(`unbalanced parentheses in dictionary columns: ${columns}`);
  return segments
    .map((segment) => /^["'`[]?([\p{L}_][\p{L}\p{N}_]*)/u.exec(segment.trim())?.[1])
    .filter((name): name is string => name !== undefined);
}

function phantomColumns(tables: Pick<TableDoc, 'name' | 'columns'>[]): string[] {
  return tables.flatMap(({ name, columns }) => {
    const real = realColumns(name);
    return namedColumns(columns)
      .filter((column) => !real.has(column))
      .map((column) => `${name}.${column}`);
  });
}

/** The tables referenced as `→table` or `→table.column`. */
function arrowTargets(text: string): string[] {
  return [...text.matchAll(/→([\p{L}_][\p{L}\p{N}_]*)/gu)].map((match) => match[1]!);
}

/** `table.column` mentions in prose, for the tables of the dictionary. */
function phantomMentions(text: string): string[] {
  const tables = new Set<string>(TABLES.map((table) => table.name));
  return [...text.matchAll(/([a-z_]+)\.([a-z_]+)/g)]
    .filter(([, table, column]) => tables.has(table!) && !realColumns(table!).has(column!))
    .map(([mention]) => mention);
}

describe('describe_schema against the migrated schema', () => {
  it('names only existing tables', () => {
    const real = realTables();
    expect(TABLES.map((table) => table.name).filter((name) => !real.has(name))).toEqual([]);
  });

  it('names only existing columns', () => {
    expect(TABLES.flatMap((table) => namedColumns(table.columns)).length).toBeGreaterThan(100);
    expect(phantomColumns(TABLES)).toEqual([]);
  });

  it('names every table and every field that a query can read, and no other', () => {
    expect(
      Object.fromEntries(TABLES.map((table) => [table.name, namedColumns(table.columns)])),
    ).toEqual(PUBLIC_FIELDS);
  });

  it('gives every field its own name in the projection that stands for the table', () => {
    for (const table of Object.keys(PUBLIC_FIELDS) as PublicTable[]) {
      const names = db
        .prepare(publicProjection(table))
        .columns()
        .map((column) => column.name);
      expect(names, table).toEqual([...PUBLIC_FIELDS[table]]);
    }
  });

  it('points →references at existing tables', () => {
    const real = realTables();
    const targets = TABLES.flatMap((table) => arrowTargets(table.columns));
    expect(targets).toContain('tenders');
    expect(targets.filter((target) => !real.has(target))).toEqual([]);
  });

  it('mentions only existing columns in the rules and the notes', () => {
    const prose = [...DATA_TRAPS, ...TABLES.map((table) => table.columns)].join('\n');
    expect(prose).toContain('contracts.amount_eur');
    expect(phantomMentions(prose)).toEqual([]);
  });

  it('gives example queries that compile', () => {
    for (const { intent, sql } of CANONICAL_QUERIES) {
      expect(() => db.prepare(`EXPLAIN ${sql}`).all(), intent).not.toThrow();
    }
  });
});

describe('the check itself', () => {
  it('reports one invented column added to the real dictionary', () => {
    const drifted = TABLES.map((table) =>
      table.name === 'contracts' ? { ...table, columns: `${table.columns}, amount_bgn` } : table,
    );
    expect(phantomColumns(drifted)).toEqual(['contracts.amount_bgn']);
    expect(phantomMentions('сумирай `contracts.amount_bgn`')).toEqual(['contracts.amount_bgn']);
  });

  it('skips notes and the ellipsis, and keeps quoted and non-ASCII names', () => {
    expect(
      namedColumns(
        "amount (за показване, в currency), facet ('year'|'eu'), tender_id→tenders, …, \"key\", стойност",
      ),
    ).toEqual(['amount', 'facet', 'tender_id', 'key', 'стойност']);
  });

  it('refuses an entry whose parentheses would hide the columns after them', () => {
    expect(() => namedColumns('id, amount (за показване, value_delta')).toThrow(/unbalanced/);
    expect(() => namedColumns('id), amount')).toThrow(/unbalanced/);
  });
});
