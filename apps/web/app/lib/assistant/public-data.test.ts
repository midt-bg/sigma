import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { d1FromSqlite } from '@sigma/test-support';

import { PUBLIC_FIELDS, SEARCH_KINDS, type PublicTable } from './describe-schema';
import { runTool, type ToolContext } from './tools';

// What reaches the outside service that runs the model: the whole path of run_sql against the real schema, in
// which every field that is not public holds the word SECRET.
let db: DatabaseSync;
const TABLES = Object.keys(PUBLIC_FIELDS) as PublicTable[];

beforeAll(() => {
  db = new DatabaseSync(':memory:');
  const migrations = resolve(import.meta.dirname, '../../../../../packages/db/migrations');
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith('.sql'))
    .sort())
    db.exec(readFileSync(resolve(migrations, file), 'utf8'));
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON;');
  for (const table of [...TABLES.filter((name) => name !== 'search_index'), 'parties']) {
    const open: readonly string[] = PUBLIC_FIELDS[table as PublicTable] ?? [];
    const columns = db.prepare(`PRAGMA table_xinfo(${table})`).all();
    // A generated column takes its value from the others.
    const own = columns.filter((column) => column.hidden === 0);
    db.exec(`DELETE FROM ${table}`);
    db.prepare(
      `INSERT INTO ${table} (${own.map((column) => column.name).join(', ')}) VALUES (${own.map(() => '?').join(', ')})`,
    ).run(
      ...own.map((column) => {
        // The number of the row takes no text.
        const rowid = column.pk === 1 && column.type === 'INTEGER';
        if (!open.includes(String(column.name)) && !rowid) return 'SECRET';
        return /INT|REAL|NUM/i.test(String(column.type)) ? 1 : 'x';
      }),
    );
  }
  const row = db.prepare(
    'INSERT INTO search_index (kind, ref, title, ident, subtitle, amount) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const kind of SEARCH_KINDS) row.run(kind, `${kind}:1`, `Тест ${kind}`, '1', '', 1);
  for (const kind of ['person', 'official', 'new_kind'])
    row.run(kind, 'SECRET', 'SECRET', 'SECRET', 'SECRET', 1);
});
afterAll(() => db.close());

async function run(sql: string) {
  const context: ToolContext = { db: d1FromSqlite(db), results: [], rowsRead: 0 };
  return { answer: await runTool('run_sql', { sql }, context), result: context.results[0] };
}

describe('what a query of the model can read', () => {
  it.each(TABLES)(
    'gives the public fields of %s and nothing else, however it is asked',
    async (table) => {
      for (const sql of [
        `SELECT * FROM ${table}`,
        `SELECT t.* FROM ${table} t`,
        `SELECT * FROM ${table.toUpperCase()} AS t`,
        `WITH x AS (SELECT * FROM ${table}) SELECT * FROM x`,
        `SELECT * FROM (SELECT * FROM ${table}) y`,
        `SELECT * FROM ${table} UNION SELECT * FROM ${table}`,
      ]) {
        const { answer, result } = await run(sql);
        expect(result?.columns, `${sql}\n${answer}`).toEqual([...PUBLIC_FIELDS[table]]);
        expect(result!.rows.length, sql).toBeGreaterThan(0);
        expect(answer).not.toContain('SECRET');
      }
    },
  );

  it('refuses every other field by name', async () => {
    let refused = 0;
    for (const table of TABLES) {
      const open: readonly string[] = PUBLIC_FIELDS[table];
      for (const { name } of db.prepare(`PRAGMA table_info(${table})`).all()) {
        if (open.includes(String(name))) continue;
        refused += 1;
        for (const sql of [
          `SELECT ${name} FROM ${table}`,
          `SELECT t.${name} AS v FROM ${table} t`,
          `SELECT 1 AS v FROM ${table} WHERE ${name} = 'SECRET'`,
        ]) {
          const { answer, result } = await run(sql);
          expect(result, sql).toBeUndefined();
          expect(answer, sql).toMatch(/Грешка при изпълнение|отхвърлена/);
        }
      }
    }
    expect(refused).toBeGreaterThan(50);
  });

  it.each(['contact_email', 'contact_phone', 'address'])(
    'knows no %s of anybody',
    async (field) => {
      for (const table of ['authorities', 'bidders']) {
        expect(db.prepare(`SELECT ${field} FROM ${table}`).get()).toEqual({ [field]: 'SECRET' });
        expect((await run(`SELECT ${field} FROM ${table}`)).result).toBeUndefined();
      }
    },
  );

  it('has no table of the parties, with their contacts and street addresses', async () => {
    expect(db.prepare('SELECT COUNT(*) AS n FROM parties').get()).toEqual({ n: 1 });
    for (const sql of [
      'SELECT * FROM parties',
      'SELECT * FROM main.parties',
      'WITH x AS (SELECT * FROM parties) SELECT * FROM x',
      'SELECT id FROM authorities UNION SELECT contact_email FROM parties',
      'SELECT (SELECT contact_phone FROM parties) AS v FROM authorities',
    ])
      expect((await run(sql)).answer, sql).toContain('table not allowed');
  });

  it('finds buyers, suppliers and contracts in the search index, and no person', async () => {
    for (const sql of [
      'SELECT kind FROM search_index ORDER BY kind',
      'SELECT s.kind FROM search_index s ORDER BY s.kind',
      "SELECT kind FROM search_index WHERE kind = 'person' OR 1 = 1 ORDER BY kind",
      'WITH x AS (SELECT * FROM search_index) SELECT kind FROM x ORDER BY kind',
      'SELECT kind FROM (SELECT kind FROM search_index) y ORDER BY kind',
    ])
      expect((await run(sql)).result!.rows, sql).toEqual([
        ['authority'],
        ['company'],
        ['contract'],
      ]);
    for (const kind of ['person', 'official'])
      expect((await run(`SELECT * FROM search_index WHERE kind = '${kind}'`)).result!.rows).toEqual(
        [],
      );
    // The same name read with its schema would be the table itself.
    expect((await run('SELECT title FROM main.search_index')).answer).toContain('отхвърлена');
  });

  it('leaves blank the values the site leaves blank as counted twice', async () => {
    db.exec("UPDATE contracts SET value_flag = 'annex_total_suspect', current_value = 777");
    db.exec('UPDATE amendments SET value_suspect = 1, value_after = 777, value_delta = 777');
    expect((await run('SELECT current_value FROM contracts')).result!.rows).toEqual([[null]]);
    expect((await run('SELECT value_after, value_delta FROM amendments')).result!.rows).toEqual([
      [null, null],
    ]);
  });
});

describe('the projections', () => {
  it('leave the indexes of the tables in use', () => {
    const plan = (sql: string) => {
      const handle = d1FromSqlite(db);
      const prepare = vi.spyOn(handle, 'prepare');
      return runTool('run_sql', { sql }, { db: handle, results: [] }).then(() =>
        db
          .prepare(`EXPLAIN QUERY PLAN ${prepare.mock.calls[0]![0]}`)
          .all()
          .map((step) => String(step.detail))
          .join('\n'),
      );
    };
    return Promise.all([
      plan("SELECT name FROM authorities WHERE id = 'x'"),
      plan(
        "SELECT c.id FROM contracts c JOIN tenders t ON t.id = c.tender_id JOIN bidders b ON b.id = c.bidder_id WHERE c.id = 'x'",
      ),
    ]).then((plans) => {
      for (const text of plans) {
        expect(text).toContain('SEARCH');
        expect(text).not.toMatch(/SCAN|MATERIALIZE/);
      }
    });
  });
});
