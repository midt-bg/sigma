// The file of scripts/weekly-report.mjs over an invented database built by the real migrations.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

const root = resolve(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'weekly-report-'));
const db = join(dir, 'invented.sqlite');
after(() => rmSync(dir, { recursive: true, force: true }));

before(() => {
  const sqlite = new DatabaseSync(db);
  const migrations = join(root, 'packages/db/migrations');
  for (const file of readdirSync(migrations).sort())
    if (file.endsWith('.sql')) sqlite.exec(readFileSync(join(migrations, file), 'utf8'));
  sqlite.exec(`
    INSERT INTO authorities (id, name) VALUES ('auth:100000001', 'Община Тест');
    INSERT INTO bidders (id, name, eik_normalized, eik_valid, kind)
      VALUES ('eik:200000001', 'АЛФА ТЕСТ ЕООД', '200000001', 1, 'company');
    INSERT INTO tenders (id, source_id, title, authority_id, cpv_code, procedure_type)
      VALUES ('t:1', 'UNP-1', 'Ремонт на училище', 'auth:100000001', '45000000', 'Открита процедура');
    INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, bids_received, amount_eur) VALUES
      ('c:e:1', 't:1', 'eik:200000001', 1, 'EUR', '2024-03-04', 1, 1500000),
      ('c:e:2', 't:1', 'eik:200000001', 1, 'EUR', '2024-03-10', 3, 500000),
      ('c:e:3', 't:1', 'eik:200000001', 1, 'EUR', '2024-03-10', NULL, NULL),
      ('c:e:4', 't:1', 'eik:200000001', 1, 'EUR', '2024-03-11', 1, 700000);
    INSERT INTO home_totals (id, contracts, value_eur, authorities, bidders, suspect, as_of, refreshed_at)
      VALUES (1, 4, 2700000, 1, 1, 0, '2024-06-03', '2024-06-05 03:00:00');
    INSERT INTO data_freshness (source, as_of, rows, refreshed_at)
      VALUES ('eop', '2024-06-03', 4, '2024-06-04 03:00:00');`);
  sqlite.close();
});

/** @param {string[]} args */
const run = (...args) =>
  new Promise((done) =>
    execFile(
      process.execPath,
      [join(root, 'scripts/weekly-report.mjs'), ...args],
      { cwd: dir },
      (error, stdout, stderr) => done({ code: error ? error.code : 0, stdout, stderr }),
    ),
  );

test('writes one self-contained file with the numbers of the page', async () => {
  const stored = readFileSync(db);
  const { code, stdout, stderr } = await run('--db', db, '--week', '2024-W10', '--out', 'reports');
  assert.equal(code, 0, stderr);
  assert.match(
    stdout,
    /2024-03-04 to 2024-03-10, final, 3 contracts, 2 with a value, 2000000\.00 EUR/,
  );
  assert.deepEqual(readdirSync(join(dir, 'reports')), ['weekly-report-2024-W10.html']);
  const html = readFileSync(join(dir, 'reports/weekly-report-2024-W10.html'), 'utf8');
  const text = html
    .replace(/<style>.*?<\/style>/s, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');
  for (const shown of [
    'Седмица 10, 2024',
    'Седмицата е приключила',
    '2 млн. €',
    'Най-големи договори',
    'Най-големи възложители',
    'последен договор в базата: 03.06.2024 · данни обновени на: 04.06.2024',
  ])
    assert.ok(text.toLowerCase().includes(shown.toLowerCase()), shown);
  assert.match(html, /<meta name="robots" content="noindex"\/>/);
  assert.match(html, /<style>.*\.week-remark/s);
  // Every link leads to the site, and the file asks for nothing to be shown.
  const links = [...html.matchAll(/ href="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(links.includes('https://sigma.midt.bg/contracts/e:1'));
  assert.ok(
    links.every((link) => link.startsWith('https://sigma.midt.bg/')),
    links.join('\n'),
  );
  assert.doesNotMatch(html, /<(?:script|link|img|iframe)\b|@import|url\((?!["']?data:)/);
  // The database is as it was, with nothing beside it.
  assert.deepEqual(readFileSync(db), stored);
  assert.deepEqual(readdirSync(dir).sort(), ['invented.sqlite', 'reports']);
});

test('refuses a week that does not exist, a missing database and missing options', async () => {
  const results = await Promise.all([
    run('--db', db, '--week', '2025-W53', '--out', 'none'),
    run('--db', join(dir, 'absent.sqlite'), '--week', '2024-W10', '--out', 'none'),
    run('--week', '2024-W10'),
  ]);
  assert.deepEqual(
    results.map((r) => r.code),
    [1, 1, 1],
  );
  assert.match(results[0].stderr, /Not a week .*: 2025-W53/);
  assert.match(results[1].stderr, /No such file: .*absent\.sqlite/);
  assert.match(results[2].stderr, /^Usage: /);
  assert.ok(!readdirSync(dir).includes('none') && !readdirSync(dir).includes('absent.sqlite'));
});
