import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { type Answer, limitOf, newAddress, useSite } from './site';

const { get } = useSite();

describe('rate limits', () => {
  let queries = 0;
  /** An address no request asked for: an answer from the edge cache does not count against the limit. */
  const uncached = (path: string) => `${path}?q=${(queries += 1)}`;

  /** Requests one after the other, all inside one minute of the limiter: it counts by the clock's minute. */
  async function inOneMinute(paths: () => string[]) {
    for (;;) {
      const address = newAddress();
      const minute = Math.floor(Date.now() / 60_000);
      const answers: Answer[] = [];
      for (const path of paths()) answers.push(await get(path, { address }));
      if (Math.floor(Date.now() / 60_000) === minute) return answers;
    }
  }

  // React Router serves each page's data at a second address. Both must draw on one budget (#186).
  it.each([
    ['/search', 'SEARCH_RATE_LIMITER'],
    ['/companies', 'AGG_RATE_LIMITER'],
  ])('%s and its .data twin share one limit for each address', async (path, limiter) => {
    const limit = limitOf(limiter);
    const alternating = (count: number) =>
      Array.from({ length: count }, (_, i) => uncached(i % 2 ? `${path}.data` : path));

    const answers = await inOneMinute(() => alternating(limit + 2));
    expect(answers.map((answer) => answer.status)).toEqual([
      ...Array<number>(limit).fill(200),
      429,
      429,
    ]);
    for (const refused of answers.slice(limit)) {
      expect(refused.headers.get('Retry-After')).toBe('60');
      expect(refused.headers.get('Cache-Control')).toBe('no-store');
    }

    const other = newAddress();
    for (const twin of alternating(2))
      expect((await get(twin, { address: other })).status).toBe(200);
  });

  it('/contracts.csv has a limit of its own, and its .data twin does not exist', async () => {
    const limit = limitOf('CSV_RATE_LIMITER');
    const answers = await inOneMinute(() => [
      ...Array<string>(limit + 1).fill('/contracts.csv'),
      '/contracts.csv.data',
      '/contracts',
    ]);
    expect(answers.map((answer) => answer.status)).toEqual([
      ...Array<number>(limit).fill(200),
      429,
      404,
      200,
    ]);
    expect((await get('/contracts.csv')).status).toBe(200);
  });
});

describe('edge cache', () => {
  it.each(['/companies?sort=name', '/companies.data?sort=name', '/contracts/c-conflict-02.json'])(
    '%s is rendered once, then served from the cache',
    async (path) => {
      const first = await get(path);
      expect(first.status).toBe(200);
      expect(first.headers.get('X-Edge-Cache')).toBe('MISS');
      const second = await get(path);
      expect(second.status).toBe(200);
      expect(second.headers.get('X-Edge-Cache')).toBe('HIT');
      expect(second.body).toBe(first.body);
      expect(second.headers.get('Content-Security-Policy')).toBe(
        first.headers.get('Content-Security-Policy'),
      );
      // The browser asks again on every visit; only the edge keeps the copy.
      expect(second.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate');
    },
  );
});

describe('Content-Security-Policy', () => {
  /** The inline scripts a browser would run. JSON-LD is data and needs no permission. */
  const inlineScripts = (html: string) =>
    [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)]
      .map(([, attributes, code]) => ({ attributes: attributes!, code: code! }))
      .filter(({ attributes }) => !/\bsrc=|application\/ld\+json/.test(attributes));
  const scriptSources = (headers: Answer['headers']) =>
    /script-src ([^;]*)/.exec(headers.get('Content-Security-Policy') ?? '')![1]!.split(' ');

  it('a page kept at the edge allows its own inline scripts by hash', async () => {
    const page = await get('/companies?sort=count');
    const scripts = inlineScripts(page.body);
    expect(scripts.length).toBeGreaterThan(0);
    const hashes = scripts.map(
      ({ code }) => `'sha256-${createHash('sha256').update(code).digest('base64')}'`,
    );
    expect(scriptSources(page.headers).sort()).toEqual(["'self'", ...new Set(hashes)].sort());
  });

  it('a page that is not kept gets a nonce of its own each time', async () => {
    const nonces = new Set<string>();
    for (let i = 0; i < 2; i++) {
      const page = await get('/companies', { headers: { Cookie: 'session=test' } });
      expect(page.headers.get('X-Edge-Cache')).toBe('BYPASS');
      expect(page.headers.get('Cache-Control')).toBe('no-store');
      const [self, source, ...rest] = scriptSources(page.headers);
      expect([self, rest]).toEqual(["'self'", []]);
      const nonce = /^'nonce-(\w+)'$/.exec(source!)![1]!;
      const scripts = inlineScripts(page.body);
      expect(scripts.length).toBeGreaterThan(0);
      for (const { attributes } of scripts) expect(attributes).toContain(`nonce="${nonce}"`);
      nonces.add(nonce);
    }
    expect(nonces.size).toBe(2);
  });
});
