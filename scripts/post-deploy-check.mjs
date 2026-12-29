#!/usr/bin/env node
// After a deploy or a slot switch: does the site serve THIS commit and the data generation of the slot it is
// bound to — whatever the edge cache holds? (docs/deploy.md, „Проверка след внедряване“). Read only: GET
// requests to the public site, nothing else.
//
//   node scripts/post-deploy-check.mjs <site-url> --commit <sha> [--strict] [--built-at <iso>]
//        [--data-version <n>] [--path <path>]... [--timeout <s>]
//
// 1. `/health` is never cached (apps/web/workers/health.ts). It is polled until it reports the expected
//    commit — a new version takes a few seconds to reach every location — and an answering database. If
//    it reports the commit but the database never answers within the wait, that fails with --strict
//    (production) and is a warning otherwise: the build is proven, the data is not, and pages are then
//    checked for the build only.
// 2. Its data must be the expected data version (packages/db/data-version.json unless --data-version) and,
//    for a switch, the slot rebuild's `built_at` (--built-at, from the new slot's `data_version` row).
//    A different data version fails with --strict (production) and warns otherwise, as in deploy-preflight.
// 3. Key pages and their single-fetch `.data` twins must name the same build and generation. Rendered pages
//    carry them in X-Sigma-Version / X-Sigma-Generation, and the edge copy stores those headers with the
//    bytes, so a copy names the build and generation it was rendered from, HIT or not. A mismatch is
//    retried (another location may still run the previous version, a refresh may have just published).
//    - Another build, a non-200 answer, a NEWER or unreadable generation: a failure.
//    - A HIT of this build with an OLDER generation: a warning. The edge keeps a page this build cached
//      before a refresh published until its TTL ends; the site serves it by design.
//    - A page served without its footer because D1 refused that read (no generation), or without another
//      optional part: a warning.
//    - A page of the right generation that says its data is missing (X-Sigma-Degraded: data): a failure with
//      --strict, a warning otherwise. The generation comes from one table, the lists and totals from others.
//    - No page at all proving the generation /health reports: a failure.
// 4. A 200 is not enough. Every page must carry the Content-Security-Policy of this code
//    (apps/web/app/lib/security.ts), be complete, have a heading and, for the default pages, their own title and
//    heading: an error page or an empty one fails. A page the edge stores has to name the hashes of its scripts:
//    a nonce in it would be the same for every visitor until the copy expires.
// 5. From the contract list three more requests follow, none with an address written here: the page of the
//    first contract listed, a search for words of the subject that page shows, and the CSV of the contracts
//    between its two parties, of which only the header and the first row are read. The full CSV is not asked
//    for: the first request after a refresh makes the Worker build and store the whole file.
//    A list with no contract is a failure with --strict and a warning otherwise. So is what two pages of
//    provably different generations leave open, since a refresh may have corrected the subject in between:
//    it is reported as not confirmed. Anything else that is missing is asked for again and then fails.
//    `--path` replaces the default pages; without /contracts among them this step does not run.
//
// 429 is the rate limiter, not a broken site: the check waits as long as Retry-After says, a few times in a
// run, and a page still refused then was not checked — a failure with --strict, a warning otherwise.
// What it prints names no contract, subject or party: the log of a deploy is public.
//
// Every request gives up after 15 s. Exit 0 when nothing failed, 1 otherwise; GitHub annotations for
// warnings and failures.

import { readFileSync } from 'node:fs';
import { nonceLessSecurityHeaders } from '../apps/web/app/lib/security.ts';
import { CONTRACTS_CSV_COLUMNS } from '../packages/db/src/queries/contracts-csv-columns.ts';
import { searchTokens } from '../packages/shared/src/search.ts';

export const DEFAULT_PATHS = [
  '/',
  '/contracts',
  '/companies',
  '/authorities',
  '/analytics',
  '/conflicts',
  '/_root.data',
  '/contracts.data',
  '/companies.data',
  '/authorities.data',
];

/** The document titles of the default pages, as their routes write them (apps/web/app/routes). */
export const PAGE_TITLES = {
  '/': 'СИГМА — Платформа за прозрачност на обществените поръчки',
  '/contracts': 'Договори — СИГМА',
  '/companies': 'Компании — СИГМА',
  '/authorities': 'Институции — СИГМА',
  '/analytics': 'Анализи — СИГМА',
  '/conflicts': 'Длъжностни лица — СИГМА',
};

/** The headings of the same pages. Only the route writes its own, whatever the document title says. */
export const PAGE_HEADINGS = {
  '/': 'Къде отиват парите на държавата?',
  '/contracts': 'Договори',
  '/companies': 'Компании',
  '/authorities': 'Институции',
  '/analytics': 'Анализи',
  '/conflicts': 'Длъжностни лица и дружества изпълнители',
};

/** The document titles and the headings of the site's error page (apps/web/app/lib/error-copy.ts). */
export const ERROR_TITLES = [
  'Страницата не е намерена — СИГМА',
  'Твърде много заявки — СИГМА',
  'Грешка — СИГМА',
];
export const ERROR_HEADINGS = [
  'Страницата не е намерена',
  'Твърде много заявки',
  'Сайтът е зает в момента',
  'Възникна грешка',
];

const LIST_PATH = '/contracts';
const USER_AGENT = 'sigma-post-deploy-check';
/** How long one request may take before it counts as failed. */
export const REQUEST_TIMEOUT_MS = 15_000;
/** Unsettled refresh windows older than one refresh cycle have outlived the run that recorded them. */
export const STALE_WINDOW_SECONDS = 6 * 3600;
/** How many times in one run the check waits as long as a Retry-After asks, and the longest such wait. */
export const RETRY_AFTER_WAITS = 3;
export const RETRY_AFTER_MAX_SECONDS = 90;
/** The first CSV row is a few hundred bytes; a file without one in this much text is broken. */
const CSV_START_CHARS = 256 * 1024;

export function codeDataVersion() {
  return JSON.parse(
    readFileSync(new URL('../packages/db/data-version.json', import.meta.url), 'utf8'),
  ).version;
}

export function parseArgs(argv) {
  const options = {
    base: '',
    commit: '',
    strict: false,
    builtAt: null,
    dataVersion: null,
    paths: [],
    timeoutMs: 180_000,
  };
  const given = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    // The last answer would silently replace the first one.
    if (arg.startsWith('--') && arg !== '--path' && given.has(arg))
      throw new Error(`${arg} is given more than once`);
    given.add(arg);
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--commit') options.commit = value();
    else if (arg === '--strict') options.strict = true;
    else if (arg === '--built-at') options.builtAt = value();
    else if (arg === '--data-version') options.dataVersion = Number(value());
    else if (arg === '--path') options.paths.push(value());
    else if (arg === '--timeout') options.timeoutMs = Number(value()) * 1000;
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else if (!options.base) options.base = arg;
    else throw new Error(`unexpected argument ${arg}`);
  }
  if (!/^https?:\/\/[^/]+/.test(options.base))
    throw new Error('the site URL is required (https://…)');
  if (!/^[0-9a-f]{12,40}$/i.test(options.commit))
    throw new Error('--commit <sha> is required (at least the 12 characters the site shows)');
  if (options.dataVersion !== null && !Number.isInteger(options.dataVersion))
    throw new Error('--data-version must be an integer');
  if (!(options.timeoutMs >= 0)) throw new Error('--timeout must be a number of seconds');
  options.base = options.base.replace(/\/+$/, '');
  if (options.paths.length === 0) options.paths = [...DEFAULT_PATHS];
  return options;
}

/** The commit as the site writes it: the first twelve characters (apps/web/vite.config.ts). */
export const shortCommit = (sha) => sha.slice(0, 12).toLowerCase();

async function readHealth(fetchImpl, base, timeoutMs = REQUEST_TIMEOUT_MS) {
  try {
    const response = await fetchImpl(`${base}/health`, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // Not the health report: an older version without the endpoint answers with its 404 page.
    }
    return { status: response.status, cacheControl: response.headers.get('Cache-Control'), body };
  } catch (error) {
    return { status: 0, cacheControl: null, body: null, error: String(error?.message ?? error) };
  }
}

function describeHealth(seen) {
  if (seen.error) return `request failed: ${seen.error}`;
  if (!seen.body) return `HTTP ${seen.status}, not a health report`;
  return `HTTP ${seen.status}, commit ${seen.body.code?.commit ?? 'none'}, status ${seen.body.status} (db ${seen.body.db})`;
}

/**
 * Poll `/health` until this commit answers with a working database, or the time is up. `current` is the
 * last report that named this commit, answering database or not.
 */
export async function awaitHealth(
  fetchImpl,
  base,
  commit,
  { timeoutMs, intervalMs, sleep, now, requestTimeoutMs },
) {
  const deadline = now() + timeoutMs;
  let current = null;
  for (;;) {
    const seen = await readHealth(fetchImpl, base, requestTimeoutMs);
    if (seen.status === 200 && seen.body?.code?.commit === commit) {
      current = seen;
      if (seen.body.status === 'ok') return { seen, current, ready: true };
    }
    if (now() + intervalMs > deadline) return { seen, current, ready: false };
    await sleep(intervalMs);
  }
}

/** The data assertions on a current, answering health report. */
export function judgeHealth(body, { expectedVersion, builtAt, strict }) {
  const failures = [];
  const warnings = [];
  const { data, runs } = body;
  if (data.version !== expectedVersion) {
    const message = `the served slot holds data version ${data.version ?? 'none'}, this code computes version ${expectedVersion}`;
    (strict ? failures : warnings).push(message);
  }
  if (builtAt && data.builtAt !== builtAt)
    failures.push(
      `the served slot was built at ${data.builtAt ?? 'an unrecorded time'}, expected ${builtAt} — the switch has not taken effect`,
    );
  if (!data.generation) failures.push('the served slot has no published data generation');
  const refresh = runs?.refresh;
  if (refresh?.unsettledWindows > 0 && refresh.oldestUnsettledAgeSeconds > STALE_WINDOW_SECONDS)
    warnings.push(
      `${refresh.unsettledWindows} refresh window(s) are not settled, the oldest for ${Math.round(refresh.oldestUnsettledAgeSeconds / 3600)} h: a run did not pass its integrity gate or stopped`,
    );
  if (refresh?.verdict && refresh.verdict !== 'ok')
    warnings.push(
      `the last refresh's integrity verdict is ${refresh.verdict} (${refresh.verdictAt}); the numbers were last verified ${refresh.verifiedAt ?? 'never on this slot'}`,
    );
  return { failures, warnings };
}

/**
 * Generations are SQLite UTC times (`YYYY-MM-DD HH:MM:SS`); an ISO form is read too. Returns the order of
 * `a` against `b` (-1, 0, 1), or null when either cannot be read.
 */
export function compareGenerations(a, b) {
  const time = (value) =>
    /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?$/.test(value ?? '')
      ? Date.parse(value.replace(' ', 'T').replace(/Z?$/, 'Z'))
      : Number.NaN;
  const [x, y] = [time(a), time(b)];
  if (Number.isNaN(x) || Number.isNaN(y)) return null;
  return Math.sign(x - y);
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(html) {
  return html.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (whole, hex, decimal, name) =>
    name
      ? (ENTITIES[name] ?? whole)
      : String.fromCodePoint(hex ? parseInt(hex, 16) : Number(decimal)),
  );
}

/** The text a reader sees in a piece of HTML, on one line. */
function textOf(html) {
  return oneLine(decodeEntities(html.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, '')));
}

const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

const elementText = (html, name) =>
  textOf(html.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i'))?.[1] ?? '');

/** A policy by directive. The first of a repeated directive counts, as in the browser. */
function directives(policy) {
  const found = new Map();
  for (const part of policy.split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name && !found.has(name.toLowerCase())) found.set(name.toLowerCase(), sources);
  }
  return found;
}

const SITE_POLICY = directives(
  nonceLessSecurityHeaders([], true).get('Content-Security-Policy') ?? '',
);
const SCRIPT_KEY = /^'(?:nonce-[\w+/=-]+|sha256-[A-Za-z0-9+/]{43}=)'$/;

/**
 * What is wrong with a page's Content-Security-Policy, or null. Scripts may come only from the site itself and
 * from the nonces or hashes of its inline scripts; every other directive must be the one this code sends.
 * A page the edge stores (`edge` MISS) or answers from its copy (HIT) carries hashes and never a nonce: the
 * Worker swaps the policy before it stores the page (hardenResponse, apps/web/workers/app.ts).
 */
export function cspProblem(value, edge) {
  if (!value) return 'has no Content-Security-Policy';
  const served = directives(value);
  const scripts = served.get('script-src') ?? [];
  const sources = scripts.filter((source) => !SCRIPT_KEY.test(source));
  if (sources.join(' ') !== "'self'" || scripts.length === 1)
    return (
      'has a weakened Content-Security-Policy: ' +
      `script-src allows „${sources.join(' ')}“ and ${scripts.length - sources.length} nonces or hashes`
    );
  if (['HIT', 'MISS'].includes(edge) && scripts.some((source) => source.startsWith("'nonce-")))
    return 'is stored at the edge with a nonce in its Content-Security-Policy, the same for every visitor, not with hashes';
  for (const name of new Set([...SITE_POLICY.keys(), ...served.keys()])) {
    if (name === 'script-src') continue;
    const [expected, actual] = [SITE_POLICY, served].map((p) => p.get(name)?.join(' ') ?? 'absent');
    if (actual !== expected)
      return `has another Content-Security-Policy than this code sends: ${name} is „${actual}“, not „${expected}“`;
  }
  return null;
}

/**
 * What is wrong with a page that answered 200, or null. `title` and `heading` are what the right page has. What a
 * wrong page has instead is not repeated: it may name a contract or a person, and the log is public.
 */
export function htmlProblem({ csp, edge, type, body }, { title, heading } = {}) {
  if (!/^text\/html\b/i.test(type ?? '')) return `answers ${type ?? 'no content type'}, not a page`;
  if (!body.trim()) return 'is empty';
  const weak = cspProblem(csp, edge);
  if (weak) return weak;
  if (!/<\/html>\s*$/i.test(body)) return 'breaks off before its end';
  const served = elementText(body, 'title');
  if (ERROR_TITLES.includes(served)) return `is the error page „${served}“ with status 200`;
  if (title && served !== title) return `has another title than „${title}“`;
  const headed = elementText(body, 'h1');
  if (!headed) return 'is empty: it has no heading';
  if (ERROR_HEADINGS.includes(headed)) return `is the error page „${headed}“ with status 200`;
  if (heading && headed !== heading) return `has another heading than „${heading}“`;
  return null;
}

/** The route of a default `.data` address by its path: its data stands under this name. */
const DATA_ROUTES = Object.fromEntries(
  DEFAULT_PATHS.filter((path) => path.endsWith('.data')).map((path) => [
    path,
    path === '/_root.data' ? 'routes/home' : `routes${path.slice(0, -'.data'.length)}`,
  ]),
);

/** The routes of the pages with an id, by the list they stand under. */
const ITEM_ROUTES = {
  authorities: 'routes/authority',
  companies: 'routes/company',
  contracts: 'routes/contract',
  persons: 'routes/person',
};

/** The routes whose data the address asks for: those it names itself, or the root and the one of the page. */
function dataRoutes({ pathname, searchParams }) {
  const named = searchParams
    .getAll('_routes')
    .flatMap((names) => names.split(','))
    .filter(Boolean);
  if (named.length) return named;
  const route =
    DATA_ROUTES[pathname] ?? ITEM_ROUTES[/^\/([a-z]+)\/[^/]+\.data$/.exec(pathname)?.[1]];
  // The route of any other address is not known here.
  return route ? [route, 'root'] : ['root'];
}

/**
 * The entries of an object in the list React Router sends, by name: where each value stands in that list. The key
 * „_5“ says that the name stands at place 5; a place below zero is null, undefined or a number JSON cannot write.
 */
function entriesAt(list, place) {
  const value = list[place];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return new Map(Object.entries(value).map(([key, at]) => [list[Number(key.slice(1))], at]));
}

/**
 * What is wrong with the data of a page, or null. React Router sends one line of JSON, a list in which the names
 * and the values stand; a page that is moved to without a reload gets nothing else. Every route in it has either
 * `data` or `error`, and an error of one route comes with status 200 too.
 */
export function dataProblem({ type, body }, names = ['root']) {
  if (!body.trim()) return 'is empty';
  if (!/^text\/x-script\b/i.test(type ?? ''))
    return `answers ${type ?? 'no content type'}, not the data of a page`;
  const end = body.indexOf('\n');
  let list = null;
  try {
    if (end !== -1) list = JSON.parse(body.slice(0, end));
  } catch {
    // Not whole.
  }
  if (!Array.isArray(list)) return 'is not the whole data of a page';
  const routes = entriesAt(list, 0) ?? new Map();
  for (const [name, at] of routes)
    if (entriesAt(list, at)?.has('error')) return `has an error in place of the data of ${name}`;
  // An empty object is no data either: the root and the routes of the default pages always name something.
  for (const name of names)
    if (!entriesAt(list, entriesAt(list, routes.get(name))?.get('data'))?.size)
      return `has no data of ${name}`;
  return null;
}

/** Whether both pages name a generation and the two are not the same. An unknown one proves nothing. */
const ofOtherGenerations = (a, b) =>
  Math.abs(compareGenerations(a.generation, b.generation) ?? 0) === 1;

/** Cyrillic and Latin letters in one word: the search reads its Latin ones as Cyrillic, the index does not. */
const mixesScripts = (word) => /\p{Script=Cyrillic}/u.test(word) && /\p{Script=Latin}/u.test(word);

/**
 * Words of a subject to search for, or ''. Short words match most of the index and narrow nothing. A word of mixed
 * scripts is a typo of the source that a sound search does not find. Neither does it find a word written with
 * separate accents („и“ and U+0306 for „й“): the search joins or drops them, the index holds the word as typed.
 */
function searchFor(subject) {
  const typed = new Set(subject.toLowerCase().match(/[\p{L}\p{N}\p{M}]+/gu));
  return searchTokens(subject)
    .filter((word) => word.length > 3 && !mixesScripts(word) && typed.has(word))
    .join(' ');
}

/**
 * The first contract of the list with a word to search for: its address, its subject and the links of its two
 * parties, all from one row of the page. Null when the list shows none.
 */
export function listedContract(html) {
  for (const [, row] of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const link = row.match(/<a\b[^>]*\bhref="(\/contracts\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    const authority = row.match(/\bhref="\/authorities\/([^"]+)"/i);
    const bidder = row.match(/\bhref="\/companies\/([^"]+)"/i);
    if (!link || !authority || !bidder) continue;
    const subject = textOf(link[2]);
    if (!searchFor(subject)) continue;
    return {
      path: decodeEntities(link[1]),
      subject,
      parties: [`/authorities/${authority[1]}`, `/companies/${bidder[1]}`],
      csv: `/contracts.csv?authority=${decodeEntities(authority[1])}&bidder=${decodeEntities(bidder[1])}`,
    };
  }
  return null;
}

/**
 * What is wrong with the page of a listed contract, or null; `{ unconfirmed }` when it may be the right page and
 * is provably of another generation. A refresh may correct the subject between the two, hardly the parties as well.
 */
function contractProblem(page, contract, list) {
  const problem = htmlProblem(page);
  if (problem) return problem;
  // Only the route of a contract writes this section.
  if (!/<h2\b[^>]*\bid="facts"/i.test(page.body)) return 'does not show the facts of a contract';
  if (elementText(page.body, 'h1') === contract.subject) return null;
  if (!ofOtherGenerations(page, list))
    return `is not headed by the subject ${LIST_PATH} shows for it`;
  if (contract.parties.every((href) => page.body.includes(`href="${href}"`))) return null;
  return {
    unconfirmed: `shows another subject and other parties than ${LIST_PATH}, which is of another data generation, so it is not confirmed to be the same contract`,
  };
}

/**
 * What is wrong with the results for `query`, or null. `sources` are the pages that show a subject with these words.
 * No message repeats the words. Only the search page links its results with the class `result`.
 */
function searchProblem(page, query, sources) {
  const problem = htmlProblem(page);
  if (problem) return problem;
  if (
    elementText(page.body, 'title') !== `Търсене: „${query}“ — СИГМА` ||
    elementText(page.body, 'h1') !== query
  )
    return 'is not the page with the results for the words that were searched';
  const results = (page.body.match(/<a\b[^>]*>/gi) ?? []).filter(
    (tag) =>
      /\sclass="(?:[^"]*\s)?result(?:\s[^"]*)?"/i.test(tag) &&
      /\shref="\/contracts\/[^"]+"/i.test(tag),
  );
  if (results.length > 0) return null;
  if (!sources.every((source) => ofOtherGenerations(page, source)))
    return 'finds no contract for words from the subject of one that the site shows';
  return {
    unconfirmed:
      'finds no contract for words from the subject of one, but the subject was read from a page of another data generation, so the search is not confirmed',
  };
}

/**
 * The complete records at the start of a CSV, at most `limit`. A line may end in CRLF; a quoted cell may hold
 * commas and line breaks. A quote anywhere but around a whole cell ends the reading with a null record: what
 * follows it cannot be told into cells.
 */
export function csvRecords(text, limit) {
  const records = [];
  let cells = [];
  let cell = '';
  let quoted = false;
  let closed = false;
  for (let i = 0; i < text.length && records.length < limit; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') cell += text[++i];
      else [quoted, closed] = [false, true];
    } else if (ch === ',' || ch === '\n') {
      cells.push(cell);
      cell = '';
      closed = false;
      if (ch === '\n') records.push(cells.splice(0));
    } else if (ch === '\r' && [undefined, '\n'].includes(text[i + 1])) {
      // Half of a line end; without the other half the record is not complete anyway.
    } else if (closed || (ch === '"' && cell !== '')) {
      records.push(null);
      break;
    } else if (ch === '"') quoted = true;
    else cell += ch;
  }
  return records;
}

/** What is wrong with the start of the contracts CSV, or null. The two parties have a contract in the list. */
export function csvProblem({ type, body }) {
  if (!/^text\/csv\b/i.test(type ?? '')) return `answers ${type ?? 'no content type'}, not a CSV`;
  const [header, row] = csvRecords(body, 2);
  if (header === null || row === null)
    return `has a quote out of place in its ${header === null ? 'header' : 'first row'}`;
  if (!header) return body.trim() ? 'breaks off in its header' : 'is empty';
  // Column by column: one quoted cell with all the names in it is not a header.
  const columns = CONTRACTS_CSV_COLUMNS.length;
  if (header.length !== columns || header.some((name, i) => name !== CONTRACTS_CSV_COLUMNS[i]))
    return 'has another header than this code writes';
  if (!row)
    return body.trimEnd().includes('\n')
      ? 'breaks off in its first row'
      : 'has a header and no rows, but the list shows a contract of these parties';
  if (row.length !== columns || !row[0])
    return `has a broken first row: ${row.length} cells under ${columns} columns${row[0] ? '' : ', no id'}`;
  return null;
}

/** Only the headers matter; the body is released, not read. */
async function releaseBody(response) {
  await response.body?.cancel?.().catch(() => {});
  return '';
}

const readText = (response) => response.text();

/** The header and the first row; the rest of the file is not downloaded. */
async function readCsvStart(response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (text.length < CSV_START_CHARS && csvRecords(text, 2).length < 2) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return text;
}

async function readPage(fetchImpl, url, readBody, timeoutMs = REQUEST_TIMEOUT_MS) {
  try {
    const response = await fetchImpl(url, {
      headers: { 'User-Agent': USER_AGENT },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await (response.status === 200 ? readBody : releaseBody)(response);
    const h = (name) => response.headers.get(name);
    return {
      status: response.status,
      version: h('X-Sigma-Version'),
      generation: h('X-Sigma-Generation'),
      edge: h('X-Edge-Cache'),
      degraded: h('X-Sigma-Degraded'),
      retryAfter: h('Retry-After'),
      csp: h('Content-Security-Policy'),
      type: h('Content-Type'),
      body,
    };
  } catch (error) {
    return { status: 0, error: String(error?.message ?? error) };
  }
}

/**
 * What one page shows. `failure`: retried, then a failure. `unproven`: retried, then a warning (D1 refused
 * the footer's read or another optional one). `incomplete`: the page says that data it is made of is missing,
 * which the generation does not show; retried, then a failure with --strict and a warning otherwise. `stale`: a
 * warning at once, retrying does not change an edge copy. `proved`: the build and the generation match. `built`:
 * the build matches and no generation is being compared. `limited`: the rate limiter refused the request, which
 * says nothing about the page.
 */
export function judgePage(page, commit, generation) {
  if (page.error) return { failure: `request failed: ${page.error}` };
  const asked = page.retryAfter ? `, Retry-After ${page.retryAfter}` : '';
  if (page.status === 429)
    return {
      limited: `refused by the rate limiter (HTTP 429${asked}), so it was not checked; this does not mean the site is broken`,
    };
  if (page.status !== 200) return { failure: `HTTP ${page.status}${asked}` };
  if (page.version !== commit)
    return {
      failure: `rendered by build ${page.version ?? 'unknown'}, not ${commit} (X-Edge-Cache: ${page.edge})`,
    };
  if (generation === null) return { built: true };
  const proved = page.generation === generation;
  if (page.degraded === 'data' && (proved || !page.generation))
    return {
      proved,
      incomplete: `says that data it is made of is missing (X-Sigma-Degraded: data), though /health reports the published generation ${generation}`,
    };
  if (!page.generation)
    return page.degraded
      ? {
          unproven: `rendered without its ${page.degraded} (D1 refused the read), so it does not prove the generation`,
        }
      : {
          failure: `names no data generation, /health says ${generation} (X-Edge-Cache: ${page.edge})`,
        };
  if (proved && page.degraded)
    return { proved, unproven: `rendered without its ${page.degraded} (D1 refused the read)` };
  if (proved) return { proved };
  const order = compareGenerations(page.generation, generation);
  if (order === null)
    return {
      failure: `shows data generation ${page.generation}, which cannot be compared with /health's ${generation}`,
    };
  if (order < 0 && page.edge === 'HIT')
    return {
      stale: `an edge copy of this build from before the refresh that published ${generation} shows ${page.generation}; served by design until it expires`,
    };
  return {
    failure: `shows data generation ${page.generation}, /health says ${generation} (X-Edge-Cache: ${page.edge})`,
  };
}

/** How long a refused request is asked to wait. Without a number of seconds, one period of the limiter. */
function retryAfterMs(value) {
  const seconds = /^\d+$/.test(value ?? '') ? Number(value) : 60;
  return Math.min(seconds, RETRY_AFTER_MAX_SECONDS) * 1000;
}

/**
 * Each page must name the expected build and, unless `generation` is null, the generation, and hold what it
 * should. A failure or an unproven page is retried; before each retry the generation is read again from
 * `/health`, since a refresh that publishes meanwhile moves it on. With a generation, at least one page has to
 * prove it, and what follows from the contract list is checked too.
 */
export async function checkPages(fetchImpl, base, commit, generation, paths, deps) {
  const { attempts = 4, intervalMs, sleep, requestTimeoutMs, strict = false } = deps;
  const failures = [];
  const warnings = [];
  const passed = [];
  let proved = 0;
  let current = generation;
  let waits = RETRY_AFTER_WAITS;
  // For the whole run, not for each page: what is wrong with every page is not waited out page by page.
  let contentRepeats = attempts - 1;

  /**
   * Checks one address and answers what it served, or null when it did not pass. `problem` answers null, what is
   * wrong, or `{ unconfirmed }`: what asking again does not settle. That was not checked, as after a refusal of the
   * rate limiter: a failure with --strict, a warning otherwise.
   */
  async function check(name, path, { read, problem, dated = true }) {
    let verdict = null;
    let page = null;
    for (let attempt = 1; ; attempt++) {
      page = await readPage(fetchImpl, `${base}${path}`, read, requestTimeoutMs);
      verdict = judgePage(page, commit, dated ? current : null);
      const found = verdict.failure || verdict.limited ? null : problem(page);
      if (typeof found === 'string') verdict = { failure: found };
      else if (found) verdict = found;
      if (!verdict.failure && !verdict.unproven && !verdict.incomplete && !verdict.limited) break;
      if (attempt === attempts) break;
      if ((found || verdict.incomplete) && contentRepeats-- <= 0) break;
      if (verdict.limited || page.retryAfter) {
        if (waits-- <= 0) break;
        await sleep(Math.max(intervalMs, retryAfterMs(page.retryAfter)));
      } else await sleep(intervalMs);
      if (current === null) continue;
      const health = await readHealth(fetchImpl, base, requestTimeoutMs);
      if (health.body?.status === 'ok' && health.body.data?.generation)
        current = health.body.data.generation;
    }
    if (verdict.proved) proved++;
    if (verdict.failure) failures.push(`${name}: ${verdict.failure}`);
    else if (verdict.limited) (strict ? failures : warnings).push(`${name}: ${verdict.limited}`);
    else if (verdict.incomplete)
      (strict ? failures : warnings).push(`${name}: ${verdict.incomplete}`);
    else if (verdict.unproven) warnings.push(`${name}: ${verdict.unproven}`);
    else if (verdict.unconfirmed)
      (strict ? failures : warnings).push(`${name}: ${verdict.unconfirmed}`);
    else if (verdict.stale) warnings.push(`${name}: ${verdict.stale}`);
    else passed.push(`${name} (${page.edge})`);
    return verdict.failure || verdict.limited || verdict.unconfirmed ? null : page;
  }

  let list = null;
  for (const path of paths) {
    const address = new URL(path, base);
    const page = await check(
      path,
      path,
      address.pathname.endsWith('.data')
        ? { read: readText, problem: (page) => dataProblem(page, dataRoutes(address)) }
        : {
            read: readText,
            problem: (page) =>
              htmlProblem(page, { title: PAGE_TITLES[path], heading: PAGE_HEADINGS[path] }),
          },
    );
    if (path === LIST_PATH) list = page;
  }

  if (current !== null && paths.includes(LIST_PATH)) {
    const contract = list && listedContract(list.body);
    if (list === null)
      warnings.push(
        `${LIST_PATH} did not pass, so a contract page, the search and the CSV were not checked`,
      );
    else if (!contract)
      (strict ? failures : warnings).push(
        `${LIST_PATH} lists no contract, so a contract page, the search and the CSV were not checked`,
      );
    else {
      const page = await check('contract page', contract.path, {
        read: readText,
        problem: (page) => contractProblem(page, contract, list),
      });
      // Either page may be an old copy with a subject corrected since: the newer one gives the words.
      const shown = [
        ...(page ? [{ page, query: searchFor(elementText(page.body, 'h1')) }] : []),
        { page: list, query: searchFor(contract.subject) },
      ].filter(({ query }) => query);
      const { query } = shown.reduce((newest, next) =>
        compareGenerations(next.page.generation, newest.page.generation) === 1 ? next : newest,
      );
      const sources = shown.filter((source) => source.query === query).map((source) => source.page);
      await check('search', `/search?q=${encodeURIComponent(query)}`, {
        read: readText,
        problem: (found) => searchProblem(found, query, sources),
      });
      // The export does not read the footer's row, so it names its build and no generation.
      await check('contracts CSV', contract.csv, {
        read: readCsvStart,
        problem: csvProblem,
        dated: false,
      });
    }
  }
  if (current !== null && proved === 0)
    failures.push(`no page proved the data generation ${current} that /health reports`);
  return { failures, warnings, passed, generation: current };
}

export async function run(options, deps) {
  const {
    fetchImpl = fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
    intervalMs = 5_000,
    pageIntervalMs = 10_000,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
    log = console.log,
  } = deps ?? {};
  const commit = shortCommit(options.commit);
  const expectedVersion = options.dataVersion ?? codeDataVersion();
  const failures = [];
  const warnings = [];
  const pageDeps = {
    intervalMs: pageIntervalMs,
    sleep,
    requestTimeoutMs,
    strict: options.strict,
  };

  const { seen, current, ready } = await awaitHealth(fetchImpl, options.base, commit, {
    timeoutMs: options.timeoutMs,
    intervalMs,
    sleep,
    now,
    requestTimeoutMs,
  });
  const within = `within ${options.timeoutMs / 1000}s`;
  if (!ready && (options.strict || !current)) {
    failures.push(
      `/health did not report commit ${commit} with a working database ${within} — last seen: ${describeHealth(seen)}`,
    );
    return { failures, warnings };
  }
  const health = ready ? seen : current;
  if (!/\bno-store\b/i.test(health.cacheControl ?? ''))
    failures.push(`/health may be cached (Cache-Control: ${health.cacheControl ?? 'none'})`);

  if (!ready) {
    // Not --strict: the build answered, D1 did not. Prove what can be proven, the build of every page.
    warnings.push(
      `/health reports commit ${commit} but its database did not answer ${within} (last seen: ${describeHealth(seen)}); the data version and generation are unproven`,
    );
    const pages = await checkPages(fetchImpl, options.base, commit, null, options.paths, pageDeps);
    for (const line of pages.passed) log(`page: ${line}`);
    log(`pages: build ${commit}, generation not compared; no contract, search or CSV checked`);
    failures.push(...pages.failures);
    warnings.push(...pages.warnings);
    return { failures, warnings };
  }

  const { data, runs } = health.body;
  log(
    `health: commit ${commit}, data version ${data.version ?? 'none'} built ${data.builtAt ?? '?'}`,
  );
  log(`health: generation ${data.generation ?? 'none'}, data as of ${data.asOf ?? '?'}`);
  log(
    `health: refresh verdict ${runs?.refresh?.verdict ?? 'none'}, last verified ${runs?.refresh?.verifiedAt ?? 'never'}; ` +
      `unsettled refresh windows ${runs?.refresh?.unsettledWindows ?? '?'}; ` +
      `registry followed through ${runs?.registry?.changesThrough ?? '?'}; ` +
      `related persons published ${runs?.declarations?.relatedPersonsPublishedAt ?? '?'}`,
  );
  const judged = judgeHealth(health.body, {
    expectedVersion,
    builtAt: options.builtAt,
    strict: options.strict,
  });
  failures.push(...judged.failures);
  warnings.push(...judged.warnings);
  if (!data.generation) return { failures, warnings };

  const pages = await checkPages(
    fetchImpl,
    options.base,
    commit,
    data.generation,
    options.paths,
    pageDeps,
  );
  for (const line of pages.passed) log(`page: ${line}`);
  log(`pages: build ${commit}, generation ${pages.generation} (the CSV names only its build)`);
  failures.push(...pages.failures);
  warnings.push(...pages.warnings);
  return { failures, warnings };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`post-deploy-check: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  const { failures, warnings } = await run(options);
  for (const w of warnings) console.log(`::warning title=Post-deploy check::${w}`);
  for (const f of failures) console.log(`::error title=Post-deploy check::${f}`);
  if (failures.length) {
    console.log(`post-deploy-check: FAILED for ${options.base}`);
    process.exitCode = 1;
  } else
    console.log(
      `post-deploy-check: ${options.base} serves ${shortCommit(options.commit)} and its data`,
    );
}

if (import.meta.main) await main();
