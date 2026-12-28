import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Integration proof for the .data single-fetch limiter fix (#184): drive the REAL worker
// `handleRequest` chain end-to-end and assert that an over-limit `/<path>.data` twin is rejected
// with 429 BEFORE React Router's (expensive, D1-backed) loader is ever invoked. Only RR's server
// build is mocked — every limiter, the cache-key computation, the edge-cache lookup, and their
// ordering in app.ts run for real. This is the rung the pure-node unit tests can't reach: it proves
// the loader-unreached property through the actual request pipeline, not the classifier in isolation.

// The RR handler is the thing that runs the loader/D1 query. Replace createRequestHandler with a spy
// so we can assert it is NOT called on the throttled path (and IS called when under the limit).
const rrLoader = vi.fn(async () => new Response('LOADER RAN', { status: 200 }));
vi.mock('react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router')>()),
  createRequestHandler: () => rrLoader,
}));
// The virtual server build is only imported lazily by the real handler (which we've replaced), but
// stub it so vitest never tries to resolve the Vite virtual module during transform.
vi.mock('virtual:react-router/server-build', () => ({ default: {} }));

// app.ts reads `caches.default` at module-init, so the global must exist before it is imported.
const cacheStore = {
  match: vi.fn(async () => undefined),
  put: vi.fn(async () => undefined),
  delete: vi.fn(async () => false),
};
(globalThis as unknown as { caches: unknown }).caches = { default: cacheStore };

// A limiter binding that always reports the key is over the limit (deterministic — the real binding
// is external infra; stubbing it is exactly what the unit specs do). `success:false` ⇒ 429.
const overLimit = { limit: vi.fn(async () => ({ success: false })) } as unknown as RateLimit;
const underLimit = { limit: vi.fn(async () => ({ success: true })) } as unknown as RateLimit;

const env = (limiter: RateLimit) =>
  ({
    SEARCH_RATE_LIMITER: limiter,
    AGG_RATE_LIMITER: limiter,
    CSV_RATE_LIMITER: limiter,
    ASSISTANT_RATE_LIMITER: limiter,
  }) as unknown as Env;

const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

// app.ts's default `fetch` uses the strict ExportedHandler signature (Request<…IncomingRequestCf…>);
// this test drives it with plain `new Request()`s, so bind a loosened callable via the module default.
type WorkerFetch = (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;
let workerFetch: WorkerFetch;

beforeAll(async () => {
  vi.stubEnv('DEV', false);
  workerFetch = (await import('./app')).default.fetch as unknown as WorkerFetch;
});

afterEach(() => {
  rrLoader.mockClear();
  cacheStore.match.mockClear();
  cacheStore.put.mockClear();
});

// The limited single-fetch twins, each exercised through the full pipeline.
const twins: Array<{ name: string; method: string; url: string }> = [
  { name: 'search', method: 'GET', url: 'http://local/search.data?q=eon' },
  { name: 'aggregation /companies', method: 'GET', url: 'http://local/companies.data' },
  { name: 'aggregation /authorities', method: 'GET', url: 'http://local/authorities.data' },
  { name: 'assistant', method: 'POST', url: 'http://local/assistant/chat.data' },
];

describe('handleRequest — .data twins are throttled before the loader runs (#184)', () => {
  for (const { name, method, url } of twins) {
    it(`429s the over-limit ${name} .data twin and never invokes the RR loader`, async () => {
      const req = new Request(url, { method, headers: { 'CF-Connecting-IP': '203.0.113.99' } });
      const res = await workerFetch(req, env(overLimit), ctx);

      expect(res.status, `${url} should be throttled`).toBe(429);
      expect(res.headers.get('Retry-After')).toBe('60');
      // The critical property: the D1-backed loader was short-circuited, not merely rate-accounted.
      expect(rrLoader, `${url} must not reach the loader`).not.toHaveBeenCalled();
    });
  }

  it.each(['/assistant/chat', '/assistant/chat.data', '//assistant/chat/'])(
    'never reaches the paid route with a key and no limiter: %s (issue #155)',
    async (path) => {
      const req = new Request(`http://local${path}`, { method: 'POST' });
      const res = await workerFetch(req, { BGGPT_API_KEY: 'test' } as unknown as Env, ctx);
      expect(res.status).toBe(503);
      expect(rrLoader).not.toHaveBeenCalled();
    },
  );

  it('leaves the other limited routes open without a limiter, key or no key', async () => {
    const req = new Request('http://local/search.data?q=eon');
    const res = await workerFetch(req, { BGGPT_API_KEY: 'test' } as unknown as Env, ctx);
    expect(res.status).toBe(200);
  });

  it('refuses the CSV export’s .data twin with a 404, under the limit too, before the loader', async () => {
    const req = new Request('http://local/contracts.csv.data', {
      headers: { 'CF-Connecting-IP': '203.0.113.96' },
    });
    const res = await workerFetch(req, env(underLimit), ctx);

    expect(res.status).toBe(404);
    expect(rrLoader).not.toHaveBeenCalled();
  });

  it('lets an under-limit /search.data twin through to the loader (no over-blocking)', async () => {
    const req = new Request('http://local/search.data?q=eon', {
      headers: { 'CF-Connecting-IP': '203.0.113.98' },
    });
    const res = await workerFetch(req, env(underLimit), ctx);

    expect(res.status).toBe(200);
    expect(rrLoader).toHaveBeenCalledTimes(1);
  });

  it('reaches the search limiter only after an edge-cache MISS on the .data twin', async () => {
    // Ordering guard: agg/search/assistant limiters run AFTER the cache lookup in handleRequest, so a
    // GET .data twin must miss the cache (match → undefined) and still get throttled.
    const req = new Request('http://local/companies.data', {
      headers: { 'CF-Connecting-IP': '203.0.113.97' },
    });
    const res = await workerFetch(req, env(overLimit), ctx);

    expect(cacheStore.match).toHaveBeenCalledTimes(1); // cache was consulted
    expect(res.status).toBe(429); // and the limiter still fired on the miss
    expect(rrLoader).not.toHaveBeenCalled();
  });
});

// The worker is the single source of the noindex signal for /conflicts (a personal-names surface). It must
// stamp X-Robots-Tag on BOTH the HTML and the single-fetch `.data` twin — the twin is JSON with no <head> to
// carry a route <meta robots>, and a resource route's loader `data(..., {headers})` doesn't propagate to it.
// The env binds no limiter, so the fail-open limiters let each request reach the (mocked) loader.
describe('handleRequest — production indexing policy (HTML + .data twin)', () => {
  const noindexed = [
    '/conflicts',
    '/conflicts.data', // leaderboard twin
    '/conflicts/official/test-person',
    '/conflicts/company/000000000',
    // The exact gap Playwright caught: the resource-route twin, whose loader header never propagated.
    '/conflicts/link/self/test-person/000000000/contracts.data',
    // Search now surfaces свързани-лица officials by name → its HTML, its .data twin, and the
    // /search/suggest typeahead JSON (a headless resource route) all name individuals.
    '/persons/abc',
    '/persons/abc.data',
    '/contracts.csv',
    '/companies.data',
    '/conflicts/methodology.data',
    '/search?q=fixture',
    '/search.data?q=fixture',
    '/search/suggest?q=fixture',
  ];
  for (const path of noindexed) {
    it(`sets X-Robots-Tag: noindex on ${path}`, async () => {
      const req = new Request(`https://sigma.midt.bg${path}`, {
        headers: { 'CF-Connecting-IP': '203.0.113.50' },
      });
      const res = await workerFetch(req, env(underLimit), ctx);
      expect(res.status).toBe(200);
      expect(res.headers.get('X-Robots-Tag')).toBe('noindex');
    });
  }

  // Methodology is the deliberately-indexed public credibility anchor (ADR-0020/0021) — HTML and .data alike.
  // Indexed on the production site only: every other host is noindex as a whole.
  for (const url of ['https://sigma.midt.bg/conflicts/methodology']) {
    it(`does NOT noindex ${url.replace('https://sigma.midt.bg', '')} (indexed anchor)`, async () => {
      const req = new Request(url, { headers: { 'CF-Connecting-IP': '203.0.113.51' } });
      const res = await workerFetch(req, env(underLimit), ctx);
      expect(res.headers.get('X-Robots-Tag')).toBeNull();
    });
  }

  it('does NOT noindex a company listing (/companies) on the production site', async () => {
    const req = new Request('https://sigma.midt.bg/companies', {
      headers: { 'CF-Connecting-IP': '203.0.113.52' },
    });
    const res = await workerFetch(req, env(underLimit), ctx);
    expect(res.headers.get('X-Robots-Tag')).toBeNull();
  });

  // Stage, dev and the production Worker's workers.dev twin serve the same pages: none of them is indexed.
  it('noindexes every page outside the production site', async () => {
    for (const url of [
      'https://sigma-stage.midt.bg/companies',
      'https://sigma-dev.cf-midt.workers.dev/conflicts/methodology',
      'https://sigma.cf-midt.workers.dev/',
    ]) {
      const req = new Request(url, { headers: { 'CF-Connecting-IP': '203.0.113.53' } });
      const res = await workerFetch(req, env(underLimit), ctx);
      expect(res.headers.get('X-Robots-Tag'), url).toBe('noindex');
    }
  });
});

// The browser discovers a page it has no code for by asking `/__manifest?paths=…&version=…`. Without both
// params React Router answers „version mismatch“: the first click reloads the document, every later one
// lands on a 404 that never reaches the server. So the pipeline must hand them over untouched.
describe('handleRequest — route discovery keeps its query', () => {
  const url = 'http://local/__manifest?paths=%2Fcontracts%2C%2Fpersons%2Fabc&version=abc123';

  it('passes paths and version through to React Router', async () => {
    await workerFetch(new Request(url), env(underLimit), ctx);
    const seen = new URL((rrLoader.mock.calls[0] as unknown as [Request])[0].url);
    expect(seen.searchParams.get('paths')).toBe('/contracts,/persons/abc');
    expect(seen.searchParams.get('version')).toBe('abc123');
  });

  it('never reads or stores the answer in the edge cache, whose key would not carry them', async () => {
    rrLoader.mockResolvedValueOnce(
      new Response('{}', { status: 200, headers: { 'Cache-Control': 'public, s-maxage=60' } }),
    );
    await workerFetch(new Request(url), env(underLimit), ctx);
    expect(cacheStore.match).not.toHaveBeenCalled();
    expect(cacheStore.put).not.toHaveBeenCalled();
  });
});
