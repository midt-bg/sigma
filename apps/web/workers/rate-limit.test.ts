import { describe, expect, it, vi } from 'vitest';
import {
  normalizedPathname,
  rateLimitExceededResponse,
  rateLimitKey,
  rateLimitRequest,
  rateLimitUnavailableResponse,
} from './rate-limit';

const req = (ip = '203.0.113.7') =>
  new Request('http://local/x', { method: 'POST', headers: { 'CF-Connecting-IP': ip } });
const limiter = (success: boolean): RateLimit =>
  ({ limit: vi.fn(async () => ({ success })) }) as RateLimit;
const throwing = (): RateLimit =>
  ({
    limit: vi.fn(async () => {
      throw new Error('limiter down');
    }),
  }) as unknown as RateLimit;

describe('rateLimitRequest', () => {
  it('returns null when under the limit', async () => {
    await expect(rateLimitRequest(req(), limiter(true), true, 'body', 'L')).resolves.toBeNull();
  });

  it('returns 429 when over the limit', async () => {
    const r = await rateLimitRequest(req(), limiter(false), true, 'body', 'L');
    expect(r?.status).toBe(429);
  });

  // Default (CSV/aggregation/search) — fail OPEN on a missing binding or a limiter error.
  it('fails OPEN by default when the binding is missing', async () => {
    await expect(rateLimitRequest(req(), undefined, true, 'body', 'L')).resolves.toBeNull();
  });
  it('fails OPEN by default when the limiter throws', async () => {
    await expect(rateLimitRequest(req(), throwing(), true, 'body', 'L')).resolves.toBeNull();
  });

  // failClosed (the assistant) — reject with 503 when the limiter is unusable, whatever the build.
  it.each([true, false])('fails CLOSED with 503 when failClosed (production: %s)', async (prod) => {
    for (const unusable of [undefined, throwing()]) {
      const r = await rateLimitRequest(req(), unusable, prod, 'body', 'L', { failClosed: true });
      expect(r?.status).toBe(503);
    }
  });
});

describe('normalizedPathname', () => {
  const path = (p: string) => normalizedPathname(new Request(`http://local${p}`));

  // RRv7 single-fetch serves loaders at `<path>.data`; the limiters must classify by the canonical
  // route path RR resolves, else every limiter is bypassable via the suffix (#184).
  it('strips a trailing .data suffix', () => {
    expect(path('/search.data')).toBe('/search');
    expect(path('/companies.data')).toBe('/companies');
    expect(path('/contracts.csv.data')).toBe('/contracts.csv');
    expect(path('/assistant/chat.data')).toBe('/assistant/chat');
  });

  it('strips .data before the trailing-slash strip and preserves other normalization', () => {
    expect(path('/SEARCH.data')).toBe('/search');
    expect(path('//companies.data')).toBe('/companies');
  });

  it('only strips a trailing .data, not a mid-path .data segment', () => {
    expect(path('/foo.data/bar')).toBe('/foo.data/bar');
    expect(path('/search.database')).toBe('/search.database');
  });

  // Mirror RR's single strip: `/\.data$/` removes exactly one trailing suffix, and a trailing slash
  // defeats `.data` detection (RRv7 getNormalizedPath strips `.data$` before the slash, so `.data/`
  // is not a data request and 404s — the limiter classifying it as a miss matches RR, not a bypass).
  it('strips only one trailing .data and does not treat .data/ as a data request', () => {
    expect(path('/search.data.data')).toBe('/search.data');
    expect(path('/search.data/')).toBe('/search.data');
  });

  it('maps /_root.data to /_root (harmless — no limiter targets the root loader)', () => {
    expect(path('/_root.data')).toBe('/_root');
  });

  it('also strips .data in the decode-failure (catch) branch', () => {
    // `%zz` is invalid percent-encoding, so decodeURIComponent throws and the catch branch runs;
    // it must still strip the trailing .data off the raw (lowercased) pathname.
    expect(path('/search%zz.data')).toBe('/search%zz');
  });
});

// The two response builders special-case HEAD (a HEAD response must carry no body and no
// Content-Type, per HTTP semantics) and both stamp Retry-After + the shared security headers.
// Cover both the GET/POST body path AND the HEAD no-body path so the method branch is exercised.
describe('rateLimitExceededResponse', () => {
  it('returns a 429 with the body and hardened headers for a non-HEAD request', async () => {
    const res = rateLimitExceededResponse(req(), true, 'Опитай пак след минута.');
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(res.headers.get('Content-Type')).toContain('text/plain');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await res.text()).toBe('Опитай пак след минута.');
  });

  it('answers a page request with a Bulgarian HTML page', async () => {
    const pageHeaders: Record<string, string>[] = [
      { Accept: 'text/html,application/xhtml+xml' },
      { 'Sec-Fetch-Dest': 'document' },
    ];
    for (const headers of pageHeaders) {
      const res = rateLimitExceededResponse(
        new Request('http://local/contracts', { headers }),
        true,
        'Опитай пак след минута.',
      );
      expect(res.headers.get('Content-Type')).toContain('text/html');
      expect(res.headers.get('Retry-After')).toBe('60');
      const html = await res.text();
      expect(html).toContain('<html lang="bg">');
      expect(html).toContain('<h1>Твърде много заявки</h1>');
      expect(html).toContain('Опитай пак след минута.');
    }
  });

  it('keeps plain text for a data request even when it accepts HTML', async () => {
    const res = rateLimitExceededResponse(
      new Request('http://local/contracts.data', { headers: { Accept: 'text/html' } }),
      true,
      'Опитай пак след минута.',
    );
    expect(res.headers.get('Content-Type')).toContain('text/plain');
  });

  it('omits the body and Content-Type for a HEAD request but keeps status + headers', async () => {
    const head = new Request('http://local/x', { method: 'HEAD' });
    const res = rateLimitExceededResponse(head, true, 'Опитай пак след минута.');
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(res.headers.get('Content-Type')).toBeNull();
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await res.text()).toBe('');
  });
});

describe('rateLimitUnavailableResponse', () => {
  it('returns a 503 with a body and hardened headers for a non-HEAD request', async () => {
    const res = rateLimitUnavailableResponse(req(), true);
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(res.headers.get('Content-Type')).toContain('text/plain');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await res.text()).toBe('Сайтът е зает в момента. Опитай пак след минута.');
  });

  it('omits the body and Content-Type for a HEAD request but keeps status + headers', async () => {
    const head = new Request('http://local/x', { method: 'HEAD' });
    const res = rateLimitUnavailableResponse(head, true);
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('60');
    expect(res.headers.get('Content-Type')).toBeNull();
    expect(await res.text()).toBe('');
  });
});

describe('the log line of a limiter that throws', () => {
  it.each(['203.0.113.7', '2001:db8:1234:5678::1'])(
    'says what failed without the address %s, even when the error quotes it',
    async (ip) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const quoting = {
        limit: async ({ key }: RateLimitOptions) => {
          throw new TypeError(`limit(${key}) timed out`, { cause: new Error(key) });
        },
      } as RateLimit;
      await rateLimitRequest(req(ip), quoting, true, 'body', 'TEST_LIMITER');
      const lines = warn.mock.calls.map(([line]) => String(line));
      warn.mockRestore();
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({
        event: 'rate_limit_limiter_error',
        limiter: 'TEST_LIMITER',
        error: [{ type: 'TypeError', code: 'timeout' }, { type: 'Error' }],
      });
      expect(lines[0]).not.toMatch(/203\.0|2001:db8/);
    },
  );
});

describe('rateLimitKey', () => {
  it('keys on CF-Connecting-IP and falls back when absent', () => {
    expect(rateLimitKey(req('198.51.100.9'))).toBe('198.51.100.9');
    expect(rateLimitKey(new Request('http://local/x'))).toBe('unknown-client');
  });

  it('keys IPv6 on its /64, however the address is written', () => {
    expect(rateLimitKey(req('2001:db8:1234:5678::1'))).toBe('2001:db8:1234:5678::/64');
    expect(rateLimitKey(req('2001:0DB8:1234:5678:ffff:0:0:2'))).toBe('2001:db8:1234:5678::/64');
    expect(rateLimitKey(req('2001:db8::1'))).toBe('2001:db8:0:0::/64');
    expect(rateLimitKey(req('2001:db8:1234:5679::1'))).toBe('2001:db8:1234:5679::/64');
    expect(rateLimitKey(req('fe80::1:2:3:4'))).toBe('fe80:0:0:0::/64');
  });
});
