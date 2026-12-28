import { describe, expect, it } from 'vitest';
import { cacheKey } from './cache-key';
import { CANONICAL_QUERY_PARAMS, routeQueryParams } from '../app/lib/query-params';

function cacheUrl(input: string): URL {
  return new URL(cacheKey(new Request(input), 'deploy-test').url);
}

// The edge cache stores rendered SSR HTML, so anything read off the URL during the server render can
// change the response: route loaders, the shared URL-filter helper (companyListParams /
// singleSelectFilters / pageNav), AND server-rendered components (e.g. SiteHeader reads `q`). So we
// scan the whole app/ tree, not just loaders. Loaded as raw text through Vite's glob (workers/* is
// typed for the Cloudflare runtime, so no Node fs here).
const APP_SOURCES: Record<string, string> = import.meta.glob(
  ['../app/**/*.{ts,tsx}', '../../../packages/db/src/queries/person-activity.ts'],
  {
    query: '?raw',
    import: 'default',
    eager: true,
  },
);

// Statically collect every query param those sources read off the URL. Anchored on the
// URLSearchParams access patterns actually used so it ignores FormData.get() / Headers.has():
//   - a var named sp/searchParams/base, the inline `.searchParams` chain, an inline
//     `new URLSearchParams(...).get(...)` (e.g. root.tsx), and the getMulti() helper.
// Known, accepted blind spots (guard-completeness, not live leaks today):
//   - Dynamic keys: the common `sel('key')` indirection is scanned, but a fully runtime-computed key
//     (`sp.get(someVar)`) can't be resolved statically — keep keys literal so the guard sees them.
//   - Scope: only app/** is scanned. workers/** is excluded because its param reads are
//     infrastructure that does NOT shape the cached body — e.g. request-log.ts reads `q` purely for
//     telemetry (q_present/q_len), and cacheKey itself does the keying. Widening to workers/** would
//     wrongly force log-/rate-limit-only reads into the key. If a worker ever reads a param to shape
//     a cached response, key it explicitly here (better: move that read into a loader under app/).
//   - A new URLSearchParams binding name (other than sp/searchParams/base) needs a pattern added here.
function consumedQueryParams(sources: Record<string, string> = APP_SOURCES): Set<string> {
  const patterns = [
    /(?:\bsp|\bsearch|\bsearchParams|\bbase|\.searchParams|URLSearchParams\([^)]*\))\.(?:get|getAll|has)\(\s*['"]([A-Za-z_]\w*)['"]/g,
    /\bgetMulti\(\s*\w+\s*,\s*['"]([A-Za-z_]\w*)['"]/g,
    // The `const sel = (k) => sp.get(k)` helper in the dashboard routes (map/competition/flows/trends).
    /\bsel\(\s*['"]([A-Za-z_]\w*)['"]/g,
  ];

  const found = new Set<string>();
  for (const [path, src] of Object.entries(sources)) {
    if (path.includes('.test.')) continue;
    for (const re of patterns) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src))) found.add(m[1]);
    }
  }
  return found;
}

describe('cacheKey', () => {
  it('drops junk params and keeps the deploy tag', () => {
    const url = cacheUrl('http://local/companies?zqjunk123=1');

    expect(url.pathname).toBe('/companies');
    expect([...url.searchParams]).toEqual([['_dt', 'deploy-test']]);
  });

  it('keeps known params and drops unknown params', () => {
    const url = cacheUrl('http://local/contracts?year=2024&unknown=1&sort=value-desc&q=test');

    expect([...url.searchParams]).toEqual([
      ['q', 'test'],
      ['sort', 'value-desc'],
      ['year', '2024'],
      ['_dt', 'deploy-test'],
    ]);
  });

  it('keeps only the params the matched route reads', () => {
    // The home page and /analytics read none: a unique value must not mint a key (and a D1 read).
    expect(cacheUrl('http://local/?q=probe-1&p=99').search).toBe('?_dt=deploy-test');
    expect(cacheUrl('http://local/_root.data?q=probe-1').search).toBe('?_dt=deploy-test');
    expect(cacheUrl('http://local/analytics?p=99&q=probe').search).toBe('?_dt=deploy-test');
    expect(cacheUrl('http://local/competition.data?p=99&sector=45').search).toBe(
      '?sector=45&_dt=deploy-test',
    );
    // /contracts reads `bidder`, /companies does not.
    expect(cacheUrl('http://local/contracts?bidder=111').search).toBe(
      '?bidder=111&_dt=deploy-test',
    );
    expect(cacheUrl('http://local/companies?bidder=111').search).toBe('?_dt=deploy-test');
    // A person profile and its old /conflicts/official address read the activity filters.
    expect(cacheUrl('http://local/persons/p-1?view=profile&q=x').search).toBe(
      '?view=profile&_dt=deploy-test',
    );
    expect(cacheUrl('http://local/conflicts/official/p-1?year=2024').search).toBe(
      '?year=2024&_dt=deploy-test',
    );
  });

  it('folds junk explorer values into the key of what the page renders for them', () => {
    const base = cacheUrl('http://local/competition').toString();
    // Values that mean „no filter" — including the empty selects the filter form submits — are dropped.
    expect(
      cacheUrl('http://local/competition?funding=all&top=20&g=x&sector=&year=').toString(),
    ).toBe(base);
    // Every unknown sector or year is one placeholder (the page still says it is unknown) …
    expect(cacheUrl('http://local/competition?sector=zz1&year=twenty').search).toBe(
      cacheUrl('http://local/competition?sector=zz2&year=1066').search,
    );
    // … and only the first value counts, as for the page's own `sp.get`.
    expect(cacheUrl('http://local/competition?sector=45&sector=72&sector=09').search).toBe(
      '?sector=45&_dt=deploy-test',
    );
    expect(cacheUrl('http://local/competition?funding=eu&top=50&year=2024').search).toBe(
      '?funding=eu&top=50&year=2024&_dt=deploy-test',
    );
    expect(cacheUrl('http://local/trends?g=year').search).toBe('?g=year&_dt=deploy-test');
  });

  it('keys the page of a company profile, and only that, in one spelling', () => {
    const search = (query: string) => cacheUrl(`http://local/companies/999000113${query}`).search;
    expect(search('?page=2')).toBe('?page=2&_dt=deploy-test');
    expect(search('?page=02&x=1&page=7')).toBe('?page=2&_dt=deploy-test');
    for (const first of ['?page=1', '?page=', '?page=0', '?page=-3', '?page=1.5', '?page=abc'])
      expect(search(first), first).toBe(search(''));
    // Every page a list can have keeps its own number, up to the ceiling.
    for (const page of ['10', '98', '999'])
      expect(search(`?page=${page}`), page).toBe(`?page=${page}&_dt=deploy-test`);
    // Past any real list, so every such address is the last page.
    expect(search('?page=1000')).toBe(search('?page=999999999999999999999'));
    expect(cacheUrl('http://local/companies/999000113.data?page=3').search).toBe(
      '?page=3&_dt=deploy-test',
    );
  });

  it('preserves multi-values for allowed params', () => {
    const url = cacheUrl('http://local/companies?sector=45&kind=company&sector=72');

    expect(url.searchParams.getAll('sector')).toEqual(['45', '72']);
    expect([...url.searchParams]).toEqual([
      ['kind', 'company'],
      ['sector', '45'],
      ['sector', '72'],
      ['_dt', 'deploy-test'],
    ]);
  });

  it('canonicalizes known param order', () => {
    const first = cacheUrl('http://local/authorities?year=2024&type=municipality&eu=eu');
    const second = cacheUrl('http://local/authorities?eu=eu&year=2024&type=municipality');

    expect(first.search).toBe('?eu=eu&type=municipality&year=2024&_dt=deploy-test');
    expect(second.search).toBe(first.search);
  });

  it('preserves escaped segments and distinguishes an encoded slash from a path separator', () => {
    const singleSegment = cacheUrl('http://local/contracts/test%2Fcontract');
    const twoSegments = cacheUrl('http://local/contracts/test/contract');
    const doubleEscaped = cacheUrl('http://local/contracts/test%252Fcontract');

    expect(singleSegment.pathname).toBe('/contracts/test%2Fcontract');
    expect(new Set([singleSegment.href, twoSegments.href, doubleEscaped.href]).size).toBe(3);
  });

  it('folds only the contract JSON suffix across equivalent router spellings', () => {
    const canonical = cacheUrl('http://local/contracts/Test%2Fslug%3F.json');
    expect(cacheUrl('http://local/contracts/Test%2Fslug%3F%2eJs%6fn').href).toBe(canonical.href);
    expect(cacheUrl('http://local/contracts/Test%2Fslug%3F%2edata').pathname).toBe(
      '/contracts/Test%2Fslug%3F%2edata',
    );
    expect(cacheUrl('http://local/contracts/Test%zz%2ejson').pathname).toBe(
      '/contracts/Test%zz%2ejson',
    );
  });

  it('keeps genuinely distinct paths distinct', () => {
    const first = cacheUrl('http://local/contracts/e:UNP-1:CONTRACT-1');
    const second = cacheUrl('http://local/contracts/e:UNP-1:CONTRACT-2');

    expect(first.toString()).not.toBe(second.toString());
  });

  it('falls back to the raw pathname for malformed percent-encoding', () => {
    expect(() => cacheUrl('http://local/contracts/%')).not.toThrow();
    expect(cacheUrl('http://local/contracts/%').pathname).toBe('/contracts/%');
  });

  it('keys response-affecting params so they cannot collapse to one cache entry (CWE-349, #56)', () => {
    // ?bids=1 narrows /contracts to single-bid contracts — different rows and totals.
    expect(cacheUrl('http://local/contracts?bids=1').search).not.toBe(
      cacheUrl('http://local/contracts').search,
    );
    // Same cursor, different page marker => different rank numbers in the rendered HTML.
    expect(cacheUrl('http://local/contracts?cursor=c5&page=2').search).not.toBe(
      cacheUrl('http://local/contracts?cursor=c5&page=5').search,
    );
  });
});

describe('CANONICAL_QUERY_PARAMS drift guard', () => {
  it('covers every query param the app reads off the URL', () => {
    const consumed = consumedQueryParams();
    // Sanity: the scanner must actually find params, else a regex/glob change silently disarms it.
    expect(consumed.size).toBeGreaterThan(10);
    expect(consumed.has('bids')).toBe(true);
    expect(consumed.has('page')).toBe(true);

    const undeclared = [...consumed].filter((p) => !CANONICAL_QUERY_PARAMS.has(p)).sort();
    expect(undeclared).toEqual([]);
  });

  it('places every param on the routes that read it', () => {
    // Each route module's own reads must be on its route's list: a missing one would be stripped from the
    // request before the loader runs. Reads through shared helpers are covered by the route tests.
    const routesTs = APP_SOURCES['../app/routes.ts']!;
    const routes = [...routesTs.matchAll(/route\(\s*'([^']+)',\s*'(routes\/[^']+)'/g)];
    expect(routes.length).toBeGreaterThan(20);
    const missing: string[] = [];
    for (const [, path, file] of routes) {
      const pathname = `/${path!.replace(/:[^/]+/g, 'x')}`;
      const reads = consumedQueryParams({ [file!]: APP_SOURCES[`../app/${file}`] ?? '' });
      for (const p of reads)
        if (!routeQueryParams(pathname).includes(p)) missing.push(`${path} ${p}`);
    }
    expect(missing).toEqual([]);

    const routed = new Set(
      [...routes].flatMap(([, path]) => routeQueryParams(`/${path!.replace(/:[^/]+/g, 'x')}`)),
    );
    expect([...CANONICAL_QUERY_PARAMS].filter((p) => !routed.has(p)).sort()).toEqual([]);
  });

  it('does not retain allow-list entries that nothing reads', () => {
    const consumed = consumedQueryParams();
    const stale = [...CANONICAL_QUERY_PARAMS].filter((p) => !consumed.has(p)).sort();
    expect(stale).toEqual([]);
  });
});
