// The budget of paid model calls that all clients and all isolates share (issue #135). The per-IP limiter
// bounds one visitor; this bounds the bill and the provider's per-minute quota.
//
// The count is one small object a day in the assistant's own R2 bucket, changed only by a conditional
// write: R2 is strongly consistent, so of several isolates that read the same count one succeeds and the
// others read again. It outlives deploys and restarts, and needs no new binding. The price is one read and
// one write per model call, and a limit: R2 takes about one write a second to the same object, which is some
// 60 calls a minute if they come evenly. It fails a write that comes sooner, and that call is refused, so even
// two calls in the same second can cost one of them (README.md has the figures). It has to move to a
// Durable Object before the assistant is opened to the public.
//
// Embeddings (Workers AI) have a count of their own under the same limits. In the count of the model they would
// come within the same second as the question they are for, and R2 would refuse the question.
//
// The bucket also is for reports: a route that serves them must allow only their own prefix.
//
// Fails closed: no cap, a cap that is not a positive number, no bucket, a damaged count or a bucket that keeps failing all refuse the call. A call
// is counted before it is made, and again if the day or the minute ended while it was being counted, so a
// crash or a slow bucket can only overcount. A write that fails or times out may still have counted the
// call, so it is not repeated: the call is refused at once and wastes at most one place in a period.

import { limitSetting, positiveInteger } from './limit-setting';

export interface ModelQuotaEnv {
  REPORTS?: Pick<R2Bucket, 'get' | 'put'>;
  /** Model calls allowed per UTC day, for the whole site. The owner's decision, so it has no default. */
  BGGPT_DAILY_CALLS?: string;
  /** Model calls allowed per minute, for the whole site: the provider's quota. 120 when absent. */
  BGGPT_RATE_LIMIT_RPM?: string;
}

const DEFAULT_RPM = 120;
const MAX_ATTEMPTS = 6;
const FIRST_WAIT_MS = 100;
const BUCKET_TIMEOUT_MS = 2_000; // for each read or write; R2 sets no deadline of its own

/** The reasons are also log codes (log-safety.ts). */
type Refusal = 'quota_unset' | 'quota_day_spent' | 'quota_minute_spent' | 'quota_unavailable';

export class ModelQuotaError extends Error {
  override readonly name = 'ModelQuotaError';
  constructor(
    readonly reason: Refusal,
    cause?: unknown,
  ) {
    super(reason, { cause });
  }
}

/** The limits, or undefined when one is missing or damaged. */
function limitsOf(env: ModelQuotaEnv) {
  const daily = positiveInteger(env.BGGPT_DAILY_CALLS);
  const perMinute = limitSetting(env.BGGPT_RATE_LIMIT_RPM, DEFAULT_RPM);
  return daily && perMinute && env.REPORTS ? { daily, perMinute, bucket: env.REPORTS } : undefined;
}

/** Whether the paid route may start at all: the limits are valid and there is a place to count. */
export function hasModelQuota(env: ModelQuotaEnv): boolean {
  return limitsOf(env) !== undefined;
}

interface Count {
  calls: number;
  minute: string; // the latest minute with a call, "2031-02-03T04:05"
  minuteCalls: number;
}

/** Only a count that this module can have written that day. */
function parseCount(text: string, day: string): Count {
  const { calls, minute, minuteCalls } = JSON.parse(text) as Count;
  const valid =
    Number.isSafeInteger(calls) &&
    Number.isSafeInteger(minuteCalls) &&
    1 <= minuteCalls &&
    minuteCalls <= calls &&
    typeof minute === 'string' &&
    minute.startsWith(`${day}T`) &&
    /^T([01]\d|2[0-3]):[0-5]\d$/.test(minute.slice(day.length));
  if (!valid) throw new Error('model quota: malformed count');
  return { calls, minute, minuteCalls };
}

/** The current UTC minute, which begins with the day: "2031-02-03T04:05". */
const currentMinute = () => new Date().toISOString().slice(0, 16);

/** Resolves after `ms`; rejects as soon as `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

/** What `work` gives, unless its time runs out or `signal` aborts first. */
async function inTime<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  const settled = new AbortController();
  const stop = signal ? AbortSignal.any([signal, settled.signal]) : settled.signal;
  const deadline = sleep(BUCKET_TIMEOUT_MS, stop).then((): never => {
    throw new Error('model quota: timed out');
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    settled.abort();
  }
}

/**
 * Takes one model call from the shared budget, or throws a ModelQuotaError. When `signal` aborts it throws
 * the reason and starts nothing more, so a visitor who has left does not go on spending the budget.
 * `of` says which of the two budgets, the model's unless told otherwise.
 */
export async function takeModelCall(
  env: ModelQuotaEnv,
  {
    signal,
    wait = sleep,
    of = 'model',
  }: { signal?: AbortSignal; wait?: typeof sleep; of?: 'model' | 'embeddings' } = {},
): Promise<void> {
  const limits = limitsOf(env);
  if (!limits) throw new ModelQuotaError('quota_unset');
  const { daily, perMinute, bucket } = limits;

  let failure: unknown;
  let countedDay = ''; // the day that has already counted this call
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    // Random, so that the clients that collided do not collide again.
    if (attempt > 0) await wait(FIRST_WAIT_MS * 2 ** attempt * (0.5 + Math.random() / 2), signal);
    signal?.throwIfAborted();
    try {
      const now = currentMinute();
      const day = now.slice(0, 10);
      const key = `model-quota/${of === 'model' ? '' : `${of}-`}${day}.json`;
      const stored = await inTime(bucket.get(key), signal);
      const count = stored
        ? parseCount(await inTime(stored.text(), signal), day)
        : { calls: 0, minute: '', minuteCalls: 0 };
      const calls = countedDay === day ? count.calls : count.calls + 1;
      if (calls > daily) throw new ModelQuotaError('quota_day_spent');
      // An isolate whose clock is behind stays in the minute already begun.
      const minute = now > count.minute ? now : count.minute;
      const minuteCalls = minute === count.minute ? count.minuteCalls : 0;
      if (minuteCalls >= perMinute) throw new ModelQuotaError('quota_minute_spent');

      const next: Count = { calls, minute, minuteCalls: minuteCalls + 1 };
      const onlyIf = stored ? { etagMatches: stored.etag } : { etagDoesNotMatch: '*' };
      const written = await inTime(bucket.put(key, JSON.stringify(next), { onlyIf }), signal).catch(
        (error: unknown) => {
          if (signal?.aborted) throw error;
          throw new ModelQuotaError('quota_unavailable', error); // counted or not, nobody knows
        },
      );
      if (!written) continue; // another client was first, and nothing was counted
      // The call is made now, so it must be counted in the period that is running now.
      if (currentMinute() <= minute) return;
      countedDay = day;
    } catch (error) {
      if (signal?.aborted || error instanceof ModelQuotaError) throw error;
      failure = error;
    }
  }
  throw new ModelQuotaError('quota_unavailable', failure);
}

/**
 * What the visitor reads when the budget refused the call; undefined for any other failure. `reportReady`
 * says that the turn has already shown a finished report, which stays.
 */
export function quotaMessage(error: unknown, reportReady: boolean): string | undefined {
  // The SDK wraps a refused retry in a RetryError.
  const refusal =
    error instanceof Error && 'lastError' in error && error.lastError ? error.lastError : error;
  if (!(refusal instanceof ModelQuotaError)) return undefined;
  const kept = reportReady ? ' Готовите справки остават.' : '';
  if (refusal.reason === 'quota_day_spent') {
    return `Дневният лимит на асистента е изчерпан.${kept} Опитай отново утре.`;
  }
  if (refusal.reason === 'quota_minute_spent') {
    return `Асистентът е зает в момента.${kept} Опитай отново след минута.`;
  }
  return undefined;
}
