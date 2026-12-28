import { describe, expect, it, vi } from 'vitest';
import { EOP_EARLIEST_DAY, fetchEopDay, validateEopDate, type FetchImpl } from './eop-fetch';

describe('validateEopDate', () => {
  const today = '2026-06-19';
  it('accepts a well-formed day within the covered range', () => {
    expect(validateEopDate('2023-05-01', today)).toEqual({ ok: true, day: '2023-05-01' });
  });
  it('rejects a malformed date', () => {
    expect(validateEopDate('2023/05/01', today).ok).toBe(false);
    expect(validateEopDate('hier; DROP', today).ok).toBe(false);
  });
  it('rejects a structurally-valid but non-existent calendar date (review #80)', () => {
    // matches DAY_RE but is not a real day — would otherwise build a URL that just 404s
    expect(validateEopDate('2023-13-45', today).ok).toBe(false);
    expect(validateEopDate('2023-02-30', today).ok).toBe(false);
    expect(validateEopDate('2023-00-10', today).ok).toBe(false);
  });
  it('rejects trailing input after a valid date prefix (no slice smuggling, review #80)', () => {
    expect(validateEopDate('2023-05-01; DROP TABLE', today).ok).toBe(false);
    expect(validateEopDate('2023-05-01T00:00:00', today).ok).toBe(false);
  });
  it('rejects dates before coverage and in the future', () => {
    expect(validateEopDate('2019-12-31', today).ok).toBe(false);
    expect(validateEopDate('2027-01-01', today).ok).toBe(false);
    expect(validateEopDate(EOP_EARLIEST_DAY, today).ok).toBe(true);
  });
});

describe('fetchEopDay', () => {
  it('parses each day file into untrusted rows (base/URLs are server-fixed, never the model)', async () => {
    const fetchImpl: FetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => '[{"uniqueProcurementNumber":"99944-2023-0018"}]',
    }));
    const files = await fetchEopDay('2023-05-01', fetchImpl);
    expect(files.length).toBe(3); // три базови файла за ден преди 2026
    expect(files[0]!.rows).toEqual([{ uniqueProcurementNumber: '99944-2023-0018' }]);
    // every fetched URL points at the fixed open-data host, not anything model-controlled
    for (const call of (fetchImpl as ReturnType<typeof vi.fn>).mock.calls) {
      expect(String(call[0])).toMatch(/^https:\/\/storage\.eop\.bg\/open-data-2023-05-01\//);
    }
  });

  it('surfaces a missing day (403) as a per-file error, not a throw', async () => {
    const fetchImpl: FetchImpl = async () => ({ ok: false, status: 403, text: async () => '' });
    const files = await fetchEopDay('2023-05-01', fetchImpl);
    // A failed fetch must surface an error AND no rows — not an empty-but-"successful" result.
    expect(files.every((f) => f.error === 'HTTP 403' && f.rows === undefined)).toBe(true);
  });

  it('never reports a failure with an empty message, which would read as success', async () => {
    // `new Error('')` is a real shape (an aborted fetch, a thrown non-message error). Its message is
    // falsy, and a falsy error downstream turns a failed file into „0 реда".
    const fetchImpl: FetchImpl = async () => {
      throw new Error('');
    };
    const files = await fetchEopDay('2023-05-01', fetchImpl);
    expect(files.every((f) => f.error === 'fetch error' && f.rows === undefined)).toBe(true);
  });

  it('withholds an oversized response instead of parsing it to the model', async () => {
    const huge = JSON.stringify(Array.from({ length: 5000 }, (_, i) => ({ i })));
    const fetchImpl: FetchImpl = async () => ({ ok: true, status: 200, text: async () => huge });
    const files = await fetchEopDay('2023-05-01', fetchImpl, 256);
    // The cap must WITHHOLD the rows, not merely flag truncation — the old code parsed the full body
    // (valid JSON) and returned every row despite the cap.
    expect(files.every((f) => f.truncated && f.rows === undefined && !!f.error)).toBe(true);
  });

  it('withholds an over-cap response by Content-Length WITHOUT reading the body (review #80)', async () => {
    let read = false;
    const fetchImpl: FetchImpl = async () => ({
      ok: true,
      status: 200,
      headers: {
        get: (n) => (n.toLowerCase() === 'content-length' ? String(10 * 1024 * 1024) : null),
      },
      text: async () => {
        read = true;
        return '[]';
      },
    });
    const files = await fetchEopDay('2023-05-01', fetchImpl, 256 * 1024);
    expect(files.every((f) => f.truncated && f.rows === undefined && !!f.error)).toBe(true);
    expect(read).toBe(false); // body was never buffered into Worker memory
  });
});

describe('eop-fetch — parse and error branches', () => {
  it('coalesces a null raw date to an empty string (format rejection)', () => {
    expect(validateEopDate(null as unknown as string).ok).toBe(false);
  });

  it('wraps a non-array JSON payload into a single-element rows array', async () => {
    const fetchImpl: FetchImpl = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ a: 1 }),
    });
    const files = await fetchEopDay('2024-01-15', fetchImpl);
    expect(files.every((f) => f.rows && f.rows.length === 1)).toBe(true);
  });

  it('surfaces a thrown fetch as a per-file error, not a throw', async () => {
    const fetchImpl: FetchImpl = async () => {
      throw new Error('network boom');
    };
    const files = await fetchEopDay('2024-01-15', fetchImpl);
    expect(files.every((f) => f.error === 'network boom')).toBe(true);
  });

  it('labels a non-Error thrown value with the generic fetch-error message', async () => {
    // A thrown string (not an Error instance) exercises the `: 'fetch error'` fallback.
    const fetchImpl: FetchImpl = async () => {
      throw 'socket reset';
    };
    const files = await fetchEopDay('2024-01-15', fetchImpl);
    expect(files.every((f) => f.error === 'fetch error')).toBe(true);
  });
});

describe('eop-fetch — invalid JSON', () => {
  it('reports an unparseable body as a per-file error', async () => {
    const fetchImpl: FetchImpl = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => 'not json{',
    });
    const files = await fetchEopDay('2024-01-15', fetchImpl);
    expect(files.every((f) => f.error === 'невалиден JSON')).toBe(true);
  });
});

describe('eop-fetch — deadline, abort and redirects (issue #155)', () => {
  /** A source that never answers and, like fetch, fails with the reason of the abort. */
  const silent: FetchImpl = (_url, { signal }) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    });

  it('reports a source that does not answer in time', async () => {
    const files = await fetchEopDay('2024-01-15', silent, undefined, { timeoutMs: 20 });
    expect(files.map((f) => f.error)).toEqual(Array(3).fill('източникът не отговори навреме'));
  });

  it('applies the deadline to a body that stalls after the headers', async () => {
    const stalled: FetchImpl = async (url, init) => ({
      ok: true,
      status: 200,
      text: () => silent(url, init) as never,
    });
    const files = await fetchEopDay('2024-01-15', stalled, undefined, { timeoutMs: 20 });
    expect(files.every((f) => f.error === 'източникът не отговори навреме')).toBe(true);
  });

  it('stops the download with the request', async () => {
    const client = new AbortController();
    const signals: AbortSignal[] = [];
    const pending = fetchEopDay(
      '2024-01-15',
      (url, init) => {
        signals.push(init.signal);
        return silent(url, init);
      },
      undefined,
      { signal: client.signal },
    );
    client.abort();
    expect((await pending).every((f) => f.error === 'заявката е прекъсната')).toBe(true);
    expect(signals).toHaveLength(3);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it('asks for redirects to be returned and refuses them without reading the body', async () => {
    const text = vi.fn(async () => '[]');
    const redirecting = vi.fn<FetchImpl>(async () => ({ ok: false, status: 302, text }));
    const files = await fetchEopDay('2024-01-15', redirecting);
    expect(files.every((f) => f.error === 'източникът пренасочва към друг адрес')).toBe(true);
    expect(text).not.toHaveBeenCalled();
    expect(redirecting.mock.calls.every(([, init]) => init.redirect === 'manual')).toBe(true);
  });
});
