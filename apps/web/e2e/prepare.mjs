#!/usr/bin/env node
// Builds the database of the browser checks from nothing: migrations, the invented records of
// scripts/seed.sql, the extra ones of e2e/seed.sql, and the rollups the pages read. It has a directory of
// its own, so the developer's local database is neither read nor changed.
import { execFileSync } from 'node:child_process';
import { cpSync, globSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const web = resolve(import.meta.dirname, '..');
// The same directories as in playwright.config.ts.
const STATE = '.wrangler/e2e-state';
// A copy for the server with the assistant on: two servers cannot share one database.
const ASSISTANT_STATE = '.wrangler/e2e-assistant-state';
const wranglerBin = resolve(
  createRequire(import.meta.url).resolve('wrangler/package.json'),
  '../bin/wrangler.js',
);

// With e2e/fonts.conf Chromium on Linux sees no other font, and without any it closes before the first check.
if (process.platform === 'linux')
  for (const font of ['LiberationSans', 'LiberationSerif', 'LiberationMono'])
    if (globSync(`/usr/share/fonts/**/${font}-Regular.*`).length === 0)
      throw new Error(`${font} is missing from /usr/share/fonts: install the Liberation fonts`);

/** @param {string[]} args */
function d1(...args) {
  return execFileSync(
    process.execPath,
    [wranglerBin, 'd1', ...args, '--local', '--persist-to', STATE],
    { cwd: web, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
  );
}

// Everything in it is ours, the edge cache of an earlier run included: that one would answer with old pages.
rmSync(resolve(web, STATE), { recursive: true, force: true });
d1('migrations', 'apply', 'sigma');

// One file, because every wrangler call starts a workerd of its own.
const records = `${STATE}/records.sql`;
writeFileSync(
  resolve(web, records),
  ['../../scripts/seed.sql', 'e2e/seed.sql', '../../scripts/precompute.sql']
    .map((file) => readFileSync(resolve(web, file), 'utf8'))
    .concat('SELECT contracts FROM home_totals;\n')
    .join('\n'),
);
const answer = d1('execute', 'sigma', '--json', '--file', records);
const [total] = JSON.parse(answer.slice(answer.indexOf('['))).at(-1).results;
if (total?.contracts !== 125)
  throw new Error(`Expected 125 contracts in the rollups, found ${total?.contracts}`);
rmSync(resolve(web, ASSISTANT_STATE), { recursive: true, force: true });
cpSync(resolve(web, STATE), resolve(web, ASSISTANT_STATE), { recursive: true });
console.log('Browser check database: 125 invented contracts, rollups built.');
