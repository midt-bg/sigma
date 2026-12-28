import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, afterEach, beforeAll } from 'vitest';
import { createTestHarness, unstable_splitSqlQuery as splitSql, type TestHarness } from 'wrangler';
import { BATCH_SQL } from './records';

/** The host search engines may index (app/lib/indexing.ts), and one they may not. */
export const PRODUCTION = 'https://sigma.midt.bg';
export const OTHER_HOST = 'https://sigma.test';

const web = resolve(import.meta.dirname, '../..');
const buildDir = resolve(web, 'build/server');
const read = (path: string) => readFileSync(path, 'utf8');

/** The config the build wrote: the bindings and limits of wrangler.jsonc, with paths into the build. */
function builtConfig() {
  // `ai` and `vectorize` exist only in a Cloudflare account; asking for them would need its credentials.
  const { ai, vectorize, ...config } = JSON.parse(read(resolve(buildDir, 'wrangler.json')));
  // As in production, the Worker sees https; over http it only redirects.
  return { ...config, dev: { ...config.dev, upstream_protocol: 'https' } };
}

export interface RequestOptions {
  /** The client's address. Left out, every request comes from a new one, so none meets a rate limit. */
  address?: string;
  headers?: Record<string, string>;
}

export interface Answer {
  status: number;
  headers: { get(name: string): string | null };
  body: string;
}

let addresses = 0;
/** An address no other request used (198.18.0.0/15 is reserved for tests). */
export function newAddress(): string {
  addresses += 1;
  return `198.18.${addresses >> 8}.${addresses & 255}`;
}

/** Runs the built Worker for the tests of one file, with its own database, edge cache and rate limiters. */
export function useSite() {
  let server: TestHarness;

  beforeAll(async () => {
    server = createTestHarness({ root: buildDir, workers: [{ config: builtConfig() }] });
    await server.listen();
    const worker = server.getWorker();
    await worker.applyD1Migrations('DB');
    const env = await worker.getEnv();
    const script = (name: string) => read(resolve(web, '../../scripts', name));
    // What `pnpm run setup` loads, plus enough contracts for three pages before the rollups are built.
    for (const sql of [script('seed.sql'), BATCH_SQL, script('precompute.sql')])
      await env.DB.batch(splitSql(sql).map((statement) => env.DB.prepare(statement)));
  });
  // The Worker answers an exception with a plain 500; what went wrong is only in its log.
  afterEach(({ task }) => {
    if (task.result?.state === 'fail') server?.debug();
  });
  afterAll(() => server?.close());

  /** A request to the Worker: an address on the production host, or a full one. Redirects are not followed. */
  async function get(
    url: string,
    { address = newAddress(), headers }: RequestOptions = {},
  ): Promise<Answer> {
    const response = await server.fetch(new URL(url, PRODUCTION), {
      headers: { 'CF-Connecting-IP': address, ...headers },
      redirect: 'manual',
    });
    return { status: response.status, headers: response.headers, body: await response.text() };
  }

  /** The bindings of the Worker, for a test that has to look behind a response. */
  const env = () => server.getWorker().getEnv();

  /** Changes the records of this file's own database. */
  async function run(sql: string): Promise<void> {
    const { DB } = await env();
    await DB.batch(splitSql(sql).map((statement) => DB.prepare(statement)));
  }

  /** Builds the rollups anew, as a refresh does. */
  const refresh = () => run(read(resolve(web, '../../scripts/precompute.sql')));

  return { get, env, run, refresh };
}

/** How many requests a minute wrangler.jsonc allows one address on this limiter. */
export function limitOf(name: string): number {
  const limiters: { name: string; simple: { limit: number } }[] = builtConfig().unsafe.bindings;
  return limiters.find((limiter) => limiter.name === name)!.simple.limit;
}

const plain = (html: string) =>
  html
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');

export interface Element {
  /** By their full name: `data-href` is not `href`. The first of two equal names counts, as in a browser. */
  attributes: ReadonlyMap<string, string>;
  content: string;
}

/** The elements of one kind that a page holds. For `a` and `script`, which are never nested. */
export function elements(html: string, tag: 'a' | 'script'): Element[] {
  const found = html.matchAll(new RegExp(`<${tag}(\\s[^>]*)?>([^]*?)</${tag}>`, 'gi'));
  return [...found].map(([, list = '', content]) => {
    const attributes = new Map<string, string>();
    for (const [, name, quoted, single, bare] of list.matchAll(
      /([^\s=/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g,
    )) {
      const key = name!.toLowerCase();
      if (!attributes.has(key)) attributes.set(key, plain(quoted ?? single ?? bare ?? ''));
    }
    return { attributes, content: content! };
  });
}

/** The links a page renders. Scripts are left out: they carry the loader data whether it is shown or not. */
export function links(html: string): { href?: string; rel?: string; text: string }[] {
  const shown = html.replace(/<script\b[^]*?<\/script>/gi, '');
  return elements(shown, 'a').map(({ attributes, content }) => ({
    href: attributes.get('href'),
    rel: attributes.get('rel'),
    text: plain(content).trim(),
  }));
}
