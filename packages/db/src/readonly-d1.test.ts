import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { d1FromSqlite, recordingD1, type FakeD1Call } from '@sigma/test-support';
import { getDb, readonlyD1 } from './readonly-d1';

// A recording D1 that answers anything and logs every statement: readonlyD1 is a *wrapper*, so what
// is under test is which calls reach the handle underneath and with what SQL — not what comes back.
// The canned row is there so the passthrough tests have something to compare.
function fakeDb(): { db: D1Database; calls: FakeD1Call[] } {
  const fake = recordingD1([{ when: [], all: [{ id: 'c:1' }], first: { id: 'c:1' } }]);
  return { db: fake.db, calls: fake.calls };
}

describe('readonlyD1 — write rejection', () => {
  it('throws a read-only error when prepare() gets a write', () => {
    const { db } = fakeDb();
    expect(() => readonlyD1(db).prepare('DELETE FROM contracts')).toThrow(/read-only/i);
  });

  it('does not reach the underlying prepare() when rejecting a write (fail-closed before delegation)', () => {
    const { db, calls } = fakeDb();
    expect(() => readonlyD1(db).prepare('DROP TABLE contracts')).toThrow(/read-only/i);
    expect(calls).toEqual([]);
  });
});

describe('readonlyD1 — read passthrough', () => {
  it('delegates a SELECT to the underlying prepare with the exact SQL', () => {
    const { db, calls } = fakeDb();
    readonlyD1(db).prepare('SELECT id FROM contracts');
    expect(calls).toEqual([{ sql: 'SELECT id FROM contracts', binds: [], via: 'prepare' }]);
  });

  it('returns rows identical to the unwrapped handle for .all()', async () => {
    const { db } = fakeDb();
    const rows = await readonlyD1(db).prepare('SELECT id FROM contracts').all();
    expect(rows).toEqual({ results: [{ id: 'c:1' }], success: true, meta: {} });
  });

  it('returns the row identical to the unwrapped handle for .first()', async () => {
    const { db } = fakeDb();
    const row = await readonlyD1(db).prepare('SELECT id FROM contracts').first();
    expect(row).toEqual({ id: 'c:1' });
  });

  it('passes .bind() args through to the underlying statement unchanged', () => {
    const { db, calls } = fakeDb();
    readonlyD1(db).prepare('SELECT id FROM contracts WHERE id = ?').bind('c:1');
    expect(calls).toEqual([
      { sql: 'SELECT id FROM contracts WHERE id = ?', binds: ['c:1'], via: 'prepare' },
    ]);
  });
});

describe('readonlyD1 — exec (multi-statement)', () => {
  it('allows a read-only multi-statement exec', async () => {
    const { db, calls } = fakeDb();
    await readonlyD1(db).exec('SELECT 1; SELECT 2;');
    expect(calls).toEqual([{ sql: 'SELECT 1; SELECT 2;', binds: [], via: 'exec' }]);
  });

  it('throws when the second statement in exec writes', () => {
    const { db } = fakeDb();
    expect(() => readonlyD1(db).exec('SELECT 1; DELETE FROM contracts;')).toThrow(/read-only/i);
  });

  it('throws when the first statement in exec writes even if the second reads', () => {
    const { db } = fakeDb();
    expect(() => readonlyD1(db).exec('DELETE FROM contracts; SELECT 1;')).toThrow(/read-only/i);
  });
});

describe('readonlyD1 — batch', () => {
  it('sends the reads it prepared, bound or not, as one batch of the underlying statements', async () => {
    const { db, calls } = fakeDb();
    const handle = readonlyD1(db);
    const results = await handle.batch([
      handle.prepare('SELECT id FROM contracts'),
      handle.prepare('SELECT id FROM contracts WHERE id = ?').bind('c:1'),
    ]);
    expect(results.map((r) => r.results)).toEqual([[{ id: 'c:1' }], [{ id: 'c:1' }]]);
    expect(calls.filter((call) => call.via === 'batch').map((call) => call.sql)).toEqual([
      'SELECT id FROM contracts',
      'SELECT id FROM contracts WHERE id = ?',
    ]);
  });

  it('refuses the whole batch when one statement was not prepared by a read-only handle', () => {
    const { db, calls } = fakeDb();
    const handle = readonlyD1(db);
    const read = handle.prepare('SELECT id FROM contracts');
    const write = db.prepare('DELETE FROM contracts');
    expect(() => handle.batch([read, write])).toThrow(/read-only/i);
    expect(calls.filter((call) => call.via === 'batch')).toEqual([]);
  });

  // D1 runs the SQL of a statement on the database of the batch, whichever one it was prepared from.
  describe('over two databases', () => {
    function database(n: number) {
      const sqlite = new DatabaseSync(':memory:');
      sqlite.exec(`CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (${n})`);
      const db = d1FromSqlite(sqlite);
      const batches: number[] = [];
      const batch = db.batch.bind(db);
      db.batch = <T>(statements: D1PreparedStatement[]) => {
        batches.push(statements.length);
        return batch<T>(statements);
      };
      return { db, batches };
    }
    const unbound = (handle: D1Database) => handle.prepare('SELECT n FROM t');
    const bound = (handle: D1Database) => handle.prepare('SELECT n FROM t WHERE n > ?').bind(0);

    it.each([
      ['unbound', unbound],
      ['bound', bound],
    ])('refuses a statement of the other one, %s, and runs nothing', async (_, read) => {
      const [a, b] = [database(1), database(2)];
      const [handleA, handleB] = [readonlyD1(a.db), readonlyD1(b.db)];
      const foreign = read(handleA);
      expect((await foreign.all()).results).toEqual([{ n: 1 }]);
      expect(() => handleB.batch([foreign])).toThrow(/same database/);
      expect(() => handleB.batch([read(handleB), foreign])).toThrow(/same database/);
      expect([a.batches, b.batches]).toEqual([[], []]);
    });

    it('takes its own, bound or not, also from another handle over the same database', async () => {
      const { db, batches } = database(2);
      const [handle, other] = [readonlyD1(db), readonlyD1(db)];
      const answers = await handle.batch([unbound(handle), bound(handle), bound(other)]);
      expect(answers.map((answer) => answer.results)).toEqual([[{ n: 2 }], [{ n: 2 }], [{ n: 2 }]]);
      expect(batches).toEqual([3]);
    });
  });
});

describe('readonlyD1 — disabled write-capable methods', () => {
  it('throws on dump()', () => {
    const { db } = fakeDb();
    expect(() => readonlyD1(db).dump()).toThrow(/read-only/i);
  });

  it('throws on withSession()', () => {
    const { db } = fakeDb();
    expect(() => readonlyD1(db).withSession()).toThrow(/read-only/i);
  });
});

describe("getDb — the web worker's single D1 chokepoint", () => {
  it('hands back a guarded handle, never the raw write-capable binding', () => {
    // Web reads D1 only through getDb(env). Returning env.DB itself — or any handle that forwards a
    // write — would put the raw binding back in the request path and undo #199 without failing a test.
    const { db, calls } = fakeDb();
    const handle = getDb({ DB: db });

    expect(handle).not.toBe(db);
    expect(() => handle.prepare('DELETE FROM contracts')).toThrow(/read-only/i);
    expect(() => handle.withSession()).toThrow(/read-only/i);
    expect(calls).toEqual([]); // nothing reached the underlying binding

    handle.prepare('SELECT 1');
    expect(calls).toEqual([{ sql: 'SELECT 1', binds: [], via: 'prepare' }]); // reads pass through
  });
});
