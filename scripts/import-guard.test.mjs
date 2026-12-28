// The --derive=full window guard, exercised through the real scripts/import.mjs.
//
// Testing the predicate alone is what let the first version ship: fullDeriveIsSafe() was green while
// the call site asked `SELECT COUNT(*) FROM contracts` and the clear it was protecting emptied
// fourteen tables. So this drives the actual script as a subprocess, with a fake `wrangler` and a
// fake `node` first on PATH, and asserts on what the script DID: whether it refused, which tables it
// named, whether it cleaned up after itself, and whether the load ever started.
//
// Run: node --test scripts/import-guard.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SCRIPT = resolve(HERE, 'import.mjs');

// `wrangler` answers the probe from GUARD_FAKE_POPULATED and records every call; `node` stands in for
// the child scripts import.mjs shells out to (load-eop and friends), so a run that gets PAST the guard
// stops here instead of hitting the network. Launching the script under test with process.execPath
// keeps the real node for the parent while the child's PATH lookup finds the stub.
// The shebangs name the real interpreter outright. `#!/usr/bin/env node` would resolve through the
// very PATH these stubs sit at the front of, so the fake `node` would end up interpreting the fake
// `wrangler` and every answer would come back empty.
//
// GUARD_FAKE_NO_TABLE answers the way the real tool does when a probed table does not exist: exit 1 and
// `{"error":{"text":"no such table: …"}}` on stdout, no row at all. Checked against wrangler 4.173.1
// (`d1 execute --local --json`) on 28.12.2026. GUARD_FAKE_MISSING, a row without one of the columns, is
// a HYPOTHESIS: the real tool was not seen to answer like that; the guard refuses it all the same.
const FAKE_WRANGLER = `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(process.env.GUARD_FAKE_LOG, JSON.stringify(argv) + '\\n');
const ci = argv.indexOf('--command');
if (argv.includes('--json') && ci !== -1) {
  const sql = argv[ci + 1];
  const populated = (process.env.GUARD_FAKE_POPULATED || '').split(',').filter(Boolean);
  const missing = (process.env.GUARD_FAKE_MISSING || '').split(',').filter(Boolean);
  const loadedTo = process.env.GUARD_FAKE_LOADED_TO;
  if (loadedTo && sql.includes('FROM raw_contracts')) {
    const row = { rows: 1, max_source_day: loadedTo, max_published_at: loadedTo };
    process.stdout.write(JSON.stringify([{ results: [row], success: true }]));
    process.exit(0);
  }
  const absent = process.env.GUARD_FAKE_NO_TABLE;
  if (absent && sql.includes('FROM ' + absent + ')')) {
    process.stdout.write(JSON.stringify({ error: { text: 'no such table: ' + absent + ': SQLITE_ERROR' } }));
    process.exit(1);
  }
  const aliases = [...sql.matchAll(/AS "([^"]+)"/g)].map((m) => m[1]);
  if (aliases.length) {
    const row = {};
    for (const a of aliases) if (!missing.includes(a)) row[a] = populated.includes(a) ? 1 : 0;
    process.stdout.write(JSON.stringify([{ results: [row], success: true }]));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify([{ results: [], success: true }]));
}
process.exit(0);
`;

const FAKE_NODE = `#!${process.execPath}
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.GUARD_FAKE_LOG, JSON.stringify(['node', ...process.argv.slice(2)]) + '\\n');
process.exit(0);
`;

function bin(dir, name, source) {
  const file = join(dir, name);
  writeFileSync(file, source);
  chmodSync(file, 0o755);
}

/** Runs the real import.mjs with the fakes in front, and returns what it did. */
function runImport(args, { populated = '', missing = '', noTable = '', loadedTo = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'guard-'));
  try {
    const binDir = join(dir, 'bin');
    mkdirSync(binDir);
    writeFileSync(join(binDir, 'package.json'), '{"type":"module"}');
    bin(binDir, 'wrangler', FAKE_WRANGLER);
    bin(binDir, 'node', FAKE_NODE);
    const log = join(dir, 'calls.log');
    writeFileSync(log, '');
    const res = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        GUARD_FAKE_LOG: log,
        GUARD_FAKE_POPULATED: populated,
        GUARD_FAKE_MISSING: missing,
        GUARD_FAKE_NO_TABLE: noTable,
        GUARD_FAKE_LOADED_TO: loadedTo,
        SIGMA_D1_NAME: 'sigma-test-local',
      },
    });
    const calls = readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    return {
      status: res.status,
      stderr: res.stderr ?? '',
      calls,
      refused: /refusing --derive=full/.test(res.stderr ?? ''),
      loadStarted: calls.some((c) => c[0] === 'node' && String(c[1]).includes('load-eop')),
      // The guard's own query, not merely any --json call: the derive paths issue plenty of their own.
      probe: calls.find((c) => /EXISTS\(SELECT 1 FROM contracts\)/.test(String(c[c.length - 1]))),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PARTIAL = ['--from=2026-06-01', '--derive=full'];

test('refuses a partial-window full derive over a populated corpus, before the load', () => {
  const r = runImport(PARTIAL, { populated: 'contracts,lots,tenders,bidders,authorities' });
  assert.equal(r.refused, true, r.stderr);
  assert.equal(r.status, 1);
  assert.equal(r.loadStarted, false, 'the load must not start after a refusal');
  assert.match(r.stderr, /contracts/);
});

test('a corpus with NO contracts but populated tenders still refuses', () => {
  // The regression this guard exists for. The previous call site asked COUNT(*) FROM contracts, so
  // exactly this state - the one a half-failed run leaves behind - was waved through, and the rebuild
  // would then drop tenders, bidders and authorities with nothing to reload them from.
  const r = runImport(PARTIAL, { populated: 'tenders,bidders,authorities' });
  assert.equal(r.loadStarted, false, 'the load must not start while tenders are populated');
  assert.equal(r.refused, true, r.stderr);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /tenders/);
  assert.doesNotMatch(r.stderr, /including [^\n]*\bcontracts\b/);
});

test('refuses when the probe cannot answer for every cleared table', () => {
  // A missing table makes safeD1 return nothing at all, which would otherwise read as "no corpus".
  const r = runImport(PARTIAL, { populated: 'contracts', missing: 'facet_counts' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not read the corpus/);
});

test('refuses when a probed table does not exist, and does not take that for an empty corpus', () => {
  // The answer of the real wrangler: the whole query fails, so not one table is known to be empty. Read
  // as "nothing there", it would let the load and then the full clear run over a populated corpus.
  const r = runImport(PARTIAL, { populated: 'contracts', noTable: 'facet_counts' });
  assert.equal(r.loadStarted, false, 'the load must not start on an unanswered probe');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /could not read the corpus/);
});

test('refuses a partial full derive when only pending signing corrections exist', () => {
  const r = runImport(PARTIAL, { populated: 'ocds_amendment_publications' });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.refused, true);
  assert.equal(r.loadStarted, false);
  assert.match(r.stderr, /ocds_amendment_publications/);
});

test('an empty corpus is the initial backfill and passes', () => {
  const r = runImport(PARTIAL, { populated: '' });
  assert.equal(r.refused, false, r.stderr);
  assert.equal(r.loadStarted, true, 'the load should start when there is nothing to lose');
});

test('a window reaching the start of the feed passes even over a full corpus', () => {
  const r = runImport(['--from=2020-01-01', '--derive=full'], {
    populated: 'contracts,authorities',
  });
  assert.equal(r.refused, false, r.stderr);
  assert.equal(r.loadStarted, true);
});

test('a full catch-up is judged by the window it planned, not by the missing --from', () => {
  // No --from on the command line, which elsewhere means "from the start of the feed". The plan starts at
  // the watermark, so everything older would be cleared and never loaded again.
  const r = runImport(['--catchup', '--derive=full', '--today=2026-06-05'], {
    populated: 'contracts',
    loadedTo: '2026-06-01',
  });
  assert.equal(r.loadStarted, false, 'the load must not start over a planned tail');
  assert.equal(r.refused, true, r.stderr);
  assert.match(r.stderr, /the load window starts 2026-0[56]-\d\d/);
});

test('an unknown --derive is refused before the load', () => {
  const r = runImport(['--derive=everything'], { populated: 'contracts' });
  assert.equal(r.loadStarted, false, 'the load must not start for an unknown derive');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown --derive=everything/);
});

test('a slice derive is never probed at all', () => {
  const r = runImport(['--from=2026-06-01', '--derive=slice'], { populated: 'contracts' });
  assert.equal(r.refused, false, r.stderr);
  assert.equal(r.probe, undefined, 'slice derives must not pay for the corpus probe');
});

// Written out by hand ON PURPOSE. The first version of this test re-derived the list from
// normalize-raw.sql using its own copy of the parser's regex — so the oracle inherited the parser's
// blind spot, and rewriting one line as `DELETE FROM "search_index";` (valid SQLite, invisible in
// review) dropped that table out of the probe with both suites still green. A list that shares the
// implementation's assumptions cannot test them.
const CLEARED = [
  'authority_category_basis',
  'search_index',
  'flow_pairs',
  'company_totals',
  'authority_joint_participation',
  'authority_totals',
  'sector_totals',
  'facet_counts',
  'home_totals',
  'contract_co_authorities',
  'ocds_contract_buyers',
  'ocds_amendment_publications',
  'ocds_unpriced_signings',
  'contracts',
  'parties',
  'lots',
  'synthetic_tenders_awaiting_buyer',
  'ocds_tender_buyers',
  'tenders',
  'bidders',
  'authorities',
];

test('the probe covers every table the SQL clears, not a subset', () => {
  const r = runImport(PARTIAL, { populated: 'contracts' });
  const sql = String(r.probe[r.probe.indexOf('--command') + 1]);
  for (const table of CLEARED) {
    assert.match(sql, new RegExp(`FROM ${table}\\)`), `probe is missing ${table}: ${sql}`);
  }
});

test('refuses a partial rebuild when only unpriced OCDS evidence is retained', () => {
  const r = runImport(PARTIAL, { populated: 'ocds_unpriced_signings' });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.loadStarted, false);
  assert.match(r.stderr, /including ocds_unpriced_signings/);
});

test('the hand-written list still matches what the SQL clears', () => {
  // The other half of the cross-check: the list above holds the parser to account, and this holds the
  // list to account. Either one drifting is caught here instead of in production. The matcher is
  // deliberately loose about quoting so that a re-quoted table shows up as a MISMATCH rather than
  // vanishing the way it did from the first version.
  const sql = readFileSync(resolve(ROOT, 'scripts/normalize-raw.sql'), 'utf8');
  const marker = sql.indexOf('-- @full-clear');
  assert.notEqual(marker, -1, 'normalize-raw.sql lost its @full-clear marker');
  const block = sql.slice(marker).split(/\r?\n\s*\r?\n/)[0];
  const deletes = [...block.matchAll(/DELETE\s+FROM\s+(.+?)\s*;/gi)].map((m) =>
    m[1].replace(/^["`[]/, '').replace(/["`\]]$/, ''),
  );
  assert.deepEqual(deletes, CLEARED);
});

test('a refusal leaves no transient staging behind', () => {
  const r = runImport(PARTIAL, { populated: 'contracts' });
  const files = r.calls.filter((c) => c.includes('--file')).map((c) => c[c.indexOf('--file') + 1]);
  assert.ok(
    files.some((f) => /drop-transient-staging\.sql$/.test(String(f))),
    'the guard should tear down the staging it found created',
  );
});

test('--work-db shipping refuses a partial window when only unpriced OCDS evidence is retained', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-workdb-'));
  try {
    const workDb = join(dir, 'work.sqlite');
    writeFileSync(workDb, 'PRE-EXISTING');
    const r = runImport([`--work-db=${workDb}`, '--from=2026-06-01'], {
      populated: 'ocds_unpriced_signings',
    });
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.refused, true, r.stderr);
    assert.equal(r.loadStarted, false, 'load-eop must not start after a refusal');
    assert.ok(
      !r.calls.some((c) => c[0] === 'node' && String(c[1]).includes('ship-domain')),
      'ship-domain must not start after a refusal',
    );
    assert.match(r.stderr, /including ocds_unpriced_signings/);
    assert.equal(
      readFileSync(workDb, 'utf8'),
      'PRE-EXISTING',
      'a refusal must not delete the caller work DB',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--work-db shipping refuses a partial window when the probe cannot answer for every cleared table', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-workdb-missing-'));
  try {
    const workDb = join(dir, 'work.sqlite');
    const r = runImport([`--work-db=${workDb}`, '--from=2026-06-01'], {
      populated: 'contracts',
      missing: 'ocds_unpriced_signings',
    });
    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.loadStarted, false);
    assert.match(r.stderr, /could not read the corpus/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--work-db --no-ship does not probe or refuse a partial window against the served target', () => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-workdb-noship-'));
  try {
    const workDb = join(dir, 'work.sqlite');
    const r = runImport([`--work-db=${workDb}`, '--from=2026-06-01', '--no-ship'], {
      populated: 'ocds_unpriced_signings',
    });
    assert.equal(r.refused, false, r.stderr);
    assert.equal(r.probe, undefined, '--no-ship must not probe the served target');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
