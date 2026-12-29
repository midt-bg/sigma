#!/usr/bin/env node
// Writes the weekly report of a local SQLite database as one HTML file:
//
//   node scripts/weekly-report.mjs --db <file.sqlite> --week 2026-W50 --out <directory> [--site <origin>]
//
// The queries, the model and the markup are those of the page /weeks/:iso (packages/db/src/queries/weekly.ts and
// apps/web/app/components/WeeklyReport.tsx), loaded through the Vite of apps/web; nothing is repeated here. The
// database is opened read-only and nothing is sent anywhere. `--site` is where the links of the file lead.
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE =
  'Usage: node scripts/weekly-report.mjs --db <file.sqlite> --week 2026-W50 --out <directory> [--site <origin>]';
const web = resolve(import.meta.dirname, '../apps/web');

function options() {
  const text = { type: /** @type {const} */ ('string') };
  const { values } = parseArgs({ options: { db: text, week: text, out: text, site: text } });
  const { db, week, out, site = 'https://sigma.midt.bg' } = values;
  if (!db || !week || !out) throw new Error(USAGE);
  if (!statSync(db, { throwIfNoEntry: false })?.isFile()) throw new Error(`No such file: ${db}`);
  return { db, week, out, site: new URL(site).origin };
}

async function main() {
  const { db: file, week: iso, out, site } = options();
  const fromWeb = createRequire(join(web, 'package.json'));
  const load = (name) => import(pathToFileURL(fromWeb.resolve(name)).href);
  const [{ createServer }, { default: tailwindcss }] = await Promise.all([
    load('vite'),
    load('@tailwindcss/vite'),
  ]);
  // A loader of modules, not a server: it opens no port and watches no file.
  const vite = await createServer({
    root: web,
    configFile: false,
    envDir: false,
    appType: 'custom',
    logLevel: 'error',
    plugins: [tailwindcss()],
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  });
  const sqlite = new DatabaseSync(file, { readOnly: true });
  try {
    const { coveredWeek, getDb, getWeeklyReport } = await vite.ssrLoadModule('@sigma/db');
    const week = coveredWeek(iso);
    if (!week) throw new Error(`Not a week from 2020-W01 to the running one: ${iso}`);
    const { d1FromSqlite } = await vite.ssrLoadModule('@sigma/test-support');
    const { weeklyFile } = await vite.ssrLoadModule('/app/lib/weekly-file.tsx');
    const { default: css } = await vite.ssrLoadModule('/app/app.css?inline');
    const report = await getWeeklyReport(getDb({ DB: d1FromSqlite(sqlite) }), week);
    mkdirSync(out, { recursive: true });
    const target = join(out, `weekly-report-${week.iso}.html`);
    writeFileSync(target, weeklyFile(report, { css, site }));
    const { counted, totals } = report;
    const { contracts, priced, valueEur } = totals;
    console.log(
      `${target}: ${counted.from} to ${counted.through}, ${report.status}, ${contracts} contracts, ` +
        `${priced} with a value, ${valueEur.toFixed(2)} EUR`,
    );
  } finally {
    sqlite.close();
    await vite.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
