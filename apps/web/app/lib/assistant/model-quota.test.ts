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
const take = async (env: ModelQuotaEnv) => (await outcomes([takeModelCall(env, noWait)]))[0];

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

  it('refuses when there is nowhere to count', async () => {
    expect(hasModelQuota({ BGGPT_DAILY_CALLS: '5' })).toBe(false);
    expect(await take({ BGGPT_DAILY_CALLS: '5' })).toBe('quota_unset');
  });

  it('shares one cap among clients that call at the same time', async () => {
    const { bucket, objects } = memoryBucket();
    const clients = Array.from({ length: 5 }, () => ({ REPORTS: bucket, BGGPT_DAILY_CALLS: '3' }));
    const got = await outcomes(clients.map((env) => takeModelCall(env, noWait)));
    expect(got.filter((outcome) => outcome === 'ok')).toHaveLength(3);
    expect(got.filter((outcome) => outcome === 'quota_day_spent')).toHaveLength(2);
    expect(JSON.parse(objects.get(DAY)!).calls).toBe(3);
  });

  it('never grants more than it has recorded, however many collide', async () => {
    const { bucket, objects } = memoryBucket();
    const env = { REPORTS: bucket, BGGPT_DAILY_CALLS: '1000' };
    const got = await outcomes(Array.from({ length: 40 }, () => takeModelCall(env, noWait)));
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
    await expect(restarted.takeModelCall(env, noWait)).rejects.toMatchObject({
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
    const call = takeModelCall(
      { ...down, BGGPT_DAILY_CALLS: '5' } as unknown as ModelQuotaEnv,
      async (ms) => void waits.push(ms),
    );
    expect(await outcomes([call])).toEqual(['quota_unavailable']);
    expect(down.REPORTS.get).toHaveBeenCalledTimes(6);
    expect(waits).toHaveLength(5);
    waits.forEach((ms, i) => {
      expect(ms).toBeGreaterThanOrEqual(100 * 2 ** i);
      expect(ms).toBeLessThanOrEqual(200 * 2 ** i);
    });

    for (const broken of ['', 'null', '{}', '{"calls":"0","minute":"","minuteCalls":0}']) {
      const { bucket } = memoryBucket(new Map([[DAY, broken]]));
      expect(await take({ REPORTS: bucket, BGGPT_DAILY_CALLS: '5' })).toBe('quota_unavailable');
    }
  });

  it('has a message only for a spent budget', () => {
    expect(quotaMessage(new ModelQuotaError('quota_day_spent'))).toMatch(/Дневният лимит/);
    expect(quotaMessage(new ModelQuotaError('quota_minute_spent'))).toMatch(/след минута/);
    expect(quotaMessage(new ModelQuotaError('quota_unavailable'))).toBeUndefined();
    expect(quotaMessage(new Error('друго'))).toBeUndefined();
    expect(quotaMessage(undefined)).toBeUndefined();
  });
});
