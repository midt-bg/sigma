import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { type Answer, elements, limitOf, newAddress, useSite } from './site';

const { get } = useSite();

describe('rate limits', () => {
  let queries = 0;
  /** An address no request asked for: an answer from the edge cache does not count against the limit. */
  const uncached = (path: string) => `${path}?q=${(queries += 1)}`;

  type Step = [path: string, status: number, from?: 'another address'];

  /**
   * Sends the requests one after the other and compares each answer at once. The limiter counts by the clock's
   * minute, so only a series inside one minute proves anything: one that a new minute cuts in two is tried
   * again, from new addresses and at most twice. The new minute can let through a request that had to be
   * refused; any other unexpected status fails there and then.
   */
  async function inOneMinute(steps: () => Step[]): Promise<Answer[]> {
    const minute = () => Math.floor(Date.now() / 60_000);
    attempts: for (let attempt = 1; attempt <= 3; attempt++) {
      const [address, another] = [newAddress(), newAddress()];
      const began = minute();
      const answers: Answer[] = [];
      for (const [path, status, from] of steps()) {
        const answer = await get(path, { address: from ? another : address });
        const cut = minute() !== began;
        if (!(cut && status === 429 && answer.status === 200))
          expect(answer.status, `request ${answers.length + 1}, ${path}`).toBe(status);
        if (cut) continue attempts;
        answers.push(answer);
      }
      return answers;
    }
    throw new Error('A new minute began during each of three attempts.');
  }

  // React Router serves each page's data at a second address. Both must draw on one budget (#186).
  it.each([
    ['/search', 'SEARCH_RATE_LIMITER'],
    ['/companies', 'AGG_RATE_LIMITER'],
  ])('%s and its .data twin share one limit for each address', async (path, limiter) => {
    const limit = limitOf(limiter);
    const answers = await inOneMinute(() => [
      ...Array.from({ length: limit }, (_, i): Step => [
        uncached(i % 2 ? `${path}.data` : path),
        200,
      ]),
      // Before the refusals, which then prove that it was still the same minute.
      [uncached(path), 200, 'another address'],
      [uncached(`${path}.data`), 200, 'another address'],
      [uncached(path), 429],
      [uncached(`${path}.data`), 429],
    ]);
    for (const refused of answers.slice(-2)) {
      expect(refused.headers.get('Retry-After')).toBe('60');
      expect(refused.headers.get('Cache-Control')).toBe('no-store');
    }
  });

  it('/contracts.csv has a limit of its own, and its .data twin does not exist', async () => {
    await inOneMinute(() => [
      ...Array.from({ length: limitOf('CSV_RATE_LIMITER') }, (): Step => ['/contracts.csv', 200]),
      ['/contracts.csv', 200, 'another address'],
      ['/contracts', 200],
      ['/contracts.csv.data', 404],
      ['/contracts.csv', 429],
    ]);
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
    elements(html, 'script').filter(
      ({ attributes }) =>
        !attributes.has('src') && attributes.get('type') !== 'application/ld+json',
    );

  /** What the browser holds a <script> to: the most specific directive present, and the first of its name. */
  function scriptSources(headers: Answer['headers']): string[] {
    const policy = headers.get('Content-Security-Policy') ?? '';
    // A comma would begin a second policy, and the browser applies them all.
    expect(policy).not.toContain(',');
    const directives = new Map<string, string[]>();
    for (const directive of policy.split(';')) {
      const [name = '', ...sources] = directive.trim().split(/\s+/);
      const key = name.toLowerCase();
      if (!directives.has(key)) directives.set(key, sources);
    }
    const applied = ['script-src-elem', 'script-src', 'default-src'].find((name) =>
      directives.has(name),
    );
    return applied ? directives.get(applied)! : [];
  }

  it('a page kept at the edge allows its own inline scripts by hash', async () => {
    const page = await get('/companies?sort=count');
    const scripts = inlineScripts(page.body);
    expect(scripts.length).toBeGreaterThan(0);
    const hashes = scripts.map(
      ({ content }) => `'sha256-${createHash('sha256').update(content).digest('base64')}'`,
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
      const nonce = /^'nonce-(\w+)'$/.exec(source ?? '')?.[1] ?? 'none in the policy';
      const scripts = inlineScripts(page.body);
      expect(scripts.length).toBeGreaterThan(0);
      for (const { attributes } of scripts) expect(attributes.get('nonce')).toBe(nonce);
      nonces.add(nonce);
    }
    expect(nonces.size).toBe(2);
  });
});
