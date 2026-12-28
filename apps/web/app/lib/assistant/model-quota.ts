// The budget of paid model calls that all clients and all isolates share (issue #135). The per-IP limiter
// bounds one visitor; this bounds the bill and the provider's per-minute quota.
//
// The count is one small object a day in the assistant's own R2 bucket, changed only by a conditional
// write: R2 is strongly consistent, so of several isolates that read the same count one succeeds and the
// others read again. It outlives deploys and restarts, and needs no new binding. The price is one read and
// one write per model call, and R2 takes about one write a second to the same object: under more load than
// that the calls wait, then are refused.
//
// Fails closed: no cap, no bucket, a damaged count or a write that keeps failing all refuse the call. A call
// is counted before it is made, and again if the day or the minute ended while it was being counted, so a
// crash or a slow bucket can only overcount.

export interface ModelQuotaEnv {
  REPORTS?: Pick<R2Bucket, 'get' | 'put'>;
  /** Model calls allowed per UTC day, for the whole site. The owner's decision, so it has no default. */
  BGGPT_DAILY_CALLS?: string;
  /** Model calls allowed per minute, for the whole site: the provider's quota. */
  BGGPT_RATE_LIMIT_RPM?: string;
}

const DEFAULT_RPM = 120;
const MAX_ATTEMPTS = 6;
const FIRST_WAIT_MS = 100;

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

const positiveInteger = (raw: string | undefined): number | undefined =>
  /^[1-9]\d{0,8}$/.test(raw ?? '') ? Number(raw) : undefined;

/** Whether the paid route may start at all: the owner has set a cap and there is a place to count. */
export function hasModelQuota(env: ModelQuotaEnv): boolean {
  return Boolean(positiveInteger(env.BGGPT_DAILY_CALLS) && env.REPORTS);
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Takes one model call from the shared budget, or throws a ModelQuotaError. */
export async function takeModelCall(env: ModelQuotaEnv, wait = sleep): Promise<void> {
  const daily = positiveInteger(env.BGGPT_DAILY_CALLS);
  const bucket = env.REPORTS;
  if (!daily || !bucket) throw new ModelQuotaError('quota_unset');
  const perMinute = positiveInteger(env.BGGPT_RATE_LIMIT_RPM) ?? DEFAULT_RPM;

  let failure: unknown;
  let countedDay = ''; // the day that has already counted this call
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    // Random, so that the clients that collided do not collide again.
    if (attempt > 0) await wait(FIRST_WAIT_MS * 2 ** attempt * (0.5 + Math.random() / 2));
    try {
      const now = currentMinute();
      const day = now.slice(0, 10);
      const key = `model-quota/${day}.json`;
      const stored = await bucket.get(key);
      const count = stored
        ? parseCount(await stored.text(), day)
        : { calls: 0, minute: '', minuteCalls: 0 };
      const calls = countedDay === day ? count.calls : count.calls + 1;
      if (calls > daily) throw new ModelQuotaError('quota_day_spent');
      // An isolate whose clock is behind stays in the minute already begun.
      const minute = now > count.minute ? now : count.minute;
      const minuteCalls = minute === count.minute ? count.minuteCalls : 0;
      if (minuteCalls >= perMinute) throw new ModelQuotaError('quota_minute_spent');

      const next: Count = { calls, minute, minuteCalls: minuteCalls + 1 };
      const written = await bucket.put(key, JSON.stringify(next), {
        onlyIf: stored ? { etagMatches: stored.etag } : { etagDoesNotMatch: '*' },
      });
      if (!written) continue;
      // The call is made now, so it must be counted in the period that is running now.
      if (currentMinute() <= minute) return;
      countedDay = day;
    } catch (error) {
      if (error instanceof ModelQuotaError) throw error;
      failure = error;
    }
  }
  throw new ModelQuotaError('quota_unavailable', failure);
}

/** What the visitor reads when the budget refused the call; undefined for any other failure. */
export function quotaMessage(error: unknown): string | undefined {
  // The SDK wraps a refused retry in a RetryError.
  const refusal =
    error instanceof Error && 'lastError' in error && error.lastError ? error.lastError : error;
  if (!(refusal instanceof ModelQuotaError)) return undefined;
  if (refusal.reason === 'quota_day_spent') {
    return 'Дневният лимит на асистента е изчерпан. Готовите справки остават. Опитай отново утре.';
  }
  if (refusal.reason === 'quota_minute_spent') {
    return 'Асистентът е зает в момента. Готовите справки остават. Опитай отново след минута.';
  }
  return undefined;
}
