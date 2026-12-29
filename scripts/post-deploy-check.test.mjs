import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nonceLessSecurityHeaders } from '../apps/web/app/lib/security.ts';
import { CONTRACTS_CSV_COLUMNS } from '../packages/db/src/queries/contracts-csv-columns.ts';
import {
  awaitHealth,
  checkPages,
  codeDataVersion,
  compareGenerations,
  cspProblem,
  csvRecords,
  dataProblem,
  DEFAULT_PATHS,
  ERROR_HEADINGS,
  ERROR_TITLES,
  judgeHealth,
  listedContract,
  PAGE_HEADINGS,
  PAGE_TITLES,
  parseArgs,
  REQUEST_TIMEOUT_MS,
  run,
  shortCommit,
  STALE_WINDOW_SECONDS,
} from './post-deploy-check.mjs';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const COMMIT = '0123456789ab';
const GEN = '2000-05-31 04:05:06';
const BASE = 'https://site.example';

function report(overrides = {}) {
  const { data, runs, ...rest } = overrides;
  return {
    status: 'ok',
    db: 'ok',
    checkedAt: '2000-06-01T00:00:00.000Z',
    code: { commit: COMMIT },
    data: {
      version: 5,
      builtAt: '2000-05-01T00:00:00Z',
      builtFromCommit: COMMIT,
      generation: GEN,
      asOf: '2000-05-30',
      ...data,
    },
    runs: {
      refresh: { publishedAt: GEN, unsettledWindows: 0, oldestUnsettledAgeSeconds: null },
      registry: { changesThrough: '2000-05-29' },
      declarations: { relatedPersonsPublishedAt: '2000-05-27T08:00:00Z' },
      ...runs,
    },
    ...rest,
  };
}

const CSP = nonceLessSecurityHeaders([`'sha256-${'A'.repeat(43)}='`], true).get(
  'Content-Security-Policy',
);
const SUBJECT = 'Доставка на „тестови“ материали & уреди';
const html = (title, main) =>
  `<!DOCTYPE html><html lang="bg"><head><title>${title}</title></head><body><main id="main">${main}</main></body></html>`;
const row = (id, subject) =>
  `<tr class="contract-row"><td><a class="title" href="/contracts/${id}" data-discover="true">${subject}</a></td>` +
  '<td><a href="/authorities/999000155">Община Тест</a> <a href="/companies/999000113">ТЕСТ ГРУП ЕООД</a></td></tr>';
const LIST = html(
  PAGE_TITLES['/contracts'],
  `<h1>Договори</h1><table><tr><th>Договор</th></tr>${row('e2e-01', 'Доставка на „тестови“ материали &amp; уреди')}</table>`,
);
const CONTRACT_PATH = '/contracts/e2e-01';
const searchPath = (query) => `/search?q=${encodeURIComponent(query)}`;
const SEARCH_PATH = searchPath('доставка тестови материали уреди');
/** The page of a contract, as its route writes it: the subject, the two parties and the facts. */
const contractPage = (subject, authority = '999000155') =>
  html(
    `${subject} — СИГМА`,
    `<h1 class="t-md">${subject}</h1><p>между <a href="/authorities/${authority}">Община Тест</a> и ` +
      '<a href="/companies/999000113">ТЕСТ ГРУП ЕООД</a></p>' +
      '<section class="section" aria-labelledby="facts"><h2 id="facts">Подробности</h2></section>',
  );
/** The page of a search, with a result for a contract unless `results` says otherwise. */
const searchPage = (
  query,
  results = '<section class="results-group"><a class="result" href="/contracts/e2e-07" data-discover="true">Договор</a></section>',
) => html(`Търсене: „${query}“ — СИГМА`, `<h1>${query}</h1>${results}`);
const CSV_PATH = '/contracts.csv?authority=999000155&bidder=999000113';
const CSV_HEADER = `\uFEFF${CONTRACTS_CSV_COLUMNS.join(',')}\n`;
const CSV_ROW = `e2e-01,"Доставка, на ""тестови""\nматериали"${','.repeat(CONTRACTS_CSV_COLUMNS.length - 2)}\n`;

/** What React Router sends for a page: the data of the root, and `result` for the route. */
const routeData = (route, result, rootResult = { _5: 6 }) =>
  `${JSON.stringify([
    ...[{ _1: 2, _3: 4 }, 'root', rootResult, route, result, 'data', { _7: 8 }, 'footer', true],
    ...[{ _10: 11 }, 'items', [], 'error', ['ErrorResponse', 14, 15, 14], 'missing', 200],
  ])}\n`;

/** The data of a page as React Router sends it. */
const pageData = (path) => {
  const route = path === '/_root.data' ? 'home' : path.slice(1, -'.data'.length);
  return routeData(`routes/${route}`, { _5: 9 });
};

/** What a working site answers: the body and its content type. */
function healthy(path) {
  const { pathname } = new URL(path, BASE);
  if (pathname.endsWith('.data')) return [pageData(pathname), 'text/x-script'];
  if (path.startsWith('/contracts.csv')) return [CSV_HEADER + CSV_ROW, 'text/csv; charset=utf-8'];
  const page = (body) => [body, 'text/html; charset=utf-8'];
  if (path === '/contracts') return page(LIST);
  if (path.startsWith('/contracts/')) return page(contractPage(SUBJECT.replace('&', '&amp;')));
  if (path.startsWith('/search'))
    return page(searchPage(new URL(path, BASE).searchParams.get('q')));
  return page(
    html(PAGE_TITLES[path] ?? 'Страница — СИГМА', `<h1>${PAGE_HEADINGS[path] ?? 'Заглавие'}</h1>`),
  );
}

/**
 * A fake site. `health` is a list of reports served in turn (the last one repeats); `page(path, n)` gives
 * the headers of the n-th request for that path, and a `body` when it is not the one of a working site.
 */
function site({ health = [report()], page = () => ({}), healthHeaders = {} } = {}) {
  const requests = [];
  const signals = [];
  let healthCalls = 0;
  const pageCalls = new Map();
  const fetchImpl = async (url, init) => {
    const path = url.slice(BASE.length);
    requests.push(path);
    signals.push(init?.signal);
    if (path === '/health') {
      const body = health[Math.min(healthCalls++, health.length - 1)];
      if (body instanceof Error) throw body;
      if (typeof body === 'number') return new Response('<html>not found</html>', { status: body });
      return new Response(JSON.stringify(body), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          ...healthHeaders,
        },
      });
    }
    const n = (pageCalls.get(path) ?? 0) + 1;
    pageCalls.set(path, n);
    const [good, type] = healthy(path);
    const {
      status = 200,
      body = good,
      ...headers
    } = {
      'X-Sigma-Version': COMMIT,
      'X-Sigma-Generation': path.startsWith('/contracts.csv') ? null : GEN,
      'X-Edge-Cache': 'MISS',
      'Content-Type': type,
      'Content-Security-Policy': type.startsWith('text/html') ? CSP : null,
      ...page(path, n),
    };
    for (const [k, v] of Object.entries(headers)) if (v === null) delete headers[k];
    return new Response(body, { status, headers });
  };
  return { fetchImpl, requests, signals };
}

function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms) => void (t += ms) };
}

const options = (extra = {}) => ({
  base: BASE,
  commit: SHA,
  strict: true,
  builtAt: null,
  dataVersion: 5,
  paths: ['/', '/contracts.data'],
  timeoutMs: 60_000,
  ...extra,
});

const quiet = { log: () => {} };

test('a site serving this commit and its generation passes', async () => {
  const { fetchImpl } = site();
  assert.deepEqual(await run(options(), { fetchImpl, ...clock(), ...quiet }), {
    failures: [],
    warnings: [],
  });
});

test('waits for the new version to reach the location before judging it', async () => {
  const old = report({ code: { commit: 'ffffffffffff' } });
  const { fetchImpl, requests } = site({ health: [404, old, report()] });
  const result = await run(options(), { fetchImpl, ...clock(), ...quiet });
  assert.deepEqual(result.failures, []);
  assert.equal(requests.filter((path) => path === '/health').length, 3);
});

test('fails when /health never reports the commit in time', async () => {
  const old = report({ code: { commit: 'ffffffffffff' } });
  const { fetchImpl } = site({ health: [old] });
  const { failures } = await run(options({ timeoutMs: 20_000 }), {
    fetchImpl,
    ...clock(),
    ...quiet,
  });
  assert.equal(failures.length, 1);
  assert.match(
    failures[0],
    /did not report commit 0123456789ab .* within 20s — last seen: HTTP 200, commit ffffffffffff/,
  );
});

test('fails when the old version has no /health at all', async () => {
  const { fetchImpl } = site({ health: [404] });
  const { failures } = await run(options({ timeoutMs: 0 }), { fetchImpl, ...clock(), ...quiet });
  assert.match(failures[0], /last seen: HTTP 404, not a health report/);
});

test('keeps waiting while D1 refuses /health, and fails in strict mode if it never answers', async () => {
  const degraded = report({ status: 'degraded', db: 'overloaded' });
  const recovers = site({ health: [degraded, degraded, report()] });
  assert.deepEqual(
    (await run(options(), { fetchImpl: recovers.fetchImpl, ...clock(), ...quiet })).failures,
    [],
  );

  const stuck = site({ health: [degraded] });
  const { failures } = await run(options({ timeoutMs: 10_000 }), {
    fetchImpl: stuck.fetchImpl,
    ...clock(),
    ...quiet,
  });
  assert.match(failures[0], /status degraded \(db overloaded\)/);
});

test("without --strict, a current build whose database never answers warns and still proves every page's build", async () => {
  const degraded = report({ status: 'degraded', db: 'overloaded' });
  const stuck = site({ health: [degraded] });
  const result = await run(options({ strict: false, timeoutMs: 10_000 }), {
    fetchImpl: stuck.fetchImpl,
    ...clock(),
    ...quiet,
  });
  assert.deepEqual(result.failures, []);
  assert.equal(result.warnings.length, 1);
  assert.match(
    result.warnings[0],
    /reports commit 0123456789ab but its database did not answer within 10s .*status degraded \(db overloaded\)\); the data version and generation are unproven/,
  );
  assert.deepEqual(
    stuck.requests.filter((path) => path !== '/health'),
    ['/', '/contracts.data'],
  );

  // The build is still checked: a page from another build fails, a degraded page does not matter.
  const wrongBuild = site({
    health: [degraded],
    page: (path) =>
      path === '/'
        ? { 'X-Sigma-Version': 'ffffffffffff', 'X-Edge-Cache': 'HIT' }
        : { 'X-Sigma-Generation': null, 'X-Sigma-Degraded': 'footer' },
  });
  const { failures } = await run(options({ strict: false, timeoutMs: 10_000 }), {
    fetchImpl: wrongBuild.fetchImpl,
    ...clock(),
    ...quiet,
  });
  assert.deepEqual(failures, [
    '/: rendered by build ffffffffffff, not 0123456789ab (X-Edge-Cache: HIT)',
  ]);
});

test('without --strict, a /health that never named this commit still fails', async () => {
  const old = report({ code: { commit: 'ffffffffffff' }, status: 'degraded', db: 'overloaded' });
  const { fetchImpl } = site({ health: [old] });
  const { failures, warnings } = await run(options({ strict: false, timeoutMs: 10_000 }), {
    fetchImpl,
    ...clock(),
    ...quiet,
  });
  assert.match(failures[0], /did not report commit 0123456789ab/);
  assert.deepEqual(warnings, []);
});

test('a degraded /health that could be cached is still a failure', async () => {
  const degraded = report({ status: 'degraded', db: 'overloaded' });
  const { fetchImpl } = site({
    health: [degraded],
    healthHeaders: { 'Cache-Control': 'public, s-maxage=60' },
  });
  const { failures } = await run(options({ strict: false, timeoutMs: 0 }), {
    fetchImpl,
    ...clock(),
    ...quiet,
  });
  assert.deepEqual(failures, ['/health may be cached (Cache-Control: public, s-maxage=60)']);
});

test('a network error while polling is a miss, not a crash', async () => {
  const { fetchImpl } = site({ health: [new Error('connection reset'), report()] });
  assert.deepEqual((await run(options(), { fetchImpl, ...clock(), ...quiet })).failures, []);
  const down = site({ health: [new Error('connection reset')] });
  const { failures } = await run(options({ timeoutMs: 0 }), {
    fetchImpl: down.fetchImpl,
    ...clock(),
    ...quiet,
  });
  assert.match(failures[0], /request failed: connection reset/);
});

test('fails when /health could be cached', async () => {
  const { fetchImpl } = site({ healthHeaders: { 'Cache-Control': 'public, s-maxage=60' } });
  const { failures } = await run(options(), { fetchImpl, ...clock(), ...quiet });
  assert.deepEqual(failures, ['/health may be cached (Cache-Control: public, s-maxage=60)']);
});

test('an older copy this build cached before a refresh is a warning, served by design', async () => {
  const { fetchImpl, requests } = site({
    page: (path) =>
      path === '/contracts.data'
        ? { 'X-Sigma-Generation': '2000-05-30 04:05:06', 'X-Edge-Cache': 'HIT' }
        : {},
  });
  const result = await run(options(), { fetchImpl, ...clock(), ...quiet });
  assert.deepEqual(result, {
    failures: [],
    warnings: [
      `/contracts.data: an edge copy of this build from before the refresh that published ${GEN} shows 2000-05-30 04:05:06; served by design until it expires`,
    ],
  });
  // Retrying does not change an edge copy.
  assert.equal(requests.filter((path) => path === '/contracts.data').length, 1);
});

test('a generation newer than /health, unreadable, or older on a fresh render fails', async () => {
  const cases = [
    [
      { 'X-Sigma-Generation': '2000-06-02 00:00:00', 'X-Edge-Cache': 'HIT' },
      `/: shows data generation 2000-06-02 00:00:00, /health says ${GEN} (X-Edge-Cache: HIT)`,
    ],
    [
      { 'X-Sigma-Generation': 'yesterday', 'X-Edge-Cache': 'HIT' },
      `/: shows data generation yesterday, which cannot be compared with /health's ${GEN}`,
    ],
    [
      { 'X-Sigma-Generation': '2000-05-30 04:05:06', 'X-Edge-Cache': 'MISS' },
      `/: shows data generation 2000-05-30 04:05:06, /health says ${GEN} (X-Edge-Cache: MISS)`,
    ],
    [
      { 'X-Sigma-Generation': null, 'X-Edge-Cache': 'MISS' },
      `/: names no data generation, /health says ${GEN} (X-Edge-Cache: MISS)`,
    ],
  ];
  for (const [headers, failure] of cases) {
    const { fetchImpl } = site({ page: (path) => (path === '/' ? headers : {}) });
    const { failures } = await run(options(), { fetchImpl, ...clock(), ...quiet });
    assert.deepEqual(failures, [failure]);
  }
});

test('an older copy from another build fails: the build is checked first', async () => {
  const { fetchImpl } = site({
    page: (path) =>
      path === '/'
        ? {
            'X-Sigma-Version': 'ffffffffffff',
            'X-Sigma-Generation': '2000-05-30 04:05:06',
            'X-Edge-Cache': 'HIT',
          }
        : {},
  });
  const { failures } = await run(options(), { fetchImpl, ...clock(), ...quiet });
  assert.deepEqual(failures, [
    '/: rendered by build ffffffffffff, not 0123456789ab (X-Edge-Cache: HIT)',
  ]);
});

test('fails when no page at all proves the generation, even if each one alone only warns', async () => {
  const everyPageOld = site({
    page: () => ({ 'X-Sigma-Generation': '2000-05-30 04:05:06', 'X-Edge-Cache': 'HIT' }),
  });
  const old = await run(options(), { fetchImpl: everyPageOld.fetchImpl, ...clock(), ...quiet });
  assert.deepEqual(old.failures, [
    `no page proved the data generation ${GEN} that /health reports`,
  ]);
  assert.equal(old.warnings.length, 2);

  const everyPageDegraded = site({
    page: () => ({ 'X-Sigma-Generation': null, 'X-Sigma-Degraded': 'footer' }),
  });
  const degraded = await run(options(), {
    fetchImpl: everyPageDegraded.fetchImpl,
    ...clock(),
    ...quiet,
  });
  assert.deepEqual(degraded.failures, [
    `no page proved the data generation ${GEN} that /health reports`,
  ]);
});

test('a page from the previous build fails after its retries', async () => {
  const { fetchImpl, requests } = site({
    page: (path) =>
      path === '/' ? { 'X-Sigma-Version': 'ffffffffffff', 'X-Edge-Cache': 'HIT' } : {},
  });
  const { failures } = await run(options(), { fetchImpl, ...clock(), ...quiet });
  assert.deepEqual(failures, [
    '/: rendered by build ffffffffffff, not 0123456789ab (X-Edge-Cache: HIT)',
  ]);
  assert.equal(requests.filter((path) => path === '/').length, 4);
});

test('a location still on the previous build is retried until it catches up', async () => {
  const { fetchImpl } = site({
    page: (path, n) => (path === '/' && n < 3 ? { 'X-Sigma-Version': 'ffffffffffff' } : {}),
  });
  assert.deepEqual((await run(options(), { fetchImpl, ...clock(), ...quiet })).failures, []);
});

test('a refresh that publishes during the check moves the expected generation on', async () => {
  const NEXT = '2000-06-01 10:00:00';
  const { fetchImpl } = site({
    health: [report(), report({ data: { generation: NEXT } })],
    page: (path) => (path === '/contracts.data' ? { 'X-Sigma-Generation': NEXT } : {}),
  });
  assert.deepEqual((await run(options(), { fetchImpl, ...clock(), ...quiet })).failures, []);
});

test('a page rendered without the footer row is retried, and warns if it stays so', async () => {
  const transient = site({
    page: (path, n) =>
      path === '/' && n === 1 ? { 'X-Sigma-Generation': null, 'X-Sigma-Degraded': 'footer' } : {},
  });
  assert.deepEqual(await run(options(), { fetchImpl: transient.fetchImpl, ...clock(), ...quiet }), {
    failures: [],
    warnings: [],
  });

  const persistent = site({
    page: (path) =>
      path === '/' ? { 'X-Sigma-Generation': null, 'X-Sigma-Degraded': 'footer' } : {},
  });
  const result = await run(options(), {
    fetchImpl: persistent.fetchImpl,
    ...clock(),
    ...quiet,
  });
  assert.deepEqual(result, {
    failures: [],
    warnings: [
      '/: rendered without its footer (D1 refused the read), so it does not prove the generation',
    ],
  });
  assert.equal(persistent.requests.filter((path) => path === '/').length, 4);
});

test('a page of the right generation that says its data is missing fails in strict mode', async () => {
  const MISSING = `says that data it is made of is missing (X-Sigma-Degraded: data), though /health reports the published generation ${GEN}`;
  const page = (path) => (path === '/companies' ? { 'X-Sigma-Degraded': 'data' } : {});
  assert.deepEqual((await runDefault(page)).failures, [`/companies: ${MISSING}`]);
  const lenient = await runDefault(page, { strict: false });
  assert.deepEqual(lenient.failures, []);
  assert.deepEqual(lenient.warnings, [`/companies: ${MISSING}`]);
  // A refresh that is just building them is waited out.
  const passing = await runDefault((path, n) => (n < 3 ? page(path) : {}));
  assert.deepEqual([passing.failures, passing.warnings], [[], []]);
  // Without the generation as well, it is still the data that is missing.
  const both = { 'X-Sigma-Degraded': 'data', 'X-Sigma-Generation': null };
  assert.deepEqual(await failuresWith('/companies.data', both), [`/companies.data: ${MISSING}`]);
  // On every page: waited out once, each one named, and the generation itself is proved.
  const everywhere = await runDefault(() => ({ 'X-Sigma-Degraded': 'data' }), { strict: false });
  assert.deepEqual(everywhere.failures, []);
  assert.ok(everywhere.warnings.length >= DEFAULT_PATHS.length);
  assert.ok(everywhere.waited <= 30_000, `${everywhere.waited} ms`);
});

test('a page without another optional part is retried, and warns if it stays so', async () => {
  const { failures, warnings, requests } = await runDefault((path) =>
    path === CONTRACT_PATH ? { 'X-Sigma-Degraded': 'party-totals' } : {},
  );
  assert.deepEqual(failures, []);
  assert.deepEqual(warnings, [
    'contract page: rendered without its party-totals (D1 refused the read)',
  ]);
  assert.equal(requests.filter((path) => path === CONTRACT_PATH).length, 4);
});

test('the empty data of a page fails', async () => {
  assert.deepEqual(await failuresWith('/companies.data', { body: '\n' }), [
    '/companies.data: is empty',
  ]);
});

test('data that the browser cannot use fails', async () => {
  const good = pageData('/companies.data');
  for (const [answer, problem] of [
    [{ body: '{}\n' }, 'is not the whole data of a page'],
    [{ body: good.slice(0, -5) }, 'is not the whole data of a page'],
    [{ body: good.trimEnd() }, 'is not the whole data of a page'],
    [{ body: '[]\n' }, 'has no data of routes/companies'],
    [{ body: pageData('/authorities.data') }, 'has no data of routes/companies'],
    [{ body: good.replace('"data"', '"error"') }, 'has an error in place of the data of root'],
    // The root keeps its data in all of these, and the status is 200.
    ...[
      [{ _12: 13 }, 'has an error in place of the data of routes/companies'],
      [{ _5: -5 }, 'has no data of routes/companies'], // null
      [{ _5: -7 }, 'has no data of routes/companies'], // undefined
      [{ _5: 11 }, 'has no data of routes/companies'], // a list
      [{ _5: 16 }, 'has no data of routes/companies'], // nothing at that place
      [{}, 'has no data of routes/companies'],
    ].map(([result, problem]) => [{ body: routeData('routes/companies', result) }, problem]),
    [{ body: routeData('routes/companies', { _5: 9 }, { _5: -5 }) }, 'has no data of root'],
    [
      { body: routeData('routes/companies', { _5: 9 }, { _12: 13 }) },
      'has an error in place of the data of root',
    ],
    [{ 'Content-Type': 'text/html' }, 'answers text/html, not the data of a page'],
  ])
    assert.deepEqual(await failuresWith('/companies.data', answer), [
      `/companies.data: ${problem}`,
    ]);
  // Another address given with --path, whose route is not known here. What follows the first line is not read.
  const data = (body) => dataProblem({ type: 'text/x-script', body });
  assert.equal(data(`${good}P1:[1]\n`), null);
  assert.equal(data(routeData('routes/other', { _5: -5 })), null);
  assert.match(data(routeData('routes/other', { _12: 13 })), /^has an error in place/);
});

test('page data given with --path is told by its path, and must be the data of that page', async () => {
  const other = { body: routeData('routes/other', { _5: 9 }) };
  const read = (path, body) =>
    runDefault(() => ({ body, 'Content-Type': 'text/x-script' }), { paths: [path] });
  for (const [path, route] of [
    ['/companies.data?year=2026', 'routes/companies'],
    ['/persons/0a1b.data', 'routes/person'],
    ['/companies/999000113.data?year=2026', 'routes/company'],
    ['/authorities/999000155.data', 'routes/authority'],
    ['/contracts/e2e-01.data', 'routes/contract'],
    ['/companies.data?_routes=routes/companies', 'routes/companies'],
  ]) {
    assert.deepEqual((await read(path, routeData(route, { _5: 9 }))).failures, [], path);
    assert.equal((await read(path, other.body)).failures[0], `${path}: has no data of ${route}`);
  }
  // Only what was asked for: the answer holds no other route.
  const partial = '/contracts.data?_routes=root';
  assert.deepEqual((await read(partial, other.body)).failures, []);
  // A page stays a page when only its query ends so.
  assert.deepEqual((await runDefault(() => ({}), { paths: ['/map?q=.data'] })).failures, []);
});

test('a page that does not answer 200 fails', async () => {
  const { fetchImpl } = site({ page: (path) => (path === '/' ? { status: 503 } : {}) });
  const { failures } = await run(options(), { fetchImpl, ...clock(), ...quiet });
  assert.deepEqual(failures, ['/: HTTP 503']);
});

test('every request gives up after its own timeout', async () => {
  const { fetchImpl, signals } = site();
  await run(options(), { fetchImpl, ...clock(), ...quiet });
  assert.ok(signals.length > 0);
  assert.ok(signals.every((signal) => signal instanceof AbortSignal));
  assert.equal(REQUEST_TIMEOUT_MS, 15_000);

  const hung = async (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });
  const { failures } = await run(options({ timeoutMs: 0 }), {
    fetchImpl: hung,
    ...clock(),
    ...quiet,
    requestTimeoutMs: 5,
  });
  assert.match(failures[0], /last seen: request failed: .*timeout/i);
});

test('a page request that throws is reported, not a crash', async () => {
  const { fetchImpl: base } = site();
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/contracts.data')) throw new Error('timeout');
    return base(url, init);
  };
  const { failures } = await run(options(), { fetchImpl, ...clock(), ...quiet });
  assert.deepEqual(failures, ['/contracts.data: request failed: timeout']);
});

test('another data version fails in strict mode and warns otherwise', async () => {
  const { fetchImpl } = site({ health: [report({ data: { version: 4 } })] });
  const strict = await run(options(), { fetchImpl, ...clock(), ...quiet });
  assert.deepEqual(strict.failures, [
    'the served slot holds data version 4, this code computes version 5',
  ]);
  const lenient = await run(options({ strict: false }), { fetchImpl, ...clock(), ...quiet });
  assert.deepEqual(lenient, {
    failures: [],
    warnings: ['the served slot holds data version 4, this code computes version 5'],
  });
});

test('a slot without a data version is named as such', () => {
  const { failures } = judgeHealth(report({ data: { version: null } }), {
    expectedVersion: 5,
    builtAt: null,
    strict: true,
  });
  assert.deepEqual(failures, [
    'the served slot holds data version none, this code computes version 5',
  ]);
});

test('--built-at proves the switch reached the new slot', async () => {
  const { fetchImpl } = site();
  const switched = await run(options({ builtAt: '2000-05-01T00:00:00Z' }), {
    fetchImpl,
    ...clock(),
    ...quiet,
  });
  assert.deepEqual(switched.failures, []);
  const notYet = await run(options({ builtAt: '2000-05-20T00:00:00Z' }), {
    fetchImpl,
    ...clock(),
    ...quiet,
  });
  assert.deepEqual(notYet.failures, [
    'the served slot was built at 2000-05-01T00:00:00Z, expected 2000-05-20T00:00:00Z — the switch has not taken effect',
  ]);
});

test('a slot with no published generation fails without checking pages', async () => {
  const { fetchImpl, requests } = site({ health: [report({ data: { generation: null } })] });
  const { failures } = await run(options(), { fetchImpl, ...clock(), ...quiet });
  assert.deepEqual(failures, ['the served slot has no published data generation']);
  assert.deepEqual(requests, ['/health']);
});

test('unsettled refresh windows warn only once they outlive a refresh cycle', () => {
  const windows = (age) =>
    report({
      runs: {
        refresh: { publishedAt: GEN, unsettledWindows: 2, oldestUnsettledAgeSeconds: age },
      },
    });
  const judge = (body) => judgeHealth(body, { expectedVersion: 5, builtAt: null, strict: true });
  const old = judge(windows(STALE_WINDOW_SECONDS + 3600));
  assert.deepEqual(old.failures, []);
  assert.deepEqual(old.warnings, [
    '2 refresh window(s) are not settled, the oldest for 7 h: a run did not pass its integrity gate or stopped',
  ]);
  assert.deepEqual(judge(windows(STALE_WINDOW_SECONDS)).warnings, []);
  assert.deepEqual(judge(report({ runs: { refresh: undefined } })).warnings, []);
});

test('a last refresh that did not verify warns, with when the numbers were last verified', () => {
  const verdict = (fields) =>
    report({
      runs: {
        refresh: {
          publishedAt: GEN,
          unsettledWindows: 0,
          oldestUnsettledAgeSeconds: null,
          ...fields,
        },
      },
    });
  const judge = (body) => judgeHealth(body, { expectedVersion: 5, builtAt: null, strict: true });
  const at = '2000-05-31T06:35:00.000Z';
  assert.deepEqual(
    judge(verdict({ verdict: 'violation', verdictAt: at, verifiedAt: '2000-05-31T00:34:00.000Z' })),
    {
      failures: [],
      warnings: [
        `the last refresh's integrity verdict is violation (${at}); the numbers were last verified 2000-05-31T00:34:00.000Z`,
      ],
    },
  );
  assert.deepEqual(
    judge(verdict({ verdict: 'unverified', verdictAt: at, verifiedAt: null })).warnings,
    [
      `the last refresh's integrity verdict is unverified (${at}); the numbers were last verified never on this slot`,
    ],
  );
  assert.deepEqual(judge(verdict({ verdict: 'ok', verdictAt: at, verifiedAt: at })).warnings, []);
  // A slot no refresh has reached the gate on, or a report from before the field existed.
  assert.deepEqual(judge(verdict({ verdict: null })).warnings, []);
  assert.deepEqual(judge(verdict({})).warnings, []);
});

test('generations compare as times, and an unreadable one does not compare', () => {
  assert.equal(compareGenerations('2000-05-30 04:05:06', GEN), -1);
  assert.equal(compareGenerations(GEN, '2000-05-31T04:05:06Z'), 0);
  assert.equal(compareGenerations('2000-06-01 00:00:00.5', GEN), 1);
  assert.equal(compareGenerations('yesterday', GEN), null);
  assert.equal(compareGenerations(GEN, null), null);
  assert.equal(compareGenerations('2000-13-45 00:00:00', GEN), null);
});

test('awaitHealth asks once more right at the deadline, never past it', async () => {
  const { now, sleep } = clock();
  const old = report({ code: { commit: 'ffffffffffff' } });
  const { fetchImpl, requests } = site({ health: [old] });
  const { ready } = await awaitHealth(fetchImpl, BASE, COMMIT, {
    timeoutMs: 15_000,
    intervalMs: 5_000,
    sleep,
    now,
  });
  assert.equal(ready, false);
  assert.equal(requests.length, 4);
  assert.equal(now(), 15_000);
});

test('checkPages releases every body and reports what passed', async () => {
  const { fetchImpl } = site();
  const result = await checkPages(fetchImpl, BASE, COMMIT, GEN, ['/', '/companies.data'], {
    intervalMs: 1,
    sleep: async () => {},
  });
  assert.deepEqual(result, {
    failures: [],
    warnings: [],
    passed: ['/ (MISS)', '/companies.data (MISS)'],
    generation: GEN,
  });
});

test('parseArgs takes the site, the commit and the options', () => {
  assert.deepEqual(
    parseArgs([
      'https://site.example/',
      '--commit',
      SHA,
      '--strict',
      '--built-at',
      '2000-05-01T00:00:00Z',
      '--data-version',
      '4',
      '--path',
      '/map',
      '--timeout',
      '30',
    ]),
    {
      base: 'https://site.example',
      commit: SHA,
      strict: true,
      builtAt: '2000-05-01T00:00:00Z',
      dataVersion: 4,
      paths: ['/map'],
      timeoutMs: 30_000,
    },
  );
  const defaults = parseArgs([BASE, '--commit', SHA]);
  assert.equal(defaults.strict, false);
  assert.equal(defaults.dataVersion, null);
  assert.equal(defaults.timeoutMs, 180_000);
  assert.deepEqual(defaults.paths, DEFAULT_PATHS);
});

test('parseArgs refuses what it cannot check', () => {
  assert.throws(() => parseArgs(['--commit', SHA]), /site URL is required/);
  assert.throws(() => parseArgs([BASE]), /--commit <sha> is required/);
  assert.throws(() => parseArgs([BASE, '--commit', '0123456']), /at least the 12 characters/);
  assert.throws(
    () => parseArgs([BASE, '--commit', SHA, '--data-version', 'x']),
    /must be an integer/,
  );
  assert.throws(() => parseArgs([BASE, '--commit', SHA, '--timeout', 'soon']), /seconds/);
  assert.throws(() => parseArgs([BASE, '--commit', SHA, '--built-at']), /--built-at needs a value/);
  assert.throws(() => parseArgs([BASE, '--commit', SHA, '--bogus']), /unknown option --bogus/);
  const once = {
    '--commit': [SHA],
    '--built-at': ['2000-05-01T00:00:00Z'],
    '--data-version': ['4'],
    '--timeout': ['30'],
    '--strict': [],
  };
  const all = Object.entries(once).flat(2);
  for (const [name, value] of Object.entries(once))
    assert.throws(
      () => parseArgs([BASE, ...all, name, ...value]),
      new RegExp(`${name} is given more than once`),
    );
  assert.deepEqual(parseArgs([BASE, ...all, '--path', '/', '--path', '/map']).paths, ['/', '/map']);
  assert.throws(
    () => parseArgs([BASE, 'https://other.example', '--commit', SHA]),
    /unexpected argument/,
  );
});

test('the commit is compared as the site writes it', () => {
  assert.equal(shortCommit(SHA.toUpperCase()), COMMIT);
});

test('the expected data version defaults to the one this code computes', async () => {
  assert.ok(Number.isInteger(codeDataVersion()));
  const { fetchImpl } = site({ health: [report({ data: { version: codeDataVersion() } })] });
  const result = await run(options({ dataVersion: null }), { fetchImpl, ...clock(), ...quiet });
  assert.deepEqual(result.failures, []);
});

test('the default paths cover pages and their data twins', () => {
  assert.ok(DEFAULT_PATHS.includes('/'));
  assert.ok(DEFAULT_PATHS.some((path) => path.endsWith('.data')));
  assert.ok(DEFAULT_PATHS.every((path) => path.startsWith('/')));
});

/** The default run over a site that differs from a working one only as `page` says. */
async function runDefault(page, extra = {}) {
  const fake = site({ page });
  const time = clock();
  const result = await run(options({ paths: [...DEFAULT_PATHS], ...extra }), {
    fetchImpl: fake.fetchImpl,
    ...time,
    ...quiet,
  });
  return { ...result, requests: fake.requests, waited: time.now() };
}

/** The failures when only `path` differs. */
const failuresWith = async (path, answer) =>
  (await runDefault((asked) => (asked === path ? answer : {}))).failures;

test('a working site costs three requests more: a contract, a search and a CSV, all found on the list', async () => {
  const { failures, warnings, requests } = await runDefault(() => ({}));
  assert.deepEqual({ failures, warnings }, { failures: [], warnings: [] });
  assert.deepEqual(requests, ['/health', ...DEFAULT_PATHS, CONTRACT_PATH, SEARCH_PATH, CSV_PATH]);
});

test('--path without the list asks for nothing else', async () => {
  const { requests, failures } = await runDefault(() => ({}), { paths: ['/map'] });
  assert.deepEqual(failures, []);
  assert.deepEqual(requests, ['/health', '/map']);
});

test('a missing or weakened Content-Security-Policy fails', async () => {
  const cases = [
    [null, 'has no Content-Security-Policy'],
    [
      CSP.replace(/script-src [^;]*/, "script-src 'self' 'unsafe-inline'"),
      "has a weakened Content-Security-Policy: script-src allows „'self' 'unsafe-inline'“ and 0 nonces or hashes",
    ],
    [
      CSP.replace("script-src 'self'", "script-src 'self' https://cdn.example"),
      "has a weakened Content-Security-Policy: script-src allows „'self' https://cdn.example“ and 1 nonces or hashes",
    ],
    [
      CSP.replace("; frame-ancestors 'none'", ''),
      "has another Content-Security-Policy than this code sends: frame-ancestors is „absent“, not „'none'“",
    ],
    [
      `${CSP}; script-src-elem *`,
      'has another Content-Security-Policy than this code sends: script-src-elem is „*“, not „absent“',
    ],
  ];
  for (const [policy, problem] of cases)
    assert.deepEqual(await failuresWith('/analytics', { 'Content-Security-Policy': policy }), [
      `/analytics: ${problem}`,
    ]);
  assert.deepEqual(await failuresWith(CONTRACT_PATH, { 'Content-Security-Policy': null }), [
    'contract page: has no Content-Security-Policy',
  ]);
});

test('a page stored at the edge must name hashes, never a nonce', async () => {
  const nonce = CSP.replace(/'sha256-[^']*'/, "'nonce-c3ludGhldGlj'");
  const both = CSP.replace("script-src 'self'", "script-src 'self' 'nonce-c3ludGhldGlj'");
  const problem =
    '/analytics: is stored at the edge with a nonce in its Content-Security-Policy, the same for every visitor, not with hashes';
  for (const edge of ['HIT', 'MISS'])
    for (const policy of [nonce, both])
      assert.deepEqual(
        await failuresWith('/analytics', {
          'Content-Security-Policy': policy,
          'X-Edge-Cache': edge,
        }),
        [problem],
      );
  // A page that is rendered for each request and not stored has a nonce of its own.
  assert.equal(cspProblem(nonce, 'BYPASS'), null);
  assert.equal(cspProblem(CSP, 'HIT'), null);
  assert.deepEqual(
    await failuresWith('/analytics', {
      'Content-Security-Policy': nonce,
      'X-Edge-Cache': 'BYPASS',
    }),
    [],
  );
});

test('what is wrong with every page is waited out once, not page by page', async () => {
  const { failures, waited } = await runDefault((path) =>
    path.endsWith('.data') ? {} : { 'Content-Security-Policy': null },
  );
  // The contract page is found on a list that did not pass, so it is not asked for.
  assert.equal(failures.length, 6);
  assert.equal(waited, 30_000);
});

test('an empty, cut, foreign or error page with status 200 fails', async () => {
  const cases = [
    ['', 'is empty'],
    [html(PAGE_TITLES['/companies'], ''), 'is empty: it has no heading'],
    [
      html(PAGE_TITLES['/companies'], '<h1>Компании</h1>').slice(0, -20),
      'breaks off before its end',
    ],
    [
      html(ERROR_TITLES[2], '<h1>Възникна грешка</h1>'),
      'is the error page „Грешка — СИГМА“ with status 200',
    ],
    [html('Just a moment', '<h1>…</h1>'), 'has another title than „Компании — СИГМА“'],
    // The error boundary, or another page, under the title of the right one.
    ...ERROR_HEADINGS.map((heading) => [
      html(PAGE_TITLES['/companies'], `<h1>${heading}</h1>`),
      `is the error page „${heading}“ with status 200`,
    ]),
    [html(PAGE_TITLES['/companies'], '<h1>Договори</h1>'), 'has another heading than „Компании“'],
  ];
  for (const [body, problem] of cases)
    assert.deepEqual(await failuresWith('/companies', { body }), [`/companies: ${problem}`]);
  assert.deepEqual(await failuresWith('/companies', { 'Content-Type': 'text/plain' }), [
    '/companies: answers text/plain, not a page',
  ]);
});

test('the contract page must be the one the list shows', async () => {
  const other = contractPage('Друг договор');
  assert.deepEqual(await failuresWith(CONTRACT_PATH, { body: other }), [
    'contract page: is not headed by the subject /contracts shows for it',
  ]);
  assert.deepEqual(await failuresWith(CONTRACT_PATH, { status: 404 }), ['contract page: HTTP 404']);
  assert.deepEqual(
    await failuresWith(CONTRACT_PATH, { body: html(ERROR_TITLES[0], '<h1>Няма</h1>') }),
    ['contract page: is the error page „Страницата не е намерена — СИГМА“ with status 200'],
  );
  // The right title does not make an error page, or any other, the page of a contract.
  const titled = (heading) => ({ body: html(`${SUBJECT} — СИГМА`, `<h1>${heading}</h1>`) });
  assert.deepEqual(await failuresWith(CONTRACT_PATH, titled('Възникна грешка')), [
    'contract page: is the error page „Възникна грешка“ with status 200',
  ]);
  assert.deepEqual(await failuresWith(CONTRACT_PATH, titled('Договори')), [
    'contract page: does not show the facts of a contract',
  ]);
});

const OLD_COPY = { 'X-Sigma-Generation': '2000-05-30 04:05:06', 'X-Edge-Cache': 'HIT' };
const QUERY = new URL(SEARCH_PATH, BASE).searchParams.get('q');
const NOTHING = '<p>Нищо не намерихме</p>';
const NOT_FOUND = 'search: finds no contract for words from the subject of one that the site shows';
const NOT_CONFIRMED =
  'search: finds no contract for words from the subject of one, but the subject was read from a page of another data generation, so the search is not confirmed';

test('a list cached before a refresh corrected the subject does not fail a sound search', async () => {
  const corrected = searchPath('ремонт училище');
  // The index holds the corrected subject only.
  const page = (path) => {
    if (path === '/contracts') return OLD_COPY;
    if (path === CONTRACT_PATH) return { body: contractPage('Ремонт на училище') };
    if (path.startsWith('/search') && path !== corrected)
      return { body: searchPage(QUERY, NOTHING) };
    return {};
  };
  const { failures, warnings, requests } = await runDefault(page);
  assert.deepEqual(failures, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^\/contracts: an edge copy of this build from before the refresh/);
  assert.deepEqual(
    requests.filter((path) => path.startsWith('/search')),
    [corrected],
  );
});

test('another subject and another party on a page of another generation is not confirmed', async () => {
  const { failures, warnings } = await runDefault((path) => {
    if (path === '/contracts') return OLD_COPY;
    return path === CONTRACT_PATH ? { body: contractPage('Друг договор', '999000166') } : {};
  });
  assert.match(failures[0], /^contract page: shows another subject .* not confirmed/);
  assert.equal(failures.length, 1);
  assert.equal(warnings.length, 1);
});

test('a search that finds nothing fails only against a page of its own generation', async () => {
  const nothing = { body: searchPage(QUERY, NOTHING) };
  assert.deepEqual(await failuresWith(SEARCH_PATH, nothing), [NOT_FOUND]);
  // Links to contracts that are not results do not count.
  const links = searchPage(QUERY, '<a href="/contracts/e2e-01">Договор</a>');
  assert.deepEqual(await failuresWith(SEARCH_PATH, { body: links }), [NOT_FOUND]);
});

/** A search that finds nothing, with other headers on the pages that lead to it. */
const missing = (headers, extra) =>
  runDefault(
    (path) => ({
      ...headers[path],
      ...(path.startsWith('/search') ? { body: searchPage(QUERY, NOTHING) } : {}),
    }),
    extra,
  );
const searches = ({ requests }) => requests.filter((path) => path === SEARCH_PATH).length;

test('a miss against pages of provably other generations was not checked: a failure only in strict mode', async () => {
  // Both pages with the subject are old copies: it may no longer be in the index.
  const old = { '/contracts': OLD_COPY, [CONTRACT_PATH]: OLD_COPY };
  const strict = await missing(old);
  assert.deepEqual(strict.failures, [NOT_CONFIRMED]);
  // Asking again does not make the pages of one generation.
  assert.equal(searches(strict), 1);
  const loose = await missing(old, { strict: false });
  assert.deepEqual([loose.failures, loose.warnings.at(-1)], [[], NOT_CONFIRMED]);
});

test('a page that names no generation proves no difference: a miss is asked for again and fails', async () => {
  const noFooter = { 'X-Sigma-Generation': null, 'X-Sigma-Degraded': 'footer' };
  for (const headers of [
    { [SEARCH_PATH]: noFooter },
    { '/contracts': OLD_COPY, [CONTRACT_PATH]: OLD_COPY, [SEARCH_PATH]: noFooter },
    { '/contracts': OLD_COPY, [CONTRACT_PATH]: noFooter },
  ])
    for (const strict of [true, false]) {
      const result = await missing(headers, { strict });
      assert.deepEqual(result.failures, [NOT_FOUND], JSON.stringify(headers));
      assert.equal(searches(result), 4);
    }
  // The same for the page of the contract itself.
  const other = { ...noFooter, body: contractPage('Друг договор') };
  assert.deepEqual(await failuresWith(CONTRACT_PATH, other), [
    'contract page: is not headed by the subject /contracts shows for it',
  ]);
});

test('an old copy of the contract does not excuse the search when the current list shows the same subject', async () => {
  const result = await missing({ [CONTRACT_PATH]: OLD_COPY });
  assert.deepEqual(result.failures, [NOT_FOUND]);
  assert.equal(searches(result), 4);
});

test('the words come from the newer of the list and the page of the contract', async () => {
  const { failures, requests } = await runDefault((path) => {
    if (path === CONTRACT_PATH) return { ...OLD_COPY, body: contractPage('Ремонт на училище') };
    return {};
  });
  assert.deepEqual(failures, []);
  assert.ok(requests.includes(SEARCH_PATH));
});

test('a result is told by its class among others, not by a class that only starts so', async () => {
  const link = (name) => ({
    body: searchPage(QUERY, `<a class="${name}" href="/contracts/e2e-07">Договор</a>`),
  });
  for (const name of ['result selected', 'card result', 'a result b'])
    assert.deepEqual(await failuresWith(SEARCH_PATH, link(name)), [], name);
  for (const name of ['result-group', 'no-result', 'results'])
    assert.deepEqual(await failuresWith(SEARCH_PATH, link(name)), [NOT_FOUND], name);
});

test('another page in the place of the search fails', async () => {
  const problem = 'search: is not the page with the results for the words that were searched';
  const title = `Търсене: „${QUERY}“ — СИГМА`;
  for (const body of [
    LIST,
    LIST.replace(PAGE_TITLES['/contracts'], title),
    searchPage('други думи'),
    html('Търсене — СИГМА', '<h1>Търсене</h1>'),
  ])
    assert.deepEqual(await failuresWith(SEARCH_PATH, { body }), [problem]);
});

test('a broken CSV fails', async () => {
  const cases = [
    [
      { body: CSV_HEADER },
      'has a header and no rows, but the list shows a contract of these parties',
    ],
    [{ body: '' }, 'is empty'],
    [{ body: CSV_HEADER.slice(0, 40) }, 'breaks off in its header'],
    [{ body: CSV_HEADER + CSV_ROW.slice(0, 20) }, 'breaks off in its first row'],
    [
      { body: CSV_HEADER.replace(',unp', '') + CSV_ROW },
      'has another header than this code writes',
    ],
    [
      { body: `${CSV_HEADER}e2e-01,две\n` },
      `has a broken first row: 2 cells under ${CONTRACTS_CSV_COLUMNS.length} columns`,
    ],
    [
      { body: CSV_HEADER + CSV_ROW.slice('e2e-01'.length) },
      `has a broken first row: ${CONTRACTS_CSV_COLUMNS.length} cells under ${CONTRACTS_CSV_COLUMNS.length} columns, no id`,
    ],
    // All the names in one quoted cell, and a row of one cell under it.
    [
      { body: `"${CONTRACTS_CSV_COLUMNS.join(',')}"\nxyz\n` },
      'has another header than this code writes',
    ],
    [
      { body: CSV_HEADER.replace('unp,subject', 'subject,unp') + CSV_ROW },
      'has another header than this code writes',
    ],
    [
      { body: `${CSV_HEADER}xyz\n` },
      `has a broken first row: 1 cells under ${CONTRACTS_CSV_COLUMNS.length} columns`,
    ],
    // The right number of cells, but a quote where no writer puts one.
    ...['"abc"extra', 'abc"d"', '"abc" ', '"a""b"c'].map((cell) => [
      { body: `${CSV_HEADER}e2e-01,${cell}${','.repeat(CONTRACTS_CSV_COLUMNS.length - 2)}\n` },
      'has a quote out of place in its first row',
    ]),
    [
      { body: CSV_HEADER.replace('id,', '"id"x,') + CSV_ROW },
      'has a quote out of place in its header',
    ],
    [{ 'Content-Type': 'text/html' }, 'answers text/html, not a CSV'],
    [{ status: 500 }, 'HTTP 500'],
    [
      { 'X-Sigma-Version': 'ffffffffffff' },
      'rendered by build ffffffffffff, not 0123456789ab (X-Edge-Cache: MISS)',
    ],
  ];
  for (const [answer, problem] of cases)
    assert.deepEqual(await failuresWith(CSV_PATH, answer), [`contracts CSV: ${problem}`]);
});

test('a CSV with a byte order mark, CRLF, quotes and a line break in a cell is sound', async () => {
  const cells = CONTRACTS_CSV_COLUMNS.map((name) => `"${name}"`);
  const row = `e2e-01,"Доставка, на ""тестови""\r\nматериали"${','.repeat(CONTRACTS_CSV_COLUMNS.length - 2)}`;
  for (const header of [CONTRACTS_CSV_COLUMNS.join(','), cells.join(',')])
    assert.deepEqual(await failuresWith(CSV_PATH, { body: `\uFEFF${header}\r\n${row}\r\n` }), []);
  // Only the end of a line is dropped, not what a cell holds.
  assert.deepEqual(csvRecords('a,"b\r\nc"\r\nd\re,f\r\n', 5), [
    ['a', 'b\r\nc'],
    ['d\re', 'f'],
  ]);
});

test('only the start of the CSV is read', async () => {
  let pulled = 0;
  let cancelled = false;
  const endless = () =>
    new ReadableStream({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode(pulled++ === 0 ? CSV_HEADER : CSV_ROW));
      },
      cancel() {
        cancelled = true;
      },
    });
  assert.deepEqual(await failuresWith(CSV_PATH, { body: endless() }), []);
  assert.ok(cancelled);
  assert.ok(pulled <= 4, `${pulled} chunks`);
});

test('a list without contracts fails in strict mode and warns otherwise', async () => {
  const body = html(PAGE_TITLES['/contracts'], '<h1>Договори</h1><p>Няма данни</p>');
  const message =
    '/contracts lists no contract, so a contract page, the search and the CSV were not checked';
  const page = (path) => (path === '/contracts' ? { body } : {});
  assert.deepEqual((await runDefault(page)).failures, [message]);
  const loose = await runDefault(page, { strict: false });
  assert.deepEqual([loose.failures, loose.warnings], [[], [message]]);
  assert.ok(!loose.requests.includes(CSV_PATH));
});

test('a list that fails says what was not checked because of it', async () => {
  const { failures, warnings } = await runDefault((path) =>
    path === '/contracts' ? { status: 500 } : {},
  );
  assert.deepEqual(failures, ['/contracts: HTTP 500']);
  assert.deepEqual(warnings, [
    '/contracts did not pass, so a contract page, the search and the CSV were not checked',
  ]);
});

test('a refusal of the rate limiter is waited out as long as it asks', async () => {
  const { failures, warnings, waited } = await runDefault((path, n) =>
    path === SEARCH_PATH && n === 1 ? { status: 429, 'Retry-After': '45' } : {},
  );
  assert.deepEqual({ failures, warnings, waited }, { failures: [], warnings: [], waited: 45_000 });
});

test('a refusal that lasts is told from a broken site: unproven, so it fails only in strict mode', async () => {
  const limited = (path) =>
    path === SEARCH_PATH || path === CSV_PATH ? { status: 429, 'Retry-After': '60' } : {};
  const refused =
    'refused by the rate limiter (HTTP 429, Retry-After 60), so it was not checked; this does not mean the site is broken';
  const messages = [`search: ${refused}`, `contracts CSV: ${refused}`];
  const loose = await runDefault(limited, { strict: false });
  assert.deepEqual([loose.failures, loose.warnings], [[], messages]);
  // Three waits in the whole run, not three for each address.
  assert.equal(loose.waited, 180_000);
  assert.deepEqual((await runDefault(limited)).failures, messages);
});

test('an overloaded site is still a failure, with the wait it asked for', async () => {
  assert.deepEqual(await failuresWith('/analytics', { status: 503, 'Retry-After': '30' }), [
    '/analytics: HTTP 503, Retry-After 30',
  ]);
});

test('nothing printed names the contract, its subject or its parties', async () => {
  const lines = [];
  for (const page of [
    () => ({}),
    (path) =>
      path === CONTRACT_PATH || path === SEARCH_PATH || path === CSV_PATH ? { body: 'x' } : {},
    // The page of a contract in the place of every other page, under its own title and under theirs.
    (path) => (path in PAGE_TITLES ? { body: contractPage(SUBJECT.replace('&', '&amp;')) } : {}),
    (path) =>
      path in PAGE_TITLES || path === SEARCH_PATH
        ? { body: html(PAGE_TITLES[path] ?? 'x', `<h1>${SUBJECT.replace('&', '&amp;')}</h1>`) }
        : {},
  ]) {
    const { fetchImpl } = site({ page });
    const { failures, warnings } = await run(options({ paths: [...DEFAULT_PATHS] }), {
      fetchImpl,
      ...clock(),
      log: (line) => lines.push(line),
    });
    lines.push(...failures, ...warnings);
  }
  assert.ok(lines.length > 0);
  assert.doesNotMatch(lines.join('\n'), /e2e-0|тестови|999000|ТЕСТ ГРУП/i);
});

test('the listed contract is the first with a word to search for', () => {
  const found = listedContract(`<table>${row('a', '№ 5')}${row('b%2F1', 'Ремонт')}</table>`);
  assert.equal(found.path, '/contracts/b%2F1');
  assert.equal(found.subject, 'Ремонт');
  assert.deepEqual(found.parties, ['/authorities/999000155', '/companies/999000113']);
  assert.equal(listedContract('<table></table>'), null);
  // „Дoставка“ with a Latin „o“: the search reads it as Cyrillic, the index holds it as it was typed.
  const typo = `${row('a', 'Д\u006fставка')}${row('c', 'Ремонт')}`;
  assert.equal(listedContract(`<table>${typo}</table>`).path, '/contracts/c');
  // „й“ written as „и“ and U+0306: the search joins them, the index does not.
  const apart = `${row('a', 'Устрои\u0306ства')}${row('c', 'Ремонт')}`;
  assert.equal(listedContract(`<table>${apart}</table>`).path, '/contracts/c');
});

test('a word that mixes Cyrillic and Latin letters is not searched for', async () => {
  const subject = 'Д\u006fставка на тестови материали TESTCO';
  const { fetchImpl, requests } = site({
    page: (path) => {
      if (path === '/contracts')
        return {
          body: html(
            PAGE_TITLES[path],
            `<h1>Договори</h1><table>${row('e2e-01', subject)}</table>`,
          ),
        };
      return path === CONTRACT_PATH ? { body: contractPage(subject) } : {};
    },
  });
  const { failures } = await run(options({ paths: ['/contracts'] }), {
    fetchImpl,
    ...clock(),
    ...quiet,
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(
    requests.filter((path) => path.startsWith('/search')),
    [searchPath('тестови материали testco')],
  );
});

test('csvRecords reads quoted cells and leaves out a record that is not complete', () => {
  assert.deepEqual(csvRecords('a,"b\n""c"", d"\n1,2', 5), [['a', 'b\n"c", d']]);
  assert.deepEqual(csvRecords('a\nb\nc\n', 2), [['a'], ['b']]);
  assert.deepEqual(csvRecords('"","a"\r\n"b"\n', 5), [['', 'a'], ['b']]);
  // The text may end anywhere, as a part of a download does: that is not a quote out of place.
  const text = 'a,"b"\r\n"c""d",""\r\n';
  for (let end = 0; end <= text.length; end++)
    assert.ok(!csvRecords(text.slice(0, end), 5).includes(null), String(end));
});

test('the expected titles are the ones the routes write', () => {
  const read = (path) => readFileSync(new URL(`../apps/web/app/${path}`, import.meta.url), 'utf8');
  for (const [path, title] of Object.entries(PAGE_TITLES))
    assert.ok(read(`routes/${path.slice(1) || 'home'}.tsx`).includes(`'${title}'`), title);
  const errors = [...read('lib/error-copy.ts').matchAll(/documentTitle: '([^']+)'/g)];
  assert.deepEqual([...new Set(errors.map(([, title]) => title))].sort(), [...ERROR_TITLES].sort());
  for (const path of DEFAULT_PATHS)
    assert.ok(path.endsWith('.data') || path in PAGE_TITLES, `${path} has no expected title`);
});

test('the content that is looked for is what the routes write', () => {
  const read = (path) => readFileSync(new URL(`../apps/web/app/${path}`, import.meta.url), 'utf8');
  assert.deepEqual(Object.keys(PAGE_HEADINGS), Object.keys(PAGE_TITLES));
  for (const [path, heading] of Object.entries(PAGE_HEADINGS)) {
    const route = read(`routes/${path.slice(1) || 'home'}.tsx`).replace(/<\/?em>/g, '');
    assert.ok(route.includes(`title="${heading}"`) || route.includes(`${heading}\n`), heading);
  }
  const errors = [...read('lib/error-copy.ts').matchAll(/\btitle: '([^']+)'/g)];
  assert.deepEqual(errors.map(([, title]) => title).sort(), [...ERROR_HEADINGS].sort());
  assert.ok(read('routes/contract.tsx').includes('<Section id="facts"'));
  assert.ok(read('components/ui.tsx').includes('<h2 id={id}>'));
  const search = read('routes/search.tsx');
  assert.ok(search.includes('`Търсене: „${q}“ — СИГМА`'));
  assert.ok(search.includes("title={hasQuery ? typed : 'Търсене'}"));
  assert.ok(search.includes('<Link to={h.href} className="result"'));
});
