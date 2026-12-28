import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasModelQuota, ModelQuotaError, quotaMessage, takeModelCall } from './model-quota';
import type { ModelQuotaEnv } from './model-quota';
import { memoryBucket } from './fixtures/memory-bucket';

const DAY = 'model-quota/2031-02-03.json';
const noWait = async () => {};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2031-02-03T04:05:06Z') });
});
afterEach(() => {
  vi.useRealTimers();
});

/** What each of `calls` got: `ok`, or the reason it was refused. */
const outcomes = (calls: Promise<void>[]) =>
  Promise.all(
    calls.map((call) =>
      call.then(
        () => 'ok',
        (error: unknown) => (error instanceof ModelQuotaError ? error.reason : error),
      ),
    ),
  );
const take = async (env: ModelQuotaEnv) =>
  (await outcomes([takeModelCall(env, { wait: noWait })]))[0];

describe('the shared budget of model calls (issue #135)', () => {
  it('refuses without a daily cap that is a positive whole number', async () => {
    const REPORTS = memoryBucket().bucket;
    for (const BGGPT_DAILY_CALLS of [undefined, '', '0', '-5', '1.5', '1e3', 'много', 'Infinity']) {
      const env = { REPORTS, BGGPT_DAILY_CALLS };
      expect(hasModelQuota(env)).toBe(false);
      expect(await take(env)).toBe('quota_unset');
    }
    expect(hasModelQuota({ REPORTS, BGGPT_DAILY_CALLS: '500' })).toBe(true);
  });

  it('refuses a limit a minute that is set to anything but a positive whole number', async () => {
    const env = { REPORTS: memoryBucket().bucket, BGGPT_DAILY_CALLS: '5' };
    for (const BGGPT_RATE_LIMIT_RPM of ['', '0', '-5', '1 ', '1.5', '1e3', 'много']) {
      expect(hasModelQuota({ ...env, BGGPT_RATE_LIMIT_RPM })).toBe(false);
      expect(await take({ ...env, BGGPT_RATE_LIMIT_RPM })).toBe('quota_unset');
    }
    expect(hasModelQuota({ ...env, BGGPT_RATE_LIMIT_RPM: '1' })).toBe(true);
    expect(hasModelQuota(env)).toBe(true);
  });

  it('refuses when there is nowhere to count', async () => {
    expect(hasModelQuota({ BGGPT_DAILY_CALLS: '5' })).toBe(false);
    expect(await take({ BGGPT_DAILY_CALLS: '5' })).toBe('quota_unset');
  });

  it('shares one cap among clients that call at the same time', async () => {
    const { bucket, objects } = memoryBucket();
    const clients = Array.from({ length: 5 }, () => ({ REPORTS: bucket, BGGPT_DAILY_CALLS: '3' }));
    const got = await outcomes(clients.map((env) => takeModelCall(env, { wait: noWait })));
    expect(got.filter((outcome) => outcome === 'ok')).toHaveLength(3);
    expect(got.filter((outcome) => outcome === 'quota_day_spent')).toHaveLength(2);
    expect(JSON.parse(objects.get(DAY)!).calls).toBe(3);
  });

  it('never grants more than it has recorded, however many collide', async () => {
    const { bucket, objects } = memoryBucket();
    const env = { REPORTS: bucket, BGGPT_DAILY_CALLS: '1000' };
    const got = await outcomes(
      Array.from({ length: 40 }, () => takeModelCall(env, { wait: noWait })),
    );
    const granted = got.filter((outcome) => outcome === 'ok').length;
    expect(granted).toBeGreaterThan(0);
    expect(new Set(got)).toEqual(new Set(['ok', 'quota_unavailable']));
    expect(JSON.parse(objects.get(DAY)!).calls).toBe(granted);
  });

  it('goes on from the recorded count after a restart, and starts anew the next day', async () => {
    const { bucket, objects } = memoryBucket();
    expect(await take({ REPORTS: bucket, BGGPT_DAILY_CALLS: '1' })).toBe('ok');

    vi.resetModules(); // a new isolate: nothing is left in memory but what the bucket holds
    const restarted = await import('./model-quota');
    const env = { REPORTS: memoryBucket(objects).bucket, BGGPT_DAILY_CALLS: '1' };
    await expect(restarted.takeModelCall(env, { wait: noWait })).rejects.toMatchObject({
      reason: 'quota_day_spent',
    });

    vi.setSystemTime(new Date('2031-02-04T00:00:00Z'));
    expect(await take(env)).toBe('ok');
  });

  it('holds the provider’s per-minute quota, 120 unless set', async () => {
    const { bucket, objects } = memoryBucket();
    const env = { REPORTS: bucket, BGGPT_DAILY_CALLS: '1000', BGGPT_RATE_LIMIT_RPM: '2' };
    expect([await take(env), await take(env), await take(env)]).toEqual([
      'ok',
      'ok',
      'quota_minute_spent',
    ]);
    // An isolate whose clock is a minute behind does not get a minute of its own.
    vi.setSystemTime(new Date('2031-02-03T04:04:59Z'));
    expect(await take(env)).toBe('quota_minute_spent');
    vi.setSystemTime(new Date('2031-02-03T04:06:00Z'));
    expect(await take(env)).toBe('ok');

    objects.set(DAY, JSON.stringify({ calls: 120, minute: '2031-02-03T04:06', minuteCalls: 120 }));
    expect(await take({ ...env, BGGPT_RATE_LIMIT_RPM: undefined })).toBe('quota_minute_spent');
  });

  it('refuses when the count cannot be read or written, after a bounded number of longer waits', async () => {
    const down = { REPORTS: { get: vi.fn().mockRejectedValue(new Error('R2 is down')) } };
    const waits: number[] = [];
    const call = takeModelCall({ ...down, BGGPT_DAILY_CALLS: '5' } as unknown as ModelQuotaEnv, {
      wait: async (ms) => void waits.push(ms),
    });
    expect(await outcomes([call])).toEqual(['quota_unavailable']);
    expect(down.REPORTS.get).toHaveBeenCalledTimes(6);
    expect(waits).toHaveLength(5);
    waits.forEach((ms, i) => {
      expect(ms).toBeGreaterThanOrEqual(100 * 2 ** i);
      expect(ms).toBeLessThanOrEqual(200 * 2 ** i);
    });
  });

  it('gives each read and each write a deadline', async () => {
    const never = () => new Promise<never>(() => {});
    const { bucket } = memoryBucket();
    for (const stuck of [
      { ...bucket, get: never },
      { ...bucket, get: async () => ({ etag: 'e', text: never }) },
      { ...bucket, put: never },
    ]) {
      const env = { REPORTS: stuck as unknown as typeof bucket, BGGPT_DAILY_CALLS: '5' };
      const call = takeModelCall(env, { wait: noWait }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(6 * 2_000);
      const cause = new Error('model quota: timed out');
      expect(await call).toMatchObject({ reason: 'quota_unavailable', cause });
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  describe('when a write is recorded but not confirmed', () => {
    const acknowledgements: [string, () => Promise<void>][] = [
      ['late', () => new Promise((resolve) => setTimeout(resolve, 2_500))],
      ['with an error', () => Promise.reject(new Error('the connection was lost'))],
    ];
    it.each(acknowledgements)(
      '%s, refuses at once and wastes one place',
      async (_, acknowledge) => {
        const { bucket, objects } = memoryBucket();
        const put = vi.fn(async (...args: Parameters<typeof bucket.put>) => {
          const written = await bucket.put(...args);
          await acknowledge();
          return written;
        });
        const env = { REPORTS: { ...bucket, put } as typeof bucket, BGGPT_DAILY_CALLS: '2' };
        const wait = vi.fn(noWait);
        const call = outcomes([takeModelCall(env, { wait })]);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(await call).toEqual(['quota_unavailable']);
        expect(put).toHaveBeenCalledTimes(1);
        expect(wait).not.toHaveBeenCalled();
        expect(JSON.parse(objects.get(DAY)!)).toMatchObject({ calls: 1, minuteCalls: 1 });
        expect(vi.getTimerCount()).toBe(0);
        // The other place is still there.
        expect(await take({ ...env, REPORTS: bucket })).toBe('ok');
      },
    );
  });

  it('stops with the request, in a read or in a wait, and spends nothing more', async () => {
    const gone = new Error('the visitor left');
    const abortDuring = async (get: () => Promise<null>) => {
      const { bucket, objects } = memoryBucket();
      const reads = vi.fn(get);
      const client = new AbortController();
      const env = { REPORTS: { ...bucket, get: reads } as typeof bucket, BGGPT_DAILY_CALLS: '5' };
      const call = takeModelCall(env, { signal: client.signal }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(50);
      client.abort(gone);
      expect(await call).toBe(gone);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(reads).toHaveBeenCalledTimes(1);
      expect(objects.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    };
    await abortDuring(() => new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000)));
    await abortDuring(() => Promise.reject(new Error('R2 is down')));

    const { bucket, objects } = memoryBucket();
    const env = { REPORTS: bucket, BGGPT_DAILY_CALLS: '5' };
    await expect(takeModelCall(env, { signal: AbortSignal.abort(gone) })).rejects.toBe(gone);
    expect(objects.size).toBe(0);
  });

  it('refuses on a damaged count instead of starting anew', async () => {
    const minute = '2031-02-03T04:05';
    const damaged = [
      { calls: -1, minute, minuteCalls: 1 },
      { calls: 0, minute, minuteCalls: 0 },
      { calls: 2, minute, minuteCalls: 0 },
      { calls: 2, minute, minuteCalls: -3 },
      { calls: 2, minute, minuteCalls: 3 },
      { calls: 1.5, minute, minuteCalls: 1 },
      { calls: '1', minute, minuteCalls: 1 },
      { calls: 1, minuteCalls: 1 },
      { calls: 1, minute: '', minuteCalls: 1 },
      { calls: 1, minute: '2031-02-02T04:05', minuteCalls: 1 }, // another day
      { calls: 1, minute: '2031-02-03T24:00', minuteCalls: 1 },
      { calls: 1, minute: '2031-02-03T04:60', minuteCalls: 1 },
      { calls: 1, minute: '2031-02-03T04:05:06', minuteCalls: 1 },
    ].map((count) => JSON.stringify(count));
    for (const text of ['', 'null', '[]', '{}', '{"calls":1', ...damaged]) {
      const { bucket, objects } = memoryBucket(new Map([[DAY, text]]));
      const env = { REPORTS: bucket, BGGPT_DAILY_CALLS: '5' };
      expect(await take(env), text).toBe('quota_unavailable');
      expect(objects.get(DAY)).toBe(text);
    }
  });

  describe('when the period ends while the call is being counted', () => {
    /** The clock moves to each of `times` in turn, at the end of a read. */
    function slowReads(times: string[], objects = new Map<string, string>()) {
      const { bucket } = memoryBucket(objects);
      const get = async (key: string) => {
        const stored = await bucket.get(key);
        const time = times.shift();
        if (time) vi.setSystemTime(new Date(time));
        return stored;
      };
      return { objects, bucket: { ...bucket, get } as typeof bucket };
    }

    it('takes the call from the day in which it is made', async () => {
      vi.setSystemTime(new Date('2031-02-03T23:59:59Z'));
      const { bucket, objects } = slowReads(['2031-02-04T00:00:01Z']);
      const env = { REPORTS: bucket, BGGPT_DAILY_CALLS: '1' };
      expect(await take(env)).toBe('ok');
      expect(JSON.parse(objects.get('model-quota/2031-02-04.json')!).calls).toBe(1);
      expect(await take(env)).toBe('quota_day_spent');
    });

    it('takes it from the minute in which it is made, once from the day', async () => {
      const { bucket, objects } = slowReads(['2031-02-03T04:06:00Z']);
      const env = { REPORTS: bucket, BGGPT_DAILY_CALLS: '1', BGGPT_RATE_LIMIT_RPM: '1' };
      expect(await take(env)).toBe('ok');
      expect(JSON.parse(objects.get(DAY)!)).toEqual({
        calls: 1,
        minute: '2031-02-03T04:06',
        minuteCalls: 1,
      });
      expect(await take({ ...env, BGGPT_DAILY_CALLS: '5' })).toBe('quota_minute_spent');
    });

    it('gives up after a bounded number of periods', async () => {
      const minutes = Array.from({ length: 20 }, (_, i) => `2031-02-03T05:${10 + i}:00Z`);
      const { bucket } = slowReads(minutes);
      expect(await take({ REPORTS: bucket, BGGPT_DAILY_CALLS: '100' })).toBe('quota_unavailable');
      expect(minutes).toHaveLength(20 - 6);
    });
  });

  it('has a message only for a spent budget', () => {
    const day = new ModelQuotaError('quota_day_spent');
    const minute = new ModelQuotaError('quota_minute_spent');
    expect(quotaMessage(day, false)).toBe(
      'Дневният лимит на асистента е изчерпан. Опитай отново утре.',
    );
    expect(quotaMessage(minute, false)).toBe(
      'Асистентът е зает в момента. Опитай отново след минута.',
    );
    for (const error of [day, minute]) {
      expect(quotaMessage(error, true)).toContain('. Готовите справки остават. ');
    }
    for (const other of [new ModelQuotaError('quota_unavailable'), new Error('друго'), undefined]) {
      expect(quotaMessage(other, true)).toBeUndefined();
    }
  });
});
