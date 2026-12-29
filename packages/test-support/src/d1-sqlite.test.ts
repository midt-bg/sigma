/// <reference types="node" />
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { d1FromSqlite } from './d1-sqlite';

let sqlite: DatabaseSync;
let db: D1Database;

beforeEach(() => {
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER NOT NULL)`);
  sqlite.exec(`INSERT INTO t (id, n) VALUES ('a', 1), ('b', 2)`);
  db = d1FromSqlite(sqlite);
});

describe('d1FromSqlite', () => {
  it('runs real SQL for all(), in the real order', async () => {
    const { results, success } = await db.prepare('SELECT id FROM t ORDER BY n DESC').all();
    expect(results).toEqual([{ id: 'b' }, { id: 'a' }]);
    expect(success).toBe(true);
  });

  it('binds parameters positionally', async () => {
    const { results } = await db.prepare('SELECT id FROM t WHERE n > ?').bind(1).all();
    expect(results).toEqual([{ id: 'b' }]);
  });

  it('returns the first row, or null when the query matches nothing', async () => {
    await expect(db.prepare('SELECT n FROM t WHERE id = ?').bind('a').first()).resolves.toEqual({
      n: 1,
    });
    await expect(db.prepare('SELECT n FROM t WHERE id = ?').bind('zz').first()).resolves.toBeNull();
  });

  it('writes through run()', async () => {
    await db.prepare('INSERT INTO t (id, n) VALUES (?, ?)').bind('c', 3).run();
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 3 });
  });

  it('leaves a bound statement reusable — bind() returns a new statement, not a mutated one', async () => {
    const stmt = db.prepare('SELECT id FROM t WHERE n = ?');
    const one = await stmt.bind(1).all();
    const two = await stmt.bind(2).all();
    expect(one.results).toEqual([{ id: 'a' }]);
    expect(two.results).toEqual([{ id: 'b' }]);
  });

  it('applies every statement of a batch', async () => {
    await db.batch([
      db.prepare(`INSERT INTO t (id, n) VALUES ('c', 3)`),
      db.prepare(`INSERT INTO t (id, n) VALUES ('d', 4)`),
    ]);
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 4 });
  });

  it('returns the rows of the reads in a batch, in order and with its earlier writes', async () => {
    const out = await db.batch([
      db.prepare('SELECT n FROM t WHERE id = ?').bind('b'),
      db.prepare(`INSERT INTO t (id, n) VALUES ('c', 3)`),
      db.prepare('SELECT COUNT(*) AS n FROM t'),
    ]);
    expect(out.map((r) => r.results)).toEqual([[{ n: 2 }], [], [{ n: 3 }]]);
  });

  it('rolls the whole batch back when one statement fails, like D1', async () => {
    // The reason batch() opens a transaction at all: a half-applied batch would leave the fixture in
    // a state no production path can produce, and the test that met it would be debugging a ghost.
    await expect(
      db.batch([
        db.prepare(`INSERT INTO t (id, n) VALUES ('c', 3)`),
        db.prepare(`INSERT INTO t (id, n) VALUES ('a', 9)`), // duplicate primary key
      ]),
    ).rejects.toThrow();
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 2 });
  });

  it('carries the keys a real D1Result always has, on all(), run() and batch() alike', async () => {
    // The cast to D1Database hides a missing key: a reader gets `undefined` from the facade where
    // real D1 hands back `[]` or `{}`.
    expect(await db.prepare('SELECT id FROM t').all()).toMatchObject({ success: true, meta: {} });
    expect(await db.prepare("INSERT INTO t VALUES ('c', 3)").run()).toEqual({
      results: [],
      success: true,
      meta: {},
    });
    expect(await db.batch([db.prepare("INSERT INTO t VALUES ('d', 4)")])).toEqual([
      { results: [], success: true, meta: {} },
    ]);
  });

  it('reports one success per batched statement', async () => {
    const out = await db.batch([db.prepare(`INSERT INTO t (id, n) VALUES ('c', 3)`)]);
    expect(out).toEqual([{ results: [], success: true, meta: {} }]);
  });

  it('rejects a LIKE or GLOB pattern over 50 bytes, as D1 does, and matches shorter ones like SQLite', async () => {
    const long = `%:${'a'.repeat(49)}`;
    for (const sql of ['SELECT id FROM t WHERE id LIKE ?', 'SELECT id FROM t WHERE id GLOB ?'])
      await expect(db.prepare(sql).bind(long).all()).rejects.toThrow(
        'LIKE or GLOB pattern too complex',
      );
    const ids = async (sql: string, ...bound: string[]) =>
      (
        await db
          .prepare(sql)
          .bind(...bound)
          .all<{ id: string }>()
      ).results.map((r) => r.id);
    await expect(ids('SELECT id FROM t WHERE id LIKE ?', 'A%')).resolves.toEqual(['a']);
    await expect(ids("SELECT id FROM t WHERE id || '_' LIKE ? ESCAPE '!'", 'b!_')).resolves.toEqual(
      ['b'],
    );
    await expect(ids('SELECT id FROM t WHERE id GLOB ?', 'A*')).resolves.toEqual([]);
    await expect(ids('SELECT id FROM t WHERE id LIKE NULL')).resolves.toEqual([]);
    await expect(ids('SELECT id FROM t WHERE id NOT LIKE ? ORDER BY id', 'a')).resolves.toEqual([
      'b',
    ]);
  });
});
