import { expect, it, vi } from 'vitest';
import { recordingD1 } from '@sigma/test-support';
import { getDb } from './readonly-d1';
import { d1OverloadedResponse, isD1Overloaded } from './retrying-d1';

// A blip on one query used to reject the whole loader and render the full-page error boundary. A crawl
// of 220 pages during a weekly declarations run hit it twice, on pages whose loaders had no retry.
// recordingD1 is the double for testing a WRAPPER over D1: it accepts arbitrary SQL and records it.
function flaky(failures: number) {
  let left = failures;
  const tries = { n: 0 };
  const attempt = <T>(value: T): T => {
    tries.n += 1;
    if (left-- > 0) throw new Error('D1_ERROR: network connection lost');
    return value;
  };
  const { db } = recordingD1([
    {
      when: [],
      first: () => attempt({ n: 1 }),
      all: () => attempt([{ n: 1 }]),
      run: () => attempt(undefined),
      raw: () => attempt([[1]]),
      rawColumns: ['n'],
    },
  ]);
  return { db, tries };
}

it('heals a transient fault on every result method, bound or not', async () => {
  const reads: [string, (s: D1PreparedStatement) => Promise<unknown>][] = [
    ['first', (s) => s.first()],
    ['first+column', (s) => s.first('n')],
    ['all', (s) => s.all()],
    ['run', (s) => s.run()],
    ['raw', (s) => s.raw()],
    ['raw+columnNames', (s) => s.raw({ columnNames: true })],
  ];
  for (const [name, read] of reads) {
    const { db, tries } = flaky(2);
    const prepared = getDb({ DB: db }).prepare('SELECT n FROM t WHERE id=?').bind(1);
    await expect(read(prepared), name).resolves.toBeDefined();
    expect(tries.n, name).toBe(3);
  }
});

it('gives up after the bounded attempts and surfaces the real error', async () => {
  const { db, tries } = flaky(99);
  await expect(getDb({ DB: db }).prepare('SELECT 1').all()).rejects.toThrow(
    'D1_ERROR: network connection lost',
  );
  expect(tries.n).toBe(3);
});

// The guard still runs first: a write never reaches the retry, which is what makes re-running safe.
it('refuses a write before any attempt is made', () => {
  const { db, tries } = flaky(0);
  expect(() => getDb({ DB: db }).prepare('DELETE FROM persons')).toThrow();
  expect(tries.n).toBe(0);
});

// A thrown Response is React Router's 404/redirect idiom — intentional control flow, never a transient
// fault — so it must reach the caller on the FIRST throw rather than burn the attempts.
it('passes a thrown Response straight through without retrying', async () => {
  let tries = 0;
  const { db } = recordingD1([
    {
      when: [],
      all: () => {
        tries += 1;
        throw new Response('Not Found', { status: 404 });
      },
    },
  ]);
  await expect(getDb({ DB: db }).prepare('SELECT 1').all()).rejects.toBeInstanceOf(Response);
  expect(tries).toBe(1);
});

// The column names come back ahead of the rows, exactly as D1 returns them.
it('keeps the shape of a raw read with column names', async () => {
  const { db } = flaky(0);
  expect(await getDb({ DB: db }).prepare('SELECT n FROM t').raw({ columnNames: true })).toEqual([
    ['n'],
    [1],
  ]);
});

// A batch is one read: repeating only the statement that failed would mix the data of two moments.
it('repeats a batch whole, and ends it at once when D1 is overloaded', async () => {
  const seen: number[] = [];
  const batches: string[][] = [];
  const failures = ['D1_ERROR: network connection lost'];
  const { db } = recordingD1([{ when: [], all: [{ n: 1 }] }]);
  const batch = db.batch.bind(db);
  db.batch = <T>(statements: D1PreparedStatement[]) => {
    batches.push(statements.map(() => 'read'));
    const failure = failures.shift();
    return failure ? Promise.reject(new Error(failure)) : batch<T>(statements);
  };
  const reader = getDb({ DB: db }, (_, attempt) => seen.push(attempt));
  const reads = [reader.prepare('SELECT 1'), reader.prepare('SELECT n FROM t WHERE id=?').bind(1)];
  const answers = await reader.batch(reads);
  expect(answers.map((answer) => answer.results)).toEqual([[{ n: 1 }], [{ n: 1 }]]);
  expect(batches).toEqual([
    ['read', 'read'],
    ['read', 'read'],
  ]);
  expect(seen).toEqual([1]);

  failures.push('D1_ERROR: D1 DB is overloaded. Requests queued for too long.');
  const refusal: unknown = await reader.batch(reads).catch((error: unknown) => error);
  expect((refusal as Response).status).toBe(503);
  expect(batches).toHaveLength(3);
});

// Workers can reject with something that is not an Error. The warning must still name it rather than
// read „undefined", and the retry must go on regardless.
it('logs a non-Error rejection as it is and keeps retrying', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let left = 1;
  const { db } = recordingD1([
    {
      when: [],
      all: () => {
        if (left-- > 0) throw 'D1_ERROR: dropped';
        return [{ n: 1 }];
      },
    },
  ]);
  await expect(getDb({ DB: db }).prepare('SELECT 1').all()).resolves.toBeDefined();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('attempt 1/3'), 'D1_ERROR: dropped');
  warn.mockRestore();
});

// D1 quotes the SQL in its message, so a caller whose SQL is private takes over the line altogether.
it('hands each failed attempt to the caller instead of warning, bound or not', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const seen: [string, number][] = [];
  const { db } = flaky(2);
  const reader = getDb({ DB: db }, (error, attempt) => seen.push([String(error), attempt]));
  await expect(reader.prepare('SELECT n FROM t WHERE id=?').bind(1).all()).resolves.toBeDefined();
  expect(seen).toEqual([
    ['Error: D1_ERROR: network connection lost', 1],
    ['Error: D1_ERROR: network connection lost', 2],
  ]);
  expect(warn).not.toHaveBeenCalled();
  warn.mockRestore();
});

// D1's back-pressure is not a blip: repeating the scan lengthens the queue that caused it. The request
// ends on the first refusal, as the 503 the router renders — on every attempt, the last one included.
it('turns an overloaded D1 into a 503 at once instead of asking again', async () => {
  for (const failuresBeforeOverload of [0, 2]) {
    let tries = 0;
    const { db } = recordingD1([
      {
        when: [],
        all: () => {
          tries += 1;
          if (tries <= failuresBeforeOverload) throw new Error('D1_ERROR: network connection lost');
          throw new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.');
        },
      },
    ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const refusal = await getDb({ DB: db })
      .prepare('SELECT 1')
      .all()
      .then(
        () => null,
        (error: unknown) => error,
      );
    warn.mockRestore();
    expect(refusal).toBeInstanceOf(Response);
    expect((refusal as Response).status).toBe(503);
    expect(tries).toBe(failuresBeforeOverload + 1);
  }
});

it('tells D1 back-pressure from a transient fault, whatever was thrown', () => {
  expect(
    isD1Overloaded(new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.')),
  ).toBe(true);
  expect(isD1Overloaded('D1_ERROR: Requests queued for too long')).toBe(true);
  expect(isD1Overloaded(new Error('D1_ERROR: network connection lost'))).toBe(false);
  expect(d1OverloadedResponse().status).toBe(503);
});
