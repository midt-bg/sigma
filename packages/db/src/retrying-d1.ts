// Transient-fault retry for the web runtime's D1 reads.
//
// D1, like any networked store, occasionally throws a blip — a dropped connection, a momentary internal
// error, a brief timeout — and it is far likelier while a bulk job is writing to the same database. One
// such blip on any single query rejected the whole loader and rendered the full-page error boundary. A
// crawl of 220 pages during a weekly declarations run hit it twice, on two pages whose loaders had no
// retry of their own.
//
// It lives HERE rather than in each loader because the retry must never be something a new route can
// forget: `readonlyD1` is the single handle web reads D1 through. It is also only safe here — every
// statement this wrapper can see has already passed `assertReadOnly`, so re-running one has no side
// effect whatsoever. A loader-level wrapper has to argue that case per call site; this one cannot be
// wrong about it.

const BACKOFF_MS = [50, 150];

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// D1's own back-pressure: it is queueing more than it can serve. That is not a blip, and repeating the
// query only lengthens the queue — with a loader's retry wrapped around this one, a single page asked the
// same scan up to nine times while a crawler held the database overloaded (28.09.2026). So the request
// ends at once, as a 503 the router renders and a crawler reads as „come back later", never as a 500.
const OVERLOADED = /D1 DB is overloaded|Requests queued for too long/;

/** D1 refused the query because it is overloaded: back-pressure, not a transient fault to retry. */
export function isD1Overloaded(error: unknown): boolean {
  return OVERLOADED.test(error instanceof Error ? error.message : String(error));
}

/** The 503 an overloaded D1 becomes; `Retry-After` is set on the way out (workers/app.ts). */
export function d1OverloadedResponse(): Response {
  return new Response('D1 is overloaded', { status: 503, statusText: 'Service Unavailable' });
}

/** Told about each failed attempt that is about to be repeated; `attempt` counts from 1. */
export type RetryLogger = (error: unknown, attempt: number) => void;

const logRetry: RetryLogger = (error, attempt) =>
  console.warn(
    `[retryingD1] read failed (attempt ${attempt}/${BACKOFF_MS.length + 1}), retrying:`,
    error instanceof Error ? error.message : error,
  );

async function withRetry<T>(run: () => Promise<T>, onRetry: RetryLogger): Promise<T> {
  for (const [i, backoff] of BACKOFF_MS.entries()) {
    try {
      return await run();
    } catch (error) {
      // A thrown Response is React Router's 404/redirect idiom, never a transient fault. Nothing below
      // D1 throws one, but re-throwing keeps that true if a future caller passes one through.
      if (error instanceof Response) throw error;
      if (isD1Overloaded(error)) throw d1OverloadedResponse();
      onRetry(error, i + 1);
      await delay(backoff);
    }
  }
  // The last attempt is deliberately outside the loop: its error is the one the caller must see.
  try {
    return await run();
  } catch (error) {
    if (isD1Overloaded(error)) throw d1OverloadedResponse();
    throw error;
  }
}

/** A prepared SELECT whose result methods survive a transient fault. `bind()` keeps the wrapper, so it
 *  makes no difference whether a caller binds before reading, and the database `stmt` was prepared from. */
class RetryingStatement implements D1PreparedStatement {
  constructor(
    readonly db: D1Database,
    readonly stmt: D1PreparedStatement,
    private readonly onRetry: RetryLogger,
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new RetryingStatement(this.db, this.stmt.bind(...values), this.onRetry);
  }

  first<T = unknown>(colName: string): Promise<T | null>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  first<T>(colName?: string): Promise<T | null> {
    return withRetry(
      () =>
        colName === undefined
          ? (this.stmt.first<T>() as Promise<T | null>)
          : (this.stmt.first<T>(colName) as Promise<T | null>),
      this.onRetry,
    );
  }

  run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return withRetry(() => this.stmt.run<T>(), this.onRetry);
  }

  all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return withRetry(() => this.stmt.all<T>(), this.onRetry);
  }

  // Nothing in web reads through .raw() today; it is here because the interface has it, and it retries
  // like the rest so that stays true if something starts to. The options object is forwarded as given —
  // the cast satisfies both overloads at once, it does not change what is passed.
  raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
  raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  raw<T>(options?: { columnNames?: boolean }) {
    return withRetry(
      () => this.stmt.raw<T>(options as { columnNames: true }),
      this.onRetry,
    ) as Promise<[string[], ...T[]]> & Promise<T[]>;
  }
}

/** `query`, which the caller has checked is a SELECT, prepared from `db`. */
export function retryingStatement(
  db: D1Database,
  query: string,
  onRetry: RetryLogger = logRetry,
): D1PreparedStatement {
  return new RetryingStatement(db, db.prepare(query), onRetry);
}

/**
 * Several SELECTs in one D1 batch. A batch is one transaction, so they all see the same data, whatever is written
 * meanwhile; for the same reason a fault repeats the whole batch and never one statement of it. The batch is
 * refused, before any of it runs, when a statement is not of `retryingStatement` (it did not pass
 * `assertReadOnly`, and its SQL cannot be read back) or was prepared from another database than `db`, whose
 * batch would run it on `db` all the same.
 */
export function retryingBatch<T>(
  db: D1Database,
  statements: D1PreparedStatement[],
  onRetry: RetryLogger = logRetry,
): Promise<D1Result<T>[]> {
  const checked = statements.map((statement) => {
    if (!(statement instanceof RetryingStatement) || statement.db !== db)
      throw new Error(
        '@sigma/db: a read-only batch() takes only statements that a read-only handle of the same database prepared',
      );
    return statement.stmt;
  });
  return withRetry(() => db.batch<T>(checked), onRetry);
}
