import { CPV_SECTORS } from '@sigma/config';

// The response-affecting query params, shared by cacheKey (edge cache key) and withParams (link hrefs):
// one list means an unknown param (`?x=poison`) can neither poison the key nor ride a cached link
// (#56 / #197). The cache-key.test.ts drift guard keeps it a complete superset of what the app reads;
// ROUTE_QUERY_PARAMS below narrows it to what each route reads.
export const CANONICAL_QUERY_PARAMS = new Set([
  'authority',
  'authorities', // =all: every buyer in a person's „По възложители" table
  'basis', // evidence basis in the unified person contract list
  'bidder',
  'bids', // single-bid filter — changes the result set + totals
  'buyer', // /conflicts — contracts from the person's own institution only
  'buyerEik', // /plans — contracting authority EIK filter
  'center',
  'company', // person profile company filter
  'complainedOnly', // /plans — appealed active tenders only
  'contractType', // /plans — contract type (1/2/3)
  'count',
  'cpvDivision', // /plans — 2-digit CPV division
  'cursor',
  'eu',
  'euOnly', // /plans — EU-funded active tenders only
  'funding',
  'fundingSource', // /plans — funding source (1/2/3)
  'g',
  'include', // /conflicts — widen the scope: ties without contracts in the period, seats on boards
  'institution', // /conflicts — the official's institution
  'kind',
  'maxValue', // /plans — upper EUR bound
  'minValue', // /plans — lower EUR bound
  'month', // /plans — planned procurement month (YYYY-MM or unspecified)
  'p',
  'page', // keyed unconditionally — harmless over-key when there's no cursor
  'procedure',
  'procedureType', // /plans — EOP numeric procedure type
  'q',
  'role', // /conflicts — old address: now include=boards (redirected)
  'securedFunding', // /plans — secured funding flag (1/0)
  'sector',
  'signal', // /conflicts — old address: now buyer=own (redirected)
  'sort',
  'source', // /conflicts — where the tie comes from: own declaration, a relative's, the register
  'stake', // /conflicts — old address: now source (redirected)
  'status', // /plans — active tender status code or 'all'
  'tab', // /plans — active vs plans tab
  'top', // top-20 vs top-50 on /flows, /competition
  'type',
  'value',
  'view', // /persons — the profile instead of the list of matching people
  'year',
]);

const LIST = ['cursor', 'eu', 'page', 'q', 'sector', 'sort', 'year'];
const CONTRACTS = [...LIST, 'authority', 'bidder', 'bids', 'procedure', 'value'];
const COMPANIES = [...LIST, 'count', 'kind'];
const AUTHORITIES = [...LIST, 'type'];
const EXPLORER = ['funding', 'sector', 'top', 'year'];
const PERSON = ['authorities', 'authority', 'basis', 'company', 'page', 'view', 'year'];
// The pages of the joint contracts.
const COMPANY = ['page'];
const COMPANY_PATH = /^\/companies\/[^/]+$/;
const PLANS = [
  'buyerEik',
  'complainedOnly',
  'contractType',
  'cpvDivision',
  'euOnly',
  'fundingSource',
  'maxValue',
  'minValue',
  'month',
  'page',
  'procedureType',
  'q',
  'securedFunding',
  'sort',
  'status',
  'tab',
  'year',
];

// The params each route reads, keyed by the route path (lowercase, no `.data`, no trailing slash).
// A route that is not listed reads none: `/?q=…` or `/analytics?p=…` would otherwise mint a fresh cache
// key, and a full D1 read, per unique value. The edge worker also strips the rest from the request the
// loader sees, so a param missing here makes a filter stop working rather than poison the cache.
const ROUTE_QUERY_PARAMS: Record<string, readonly string[]> = {
  '/search': ['q'],
  '/search/suggest': ['q'],
  '/contracts': CONTRACTS,
  '/contracts.csv': CONTRACTS,
  '/companies': COMPANIES,
  '/companies.csv': COMPANIES,
  '/authorities': AUTHORITIES,
  '/authorities.csv': AUTHORITIES,
  '/plans': PLANS,
  '/plans.csv': PLANS,
  '/flows': EXPLORER,
  '/competition': EXPLORER,
  '/map': ['funding', 'sector', 'year'],
  '/trends': ['funding', 'g', 'sector'],
  '/network': ['center'],
  // `role`, `signal` and `stake` are old addresses the page redirects to their new form.
  '/conflicts': [
    'authority',
    'buyer',
    'include',
    'institution',
    'page',
    'q',
    'role',
    'signal',
    'sort',
    'source',
    'stake',
  ],
  '/sitemap-contracts.xml': ['p'],
};

const routePath = (pathname: string) =>
  pathname
    .toLowerCase()
    .replace(/\.data$/, '')
    .replace(/\/+$/, '') || '/';

export function routeQueryParams(pathname: string): readonly string[] {
  const path = routePath(pathname);
  // /conflicts/official/:id is the old address of /persons/:id and forwards the query to it.
  if (/^\/(?:persons|conflicts\/official)\/[^/]+$/.test(path)) return PERSON;
  if (COMPANY_PATH.test(path)) return COMPANY;
  return ROUTE_QUERY_PARAMS[path] ?? [];
}

// The explorer pages read each of their params once (`sp.get`) and only from a closed set
// (singleSelectFilters), so any other value is folded: one that means „no filter" is dropped, an unknown
// sector or year becomes one placeholder the page still reports as unknown. Elsewhere a free-text param
// (q, authority, cursor, center) is unbounded anyway, and those routes are rate-limited instead.
const UNKNOWN = '_';
const KNOWN_SECTORS = new Set(CPV_SECTORS.map((s) => s.code));
type Fold = Record<string, (value: string) => string | null>;
const EXPLORER_VALUE: Fold = {
  sector: (v) => (KNOWN_SECTORS.has(v) ? v : UNKNOWN),
  year: (v) => (/^(?:19|20)\d\d$/.test(v) ? v : UNKNOWN),
  funding: (v) => (v === 'eu' || v === 'national' ? v : null),
  top: (v) => (v === '50' ? v : null),
  g: (v) => (v === 'year' ? v : null),
};
const EXPLORER_PATHS = new Set(['/flows', '/competition', '/map', '/trends']);
// A company profile costs over twenty statements and has no rate limit, so its page number is folded as well:
// one that is not a number is the first page, and one past any real list is the last page in one spelling.
const MAX_COMPANY_PAGE = 999;
const COMPANY_VALUE: Fold = {
  page: (v) => {
    const page = Number(v);
    return Number.isInteger(page) && page > 1 ? String(Math.min(page, MAX_COMPANY_PAGE)) : null;
  },
};

function foldFor(path: string): Fold | null {
  if (EXPLORER_PATHS.has(path)) return EXPLORER_VALUE;
  return COMPANY_PATH.test(path) ? COMPANY_VALUE : null;
}

/** The query that can change `pathname`'s response: its own params only, values folded where foldFor says so. */
export function canonicalSearch(pathname: string, search: URLSearchParams): URLSearchParams {
  const allowed = new Set(routeQueryParams(pathname));
  const fold = foldFor(routePath(pathname));
  const out = new URLSearchParams();
  const seen = new Set<string>();
  for (const [key, value] of search) {
    if (!allowed.has(key)) continue;
    if (!fold) {
      out.append(key, value);
      continue;
    }
    // `sp.get` reads the first value only, so a repeat is dropped; an empty one is no filter.
    if (seen.has(key)) continue;
    seen.add(key);
    if (value === '') continue;
    const folded = fold[key]!(value);
    if (folded !== null) out.set(key, folded);
  }
  out.sort();
  return out;
}
