import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  advanceStageProgress,
  buildEopCatalogStepArgs,
  CLEAR_ROWS,
  clearFiles,
  dataVersionSql,
  fillSlot,
  finishBuild,
  emptySlot,
  hasPendingRegistryWork,
  ifNotExists,
  migratedTables,
  NOT_SHIPPED,
  ownershipStatements,
  parentsFirst,
  receiptSql,
  registryBatchSql,
  registryTables,
  rehydrate,
  resetStageProgress,
  resolveEopCatalogOptions,
  runRebuild,
  checkpointRun,
  shippedTables,
  SHIPPED_UNMIGRATED,
  slotFlusher,
  slotOps,
  slotReader,
  slotState,
  SlotVerdict,
  sqlite,
  step,
  UNVERIFY_SQL,
  VERIFY_ATTEMPTS,
  verdictEvent,
  verifySlot,
} from './rebuild-slot.mjs';
import { progress } from './cacbg/progress.mjs';
import { BREATHER_MS, HEAVY_ROWS } from './integrity-checks.mjs';
import { insertStatements } from './ship-related-persons.mjs';
import { d1FromSqlite } from '../packages/test-support/src/d1-sqlite.ts';
import './cacbg/register-ts.mjs';
const [{ IDENTITY_RULES_VERSION }, { importRegistry }] = await Promise.all([
  import('./cacbg/registry-identity.mjs'),
  import('./tr/rebuild-registry.mjs'),
]);

test('the slot takes the served tables only, parents first, with DDL safe on a migrated slot', () => {
  const staging = readFileSync('scripts/work-staging-schema.sql', 'utf8');
  assert.deepEqual(
    shippedTables(
      [
        'contracts',
        'raw_contracts',
        'raw_ocds_party_screening',
        'raw_checked_authority_registers',
        'raw_ocds_authority_keys',
        'raw_ocds_authority_moves',
        'raw_ocds_tender_selections',
        'raw_contract_admissions',
        'raw_new_synthetic_tenders',
        'raw_contract_buyer_tenders',
        'raw_previous_ocds_contract_buyers',
        'ocds_supplier_appearances',
        'ocds_tender_buyers',
        'ocds_contract_buyers',
        'synthetic_tenders_awaiting_buyer',
        'search_index',
        'search_index_data',
        'procurement_plans',
        'procurement_plans_fts',
        'procurement_plans_fts_data',
        'procurement_plan_stats',
        'active_tenders',
        'active_tenders_fts',
        'active_tenders_fts_idx',
        'active_tender_stats',
        'eop_catalog_sync',
        'sqlite_sequence',
        '_cf_KV',
        'd1_migrations',
        'rp_prev_persons',
        'data_version',
        'persons',
        'declarations',
        'registry_requested_names',
        'registry_company_searches',
        'registry_company_hits',
      ],
      staging,
    ),
    [
      'contracts',
      'ocds_supplier_appearances',
      'ocds_tender_buyers',
      'ocds_contract_buyers',
      'synthetic_tenders_awaiting_buyer',
      'search_index',
      'procurement_plans',
      'procurement_plan_stats',
      'active_tenders',
      'active_tender_stats',
      'eop_catalog_sync',
      'persons',
      'declarations',
      'registry_requested_names',
      'registry_company_searches',
      'registry_company_hits',
    ],
  );
  const fks = new Map([
    ['declarations', ['persons']],
    ['interest_links', ['persons', 'bidders']],
    ['persons', []],
    ['bidders', []],
  ]);
  const order = parentsFirst(['interest_links', 'declarations', 'persons', 'bidders'], fks);
  assert.ok(order.indexOf('persons') < order.indexOf('declarations'));
  assert.ok(order.indexOf('bidders') < order.indexOf('interest_links'));
  assert.throws(
    () =>
      parentsFirst(
        ['a', 'b'],
        new Map([
          ['a', ['b']],
          ['b', ['a']],
        ]),
      ),
    /cycle/,
  );
  assert.equal(ifNotExists('CREATE TABLE persons (id)'), 'CREATE TABLE IF NOT EXISTS persons (id)');
  assert.equal(
    ifNotExists('CREATE VIRTUAL TABLE search_index USING fts5(title)'),
    'CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(title)',
  );
  assert.equal(
    ifNotExists('CREATE INDEX IF NOT EXISTS i ON t(a)'),
    'CREATE INDEX IF NOT EXISTS i ON t(a)',
  );
});

test('the refresh still carries the ownership statements the rebuild replays, and they run', () => {
  const sql = ownershipStatements(readFileSync('scripts/refresh-slice.sql', 'utf8'));
  assert.match(sql, /state_owned_eik/);
  assert.match(sql, /public_owned_eik/);
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync('packages/db/migrations').sort())
    if (f.endsWith('.sql')) db.exec(readFileSync(`packages/db/migrations/${f}`, 'utf8'));
  db.exec(readFileSync('scripts/seed-state-owned.sql', 'utf8'));
  db.exec(`INSERT INTO public_owned_eik VALUES ('100000001','municipal');
    INSERT INTO bidders (id, name, kind, eik_normalized, eik_valid) VALUES
      ('eik:100000001','ОБЩИНСКО','company','100000001',1),('eik:121031861','ДКК','company','121031861',1),
      ('eik:200000002','ЧАСТНО','company','200000002',1);`);
  db.exec(sql);
  assert.deepEqual(
    db
      .prepare('SELECT id, ownership_kind k FROM bidders ORDER BY id')
      .all()
      .map((r) => [r.id, r.k]),
    [
      ['eik:100000001', 'municipal'],
      ['eik:121031861', 'state'],
      ['eik:200000002', null],
    ],
  );
  assert.throws(() => ownershipStatements('SELECT 1'), /ownership statements/);
});

test('a long sqlite3 statement reports progress and a failing one rejects', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rebuild-sqlite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  resetStageProgress();
  t.after(() => resetStageProgress());
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  process.env.SIGMA_RUN_ID = 'test-run';
  t.after(() => delete process.env.SIGMA_RUN_ID);
  const db = join(dir, 'x.sqlite');
  await sqlite(
    'precompute',
    db,
    `CREATE TABLE n AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 2000000)
     SELECT x FROM c;`,
  );
  assert.equal(new DatabaseSync(db).prepare('SELECT count(*) n FROM n').get().n, 2000000);
  assert.deepEqual(JSON.parse(lines[0]), {
    event: 'declarations_progress',
    stage: 'precompute',
    completed: 1,
  });
  await assert.rejects(sqlite('precompute', db, 'SELECT * FROM missing;'), /sqlite3 exited/);
});

test('the slot says which stages this run already finished', () => {
  const answers = {
    "SELECT 1 AS found FROM sqlite_master WHERE name='rebuild_state'": [{ found: 1 }],
    "SELECT stage, run_id, detail FROM rebuild_state WHERE run_id='run-7'": [
      { stage: 'prepare', run_id: 'run-7', detail: null },
      { stage: 'import', run_id: 'run-7', detail: '2026-09-17' },
    ],
  };
  const read = (name, sql) => answers[sql] ?? [];
  assert.deepEqual(
    [...slotState('slot', 'run-7', read).keys()],
    ['prepare', 'import'],
    'a recorded stage is not repeated',
  );
  assert.deepEqual(slotState('slot', 'run-7', read).get('import'), {
    runId: 'run-7',
    detail: '2026-09-17',
  });
  // A slot that has never been prepared offers nothing, and must not be queried further.
  assert.equal(slotState('slot', 'run-7', () => []).size, 0);

  // Another run's receipts are ignored unless the operator asks to resume that build.
  const asked = [];
  const readAll = (name, sql) => {
    asked.push(sql);
    return sql.startsWith('SELECT 1') ? [{ found: 1 }] : [{ stage: 'import', detail: null }];
  };
  assert.equal(slotState('slot', 'run-9', readAll).size, 1);
  assert.match(asked.at(-1), /WHERE run_id='run-9'/);
  assert.equal(slotState('slot', 'run-9', readAll, true).size, 1);
  assert.ok(!asked.at(-1).includes('WHERE'), 'a resume adopts whatever the slot holds');
});

test('a registry batch carries its rows, the queue it cleared and what it queued, and the cursors', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE registry_deeds(eik TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE registry_roles(eik TEXT, subject_id TEXT);
    CREATE TABLE registry_queue(eik TEXT PRIMARY KEY, reason TEXT, queued_at TEXT);
    CREATE TABLE registry_sync(id INTEGER PRIMARY KEY, changes_through TEXT);
    CREATE TABLE registry_persons(indent TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE registry_identity_observations(eik TEXT, registry_indent TEXT, subject_kind TEXT);
    INSERT INTO registry_deeds VALUES('111111111','А ООД'),('222222222','Б ООД');
    INSERT INTO registry_roles VALUES('111111111','hash-1');
    INSERT INTO registry_queue VALUES('333333333','new','2026-09-17T10:00:00Z');
    INSERT INTO registry_sync VALUES(1,'2026-09-17');
    INSERT INTO registry_persons VALUES('hash-1','Петър Иванов Тестов'),('hash-2','Иван Петров Тестов');
    INSERT INTO registry_identity_observations VALUES('111111111','hash-1','person'),
      ('222222222','hash-2','person'),('111111111',NULL,'person'),('111111111','hash-3','collective');`);
  const carry = registryTables(db);
  assert.deepEqual(carry, {
    byCompany: [
      'registry_deeds',
      'registry_identity_observations',
      'registry_queue',
      'registry_roles',
    ],
    persons: ['registry_persons'],
    cursors: ['registry_sync'],
    byName: [],
  });
  const sql = registryBatchSql(db, ['111111111'], carry, '2026-09-17T09:00:00Z');
  assert.match(sql, /DELETE FROM registry_queue WHERE eik IN \('111111111'\);/);
  assert.match(sql, /INSERT OR REPLACE INTO "registry_deeds"[\s\S]*'111111111'/);
  assert.ok(!sql.includes('222222222'), 'only the batch travels');
  assert.match(sql, /INSERT OR REPLACE INTO "registry_queue"[\s\S]*'333333333'/);
  // The person the batch's partida names travels with it; the other company's does not.
  assert.match(sql, /INSERT OR REPLACE INTO "registry_persons"[\s\S]*'hash-1'/);
  assert.ok(!sql.includes('hash-2'), 'only the batch’s people travel');
  assert.match(sql, /DELETE FROM "registry_sync";/);
  assert.match(sql, /INSERT OR REPLACE INTO "registry_sync"/);

  // The accepted baseline is written after the last batch, so an empty batch carries the cursors alone.
  const cursorsOnly = registryBatchSql(db, [], carry, null);
  assert.ok(!cursorsOnly.includes('registry_queue'), 'no batch, no queue statement');
  assert.ok(!cursorsOnly.includes('registry_deeds'), 'no batch, no company rows');
  assert.ok(!cursorsOnly.includes('registry_persons'), 'no batch, no people');
  assert.match(cursorsOnly, /DELETE FROM "registry_sync";/);
  assert.match(cursorsOnly, /INSERT OR REPLACE INTO "registry_sync"/);

  // The flusher sends one file per batch and only asks for what the batch touched.
  const sent = [];
  const flush = slotFlusher('slot', db, (label, body) => sent.push([label, body]));
  return (
    flush(['222222222'])
      .then(() => {
        assert.equal(sent.length, 1);
        assert.equal(sent[0][0], 'registry-batch');
        assert.match(sent[0][1], /'222222222'/);
        assert.ok(!sent[0][1].includes('111111111'));
      })
      // The import hands each batch its running count too, which never reaches the slot.
      .then(() => flush(['111111111'], 2))
      .then(() => assert.ok(!sent[1][1].endsWith('2'), 'the count is not SQL'))
      .then(() => flush.seal('SEAL;\n'))
      .then(() => {
        // The registry's receipt rides with its last cursors.
        assert.equal(sent.length, 3);
        assert.match(sent[2][1], /INSERT OR REPLACE INTO "registry_sync"[\s\S]*SEAL;\n$/);
        // A registry table no rule carries stops the build before a batch is sent, with its name.
        db.exec('CREATE TABLE registry_new_facts(indent TEXT, fact TEXT)');
        assert.throws(
          () => slotFlusher('slot', db, () => assert.fail('nothing is sent')),
          /does not know how to carry registry_new_facts/,
        );
        db.close();
      })
  );
});

test('a resumed rebuild takes the schema from the migrations and only the data from the slot', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rebuild-rehydrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, 'slot.sqlite');
  let exported = null;
  let asked = '';
  const tables = await rehydrate(db, 'sigma-idle', dir, {
    read: (_name, sql) => {
      // The tables the slot takes that no migration makes, with the slot's own DDL.
      if (sql.includes('SELECT name, sql'))
        return [
          {
            name: 'pipeline_stats',
            sql: 'CREATE TABLE pipeline_stats (id INTEGER PRIMARY KEY, contracts_inserted INTEGER)',
          },
        ];
      asked = sql;
      // The slot also carries the rebuild's own bookkeeping, which the local schema knows nothing of.
      return [{ name: 'contracts' }, { name: 'pipeline_stats' }, { name: 'rebuild_state' }];
    },
    wrangler: (args) => {
      exported = args;
    },
    importSql: () => {},
    sqlite: async (_label, file, sql) => {
      // The migrations really run: the local build must end up with the served schema.
      new DatabaseSync(file).exec(sql);
    },
  });
  assert.deepEqual(
    tables,
    ['contracts', 'pipeline_stats'],
    'only tables the local schema knows travel back, and those the slot takes outside the migrations',
  );
  assert.ok(exported.includes('--no-schema'), 'the slot gives rows, never its schema');
  // The virtual search index and the platform's own tables are never asked for: D1 refuses to export
  // a database that holds a virtual table, and nothing else needs them.
  for (const excluded of [
    "NOT LIKE 'search_index%'",
    "NOT LIKE 'procurement_plans_fts%'",
    "NOT LIKE 'active_tenders_fts%'",
    "NOT LIKE '_cf_%'",
    "<> 'd1_migrations'",
  ])
    assert.ok(asked.includes(excluded), `${excluded} must be excluded`);
  const local = new DatabaseSync(db, { readOnly: true });
  const names = local
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((r) => r.name);
  local.close();
  assert.ok(names.includes('contracts') && names.includes('search_index'));
});

test('the slot records the rules that built it, in one row', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync('packages/db/migrations/0026_data_version.sql', 'utf8'));
  const write = (v) => db.exec(dataVersionSql(v));
  write({ version: 2, commit: "it's1", runId: 'run-1', builtAt: '2026-10-10T12:00:00Z' });
  write({ version: 2, commit: 'abc', runId: null, builtAt: '2026-10-11T12:00:00Z' });
  assert.deepEqual(
    db
      .prepare('SELECT id, version, source_commit, built_at, run_id FROM data_version')
      .all()
      .map((r) => ({ ...r })),
    [{ id: 1, version: 2, source_commit: 'abc', built_at: '2026-10-11T12:00:00Z', run_id: null }],
  );
  assert.throws(() => dataVersionSql({ version: 0, builtAt: 'x' }), /Invalid data version/);
  assert.throws(() => dataVersionSql({ version: '2', builtAt: 'x' }), /Invalid data version/);
});

// The registers a derive needs (ADR-0053), what it writes down with the categories (by its own statement), and
// what a built snapshot holds: both, an authority and a bidder.
const AUTHORITY_REGISTERS = readFileSync('scripts/seed-authority-registers.sql', 'utf8');
const CATEGORY_BASIS = [
  readFileSync('scripts/work-staging-schema.sql', 'utf8').match(
    /^CREATE VIEW IF NOT EXISTS raw_authority_register_versions [\s\S]+?;\n/m,
  )[0],
  readFileSync('scripts/normalize-raw.sql', 'utf8').match(
    /^INSERT INTO authority_category_basis [\s\S]+?;\n/m,
  )[0],
  'DROP VIEW raw_authority_register_versions;',
].join('');
const BUILT_ROWS = AUTHORITY_REGISTERS.match(/^ {2}\('/gm).length + 3;

// A slot and a finished snapshot, both shaped by the migrations, the snapshot with a few rows. The slot is
// reached through the same seams as D1: `apply` runs a file, `answer` one read — the latter failing as D1
// does when it is overloaded, as often as a test asks.
const OVERLOADED =
  'D1 DB is overloaded. Too many resources consumed within a 10 second window. [code: 7429]';
function builtSlot(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sigma-verify-'));
  const snapshot = join(dir, 'snap.sqlite');
  const source = new DatabaseSync(snapshot);
  const slot = new DatabaseSync(':memory:');
  t.after(() => {
    slot.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const file of readdirSync('packages/db/migrations')
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    const sql = readFileSync(join('packages/db/migrations', file), 'utf8');
    source.exec(sql);
    slot.exec(sql);
  }
  source.exec(AUTHORITY_REGISTERS);
  source.exec(CATEGORY_BASIS);
  source.exec(`INSERT INTO authorities (id, name) VALUES ('auth:test', 'Община Тест');
    INSERT INTO bidders (id, name) VALUES ('bidder:test', 'ТЕСТ ГРУП ЕООД');`);
  source.close();
  const sent = [];
  const retried = [];
  let failures = 0;
  let gaps = 0;
  const reads = { count: 0 };
  return {
    dir,
    snapshot,
    slot,
    sent,
    retried,
    reads,
    /** The next `n` reads fail as an overloaded D1 does. */
    overload: (n) => (failures = n),
    /** The next `n` counts come back without a row, or with a count missing, as wrangler can answer. */
    truncate: (n) => (gaps = n),
    apply: (label, sql) => {
      sent.push(label);
      slot.exec(sql);
    },
    read: (_, sql) => slot.prepare(sql).all(),
    reader: (name = 'sigma-test') =>
      slotReader(name, {
        answer: (_, sql) => {
          reads.count++;
          if (failures > 0) {
            failures--;
            throw new Error(OVERLOADED);
          }
          const results = slot.prepare(sql).all();
          if (gaps > 0 && sql.startsWith('SELECT (SELECT COUNT(*)')) {
            const [row] = results;
            delete row[Object.keys(row)[gaps-- % 2 ? 0 : 1]];
            return { results: gaps % 2 ? [] : [row], meta: { rows_read: 1 } };
          }
          return { results, meta: { rows_read: 1 } };
        },
        sleep: () => {},
        log: (line) => retried.push(JSON.parse(line)),
      }),
    stamp: () =>
      slot
        .prepare('SELECT version, source_commit, run_id FROM data_version')
        .all()
        .map((r) => ({ ...r })),
    receipts: () =>
      Object.fromEntries(
        slot
          .prepare('SELECT stage, run_id FROM rebuild_state ORDER BY stage')
          .all()
          .map((r) => [r.stage, r.run_id]),
      ),
  };
}
const passes = async () => [{ name: 'test', ok: true, skipped: false }];
const noLiveRegistry = () => [{ deeds: 0, links: 0 }];
const build = (s, extra = {}) =>
  finishBuild('sigma-test', s.snapshot, s.dir, {
    apply: s.apply,
    read: s.read,
    verifyRead: s.reader(),
    liveRead: noLiveRegistry,
    runId: 'run-build',
    version: 7,
    commit: 'c0ffee1',
    check: passes,
    ...extra,
  });

test('a verification D1 refuses for a while still finishes the build and stamps the slot once', async (t) => {
  const s = builtSlot(t);
  s.overload(2);
  const result = await build(s);
  assert.equal(result.version, 7);
  assert.equal(result.rows, BUILT_ROWS);
  assert.equal(s.retried.length, 2, 'two reads were refused and tried again');
  assert.ok(s.retried.every((e) => e.event === 'd1_call_retried' && e.error === OVERLOADED));
  assert.equal(s.sent.filter((l) => l === 'data-version').length, 1, 'stamped once');
  // The ship's receipt is no file of its own: it went in with the last rows, and the stamp came next.
  assert.ok(!s.sent.includes('state-ship'));
  assert.match(s.sent[s.sent.indexOf('data-version') - 1], /^ship-\w+-\d{3}$/);
  assert.deepEqual(s.stamp(), [{ version: 7, source_commit: 'c0ffee1', run_id: 'run-build' }]);
  assert.deepEqual(s.receipts(), { ship: 'run-build', verify: 'run-build' });
});

test('an incomplete count is a failed read and is read again, not a difference', async (t) => {
  const s = builtSlot(t);
  s.truncate(2);
  const result = await build(s);
  assert.equal(result.version, 7);
  assert.equal(s.retried.length, 2);
  assert.ok(s.retried.every((e) => e.error.startsWith('Incomplete answer from sigma-test')));
  assert.deepEqual(s.stamp(), [{ version: 7, source_commit: 'c0ffee1', run_id: 'run-build' }]);

  // Past the bound it is still no verdict on the slot: the build fails on the read, and leaves no stamp.
  const short = builtSlot(t);
  short.truncate(VERIFY_ATTEMPTS);
  await assert.rejects(build(short), /Incomplete answer/);
  assert.deepEqual(short.stamp(), []);
});

test('a verification D1 refuses past the bound leaves no stamp, and a verification on its own stamps it', async (t) => {
  const s = builtSlot(t);
  s.overload(VERIFY_ATTEMPTS);
  await assert.rejects(build(s), new RegExp(OVERLOADED.slice(0, 20)));
  assert.equal(s.retried.length, VERIFY_ATTEMPTS - 1, 'the bound holds');
  assert.deepEqual(s.stamp(), [], 'no version without a verification that passed');
  assert.deepEqual(s.receipts(), { ship: 'run-build' }, 'the ship stays for a later verification');

  // The same slot, later, by code that already computes a newer version: nothing is built again, and the
  // slot carries the version and the commit of the build that shipped it, not of the code that verified.
  const sentBefore = s.sent.length;
  const result = await verifySlot('sigma-test', {
    read: s.reader(),
    liveRead: noLiveRegistry,
    apply: s.apply,
    runId: 'run-verify',
    check: passes,
  });
  assert.deepEqual(s.sent.slice(sentBefore), ['data-version'], 'only the stamp is written');
  assert.equal(result.version, 7);
  assert.deepEqual(s.stamp(), [{ version: 7, source_commit: 'c0ffee1', run_id: 'run-build' }]);
  assert.deepEqual(s.receipts(), { ship: 'run-build', verify: 'run-verify' });
  const detail = JSON.parse(
    s.slot.prepare("SELECT detail FROM rebuild_state WHERE stage='verify'").get().detail,
  );
  assert.deepEqual(detail, {
    shipRun: 'run-build',
    version: 7,
    tables: detail.tables,
    rows: BUILT_ROWS,
    checks: 1,
  });
});

test('a real failure is not tried again and leaves no version', async (t) => {
  // The snapshot holds no contracts: the integrity gate's own verdict, not a fault of D1.
  const empty = builtSlot(t);
  await assert.rejects(build(empty, { check: undefined }), /integrity gate failed: .*non-empty/);
  assert.deepEqual(empty.retried, []);
  assert.deepEqual(empty.stamp(), []);
  assert.ok(!('verify' in empty.receipts()));

  // A slot that lost a row after the ship.
  const lost = builtSlot(t);
  lost.overload(VERIFY_ATTEMPTS);
  await assert.rejects(build(lost));
  lost.slot.exec("DELETE FROM bidders WHERE id='bidder:test'");
  const readsBefore = lost.reads.count;
  await assert.rejects(
    verifySlot('sigma-test', {
      read: lost.reader(),
      liveRead: noLiveRegistry,
      apply: lost.apply,
      runId: 'r',
      check: passes,
    }),
    /Slot counts differ from the snapshot: bidders 0 ≠ 1/,
  );
  assert.equal(lost.retried.length, VERIFY_ATTEMPTS - 1, 'the count verdict was not retried');
  assert.ok(lost.reads.count - readsBefore <= 10, 'one read per question, none repeated');
  assert.deepEqual(lost.stamp(), []);
});

test('a verdict on the slot is final, and a read that fails is not one', async (t) => {
  const s = builtSlot(t);
  const verify = (extra = {}) =>
    verifySlot('sigma-test', {
      read: s.reader(),
      liveRead: noLiveRegistry,
      apply: s.apply,
      runId: 'r',
      check: passes,
      ...extra,
    });
  const final = async (promise, message) => {
    const error = await promise.then(
      () => assert.fail('the verification passed'),
      (e) => e,
    );
    assert.match(error.message, message);
    return verdictEvent(error);
  };
  // Nothing finished shipping.
  assert.deepEqual(await final(verify(), /holds no finished ship/), {
    event: 'declarations_error',
    stage: 'verify',
    script: 'rebuild-slot',
    exitCode: 1,
    verdict: true,
  });
  s.overload(VERIFY_ATTEMPTS);
  await assert.rejects(build(s));
  // D1 refusing every read past the bound.
  s.overload(VERIFY_ATTEMPTS);
  assert.equal(await final(verify(), /overloaded/), null);
  // A broken check.
  assert.ok(await final(verify({ check: undefined }), /integrity gate failed/));
  // Any other failure of a check.
  const broken = async () => {
    throw new Error('the gate itself broke');
  };
  assert.equal(await final(verify({ check: broken }), /the gate itself broke/), null);
  // A count that differs.
  s.slot.exec("DELETE FROM bidders WHERE id='bidder:test'");
  assert.ok(await final(verify(), /counts differ/));
  assert.deepEqual(s.stamp(), []);
});

test('a slot whose registers changed after its ship gets no version', async (t) => {
  const s = builtSlot(t);
  // The ship finished and its verification was cut.
  s.overload(VERIFY_ATTEMPTS);
  await assert.rejects(build(s), /overloaded/);
  const verify = () =>
    verifySlot('sigma-test', {
      read: s.reader(),
      liveRead: noLiveRegistry,
      apply: s.apply,
      runId: 'r',
      check: passes,
    });
  const refused = async (sql, message) => {
    s.slot.exec(AUTHORITY_REGISTERS);
    s.slot.exec(sql);
    const error = await verify().then(
      () => assert.fail('the verification passed'),
      (e) => e,
    );
    assert.match(error.message, message);
    assert.ok(verdictEvent(error), 'the same slot gives the same answer: no new attempt');
    assert.deepEqual(s.stamp(), []);
  };
  // The counts are the receipt's in both.
  await refused(
    "UPDATE authority_registers SET as_of = '2020-01-01' WHERE register = 'municipalities'",
    /other authority registers.*: municipalities \(unknown version\)/,
  );
  await refused(
    "UPDATE authority_register_eik SET eik = eik || ' ' WHERE register = 'hospitals'",
    /other authority registers.*: hospitals \(altered\)/,
  );
  await refused(
    "UPDATE authority_category_basis SET versions = 'hospitals 2020-01-01 1'",
    /authority categories from other registers/,
  );
  s.slot.exec(CATEGORY_BASIS);
  assert.equal((await verify()).version, 7);
});

test('a slot refreshed after its ship is named as one, not as a defect of the build', async (t) => {
  const s = builtSlot(t);
  await build(s, { now: () => '2026-11-20T10:00:00.000Z' });
  // Served and refreshed since: the refresh moved its rows and stamped its time in its own format.
  s.slot.exec(`INSERT INTO bidders (id, name) VALUES ('bidder:new', 'НОВ ТЕСТ ЕООД');
    INSERT INTO data_freshness (source, as_of, rows, refreshed_at)
      VALUES ('eop', '2026-11-20', 1, '2026-11-20 16:00:00');`);
  const verify = () =>
    verifySlot('sigma-test', {
      read: s.reader(),
      liveRead: noLiveRegistry,
      apply: s.apply,
      runId: 'r',
      check: passes,
    });
  await assert.rejects(
    verify(),
    /bidders 2 ≠ 1, data_freshness 1 ≠ 0 — the slot was refreshed \(2026-11-20 16:00:00\)/,
  );
  // A refresh stamp older than the ship says nothing of the kind.
  s.slot.exec("UPDATE data_freshness SET refreshed_at = '2026-11-20 09:00:00'");
  await assert.rejects(verify(), (error) => !/refreshed/.test(error.message));
});

test('a verification on its own refuses a slot nothing finished shipping to', async (t) => {
  const s = builtSlot(t);
  const verify = () =>
    verifySlot('sigma-test', {
      read: s.reader(),
      liveRead: noLiveRegistry,
      apply: s.apply,
      runId: 'r',
      check: passes,
    });
  await assert.rejects(verify(), /holds no finished ship: there is nothing to verify/);
  s.apply('state-prepare', receiptSql('prepare', 'run-build', '2026-11-26T00:00:00Z'));
  await assert.rejects(verify(), /holds no finished ship/);
  assert.deepEqual(s.stamp(), []);
});

test('a build run takes the stamp and the ship away before it writes the slot', async (t) => {
  const s = builtSlot(t);
  await build(s);
  assert.equal(s.stamp().length, 1);
  s.apply('unverify', UNVERIFY_SQL);
  assert.deepEqual(s.stamp(), [], 'the slot no longer looks verified to a deploy');
  assert.deepEqual(s.receipts(), {}, 'and a later verification finds no ship to adopt');
  // On a slot the run just prepared it is harmless.
  const fresh = builtSlot(t);
  fresh.apply('unverify', UNVERIFY_SQL);
  assert.deepEqual(fresh.receipts(), {});
});

test('the verification waits after a heavy read, and not after a light one', () => {
  const pauses = [];
  const beats = [];
  const read = slotReader('sigma-test', {
    answer: (_, sql) => ({
      results: [{ sql }],
      meta: { rows_read: sql === 'heavy' ? HEAVY_ROWS : 5 },
    }),
    sleep: (ms) => pauses.push(ms),
    beat: () => beats.push(1),
  });
  assert.deepEqual(read('light'), [{ sql: 'light' }]);
  assert.deepEqual(pauses, []);
  read('heavy');
  assert.deepEqual(pauses, [BREATHER_MS]);
  assert.equal(beats.length, 2, 'every answered read is progress of the stage');
});

test('the slot is emptied children first, without the full-text shadow tables', () => {
  // As sqlite_master lists them — parents first, the order in which they were created.
  const rows = [
    { name: 'authorities', parent: null },
    { name: 'tenders', parent: 'authorities' },
    { name: 'contracts', parent: 'tenders' },
    { name: 'contracts', parent: 'bidders' },
    { name: 'bidders', parent: null },
    { name: 'amendments', parent: null },
    { name: 'search_index', parent: null },
    { name: 'search_index_data', parent: null },
    { name: 'procurement_plans_fts', parent: null },
    { name: 'procurement_plans_fts_data', parent: null },
    { name: 'active_tenders_fts', parent: null },
    { name: 'active_tenders_fts_content', parent: null },
    { name: 'persons', parent: 'persons' },
  ];
  const sent = [];
  emptySlot(
    'sigma-test',
    (label, sql) => sent.push([label, sql]),
    () => rows,
  );
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 'wipe');
  const order = [...sent[0][1].matchAll(/DROP TABLE IF EXISTS "([^"]+)"/g)].map((m) => m[1]);
  const before = (a, b) => order.indexOf(a) < order.indexOf(b);
  assert.ok(before('contracts', 'tenders') && before('tenders', 'authorities'));
  assert.ok(before('contracts', 'bidders'));
  assert.ok(order.includes('search_index') && !order.includes('search_index_data'));
  assert.ok(
    order.includes('procurement_plans_fts') && !order.includes('procurement_plans_fts_data'),
  );
  assert.ok(order.includes('active_tenders_fts') && !order.includes('active_tenders_fts_content'));
  assert.ok(order.includes('persons'), 'a table that references itself is dropped once');
  assert.match(sent[0][1], /^PRAGMA defer_foreign_keys=ON;\n/);
});

test('an empty slot sends nothing', () => {
  const sent = [];
  emptySlot(
    'sigma-test',
    (...args) => sent.push(args),
    () => [],
  );
  assert.deepEqual(sent, []);
});

test('a filled slot is emptied in bounded files, children first, without breaking a foreign key', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE parent (id INTEGER PRIMARY KEY);
    CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id));
    CREATE TABLE rollup (a TEXT, b TEXT, n INTEGER, PRIMARY KEY (a, b)) WITHOUT ROWID;
    INSERT INTO parent VALUES (1), (2), (3);
    WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 45001)
      INSERT INTO child SELECT i, 1 + i % 3 FROM k;`);
  db.exec("INSERT INTO rollup VALUES ('x', 'y', 1), ('x', 'z', 2)");
  const files = clearFiles(
    'ship',
    ['parent', 'child', 'rollup'],
    { parent: 3, child: 45001, rollup: 2 },
    {
      rollup: ['a', 'b'],
    },
  );
  assert.deepEqual(
    files.map(([label]) => label),
    [
      'ship-clear-rollup-0',
      'ship-clear-child-0',
      'ship-clear-child-1',
      'ship-clear-child-2',
      'ship-clear-parent-0',
    ],
  );
  assert.equal(Math.ceil(45001 / CLEAR_ROWS), 3);
  for (const [, sql] of files) db.exec(`BEGIN; ${sql} COMMIT;`);
  for (const t of ['parent', 'child', 'rollup'])
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n, 0, t);
  assert.deepEqual(
    clearFiles('ship', ['parent'], { parent: 0 }),
    [],
    'an empty table sends nothing',
  );
});

test('the finished build clears what the slot holds before it ships, by the slot’s own counts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sigma-fill-'));
  try {
    const snapshot = join(dir, 'snap.sqlite');
    const db = new DatabaseSync(snapshot);
    db.exec(`CREATE TABLE parent (id INTEGER PRIMARY KEY);
      CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id));
      INSERT INTO parent VALUES (1); INSERT INTO child VALUES (1, 1), (2, 1);`);
    db.close();
    const sent = [];
    const result = fillSlot('sigma-test', snapshot, dir, {
      label: 'ship',
      apply: (label) => sent.push(label),
      read: () => [{ parent: 1, child: 25000 }],
      served: new Set(['parent', 'child']),
    });
    assert.deepEqual(sent, [
      'ship-schema',
      'ship-clear-child-0',
      'ship-clear-child-1',
      'ship-clear-parent-0',
      'ship-parent-000',
      'ship-child-000',
    ]);
    assert.deepEqual(result.counts, { parent: 1, child: 2 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a stage’s receipt travels in its last file, so the rows and the receipt land together', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sigma-seal-'));
  try {
    const snapshot = join(dir, 'snap.sqlite');
    const db = new DatabaseSync(snapshot);
    db.exec(`CREATE TABLE parent (id INTEGER PRIMARY KEY);
      CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id));
      CREATE TABLE empty_rollup (id INTEGER PRIMARY KEY);
      INSERT INTO parent VALUES (1);
      WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 20001)
        INSERT INTO child SELECT i, 1 FROM k;`);
    db.close();
    const sent = [];
    const sealed = [];
    fillSlot('sigma-test', snapshot, dir, {
      label: 'ship',
      apply: (label, sql) => sent.push([label, sql]),
      read: () => [{}],
      served: new Set(['parent', 'child', 'empty_rollup']),
      seal: (counts) => {
        sealed.push(counts);
        return 'SEAL;\n';
      },
    });
    assert.deepEqual(
      sealed,
      [{ parent: 1, child: 20001, empty_rollup: 0 }],
      'sealed once, with every count',
    );
    assert.deepEqual(
      sent.map(([label, sql]) => [label, sql.endsWith('SEAL;\n')]),
      [
        ['ship-schema', false],
        ['ship-parent-000', false],
        ['ship-child-000', false],
        ['ship-child-001', true],
      ],
      'the last chunk of the last table with rows carries it — after an empty table, too',
    );
    // A snapshot without a row still finishes the stage.
    const bare = join(dir, 'bare.sqlite');
    new DatabaseSync(bare).exec('CREATE TABLE parent (id INTEGER PRIMARY KEY)');
    const bareSent = [];
    fillSlot('sigma-test', bare, dir, {
      label: 'import',
      apply: (label, sql) => bareSent.push([label, sql]),
      read: () => [{}],
      served: new Set(['parent']),
      seal: () => 'SEAL;\n',
    });
    assert.deepEqual(bareSent.at(-1), ['import-seal', 'SEAL;\n']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the slot preserves annex and signing evidence, including unknown legacy provenance', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sigma-slot-evidence-'));
  const snapshot = join(dir, 'snap.sqlite');
  const source = new DatabaseSync(snapshot);
  const slot = new DatabaseSync(':memory:');
  t.after(() => {
    source.close();
    slot.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const file of readdirSync('packages/db/migrations')
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    const sql = readFileSync(join('packages/db/migrations', file), 'utf8');
    if (file.startsWith('0029')) {
      source.exec(`INSERT INTO amendments (id, natural_key, source, link_method)
        VALUES ('legacy', 'legacy', 'eop:annexes:2026-06-01', 'value_anchor')`);
    }
    source.exec(sql);
    slot.exec(sql);
  }
  source.exec(readFileSync('scripts/work-staging-schema.sql', 'utf8'));
  source.exec(`
    INSERT INTO authorities (id, name) VALUES ('auth:test', 'Test Authority');
    INSERT INTO bidders (id, name) VALUES ('bidder:test', 'Test Supplier');
    INSERT INTO tenders (id, source_id, title, authority_id, procedure_type, status)
      VALUES ('t:TEST', 'TEST', 'Test Tender', 'auth:test', 'open', 'awarded');
    INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signing_value, signing_currency_raw,
      signing_contractor_eik, signing_contractor_status, own_estimate_source, ocds_signing_incomplete)
      VALUES ('c:e:test', 't:TEST', 'bidder:test', 10000, 'EUR', 10000, 'EUR', '0000000000015', 'valid', 'eop:contracts:2026-06-01', 1),
        ('c:e:unverified', 't:TEST', 'bidder:test', 20000, 'EUR', 20000, 'EUR', NULL, 'unverified', 'eop:contracts:2026-06-01', 0);
    INSERT INTO amendments (id, natural_key, source, link_method, value_anchor_kind, value_anchor_contractor_eik, contractor_id_status)
      VALUES ('direct', 'direct', 'eop:annexes:2026-06-02', 'value_anchor', 'direct', '0000000000015', 'valid'),
        ('inherited', 'inherited', 'eop:annexes:2026-06-03', 'value_anchor', 'inherited', NULL, 'absent'),
        ('unverified', 'unverified', 'eop:annexes:2026-06-03', NULL, NULL, NULL, 'unverified');
    INSERT INTO raw_amendments (source, fetched_at, contractor_eik)
      VALUES ('eop:annexes:2026-06-03', '2026-06-03', '0000000000');
    CREATE TABLE contractor_identity (eik_raw TEXT);
    INSERT INTO contractor_identity VALUES ('0000000000');`);
  fillSlot('sigma-test', snapshot, dir, {
    label: 'evidence',
    read: (_, sql) => slot.prepare(sql).all(),
    apply: (_, sql) => slot.exec(sql),
  });
  const compare = (sql) => assert.deepEqual(slot.prepare(sql).all(), source.prepare(sql).all());
  compare(
    'SELECT id, value_anchor_kind, value_anchor_contractor_eik, contractor_id_status FROM amendments ORDER BY id',
  );
  compare(
    'SELECT id, signing_currency_raw, signing_contractor_eik, signing_contractor_status, ocds_signing_incomplete FROM contracts ORDER BY id',
  );
  compare("SELECT sql FROM sqlite_schema WHERE name = 'idx_amendments_value_anchor'");
  assert.deepEqual(
    slot
      .prepare(
        `SELECT name FROM sqlite_schema WHERE name GLOB 'raw_*'
        OR name = 'contractor_identity'`,
      )
      .all(),
    [],
  );
  assert.deepEqual(slot.prepare('PRAGMA foreign_key_check').all(), []);
});

// The order of a run, with every stage replaced by a record of the call. `state`, `rehydrate` and `local`
// do not write the slot; every other stage does.
const READS_ONLY = new Set(['state', 'rehydrate', 'local']);
function stages(receipts = []) {
  const calls = [];
  const op = (name, result) => async (arg) => {
    calls.push(name === 'state' ? `state(${arg})` : name);
    return result;
  };
  const ops = {
    state: op('state', new Map(receipts.map((r) => [r, null]))),
    rehydrate: op('rehydrate'),
    prepare: op('prepare'),
    unverify: op('unverify'),
    import: op('import'),
    registry: op('registry'),
    local: op('local'),
    ship: op('ship', { version: 7 }),
    verify: op('verify', { version: 7 }),
  };
  const writes = () => calls.filter((c) => !READS_ONLY.has(c.replace(/\(.*/, '')));
  return { ops, calls, writes };
}

test('a verification on its own builds nothing and empties nothing', async () => {
  for (const resume of [false, true]) {
    const run = stages(['prepare', 'import', 'registry']);
    assert.deepEqual(await runRebuild({ verify: true, resume }, run.ops), { version: 7 });
    assert.deepEqual(run.calls, ['verify'], 'not even the receipts are read');
  }
  // The container's flags are what reach it.
  const source = readFileSync('scripts/rebuild-slot.mjs', 'utf8');
  assert.match(source, /verify: process\.env\.SIGMA_REBUILD_VERIFY === '1'/);
  assert.match(source, /resume: process\.env\.SIGMA_REBUILD_RESUME === '1'/);
  // The completion line names the ship that passed.
  assert.match(source, /shipRun: result\.shipRun,\s+builtAt: result\.builtAt,/);
});

test('a fresh build empties the slot first and runs every stage', async () => {
  const run = stages();
  assert.deepEqual(await runRebuild({}, run.ops), { version: 7 });
  // Emptying the slot takes the stamp and the receipts with it: nothing else to take away.
  assert.deepEqual(run.calls, ['state(false)', 'prepare', 'import', 'registry', 'local', 'ship']);
});

test('a resumed build takes the stamp and the ship away right before its first write, and skips what is done', async () => {
  const run = stages(['prepare', 'import', 'registry']);
  await runRebuild({ resume: true }, run.ops);
  assert.deepEqual(run.calls, ['state(true)', 'rehydrate', 'local', 'unverify', 'ship']);
  assert.equal(run.writes()[0], 'unverify', 'nothing is written before the stamp is gone');

  const afterImport = stages(['prepare', 'import']);
  await runRebuild({ resume: true }, afterImport.ops);
  assert.deepEqual(afterImport.writes(), ['unverify', 'registry', 'ship']);
});

test('a slot that holds a finished ship is only verified, by a retry or a resume alike', async () => {
  for (const resume of [false, true]) {
    const run = stages(['prepare', 'import', 'registry', 'ship']);
    assert.deepEqual(await runRebuild({ resume }, run.ops), { version: 7 });
    assert.deepEqual(
      run.calls,
      [`state(${resume})`, 'verify'],
      'no rehydrate, no unverify, no build',
    );
  }
});

test('a resume adopts the declarations checkpoints of the run that prepared the slot, if it was the same code', () => {
  const done = (runId, detail) => new Map([['prepare', { runId, detail }]]);
  const same = JSON.stringify({ commit: 'c0ffee1' });
  assert.equal(
    checkpointRun(new Map(), 'run-b', 'c0ffee1'),
    'run-b',
    'a fresh build keeps its own',
  );
  assert.equal(
    checkpointRun(done('run-b', same), 'run-b', 'c0ffee1'),
    'run-b',
    'a retry is its own',
  );
  assert.equal(checkpointRun(done('run-a', same), 'run-b', 'c0ffee1'), 'run-a', 'a resume adopts');
  for (const [detail, commit] of [
    [JSON.stringify({ commit: 'deadbee' }), 'c0ffee1'], // a fix deployed in between
    [null, 'c0ffee1'], // prepared by code that did not record its commit
    ['not json', 'c0ffee1'],
    [same, null], // this run does not know its own commit
    [JSON.stringify({ commit: null }), null], // nor did the run that prepared the slot
  ])
    assert.equal(checkpointRun(done('run-a', detail), 'run-b', commit), 'run-b');
});

// A whole run against a real slot, through the stages main() runs (`slotOps`): only what reaches outside the
// process is replaced. The CLI applies the migrations to the slot and exports its tables as SQL; a child
// step does what its script would do to the local files — the import leaves the test corpus, the register
// writes what a test gives it and sends each batch through the real flusher, the declarations job copies its
// source into the snapshot in its first half and keeps it in its second; the sqlite3 shell runs the real
// SQL. A run can be stopped right after any stage, or inside the ship after a number of its files. What ran
// is recorded, so a test can assert what a later run did NOT do again.
function slotRun(
  s,
  {
    runId,
    stopAfter,
    stopInShipAfter,
    commit = 'c0ffee1',
    register,
    catchUp,
    check = passes,
    readLive = (sql) => s.slot.prepare(sql).all(),
    afterSql = () => {},
    skipEopCatalog,
    eopCatalogDir,
  },
) {
  const ran = [];
  const steps = [];
  const liveCalls = [];
  const livePauses = [];
  let shipping = false;
  let shipFiles = 0;
  const apply = (label, sql) => {
    if (shipping && /^ship-(?!schema|clear-)/.test(label) && shipFiles++ === stopInShipAfter)
      throw new Error('container stopped inside the ship');
    s.apply(label, sql);
  };
  // Every container attempt starts from an empty work directory.
  const work = mkdtempSync(join(s.dir, 'work-'));
  const exec = (file, sql) => {
    const db = new DatabaseSync(file);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  };
  const wrangler = (args) => {
    if (args[2] === 'sigma-live') {
      const [, command, , ...options] = args;
      liveCalls.push(command);
      if (command === 'export') throw new Error('Currently processing a long-running export');
      const [remote, json, flag, sql] = options;
      assert.deepEqual(
        [command, remote, json, flag],
        ['execute', '--remote', '--json', '--command'],
      );
      return JSON.stringify([{ success: true, results: readLive(sql) }]);
    }
    if (args[1] === 'migrations') {
      for (const file of readdirSync('packages/db/migrations')
        .filter((name) => name.endsWith('.sql'))
        .sort())
        s.slot.exec(readFileSync(join('packages/db/migrations', file), 'utf8'));
      return '';
    }
    if (args[1] === 'export') {
      const tables = args.flatMap((a, i) => (args[i - 1] === '--table' ? [a] : []));
      const dump = tables.flatMap((t) => {
        if (args[2] !== 'sigma-test') return [];
        const rows = s.slot.prepare(`SELECT * FROM "${t}"`).all();
        return insertStatements(t, rows.length ? Object.keys(rows[0]) : [], rows);
      });
      writeFileSync(args[args.indexOf('--output') + 1], dump.join(''));
      return '';
    }
    throw new Error(`no ${args.slice(0, 3).join(' ')} in this test`);
  };
  const step = async (name, args, env = {}) => {
    steps.push({ name, script: args[0], args, env });
    const arg = (flag) => args[args.indexOf(flag) + 1];
    if (args[0] === 'scripts/import.mjs') {
      const workDb = args.find((a) => a.startsWith('--work-db=')).slice(10);
      copyFileSync(s.snapshot, workDb);
      const idsFile = args.find((a) => a.startsWith('--ocds-legacy-ids=')).split('=')[1];
      const ids = JSON.parse(readFileSync(idsFile, 'utf8'));
      exec(
        workDb,
        insertStatements('ocds_legacy_contract_ids', ['id', 'document_number'], ids).join(''),
      );
      // The import's normalisation also leaves a table no migration makes: its own counts, which the
      // integrity gate reconciles the slot against.
      exec(
        workDb,
        readFileSync('scripts/normalize-raw.sql', 'utf8').match(
          /CREATE TABLE IF NOT EXISTS pipeline_stats \([^;]+\);/,
        )[0] + "INSERT INTO pipeline_stats VALUES (1, 0, 0, '2026-11-20T00:00:00Z');",
      );
    } else if (args[0] === 'scripts/tr/rebuild-registry.mjs' && args.includes('--defer-baseline')) {
      const db = new DatabaseSync(arg('--db'));
      try {
        const eiks = register?.(db) ?? [];
        // As importRegistry calls it: the batch and how many partidas it has read so far.
        if (eiks.length) await slotFlusher(arg('--slot'), db, apply)(eiks, eiks.length);
      } finally {
        db.close();
      }
    } else if (args[0] === 'scripts/tr/rebuild-registry.mjs')
      await catchUp?.(arg('--db'), arg('--search-checkpoint-slot'), apply, args);
    else if (args[0] === 'scripts/related-persons-job.mjs') {
      const initial = args.includes('--until') && !args.includes('--from');
      if (initial) {
        mkdirSync(arg('--work-dir'), { recursive: true });
        const source = new DatabaseSync(arg('--source-db'), { readOnly: true });
        source.prepare('VACUUM INTO ?').run(join(arg('--work-dir'), 'backfill.sqlite'));
        source.close();
      }
      s.runDeclarations?.(arg('--work-dir'), initial, args);
    }
  };
  const real = slotOps({
    target: { name: 'sigma-test' },
    live: { name: 'sigma-live' },
    runId,
    commit,
    work,
    today: '2026-11-26',
    apply,
    read: s.read,
    verifyRead: s.reader(),
    wrangler,
    liveSleep: (ms) => livePauses.push(ms),
    step,
    sqlite: async (label, file, sql) => {
      exec(file, sql);
      afterSql(label);
    },
    emit: () => '',
    version: () => 7,
    check,
    ...(skipEopCatalog !== undefined ? { skipEopCatalog } : {}),
    ...(eopCatalogDir !== undefined ? { eopCatalogDir } : {}),
  });
  const ops = Object.fromEntries(
    Object.entries(real).map(([name, op]) => [
      name,
      name === 'state'
        ? op
        : async (arg) => {
            ran.push(name);
            if (name === 'ship') shipping = true;
            const result = await op(arg);
            if (stopAfter === name) throw new Error(`container stopped after ${name}`);
            return result;
          },
    ]),
  );
  // Under which run the declarations keep their checkpoints, as this run passed it to the job.
  const checkpoints = () =>
    steps.find((st) => st.script === 'scripts/related-persons-job.mjs')?.env
      .SIGMA_CHECKPOINT_RUN_ID;
  return { ops, ran, steps, checkpoints, work, liveCalls, livePauses };
}

function liveLinkFixture(t, s) {
  const file = join(s.dir, 'live.sqlite');
  copyFileSync(s.snapshot, file);
  const live = new DatabaseSync(file);
  t.after(() => live.close());
  live.exec(`
    INSERT INTO persons (id, name) VALUES ('person:fixture', 'Синтетично Лице');
    WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM ids WHERE n < 501)
    INSERT INTO interest_links (
      rowid, id, link_key, person_id, bidder_id, eik, entity_key,
      matcher_version, publish_tier, relation, interest_class, status, contract_value_eur, verified_by
    ) SELECT n * 2, 'il:fixture:' || n, 'fixture|' || n, 'person:fixture', 'bidder:test', '000000001',
      'synthetic', 'fixture-v1', 'A_eik', 'owns', 'private_ownership',
      CASE WHEN n % 2 = 0 THEN 'held' ELSE 'published' END,
      CASE WHEN n % 2 = 0 THEN NULL ELSE 12.34 END, 'fixture reviewer''s note' FROM ids;
    INSERT INTO interest_link_evidence (
      link_key, evidence_kind, registry_role, entry_number, lookup_date, rules_version, live_status
    ) SELECT link_key, 'document', 'owner', '0009007199254740993',
      '2026-01-01', 'fixture-v2', 'live'
      FROM interest_links WHERE rowid > 2 ORDER BY rowid DESC;
  `);
  return live;
}

test('the rebuild captures live links and their evidence in paced queries', async (t) => {
  const s = builtSlot(t);
  const live = liveLinkFixture(t, s);
  const pages = [];
  const run = slotRun(s, {
    runId: 'capture',
    readLive: (sql) => {
      const rows = live.prepare(sql).all();
      if (/ORDER BY rowid/.test(sql)) pages.push(rows.length);
      return rows;
    },
  });
  await run.ops.import();
  await run.ops.local(new Map());
  assert.ok(run.liveCalls.length > 1);
  assert.ok(
    run.liveCalls.every((command) => command === 'execute'),
    'never export the live slot',
  );
  assert.deepEqual(pages, [250, 250, 1, 250, 250]);
  assert.ok(run.livePauses.filter((ms) => ms === BREATHER_MS).length >= run.liveCalls.length - 1);

  const captured = new DatabaseSync(join(run.work, 'declarations', 'backfill.sqlite'), {
    readOnly: true,
  });
  try {
    for (const table of ['interest_links', 'interest_link_evidence']) {
      const sql = `SELECT * FROM ${table} ORDER BY link_key`;
      assert.deepEqual(captured.prepare(sql).all(), live.prepare(sql).all());
    }
    const prior = captured
      .prepare(
        `
      SELECT il.link_key, e.rules_version
      FROM interest_links il LEFT JOIN interest_link_evidence e USING (link_key)
      WHERE il.status = 'published' ORDER BY il.rowid
    `,
      )
      .all();
    assert.equal(prior.length, 251);
    assert.equal(prior[0].rules_version, null);
    assert.equal(prior[1].rules_version, 'fixture-v2');
  } finally {
    captured.close();
  }
});

test('a fresh slot imports the original OCDS URL reservations from live', async (t) => {
  const s = builtSlot(t);
  const live = new DatabaseSync(':memory:');
  t.after(() => live.close());
  live.exec(`CREATE TABLE contracts (id TEXT PRIMARY KEY, document_number TEXT);
    INSERT INTO contracts VALUES ('c:o:test:1', 'TEST-LEGACY-SIGNING'), ('c:e:test:1', 'TEST-EOP');`);
  const run = slotRun(s, { runId: 'legacy-ids', readLive: (sql) => live.prepare(sql).all() });
  await run.ops.import();
  assert.deepEqual(
    s.slot
      .prepare('SELECT id, document_number FROM ocds_legacy_contract_ids')
      .all()
      .map((row) => ({ ...row })),
    [{ id: 'c:o:test:1', document_number: 'TEST-LEGACY-SIGNING' }],
  );
});

for (const partial of ['empty', 'missing seal with maximum retained'])
  test(`an incomplete live evidence page (${partial}) rolls back the capture and stops the rebuild`, async (t) => {
    const s = builtSlot(t);
    const live = liveLinkFixture(t, s);
    const run = slotRun(s, {
      runId: 'partial',
      readLive: (sql) => {
        const rows = live.prepare(sql).all();
        if (sql.includes('FROM "interest_link_evidence"') && sql.includes('rowid >'))
          return partial === 'empty' ? [] : rows.slice(1);
        return rows;
      },
    });
    await assert.rejects(
      runRebuild({}, run.ops),
      /Incomplete live-link read.*interest_link_evidence/,
    );
    assert.deepEqual(run.ran, ['prepare', 'import', 'registry', 'local']);
    assert.ok(run.steps.every((step) => step.name !== 'declarations'));
    assert.deepEqual(s.stamp(), []);
    const local = new DatabaseSync(join(run.work, 'slot.sqlite'), { readOnly: true });
    try {
      for (const table of ['interest_links', 'interest_link_evidence'])
        assert.equal(local.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n, 0);
    } finally {
      local.close();
    }
  });

test('a build stopped after any stage continues at the next one and does not redo the finished ones', async (t) => {
  const order = ['prepare', 'import', 'registry', 'local', 'ship'];
  // What the next run does once the slot holds a stage's receipt. The local stages leave nothing in the
  // slot, so a stop after them costs them again; the ship is followed by its verification alone.
  const next = {
    prepare: ['rehydrate', 'unverify', 'import', 'registry', 'local', 'ship'],
    import: ['rehydrate', 'unverify', 'registry', 'local', 'ship'],
    registry: ['rehydrate', 'local', 'unverify', 'ship'],
    local: ['rehydrate', 'local', 'unverify', 'ship'],
    ship: ['verify'],
  };
  for (const stopAfter of order)
    for (const [label, flags, runId] of [
      ['the coordinator’s retry of the same run', {}, 'run-a'],
      ['an operator’s resume', { resume: true }, 'run-b'],
    ]) {
      const s = builtSlot(t);
      // The ship ends in its verification: stopped right after the ship, the container never finished it.
      if (stopAfter === 'ship') s.overload(VERIFY_ATTEMPTS);
      const first = slotRun(s, {
        runId: 'run-a',
        stopAfter: stopAfter === 'ship' ? null : stopAfter,
      });
      await assert.rejects(
        runRebuild({}, first.ops),
        stopAfter === 'ship' ? /overloaded/ : new RegExp(`stopped after ${stopAfter}`),
      );
      assert.deepEqual(first.ran, order.slice(0, order.indexOf(stopAfter) + 1));
      assert.deepEqual(s.stamp(), [], `${stopAfter}: no stamp before a verification`);

      const second = slotRun(s, { runId });
      const result = await runRebuild(flags, second.ops);
      assert.deepEqual(second.ran, next[stopAfter], `${label} after ${stopAfter}`);
      for (const finished of order.slice(0, order.indexOf(stopAfter) + 1))
        if (finished !== 'local')
          assert.ok(!second.ran.includes(finished), `${label} redid ${finished}`);
      assert.equal(result.version, 7);
      // The stamp names the run that shipped the rows it vouches for.
      const shipped = stopAfter === 'ship' ? 'run-a' : runId;
      assert.deepEqual(s.stamp(), [{ version: 7, source_commit: 'c0ffee1', run_id: shipped }]);
    }
});

test('a stop after the ship and before its verification resumes into the verification only', async (t) => {
  const s = builtSlot(t);
  s.overload(VERIFY_ATTEMPTS); // D1 does not let the verification finish
  const first = slotRun(s, { runId: 'run-a' });
  await assert.rejects(runRebuild({}, first.ops), /overloaded/);
  // Once the ship has begun, its own receipt is the only one that describes the slot.
  assert.deepEqual(s.receipts(), { ship: 'run-a' });
  const sentBefore = s.sent.length;
  const shipped = JSON.parse(
    s.slot.prepare("SELECT detail FROM rebuild_state WHERE stage='ship'").get().detail,
  );
  const resumed = slotRun(s, { runId: 'run-b' });
  const result = await runRebuild({ resume: true }, resumed.ops);
  assert.equal(result.version, 7);
  // It names the ship it verified, not the run that verified it: the operator compares these with the
  // build they started before switching to the slot.
  assert.equal(result.shipRun, 'run-a');
  assert.equal(result.builtAt, shipped.builtAt);
  assert.deepEqual(resumed.ran, ['verify']);
  assert.deepEqual(s.sent.slice(sentBefore), ['data-version'], 'nothing but the stamp is written');
  assert.deepEqual(s.receipts().ship, 'run-a', 'the ship it verified is still there');
  assert.deepEqual(s.receipts().verify, 'run-b');
});

test('a slot whose ship did not finish never passes a verification', async (t) => {
  const s = builtSlot(t);
  const first = slotRun(s, { runId: 'run-a', stopInShipAfter: 1 });
  await assert.rejects(runRebuild({}, first.ops), /inside the ship/);
  // The ship had emptied the tables the import filled: neither its receipt nor theirs stands.
  assert.equal(s.slot.prepare('SELECT COUNT(*) n FROM bidders').get().n, 0);
  assert.deepEqual(s.receipts(), {}, 'half a ship leaves nothing a resume could build on');
  // Asked to verify it, the run refuses — nothing to verify.
  await assert.rejects(
    runRebuild({ verify: true }, slotRun(s, { runId: 'run-v' }).ops),
    /holds no finished ship/,
  );
  assert.deepEqual(s.stamp(), []);
  // Resumed, it is built again from the start — never from the half-emptied slot — and only then verified.
  const resumed = slotRun(s, { runId: 'run-b' });
  await runRebuild({ resume: true }, resumed.ops);
  assert.deepEqual(resumed.ran, ['prepare', 'import', 'registry', 'local', 'ship']);
  assert.equal(s.slot.prepare('SELECT COUNT(*) n FROM bidders').get().n, 1);
  assert.equal(s.stamp().length, 1);
});

test('a fresh build after a stopped one starts clean and adopts nothing', async (t) => {
  const s = builtSlot(t);
  await assert.rejects(runRebuild({}, slotRun(s, { runId: 'run-a', stopAfter: 'ship' }).ops));
  s.overload(0);
  const fresh = slotRun(s, { runId: 'run-c' });
  await runRebuild({}, fresh.ops);
  assert.deepEqual(fresh.ran, ['prepare', 'import', 'registry', 'local', 'ship']);
  assert.deepEqual(
    s.receipts(),
    { ship: 'run-c', verify: 'run-c' },
    'the earlier run’s receipts went with the emptied slot',
  );
  assert.deepEqual(s.stamp(), [{ version: 7, source_commit: 'c0ffee1', run_id: 'run-c' }]);
});

test('a resume reads the declarations under the run that prepared the slot', async (t) => {
  const s = builtSlot(t);
  await assert.rejects(runRebuild({}, slotRun(s, { runId: 'run-a', stopAfter: 'registry' }).ops));
  const resumed = slotRun(s, { runId: 'run-b' });
  await runRebuild({ resume: true }, resumed.ops);
  assert.equal(resumed.checkpoints(), 'run-a');
  // Every declarations pass reads under the same run.
  assert.deepEqual(
    resumed.steps
      .filter((st) => st.script === 'scripts/related-persons-job.mjs')
      .map((st) => [st.env.SIGMA_REBUILD, st.env.SIGMA_CHECKPOINT_RUN_ID]),
    [
      ['1', 'run-a'],
      ['1', 'run-a'],
      ['1', 'run-a'],
    ],
  );
  // Code deployed in between reads them again, under its own run.
  const t2 = builtSlot(t);
  await assert.rejects(runRebuild({}, slotRun(t2, { runId: 'run-a', stopAfter: 'registry' }).ops));
  const fixed = slotRun(t2, { runId: 'run-b', commit: 'deadbee' });
  await runRebuild({ resume: true }, fixed.ops);
  assert.equal(fixed.checkpoints(), 'run-b');
  // A run that does not know its own commit adopts nothing, even from a preparer that did not know its own.
  const t3 = builtSlot(t);
  await assert.rejects(
    runRebuild({}, slotRun(t3, { runId: 'run-a', stopAfter: 'registry', commit: null }).ops),
  );
  assert.equal(
    t3.slot.prepare("SELECT detail FROM rebuild_state WHERE stage='prepare'").get().detail,
    '{"commit":null}',
  );
  const blind = slotRun(t3, { runId: 'run-b', commit: null });
  await runRebuild({ resume: true }, blind.ops);
  assert.equal(blind.checkpoints(), 'run-b');
});

test('the stages leave their receipts in the slot as a run writes them', async (t) => {
  const s = builtSlot(t);
  const at = (stage) =>
    s.slot.prepare('SELECT run_id, detail FROM rebuild_state WHERE stage=?').get(stage);
  await assert.rejects(runRebuild({}, slotRun(s, { runId: 'run-a', stopAfter: 'registry' }).ops));
  assert.deepEqual({ ...at('prepare') }, { run_id: 'run-a', detail: '{"commit":"c0ffee1"}' });
  assert.equal(at('import').run_id, 'run-a');
  assert.equal(at('registry').run_id, 'run-a');
  // The import's receipt went in with its last rows, the registry's with its last cursors.
  const labels = s.sent.slice(s.sent.indexOf('state-prepare') + 1);
  assert.match(labels[labels.length - 2], /^ship-\w+-\d{3}$/);
  assert.equal(labels.at(-1), 'registry-batch');
});

// A file into the slot that fails once a test's condition holds — before it lands, or after it landed while
// the client saw an error (wrangler can report a failure for a file D1 applied, scripts/d1-retry.mjs).
function stopAt(s, when, { landed = false } = {}) {
  const real = s.apply;
  let armed = true;
  s.apply = (label, sql) => {
    if (armed && when(label, sql)) {
      armed = false;
      if (landed) real(label, sql);
      throw new Error(`container stopped at ${label}${landed ? ', after it landed' : ''}`);
    }
    real(label, sql);
  };
}
const corpus = (s) => ({
  authorities: s.slot.prepare('SELECT COUNT(*) n FROM authorities').get().n,
  bidders: s.slot.prepare('SELECT COUNT(*) n FROM bidders').get().n,
});

for (const [label, flags, runId] of [
  ['retry', {}, 'run-a'],
  ['resume', { resume: true }, 'run-b'],
])
  test(`a stop inside the import's rows is imported again on a ${label}, without a duplicate`, async (t) => {
    const s = builtSlot(t);
    // The import's first row file lands; its second (the sealed one) does not.
    let rows = 0;
    stopAt(s, (file) => /^ship-(?!schema|clear-)/.test(file) && rows++ === 1);
    await assert.rejects(runRebuild({}, slotRun(s, { runId: 'run-a' }).ops), /stopped at ship-/);
    assert.deepEqual(Object.keys(s.receipts()), ['prepare']);
    assert.equal(corpus(s).authorities + corpus(s).bidders, 1, 'half the import landed');
    const next = slotRun(s, { runId });
    await runRebuild(flags, next.ops);
    assert.deepEqual(next.ran, ['rehydrate', 'unverify', 'import', 'registry', 'local', 'ship']);
    assert.deepEqual(corpus(s), { authorities: 1, bidders: 1 });
    assert.equal(s.stamp().length, 1);
  });

test('a stop while the ship clears the slot builds again from the start', async (t) => {
  const s = builtSlot(t);
  stopAt(s, (file) => file.startsWith('ship-clear-'));
  await assert.rejects(runRebuild({}, slotRun(s, { runId: 'run-a' }).ops), /stopped at ship-clear/);
  assert.ok(s.sent.includes('ship-start'), 'the clear came after the ship began');
  assert.deepEqual(s.receipts(), {}, 'no receipt survives a ship that began');
  const next = slotRun(s, { runId: 'run-a' });
  await runRebuild({}, next.ops);
  assert.deepEqual(next.ran, ['prepare', 'import', 'registry', 'local', 'ship']);
  assert.deepEqual(corpus(s), { authorities: 1, bidders: 1 });
  assert.equal(s.stamp().length, 1);
});

test('a last file that landed while the client saw an error counts as landed', async (t) => {
  // The ship's: the retry only verifies, and the counts are exact.
  const shipped = builtSlot(t);
  stopAt(shipped, (_, sql) => sql.includes("INSERT OR REPLACE INTO rebuild_state VALUES('ship'"), {
    landed: true,
  });
  await assert.rejects(runRebuild({}, slotRun(shipped, { runId: 'run-a' }).ops), /after it landed/);
  assert.deepEqual(shipped.receipts(), { ship: 'run-a' });
  const verified = slotRun(shipped, { runId: 'run-a' });
  await runRebuild({}, verified.ops);
  assert.deepEqual(verified.ran, ['verify']);
  assert.deepEqual(corpus(shipped), { authorities: 1, bidders: 1 });
  assert.equal(shipped.stamp().length, 1);

  // The import's: the retry goes on from the registry, and the slot holds the corpus once.
  const imported = builtSlot(t);
  stopAt(
    imported,
    (_, sql) => sql.includes("INSERT OR REPLACE INTO rebuild_state VALUES('import'"),
    {
      landed: true,
    },
  );
  await assert.rejects(
    runRebuild({}, slotRun(imported, { runId: 'run-a' }).ops),
    /after it landed/,
  );
  const next = slotRun(imported, { runId: 'run-a' });
  await runRebuild({}, next.ops);
  assert.deepEqual(next.ran, ['rehydrate', 'unverify', 'registry', 'local', 'ship']);
  assert.deepEqual(corpus(imported), { authorities: 1, bidders: 1 });

  // The ship's start: nothing of the ship is trusted, the build starts over.
  const started = builtSlot(t);
  stopAt(started, (file) => file === 'ship-start', { landed: true });
  await assert.rejects(runRebuild({}, slotRun(started, { runId: 'run-a' }).ops), /after it landed/);
  assert.deepEqual(started.receipts(), {});
  const again = slotRun(started, { runId: 'run-a' });
  await runRebuild({}, again.ops);
  assert.deepEqual(again.ran, ['prepare', 'import', 'registry', 'local', 'ship']);
});

test('a verdict is the same on every new attempt, and no attempt stamps the slot', async (t) => {
  const s = builtSlot(t);
  s.overload(VERIFY_ATTEMPTS);
  await assert.rejects(runRebuild({}, slotRun(s, { runId: 'run-a' }).ops), /overloaded/);
  s.slot.exec("INSERT INTO bidders (id, name) VALUES ('bidder:other', 'ДРУГ ТЕСТ ЕООД')");
  for (let attempt = 0; attempt < 3; attempt++) {
    const next = slotRun(s, { runId: 'run-a' });
    await assert.rejects(
      runRebuild({}, next.ops),
      /counts differ from the snapshot: bidders 2 ≠ 1/,
    );
    assert.deepEqual(next.ran, ['verify'], 'nothing is built again');
  }
  assert.deepEqual(s.stamp(), []);
});

test('a ship receipt that does not describe the slot is refused, not passed', async (t) => {
  // A ship's last file from a stopped attempt that lands late, after a fresh run prepared the slot again:
  // its receipt counts a full build the slot no longer holds.
  const s = builtSlot(t);
  await runRebuild({}, slotRun(s, { runId: 'run-a' }).ops);
  const stray = s.slot
    .prepare("SELECT done_at, detail FROM rebuild_state WHERE stage='ship'")
    .get();
  await assert.rejects(
    runRebuild({}, slotRun(s, { runId: 'run-c', stopAfter: 'import' }).ops),
    /stopped after import/,
  );
  s.slot
    .prepare('INSERT OR REPLACE INTO rebuild_state VALUES (?,?,?,?)')
    .run('ship', 'run-c', stray.done_at, stray.detail);
  s.slot.exec('DELETE FROM bidders');
  await assert.rejects(
    runRebuild({}, slotRun(s, { runId: 'run-c' }).ops),
    /counts differ from the snapshot/,
  );
  assert.deepEqual(s.stamp(), []);
});

// The register as its two passes leave it in the local files: the first (`--defer-baseline`) reads a
// winner's partida — the deed, the person in a role there, the observation that names them — and leaves
// the baseline open; the catch-up pass accepts it. The person is registry-only: no declaration names them.
const TEST_EIK = '000000019';
const TEST_INDENT = 'f'.repeat(64);
const TEST_PERSON = 'Петър Иванов Тестов';
function registerOnePerson(db) {
  db.exec(`INSERT INTO registry_deeds (eik, name, outcome, fetched_at)
      VALUES ('${TEST_EIK}', 'ТЕСТ ГРУП ЕООД', 'ok', '2026-11-20T00:00:00Z');
    INSERT INTO registry_identity_observations VALUES ('${TEST_EIK}', '${TEST_EIK}', '00070',
      '20261120000001', '2026-11-20', 0, '${TEST_INDENT}', 'EGN', '${TEST_PERSON}',
      'ПЕТЪР ИВАНОВ ТЕСТОВ', 'person', 'h', '2026-11-20T00:00:00Z');
    INSERT INTO registry_roles (eik, sub_uic, field_ident, role, subject_kind, subject_id, subject_name,
      entry_number, added_on)
      VALUES ('${TEST_EIK}', '${TEST_EIK}', '00070', 'manager', 'person', '${TEST_INDENT}',
        '${TEST_PERSON}', '20261120000001', '2026-11-20');
    INSERT INTO registry_persons VALUES ('${TEST_INDENT}', '${TEST_PERSON}', 'EGN');
    INSERT OR REPLACE INTO registry_entry_state (id, seeded_through, baseline_status)
      VALUES (1, '2026-11-20', 'building');`);
  return [TEST_EIK];
}
const acceptBaseline = (path) => {
  const db = new DatabaseSync(path);
  try {
    db.exec(`UPDATE registry_entry_state SET baseline_status = 'ready',
      baseline_completed_at = '2026-11-20T01:00:00Z'`);
  } finally {
    db.close();
  }
};
// The person page's own lookup of the name (packages/db/src/queries/registry.ts): without it the page is
// not found, whatever roles the slot holds.
const PERSON_SQL = readFileSync('packages/db/src/queries/registry.ts', 'utf8')
  .match(/const PERSON_SQL = `([^`]+)`/)[1]
  .replace('?1', '?');
// Every row the slot serves, table by table — what a build leaves for the site to read.
const served = (s) =>
  Object.fromEntries(
    s.slot
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'
           AND name NOT LIKE 'search_index_%'
           AND name NOT LIKE 'procurement_plans_fts_%'
           AND name NOT LIKE 'active_tenders_fts_%'
           AND name NOT IN ('rebuild_state', 'data_version')
         ORDER BY name`,
      )
      .all()
      .map(({ name }) => [
        name,
        s.slot
          .prepare(`SELECT * FROM "${name}"`)
          .all()
          // When a row was made or refreshed is the clock's, not the build's.
          .map(({ created_at, refreshed_at, ...r }) => JSON.stringify(r))
          .sort(),
      ]),
  );

// The tables the ship counts in its receipt, and those the slot serves without one: none.
const uncounted = (s) => {
  const { counts } = JSON.parse(
    s.slot.prepare("SELECT detail FROM rebuild_state WHERE stage='ship'").get().detail,
  );
  const staging = new Set(
    [
      ...readFileSync('scripts/work-staging-schema.sql', 'utf8').matchAll(
        /CREATE TABLE (?:IF NOT EXISTS )?(\w+)/g,
      ),
    ].map((m) => m[1]),
  );
  return s.slot
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((r) => r.name)
    .filter(
      (t) =>
        !(t in counts) &&
        t !== 'related_persons_internal' &&
        !staging.has(t) &&
        !NOT_SHIPPED.some(([pattern]) => pattern.test(t)),
    );
};

test('a registry-only person reaches the slot, and the person page finds them', async (t) => {
  const s = builtSlot(t);
  await runRebuild(
    {},
    slotRun(s, { runId: 'run-a', register: registerOnePerson, catchUp: acceptBaseline }).ops,
  );
  assert.equal(s.slot.prepare(PERSON_SQL).get(TEST_INDENT)?.name, TEST_PERSON);
  assert.equal(s.stamp().length, 1);
  assert.deepEqual(uncounted(s), [], 'the receipt counts every table the slot serves');
});

function captureRegistryDiffs(t) {
  const events = [];
  t.mock.method(console, 'log', (line) => {
    try {
      const parsed = JSON.parse(line);
      if (parsed?.event === 'verify_registry_diff') events.push(parsed);
    } catch {
      // ignore non-JSON log lines
    }
  });
  return events;
}

test('ship verification rejects missing live deeds with counts for absent and unread deeds', async (t) => {
  const s = builtSlot(t);
  const diffs = captureRegistryDiffs(t);
  const live = new DatabaseSync(':memory:');
  t.after(() => live.close());
  live.exec(`CREATE TABLE interest_links (id TEXT);
    CREATE TABLE interest_link_evidence (link_key TEXT);
    CREATE TABLE registry_deeds (eik TEXT PRIMARY KEY, outcome TEXT);
    INSERT INTO registry_deeds VALUES ('999000101', 'ok'), ('999000102', 'ok'),
      ('999000103', 'absent');`);
  const source = new DatabaseSync(s.snapshot);
  source.exec(`INSERT INTO registry_entry_state (id, seeded_through, baseline_status) VALUES (1, '2026-11-20', 'ready');
    INSERT INTO registry_deeds (eik, outcome, fetched_at)
      VALUES ('999000101', 'absent', '2026-11-20');`);
  source.close();
  const run = slotRun(s, { runId: 'r', readLive: (sql) => live.prepare(sql).all() });
  await assert.rejects(runRebuild({}, run.ops), {
    constructor: SlotVerdict,
    message:
      'sigma-test is missing 2 live registry deed(s) (1 absent, 1 unread) and 0 live person-registry link indent(s) (built 0 vs live 0, allowed 0).',
  });
  assert.deepEqual(diffs, [
    {
      event: 'verify_registry_diff',
      slot: 'sigma-test',
      liveOkDeeds: 2,
      builtOkDeeds: 0,
      absent: 1,
      unread: 1,
      liveIndents: 0,
      builtIndents: 0,
      missingIndents: 0,
      allowedMissing: 0,
    },
  ]);
  assert.deepEqual(s.stamp(), []);
  assert.ok(run.liveCalls.every((command) => command === 'execute'));
});

test('missing live deeds always reject even when built deeds and links grew', async (t) => {
  const s = builtSlot(t);
  const diffs = captureRegistryDiffs(t);
  const source = new DatabaseSync(s.snapshot);
  source.exec(`INSERT INTO registry_entry_state (id, seeded_through, baseline_status) VALUES (1, '2026-11-20', 'ready');
    INSERT INTO registry_deeds (eik, outcome, fetched_at) VALUES ('999000001', 'absent', '2026-11-20');
    WITH RECURSIVE ids(n) AS (VALUES(3) UNION ALL SELECT n + 1 FROM ids WHERE n < 507)
    INSERT INTO registry_deeds (eik, outcome, fetched_at)
      SELECT printf('999000%03d', n), 'ok', '2026-11-20' FROM ids;
    WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 505)
    INSERT INTO persons (id, name) SELECT printf('person:fixture:%03d', n), 'Лице Тест' FROM ids;
    INSERT INTO person_registry_links
      SELECT id, printf('%064x', CAST(substr(id,-3) AS INTEGER)), 'fixture', '', '2026-11-20' FROM persons;`);
  source.close();

  const live = new DatabaseSync(':memory:');
  t.after(() => live.close());
  await build(s, { liveRead: (sql) => live.prepare(sql).all() });
  s.apply('unverify', "DELETE FROM data_version; DELETE FROM rebuild_state WHERE stage='verify';");
  live.exec(`CREATE TABLE registry_deeds (eik TEXT PRIMARY KEY, outcome TEXT);
    CREATE TABLE person_registry_links (registry_indent TEXT NOT NULL);
    WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 500)
    INSERT INTO registry_deeds SELECT printf('999000%03d', n), 'ok' FROM ids;
    WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 500)
    INSERT INTO person_registry_links SELECT printf('%064x', n) FROM ids;`);

  const run = slotRun(s, { runId: 'verify', readLive: (sql) => live.prepare(sql).all() });
  await assert.rejects(runRebuild({ verify: true }, run.ops), {
    constructor: SlotVerdict,
    message:
      'sigma-test is missing 2 live registry deed(s) (1 absent, 1 unread) and 0 live person-registry link indent(s) (built 505 vs live 500, allowed 5).',
  });
  assert.deepEqual(diffs.at(-1), {
    event: 'verify_registry_diff',
    slot: 'sigma-test',
    liveOkDeeds: 500,
    builtOkDeeds: 505,
    absent: 1,
    unread: 1,
    liveIndents: 500,
    builtIndents: 505,
    missingIndents: 0,
    allowedMissing: 5,
  });
  assert.deepEqual(s.stamp(), []);
});

test('standalone verification compares paged deeds and distinct link indents and accepts a superset', async (t) => {
  const s = builtSlot(t);
  const diffs = captureRegistryDiffs(t);
  const source = new DatabaseSync(s.snapshot);
  source.exec(`INSERT INTO registry_entry_state (id, seeded_through, baseline_status) VALUES (1, '2026-11-20', 'ready');
    WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 501)
    INSERT INTO registry_deeds (eik, outcome, fetched_at)
      SELECT printf('999000%03d', n), 'ok', '2026-11-20' FROM ids;
    WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 502)
    INSERT INTO persons (id, name) SELECT printf('person:fixture:%03d', n), 'Лице Тест' FROM ids;
    INSERT INTO person_registry_links
      SELECT id, printf('%064x', CAST(substr(id,-3) AS INTEGER)), 'fixture', '', '2026-11-20' FROM persons;`);
  source.close();

  const live = new DatabaseSync(':memory:');
  t.after(() => live.close());
  const pages = { deeds: [], links: [] };
  const run = slotRun(s, {
    runId: 'verify',
    readLive: (sql) => {
      const rows = live.prepare(sql).all();
      if (sql.includes('ORDER BY eik')) pages.deeds.push(rows.length);
      if (sql.includes('ORDER BY registry_indent')) pages.links.push(rows.length);
      return rows;
    },
  });
  await build(s, { liveRead: (sql) => live.prepare(sql).all() });
  assert.equal(s.stamp().length, 1, 'a legacy live slot has no registry tables to compare');
  s.apply('unverify', "DELETE FROM data_version; DELETE FROM rebuild_state WHERE stage='verify';");
  live.exec(`CREATE TABLE registry_deeds (eik TEXT PRIMARY KEY, outcome TEXT);
    CREATE TABLE person_registry_links (registry_indent TEXT NOT NULL);
    CREATE INDEX link_indent ON person_registry_links (registry_indent);
    WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 501)
    INSERT INTO registry_deeds SELECT printf('999000%03d', n), 'ok' FROM ids;
    WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 501)
    INSERT INTO person_registry_links SELECT printf('%064x', n) FROM ids;
    INSERT INTO person_registry_links VALUES ('${'f'.repeat(64)}'), ('${'f'.repeat(64)}');`);
  await assert.rejects(runRebuild({ verify: true }, run.ops), {
    constructor: SlotVerdict,
    message:
      'sigma-test is missing 0 live registry deed(s) (0 absent, 0 unread) and 1 live person-registry link indent(s) (built 502 vs live 502, allowed 0).',
  });
  assert.deepEqual(diffs.at(-1), {
    event: 'verify_registry_diff',
    slot: 'sigma-test',
    liveOkDeeds: 501,
    builtOkDeeds: 501,
    absent: 0,
    unread: 0,
    liveIndents: 502,
    builtIndents: 502,
    missingIndents: 1,
    allowedMissing: 0,
  });
  assert.deepEqual(s.stamp(), []);
  assert.deepEqual(pages, { deeds: [500, 1, 0], links: [500, 2, 0] });
  assert.deepEqual(
    run.livePauses,
    run.liveCalls.map(() => BREATHER_MS),
  );

  live.exec(`DELETE FROM person_registry_links WHERE registry_indent = '${'f'.repeat(64)}';`);
  await runRebuild({ verify: true }, run.ops);
  assert.equal(
    s.stamp().length,
    1,
    'the built slot serves every live deed and indent plus its own',
  );
  assert.deepEqual(run.ran, ['verify', 'verify']);
  assert.ok(run.liveCalls.every((command) => command === 'execute'));
});

test('verification tolerates bounded link disambiguation only when deeds and links grow', async (t) => {
  const s = builtSlot(t);
  const diffs = captureRegistryDiffs(t);
  const source = new DatabaseSync(s.snapshot);
  source.exec(`INSERT INTO registry_entry_state (id, seeded_through, baseline_status) VALUES (1, '2026-11-20', 'ready');
    WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 510)
    INSERT INTO registry_deeds (eik, outcome, fetched_at)
      SELECT printf('999000%03d', n), 'ok', '2026-11-20' FROM ids;
    WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 505)
    INSERT INTO persons (id, name) SELECT printf('person:fixture:%03d', n), 'Лице Тест' FROM ids;
    INSERT INTO person_registry_links
      SELECT id, printf('%064x', CAST(substr(id,-3) AS INTEGER)), 'fixture', '', '2026-11-20' FROM persons;`);
  source.close();

  const live = new DatabaseSync(':memory:');
  t.after(() => live.close());
  await build(s, { liveRead: (sql) => live.prepare(sql).all() });
  s.apply('unverify', "DELETE FROM data_version; DELETE FROM rebuild_state WHERE stage='verify';");
  live.exec(`CREATE TABLE registry_deeds (eik TEXT PRIMARY KEY, outcome TEXT);
    CREATE TABLE person_registry_links (registry_indent TEXT NOT NULL);`);
  const setLive = (deedsCount, keptIndents, extraIndents) => {
    live.exec(`DELETE FROM registry_deeds; DELETE FROM person_registry_links;
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < ${deedsCount})
      INSERT INTO registry_deeds SELECT printf('999000%03d', n), 'ok' FROM ids;
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < ${keptIndents})
      INSERT INTO person_registry_links SELECT printf('%064x', n) FROM ids;
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < ${extraIndents})
      INSERT INTO person_registry_links SELECT printf('%064x', 1000 + n) FROM ids;`);
  };
  const run = slotRun(s, { runId: 'verify', readLive: (sql) => live.prepare(sql).all() });

  // 1. No new deeds (builtOkDeeds === liveOkDeeds): even 1 missing indent rejects.
  setLive(510, 499, 1);
  await assert.rejects(runRebuild({ verify: true }, run.ops), {
    constructor: SlotVerdict,
    message:
      'sigma-test is missing 0 live registry deed(s) (0 absent, 0 unread) and 1 live person-registry link indent(s) (built 505 vs live 500, allowed 0).',
  });
  assert.deepEqual(diffs.at(-1), {
    event: 'verify_registry_diff',
    slot: 'sigma-test',
    liveOkDeeds: 510,
    builtOkDeeds: 510,
    absent: 0,
    unread: 0,
    liveIndents: 500,
    builtIndents: 505,
    missingIndents: 1,
    allowedMissing: 0,
  });
  assert.deepEqual(s.stamp(), []);

  // 2. Net link shrinkage (builtOkDeeds > liveOkDeeds, builtIndents < liveIndents): rejects.
  setLive(500, 505, 1);
  await assert.rejects(runRebuild({ verify: true }, run.ops), {
    constructor: SlotVerdict,
    message:
      'sigma-test is missing 0 live registry deed(s) (0 absent, 0 unread) and 1 live person-registry link indent(s) (built 505 vs live 506, allowed 0).',
  });
  assert.deepEqual(diffs.at(-1), {
    event: 'verify_registry_diff',
    slot: 'sigma-test',
    liveOkDeeds: 500,
    builtOkDeeds: 510,
    absent: 0,
    unread: 0,
    liveIndents: 506,
    builtIndents: 505,
    missingIndents: 1,
    allowedMissing: 0,
  });
  assert.deepEqual(s.stamp(), []);

  // 3. Above 1% tolerance (6 of 500 = 1.2% > allowed 5): rejects.
  setLive(500, 494, 6);
  await assert.rejects(runRebuild({ verify: true }, run.ops), {
    constructor: SlotVerdict,
    message:
      'sigma-test is missing 0 live registry deed(s) (0 absent, 0 unread) and 6 live person-registry link indent(s) (built 505 vs live 500, allowed 5).',
  });
  assert.deepEqual(diffs.at(-1), {
    event: 'verify_registry_diff',
    slot: 'sigma-test',
    liveOkDeeds: 500,
    builtOkDeeds: 510,
    absent: 0,
    unread: 0,
    liveIndents: 500,
    builtIndents: 505,
    missingIndents: 6,
    allowedMissing: 5,
  });
  assert.deepEqual(s.stamp(), []);

  // 4. Within 1% tolerance (2 of 500 = 0.4% <= allowed 5): passes and stamps data_version.
  setLive(500, 498, 2);
  await runRebuild({ verify: true }, run.ops);
  assert.deepEqual(diffs.at(-1), {
    event: 'verify_registry_diff',
    slot: 'sigma-test',
    liveOkDeeds: 500,
    builtOkDeeds: 510,
    absent: 0,
    unread: 0,
    liveIndents: 500,
    builtIndents: 505,
    missingIndents: 2,
    allowedMissing: 5,
  });
  assert.equal(s.stamp().length, 1);
});

test('verification caps disambiguation tolerance at 20 indents regardless of live size', async (t) => {
  const s = builtSlot(t);
  const diffs = captureRegistryDiffs(t);
  const source = new DatabaseSync(s.snapshot);
  source.exec(`INSERT INTO registry_entry_state (id, seeded_through, baseline_status) VALUES (1, '2026-11-20', 'ready');
    INSERT INTO registry_deeds (eik, outcome, fetched_at)
      VALUES ('999000001', 'ok', '2026-11-20'), ('999000002', 'ok', '2026-11-20');
    WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 2500)
    INSERT INTO persons (id, name) SELECT printf('person:fixture:%04d', n), 'Лице Тест' FROM ids;
    INSERT INTO person_registry_links
      SELECT id, printf('%064x', CAST(substr(id,-4) AS INTEGER)), 'fixture', '', '2026-11-20' FROM persons;`);
  source.close();

  const live = new DatabaseSync(':memory:');
  t.after(() => live.close());
  await build(s, { liveRead: (sql) => live.prepare(sql).all() });
  s.apply('unverify', "DELETE FROM data_version; DELETE FROM rebuild_state WHERE stage='verify';");
  live.exec(`CREATE TABLE registry_deeds (eik TEXT PRIMARY KEY, outcome TEXT);
    CREATE TABLE person_registry_links (registry_indent TEXT NOT NULL);
    INSERT INTO registry_deeds VALUES ('999000001', 'ok');`);
  const setLiveIndents = (kept, extra) => {
    live.exec(`DELETE FROM person_registry_links;
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < ${kept})
      INSERT INTO person_registry_links SELECT printf('%064x', n) FROM ids;
      WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < ${extra})
      INSERT INTO person_registry_links SELECT printf('%064x', 3000 + n) FROM ids;`);
  };
  const run = slotRun(s, { runId: 'verify', readLive: (sql) => live.prepare(sql).all() });

  // 21 missing out of 2500 (0.84%, under 1%) still rejects because tolerance is capped at 20.
  setLiveIndents(2479, 21);
  await assert.rejects(runRebuild({ verify: true }, run.ops), {
    constructor: SlotVerdict,
    message:
      'sigma-test is missing 0 live registry deed(s) (0 absent, 0 unread) and 21 live person-registry link indent(s) (built 2500 vs live 2500, allowed 20).',
  });
  assert.deepEqual(diffs.at(-1), {
    event: 'verify_registry_diff',
    slot: 'sigma-test',
    liveOkDeeds: 1,
    builtOkDeeds: 2,
    absent: 0,
    unread: 0,
    liveIndents: 2500,
    builtIndents: 2500,
    missingIndents: 21,
    allowedMissing: 20,
  });
  assert.deepEqual(s.stamp(), []);

  // 20 missing out of 2500 hits the cap exactly and passes.
  setLiveIndents(2480, 20);
  await runRebuild({ verify: true }, run.ops);
  assert.deepEqual(diffs.at(-1), {
    event: 'verify_registry_diff',
    slot: 'sigma-test',
    liveOkDeeds: 1,
    builtOkDeeds: 2,
    absent: 0,
    unread: 0,
    liveIndents: 2500,
    builtIndents: 2500,
    missingIndents: 20,
    allowedMissing: 20,
  });
  assert.equal(s.stamp().length, 1);
});

test('a live registry query failure propagates as a failed read', async (t) => {
  const s = builtSlot(t);
  const live = new DatabaseSync(':memory:');
  t.after(() => live.close());
  live.exec('CREATE TABLE registry_deeds (eik TEXT PRIMARY KEY);');
  const readLive = (sql) => live.prepare(sql).all();
  await build(s);
  const run = slotRun(s, { runId: 'verify', readLive });
  await assert.rejects(
    runRebuild({ verify: true }, run.ops),
    (error) => !(error instanceof SlotVerdict) && /no such column: outcome/.test(error.message),
  );
});

test('the second extraction links the person from a name-search deed and the final catch-up settles ownership', async (t) => {
  const s = builtSlot(t);
  const winner = '999000101';
  const discovered = '999000102';
  const owner = '999000103';
  const municipality = '999000104';
  const indent = 'e'.repeat(64);
  const name = 'Аврам Тестов Измисленов';
  const company = 'ДОГОНВАНЕ ТЕСТ ООД';
  const corporateOwner = 'СОБСТВЕНИК ТЕСТ ООД';
  const municipalityName = 'Община Тестова';
  const raw = join(s.dir, 'raw');
  const staging = join(s.dir, 'staging');
  mkdirSync(join(raw, '2025'), { recursive: true });
  writeFileSync(join(raw, '.corpus-complete.json'), '{}');
  writeFileSync(
    join(raw, '2025/list.xml'),
    `<root><MainCategory><Category Name="Годишни"><Institution Name="Ведомство Тест">
    <Person><Name>${name}</Name><Position><Name>Директор</Name>
    <Declaration><xmlFile>test.xml</xmlFile></Declaration></Position></Person>
    </Institution></Category></MainCategory></root>`,
  );
  writeFileSync(
    join(raw, '2025/test.xml'),
    `<PublicPerson><Personal><Name>${name}</Name><Work>Ведомство Тест</Work></Personal>
    <DeclarationData><Year>2025</Year><DeclarationType>Annualy</DeclarationType></DeclarationData>
    <Tables><Table Num="10" Declared="True" Description="Дялове в дружества с ограничена отговорност">
    <Row><Cell Num="4" Description="Наименование на дружеството">${company}</Cell>
    <Cell Num="7" Description="Име собствено бащино фамилно">${name}</Cell></Row></Table></Tables>
    </PublicPerson>`,
  );
  const source = new DatabaseSync(s.snapshot);
  source.exec(`UPDATE bidders SET eik_normalized = '${winner}', eik_valid = 1;
    INSERT INTO tenders (id, source_id, title, authority_id, procedure_type)
      VALUES ('t:test', 't:test', 'Тест', 'auth:test', 'открита');
    INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, contract_number, amount_eur)
      VALUES ('c:test', 't:test', 'bidder:test', 100, 'EUR', '2024-01-01', '1', 100);`);
  source.close();
  const register = (db) => {
    db.exec(`INSERT INTO registry_deeds (eik, name, outcome, fetched_at)
        VALUES ('${winner}', 'ТЕСТ ГРУП ЕООД', 'ok', '2026-11-20');
      INSERT INTO registry_identity_snapshots VALUES ('${winner}', 'test-hash', '2026-11-20');
      INSERT INTO registry_company_history VALUES ('${winner}', '[]', 'test-hash', '2026-11-20');
      INSERT INTO registry_roles (eik, sub_uic, field_ident, role, subject_kind, subject_id,
        subject_name, entry_number, added_on)
        VALUES ('${winner}', '0000', '00230', 'sole_owner', 'entity', '${discovered}', '${company}',
          '1', '2020-01-01');
      INSERT INTO registry_entry_state (id, seeded_through, baseline_status)
        VALUES (1, '2026-11-20', 'building');`);
    return [winner];
  };
  const subject = (Name, Indent, IndentType) => ({ Name, Indent, IndentType });
  const field = (fieldIdent, element, value) => ({
    fieldIdent,
    element,
    value,
    operation: 'Add',
    entryNumber: '20200101100000',
    actionDate: '2020-01-01T10:00:00',
    entryDate: '2020-01-01T10:00:00',
  });
  const deed = (uic, name, fields) => {
    const body = {
      uic,
      name,
      legalForm: 'OOD',
      status: 'N',
      subDeeds: [{ subUic: '0000', subUicType: 'MainCircumstances', status: 'A', fields }],
    };
    return { status: 'ok', deed: { deed: body, deedActualState: body } };
  };
  const calls = [];
  const phases = [];
  const catchUp = async (path, slotName, apply, args) => {
    const extendBaseline = args.includes('--extend-baseline');
    phases.push(extendBaseline ? 'final catch-up' : 'pass 2');
    const db = new DatabaseSync(path);
    try {
      if (extendBaseline)
        assert.equal(
          db
            .prepare('SELECT declaration_id FROM registry_requested_companies WHERE eik = ?')
            .get(owner)?.declaration_id,
          `ownership:${discovered}`,
        );
      else
        assert.equal(
          db.prepare('SELECT COUNT(*) AS n FROM registry_requested_companies').get().n,
          0,
        );
      await importRegistry(
        d1FromSqlite(db),
        {
          searchCompanyName: async (key) => {
            assert.equal(key, 'ДОГОНВАНЕ ТЕСТ');
            return { total: 1, pagesRead: 1, outcome: 'found', eiks: [discovered] };
          },
          deed: async (eik) => {
            calls.push(eik);
            if (eik === discovered)
              return deed(eik, company, [
                field('00070', 'Managers', {
                  Manager: [{ RecordID: '1', Person: subject(name, indent, 'EGN') }],
                }),
                field('00190', 'Partners', {
                  Partner: [
                    { RecordID: '2', Subject: subject(municipalityName, municipality, 'UIC') },
                    { RecordID: '3', Subject: subject(corporateOwner, owner, 'UIC') },
                  ],
                }),
              ]);
            assert.equal(eik, owner);
            return deed(eik, corporateOwner, [
              field('00230', 'SoleCapitalOwner', {
                RecordID: '1',
                Subject: subject(municipalityName, municipality, 'UIC'),
              }),
            ]);
          },
        },
        {
          runId: 'r',
          extendBaseline,
          searchPaceMs: 0,
          onSearchBatch: slotFlusher(slotName, db, apply).searches,
        },
      );
    } finally {
      db.close();
    }
  };
  let baseline;
  const runDeclarations = (work, initial, args) => {
    const isDecide = args.includes('--from') && !args.includes('--until');
    phases.push(initial ? 'candidates' : isDecide ? 'decide and audit' : 'extract and candidates');
    const baselinePath = join(work, 'person-before.json');
    const output = execFileSync(
      process.execPath,
      [...args.filter((a) => a !== '--r2'), ...(initial ? ['--from', 'snapshot'] : [])],
      { env: { ...process.env, CACBG_RAW: raw, CACBG_STAGING: staging, CACBG_CORPUS_URL: '' } },
    ).toString();
    const filing = JSON.parse(readFileSync(join(staging, 'filings.jsonl'), 'utf8'));
    if (initial) {
      baseline = readFileSync(baselinePath, 'utf8');
      assert.deepEqual(filing.identityEvidence, []);
    } else if (!isDecide) {
      assert.deepEqual(args.slice(-4), ['--from', 'extract', '--until', 'candidates']);
      assert.equal(readFileSync(baselinePath, 'utf8'), baseline);
      assert.equal(filing.identityEvidence[0]?.registryIndent, indent);
      assert.match(output, /declarations_parse_cache.*"restored":1,"parsed":0/);
    } else {
      assert.deepEqual(args.slice(-2), ['--from', 'decide']);
      assert.match(output, /declarations_job_complete/);
    }
  };
  const run = slotRun(
    { ...s, runDeclarations },
    {
      runId: 'r',
      register,
      catchUp,
      afterSql: (label) => {
        if (label === 'declarations') phases.push('public ownership');
        if (label === 'search') phases.push('search');
      },
    },
  );
  await runRebuild({}, run.ops);
  assert.deepEqual(phases, [
    'candidates',
    'pass 2',
    'public ownership',
    'extract and candidates',
    'final catch-up',
    'public ownership',
    'extract and candidates',
    'decide and audit',
    'search',
  ]);
  assert.deepEqual(calls, [discovered, owner]);
  assert.equal(
    s.slot.prepare('SELECT registry_indent FROM person_registry_links').get()?.registry_indent,
    indent,
  );
  assert.equal(
    s.slot.prepare('SELECT outcome FROM registry_deeds WHERE eik = ?').get(owner)?.outcome,
    'ok',
  );
  assert.equal(
    s.slot
      .prepare('SELECT declaration_id FROM registry_requested_companies WHERE eik = ?')
      .get(owner)?.declaration_id,
    `ownership:${discovered}`,
    'read public-ownership parent stays in registry_requested_companies',
  );
  assert.deepEqual(
    s.slot
      .prepare('SELECT eik FROM public_owned_eik ORDER BY eik')
      .all()
      .map((r) => r.eik),
    [winner, discovered, owner],
  );
  for (const table of ['bidders', 'company_totals'])
    assert.equal(
      s.slot.prepare(`SELECT ownership_kind FROM ${table}`).get()?.ownership_kind,
      'municipal',
    );
  assert.equal(s.stamp().length, 1);
});

test('a build stopped after any stage serves the same rows as one that never stopped', async (t) => {
  const whole = builtSlot(t);
  await runRebuild(
    {},
    slotRun(whole, { runId: 'run-a', register: registerOnePerson, catchUp: acceptBaseline }).ops,
  );
  const expected = served(whole);
  assert.ok(expected.registry_persons.length, 'the whole build serves the person');
  for (const stopAfter of ['prepare', 'import', 'registry', 'local'])
    for (const [label, flags, runId] of [
      ['retry', {}, 'run-a'],
      ['resume', { resume: true }, 'run-b'],
    ]) {
      const s = builtSlot(t);
      const run = (id, extra) =>
        slotRun(s, { runId: id, register: registerOnePerson, catchUp: acceptBaseline, ...extra });
      await assert.rejects(runRebuild({}, run('run-a', { stopAfter }).ops), /stopped after/);
      await runRebuild(flags, run(runId).ops);
      assert.deepEqual(served(s), expected, `a ${label} after ${stopAfter}`);
      assert.equal(s.slot.prepare(PERSON_SQL).get(TEST_INDENT)?.name, TEST_PERSON);
      assert.deepEqual(uncounted(s), [], `a ${label} after ${stopAfter} counts every table`);
    }
});

for (const [mode, resume, knownOwner] of [
  ['clean', false, false],
  ['resumed', true, false],
  ['clean with a known owner', false, true],
  ['resumed with a known owner', true, true],
]) {
  test(`declaration and public-ownership requests reach the native catch-up on a ${mode} build`, async (t) => {
    const declared = '000000020';
    const owner = '000000021';
    const discovered = '000000024';
    const scope = ['decl:2024:test.xml', 'decl:2023:test.xml'];
    const expectedRequests = [
      [declared, scope[1]],
      [declared, scope[0]],
      [owner, `ownership:${TEST_EIK}`],
    ];
    const requests = (db) =>
      db
        .prepare('SELECT eik, declaration_id FROM registry_requested_companies ORDER BY 1, 2')
        .all()
        .map((r) => [r.eik, r.declaration_id]);
    const nameRequests = (db) =>
      db
        .prepare(
          'SELECT name_key, declaration_id, declared_name FROM registry_requested_names ORDER BY 1',
        )
        .all()
        .map((r) => [r.name_key, r.declaration_id, r.declared_name]);
    const expectedNames = [
      ['ТЕСТ ГРУП', scope[0], 'ТЕСТ ГРУП ЕООД'],
      ['ТЕСТ ДЯЛ', scope[0], '2 дружествени дяла на „ТЕСТ-ДЯЛ“ ООД, прехвърлени'],
      ['ТЕСТ КАПИТАЛ', scope[0], 'ТЕСТ КАПИТАЛ'],
      ['ТЕСТ ТЪРГОВЕЦ', scope[0], 'ЕТ ТЕСТ ТЪРГОВЕЦ'],
    ];
    const s = builtSlot(t);
    const source = new DatabaseSync(s.snapshot);
    source.exec(`UPDATE bidders SET eik_normalized = '${TEST_EIK}', eik_valid = 1;
      INSERT INTO tenders (id, source_id, title, authority_id, procedure_type)
        VALUES ('t:test', 't:test', 'Тест', 'auth:test', 'открита');
      INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, contract_number, amount_eur)
        VALUES ('c:test', 't:test', 'bidder:test', 100, 'EUR', '2024-01-01', '1', 100);`);
    source.close();
    const staging = join(s.dir, 'staging');
    mkdirSync(staging);
    const filing = {
      person: 'Декларант Тестов Примеров',
      institution: 'Ведомство Тест',
      folder: '2024',
      xmlFile: 'test.xml',
      template: 'interests',
      year: '2024',
      sourceHash: createHash('sha256').update('fixture declaration').digest('hex'),
    };
    const filings = JSON.stringify(filing) + '\n';
    writeFileSync(join(staging, 'filings.jsonl'), filings);
    writeFileSync(
      join(staging, 'holdings.jsonl'),
      [
        {
          entity: 'ТЕСТ ГРУП ЕООД',
          kind: 'management',
          holderRelation: 'self',
          detail: 'управител',
        },
        { entity: 'ТЕСТ КАПИТАЛ', kind: 'shares', holderRelation: 'related' },
        { entity: 'ТЕСТ КАПИТАЛ', kind: 'shares', holderRelation: 'related' },
        { entity: '2 дружествени дяла на „ТЕСТ-ДЯЛ“ ООД, прехвърлени', kind: 'participation' },
        { entity: 'ЕТ ТЕСТ ТЪРГОВЕЦ', kind: 'sole_trader' },
        { entity: 'няма', kind: 'shares' },
        { entity: '12345', kind: 'shares' },
        { entity: 'Х', kind: 'shares' },
        { entity: '«»', kind: 'participation' },
        { entity: 'Ж'.repeat(201), kind: 'shares' },
        { entity: 'ТЕСТ ПАРЦЕЛ', kind: 'property' },
      ]
        .map((h) => JSON.stringify({ ...filing, timing: 'current', ...h }))
        .join('\n') + '\n',
    );
    writeFileSync(join(staging, 'source-groups.jsonl'), '');
    writeFileSync(
      join(staging, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 8,
        identityRules: IDENTITY_RULES_VERSION,
        filingsHash: createHash('sha256').update(filings).digest('hex'),
        sourceGroupsHash: createHash('sha256').digest('hex'),
      }),
    );
    writeFileSync(
      join(staging, 'registry-requests.jsonl'),
      [scope[0], scope[0], scope[1]]
        .map((declarationId) =>
          JSON.stringify({ eik: declared, declarationId, declaredName: 'ДЕКЛАРИРАНО ТЕСТ ООД' }),
        )
        .join('\n'),
    );
    const register = (db) => {
      const eiks = registerOnePerson(db);
      db.exec(`INSERT INTO registry_identity_snapshots VALUES ('${TEST_EIK}', 'h', '2026-11-20');
        INSERT INTO registry_company_history VALUES ('${TEST_EIK}', '[]', 'h', '2026-11-20');
        INSERT INTO registry_roles (eik, sub_uic, field_ident, role, subject_kind, subject_id,
          subject_name, share, entry_number, added_on) VALUES
          ('${TEST_EIK}', '0000', '00190', 'partner', 'entity', '000000023', 'Община Тестова', '100', '1', '2020-01-01'),
          ('${TEST_EIK}', '0000', '00190', 'partner', 'entity', '${owner}', 'СЪДРУЖНИК ТЕСТ ООД', '900', '1', '2020-01-01');`);
      return eiks;
    };
    const declarations = (work, initial, args) => {
      const dbPath = join(work, 'backfill.sqlite');
      const candidates = args.includes('--until');
      if (initial) {
        const db = new DatabaseSync(dbPath);
        db.exec(`INSERT INTO persons (id, name) VALUES ('person:prior', 'Предишен Тестов Примеров');
          INSERT INTO registry_requested_companies VALUES ('000000022', 'decl:old', 'СТАРО ТЕСТ ООД');
          INSERT INTO registry_requested_names VALUES ('ТЕСТ СТАРО', 'decl:old', 'ТЕСТ СТАРО ООД');`);
        db.close();
      }
      execFileSync(
        process.execPath,
        [
          'scripts/related-persons-job.mjs',
          '--work-dir',
          work,
          '--from',
          candidates ? 'candidates' : 'decide',
          '--until',
          candidates ? 'candidates' : 'load',
        ],
        { env: { ...process.env, CACBG_STAGING: staging } },
      );
      if (!candidates) {
        const verdicts = new DatabaseSync(join(work, 'verdicts.sqlite'), { readOnly: true });
        try {
          assert.equal(verdicts.prepare('SELECT eik FROM verdicts').get()?.eik, TEST_EIK);
        } finally {
          verdicts.close();
        }
      }
    };
    const calls = [];
    const catchUp = async (path, slotName, apply) => {
      assert.equal(slotName, 'sigma-test');
      const db = new DatabaseSync(path);
      try {
        assert.equal(db.prepare('SELECT id FROM persons').get().id, 'person:prior');
        assert.deepEqual(nameRequests(db), expectedNames);
        const flush = slotFlusher(slotName, db, apply);
        const read = await importRegistry(
          d1FromSqlite(db),
          {
            searchCompanyName: async (key) =>
              key === 'ТЕСТ КАПИТАЛ'
                ? { total: 1, pagesRead: 1, outcome: 'found', eiks: [discovered] }
                : { total: 0, pagesRead: 1, outcome: 'empty', eiks: [] },
            deed: async (eik) => {
              calls.push(eik);
              if (knownOwner && eik === owner) {
                const body = {
                  uic: owner,
                  name: 'СЪДРУЖНИК ТЕСТ ООД',
                  status: 'N',
                  guid: 'test-guid',
                  legalForm: 'EOOD',
                  subDeeds: [
                    {
                      subUic: '0000',
                      subUicType: 'MainCircumstances',
                      status: 'A',
                      fields: [
                        {
                          fieldIdent: '00230',
                          element: 'SoleCapitalOwner',
                          operation: 'Add',
                          entryNumber: '20200101100000',
                          actionDate: '2020-01-01T10:00:00',
                          entryDate: '2020-01-01T10:00:00',
                          value: {
                            RecordID: '1',
                            Subject: {
                              Name: 'Община Тестова',
                              Indent: '000000023',
                              IndentType: 'UIC',
                            },
                          },
                        },
                      ],
                    },
                  ],
                };
                return { status: 'ok', deed: { deed: body, deedActualState: body } };
              }
              return { status: 'absent' };
            },
          },
          {
            runId: 'run-build',
            now: () => new Date('2026-11-20T01:00:00Z'),
            searchPaceMs: 0,
            onSearchBatch: flush.searches,
          },
        );
        assert.equal(
          read,
          3,
          'EIK, company name, and owner requests reach catch-up before baseline acceptance',
        );
        assert.deepEqual(requests(db), expectedRequests);
      } finally {
        db.close();
      }
    };
    if (resume) {
      const stopped = slotRun(s, { runId: 'run-old', stopAfter: 'registry', register });
      await assert.rejects(runRebuild({}, stopped.ops), /stopped after registry/);
    }
    const run = slotRun(
      { ...s, runDeclarations: declarations },
      { runId: 'run-build', register, catchUp },
    );
    await runRebuild({ resume }, run.ops);
    assert.deepEqual(calls, [declared, owner, discovered]);
    assert.equal(run.ran.includes('registry'), !resume);
    // Read public-ownership parent deeds stay in registry_requested_companies even once settled.
    assert.deepEqual(requests(s.slot), expectedRequests);
    assert.deepEqual(nameRequests(s.slot), expectedNames);
    assert.deepEqual(
      s.slot
        .prepare('SELECT eik FROM registry_company_hits')
        .all()
        .map((r) => r.eik),
      [discovered],
    );
    assert.deepEqual(
      s.slot
        .prepare("SELECT eik FROM registry_deeds WHERE outcome='absent' ORDER BY eik")
        .all()
        .map((r) => r.eik),
      knownOwner ? [declared, discovered] : calls,
    );
    if (knownOwner) {
      assert.deepEqual(
        s.slot
          .prepare(
            'SELECT eik, ownership_kind FROM public_owned_eik WHERE eik IN (?, ?) ORDER BY eik',
          )
          .all(TEST_EIK, owner)
          .map((r) => [r.eik, r.ownership_kind]),
        [TEST_EIK, owner].sort().map((eik) => [eik, 'municipal']),
      );
      assert.equal(
        s.slot.prepare('SELECT ownership_kind FROM bidders WHERE id=?').get('bidder:test')
          .ownership_kind,
        'municipal',
      );
      assert.equal(
        s.slot
          .prepare('SELECT ownership_kind FROM company_totals WHERE bidder_id=?')
          .get('bidder:test').ownership_kind,
        'municipal',
      );
    }
    assert.equal(s.slot.prepare('SELECT name FROM persons').get().name, filing.person);
    assert.equal(s.stamp().length, 1);
  });
}

test('every table the build leaves is either taken by the slot or left out by name', async () => {
  // The build's own SQL on the served schema and the work staging, as the import and the local stages run
  // it: whatever tables it leaves behind must each be classified, or a real build would stop on them.
  const db = new DatabaseSync(':memory:');
  try {
    for (const file of readdirSync('packages/db/migrations')
      .filter((name) => name.endsWith('.sql'))
      .sort())
      db.exec(readFileSync(join('packages/db/migrations', file), 'utf8'));
    db.exec(readFileSync('scripts/work-staging-schema.sql', 'utf8'));
    const { PUBLIC_OWNERSHIP_SQL } = await import('../apps/etl/src/public-ownership.ts');
    for (const sql of [
      readFileSync('scripts/seed-authority-registers.sql', 'utf8'),
      readFileSync('scripts/normalize-raw.sql', 'utf8'),
      readFileSync('scripts/seed-state-owned.sql', 'utf8'),
      PUBLIC_OWNERSHIP_SQL.map((statement) => `${statement};`).join('\n'),
      ownershipStatements(readFileSync('scripts/refresh-slice.sql', 'utf8')),
      readFileSync('scripts/precompute.sql', 'utf8'),
      readFileSync('scripts/person-search-index.sql', 'utf8'),
    ])
      db.exec(sql);
    const left = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name);
    const staging = readFileSync('scripts/work-staging-schema.sql', 'utf8');
    const shipped = shippedTables(left, staging);
    for (const t of SHIPPED_UNMIGRATED.keys())
      assert.ok(shipped.includes(t), `${t} is left by the build and taken by the slot`);
    assert.deepEqual(
      [...SHIPPED_UNMIGRATED.keys()].filter((t) => migratedTables().has(t)),
      [],
      'a table a migration makes needs no entry in SHIPPED_UNMIGRATED',
    );
    for (const t of migratedTables())
      if (!NOT_SHIPPED.some(([pattern]) => pattern.test(t)))
        assert.ok(shipped.includes(t), `${t}, a served table, is taken by the slot`);
    assert.ok(!shipped.includes('contractor_identity') && !shipped.includes('raw_contracts'));
    assert.throws(
      () => shippedTables([...left, 'scratch_notes'], staging),
      /left scratch_notes in its snapshot/,
    );
  } finally {
    db.close();
  }
});

for (const [other, sql, message] of [
  [
    'authority registers',
    "UPDATE authority_registers SET as_of = '2020-01-01' WHERE register = 'hospitals'",
    /slot snapshot: refusing the authority registers.*hospitals \(unknown version\)/,
  ],
  [
    'registers behind its categories',
    "UPDATE authority_category_basis SET versions = 'hospitals 2020-01-01 1'",
    /slot snapshot: the authority categories came from other registers/,
  ],
]) {
  test(`a snapshot with other ${other} does not start its ship`, async (t) => {
    const s = builtSlot(t);
    const run = slotRun(s, { runId: 'run-a' });
    const ship = run.ops.ship;
    run.ops.ship = () => {
      const snapshot = new DatabaseSync(join(run.work, 'declarations', 'backfill.sqlite'));
      snapshot.exec(sql);
      snapshot.close();
      s.sent.length = 0;
      return ship();
    };
    await assert.rejects(runRebuild({}, run.ops), message);
    assert.deepEqual(s.sent, [], 'nothing went into the slot');
    assert.equal(s.receipts().ship, undefined);
  });

  test(`a slot with other ${other} is refused as soon as a resume has read it`, async (t) => {
    const s = builtSlot(t);
    await assert.rejects(runRebuild({}, slotRun(s, { runId: 'run-a', stopAfter: 'import' }).ops));
    s.slot.exec(sql);
    s.sent.length = 0;
    const next = slotRun(s, { runId: 'run-b' });
    await assert.rejects(runRebuild({ resume: true }, next.ops), message);
    assert.deepEqual(next.ran, ['rehydrate'], 'no later stage ran');
    assert.deepEqual(s.sent, [], 'nothing went into the slot');
  });
}

test('a table the build leaves without saying where it goes stops the build, naming it', async (t) => {
  const s = builtSlot(t);
  const snapshot = new DatabaseSync(s.snapshot);
  snapshot.exec("CREATE TABLE scratch_notes (note TEXT); INSERT INTO scratch_notes VALUES ('x');");
  snapshot.close();
  const run = slotRun(s, { runId: 'run-a' });
  await assert.rejects(runRebuild({}, run.ops), /left scratch_notes in its snapshot/);
  assert.deepEqual(run.ran, ['prepare', 'import']);
  assert.deepEqual(Object.keys(s.receipts()), ['prepare'], 'the import never finished');
});

test('a slot whose register baseline was never accepted is refused, once, before it gets a version', async (t) => {
  // The register read, the catch-up pass that accepts its baseline did not finish.
  const s = builtSlot(t);
  const run = slotRun(s, { runId: 'run-a', register: registerOnePerson });
  const refused = await runRebuild({}, run.ops).catch((error) => error);
  assert.match(refused.message, /baseline building, not accepted.*build it again without resume/);
  assert.ok(verdictEvent(refused), 'a verdict: no new attempt verifies it again');
  assert.deepEqual(run.ran, ['prepare', 'import', 'registry', 'local', 'ship']);
  assert.deepEqual(s.stamp(), [], 'no version');
  assert.ok(!('verify' in s.receipts()), 'no verification receipt');

  // Without the cursor row at all, the same.
  s.slot.exec('DELETE FROM registry_entry_state');
  const counts = JSON.parse(
    s.slot.prepare("SELECT detail FROM rebuild_state WHERE stage='ship'").get().detail,
  );
  counts.counts.registry_entry_state = 0;
  s.slot
    .prepare("UPDATE rebuild_state SET detail = ? WHERE stage='ship'")
    .run(JSON.stringify(counts));
  await assert.rejects(
    runRebuild({ verify: true }, slotRun(s, { runId: 'run-a' }).ops),
    /baseline missing, not accepted/,
  );
  assert.deepEqual(s.stamp(), []);
});

test('verification rejects a ready baseline that skipped eligible declaration and ownership requests', async (t) => {
  const s = builtSlot(t);
  const db = new DatabaseSync(s.snapshot);
  registerOnePerson(db);
  db.exec(`UPDATE registry_entry_state SET baseline_status = 'ready';
    INSERT INTO registry_deeds (eik, outcome, fetched_at) VALUES ('000000020', 'absent', '2026-11-20');
    INSERT INTO registry_requested_companies VALUES
      ('${TEST_EIK}', 'decl:test', 'ТЕСТ ГРУП ЕООД'),
      ('000000020', 'decl:test', 'ЛИПСВАЩО ТЕСТ ООД'),
      ('0000000000000', 'decl:test', 'КЛОН ТЕСТ ООД'),
      ('000000021', 'ownership:${TEST_EIK}', 'ПОСЛЕДВАЩО ТЕСТ ООД'),
      ('000000022', 'decl:test', 'ПРОПУСНАТО ТЕСТ ООД'),
      ('000000022', 'decl:another', 'ПРОПУСНАТО ТЕСТ ООД');`);
  db.close();
  await assert.rejects(build(s), /2 requested company EIK\(s\) with no registry lookup/);
  assert.deepEqual(s.stamp(), []);
  assert.deepEqual(s.receipts(), { ship: 'run-build' });

  const completed = new DatabaseSync(s.snapshot);
  completed.exec(
    `INSERT INTO registry_deeds (eik, outcome, fetched_at) VALUES
      ('000000021', 'absent', '2026-11-20'), ('000000022', 'absent', '2026-11-20');`,
  );
  completed.close();
  await build(s);
  assert.equal(s.stamp().length, 1, 'an explicit source absence resolves the missed lookup');
});

test('a resume over a register written without its people is refused before it gets a version', async (t) => {
  // The build stopped after the registry stage, and its batches carried the roles without the people (a
  // build by earlier code). The resume skips the stage on its receipt; nothing later reads those people.
  const s = builtSlot(t);
  const run = (id, extra) =>
    slotRun(s, { runId: id, register: registerOnePerson, catchUp: acceptBaseline, ...extra });
  await assert.rejects(
    runRebuild({}, run('run-a', { stopAfter: 'registry' }).ops),
    /stopped after/,
  );
  s.slot.exec('DELETE FROM registry_persons');
  const resumed = run('run-b');
  const refused = await runRebuild({ resume: true }, resumed.ops).catch((error) => error);
  assert.match(
    refused.message,
    /holds 1 person\(s\) with a role in the register and no name.*build it again without resume/,
  );
  assert.ok(verdictEvent(refused), 'a verdict: no new attempt verifies it again');
  assert.ok(!resumed.ran.includes('registry'), 'the stage was skipped on its receipt');
  assert.deepEqual(s.stamp(), [], 'no version');
  assert.ok(!('verify' in s.receipts()), 'no verification receipt');
});

test('a slot with no register at all needs no baseline', async (t) => {
  // Nothing asked of the register, nothing read: the cursors alone, the baseline still open. The local
  // build carries them into the snapshot the ship takes whole.
  const open = (db) => {
    db.exec(`INSERT INTO registry_entry_state (id, seeded_through, baseline_status)
      VALUES (1, '2026-11-20', 'building')`);
    return [];
  };
  const s = builtSlot(t);
  await runRebuild({}, slotRun(s, { runId: 'run-a', register: open }).ops);
  assert.equal(
    s.slot.prepare('SELECT baseline_status FROM registry_entry_state').get().baseline_status,
    'building',
  );
  assert.equal(s.stamp().length, 1, 'verified and stamped');

  // One queued company is a register asked for: no longer "no register".
  const asked = builtSlot(t);
  const queued = (db) => {
    db.exec(`INSERT INTO registry_queue (eik, reason, queued_at)
      VALUES ('${TEST_EIK}', 'new', '2026-11-20T00:00:00Z')`);
    return open(db);
  };
  await assert.rejects(
    runRebuild({}, slotRun(asked, { runId: 'run-a', register: queued }).ops),
    /baseline building, not accepted/,
  );
  assert.deepEqual(asked.stamp(), []);
});

test('the runbook picks a registry-only person with a page from the built slot', async (t) => {
  const s = builtSlot(t);
  await runRebuild(
    {},
    slotRun(s, { runId: 'run-a', register: registerOnePerson, catchUp: acceptBaseline }).ops,
  );
  const query = readFileSync('docs/runbooks/production-cutover.md', 'utf8').match(
    /--command "(SELECT lower\(p\.indent\) AS slug FROM registry_persons[^"]+)"/,
  )[1];
  // The person's company has a page only with contracts: the test corpus gives it none.
  assert.equal(s.slot.prepare(query).get(), undefined);
  s.slot.exec(`PRAGMA foreign_keys = OFF;
    INSERT INTO company_totals (bidder_id, name, kind, won_eur, contracts, authorities)
      VALUES ('eik:${TEST_EIK}', 'ТЕСТ ГРУП ЕООД', 'company', 1, 1, 1)`);
  assert.equal(s.slot.prepare(query).get()?.slug, TEST_INDENT);
  // A declarant the register identifies is not registry-only.
  s.slot.exec(
    `INSERT INTO person_registry_links VALUES ('p:1', '${TEST_INDENT}', 'k', 'e', '2026-11-20')`,
  );
  assert.equal(s.slot.prepare(query).get(), undefined);
});

test('hasPendingRegistryWork detects unread EIKs, unsearched/incomplete names, and unread hits', (t) => {
  const s = builtSlot(t);
  const run = (sql) => {
    const db = new DatabaseSync(s.snapshot);
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  };
  assert.equal(hasPendingRegistryWork(s.snapshot), false, 'empty snapshot has no pending work');

  // 1. Unread 9-digit requested company EIK (13-digit branch is ignored).
  run("INSERT INTO registry_requested_companies VALUES ('0000000000001', 'decl:1', 'КЛОН ТЕСТ');");
  assert.equal(hasPendingRegistryWork(s.snapshot), false, 'non-9-digit request ignored');
  run("INSERT INTO registry_requested_companies VALUES ('999000201', 'decl:1', 'ТЕСТ ЕИК ООД');");
  assert.equal(hasPendingRegistryWork(s.snapshot), true, 'unread 9-digit request is pending');
  run(
    "INSERT INTO registry_deeds (eik, outcome, fetched_at) VALUES ('999000201', 'absent', '2026-11-20');",
  );
  assert.equal(hasPendingRegistryWork(s.snapshot), false, 'absent deed settles EIK request');

  // 2. Unsearched or incomplete requested company name.
  run(
    "INSERT INTO registry_requested_names VALUES ('ТЕСТ НОВО ИМЕ', 'decl:1', 'ТЕСТ НОВО ИМЕ ООД');",
  );
  assert.equal(hasPendingRegistryWork(s.snapshot), true, 'unsearched requested name is pending');
  run(
    "INSERT INTO registry_company_searches VALUES ('ТЕСТ НОВО ИМЕ', '2026-11-20', 2, 1, 'incomplete');",
  );
  assert.equal(hasPendingRegistryWork(s.snapshot), true, 'incomplete name search is pending');
  run("UPDATE registry_company_searches SET outcome = 'found' WHERE name_key = 'ТЕСТ НОВО ИМЕ';");
  assert.equal(hasPendingRegistryWork(s.snapshot), false, 'complete search with no unread hits');

  // 3. Unread 9-digit hit for a currently requested name (non-9-digit hit ignored).
  run("INSERT INTO registry_company_hits VALUES ('ТЕСТ НОВО ИМЕ', '9990002020001');");
  assert.equal(hasPendingRegistryWork(s.snapshot), false, 'non-9-digit hit ignored');
  run("INSERT INTO registry_company_hits VALUES ('ТЕСТ НОВО ИМЕ', '999000202');");
  assert.equal(hasPendingRegistryWork(s.snapshot), true, 'unread 9-digit hit is pending');
  run(
    "INSERT INTO registry_deeds (eik, outcome, fetched_at) VALUES ('999000202', 'ok', '2026-11-20');",
  );
  assert.equal(hasPendingRegistryWork(s.snapshot), false, 'read hit clears pending work');
});

test('local declarations converge extract+candidates with bounded extend-baseline catch-ups before decide', async (t) => {
  // Case A: pass 0 introduces an unsearched name, pass 1 introduces an unread search hit, pass 2 converges.
  const s = builtSlot(t);
  const events = [];
  let extractPasses = 0;
  const run = slotRun(
    {
      ...s,
      runDeclarations: (work, initial, args) => {
        const db = new DatabaseSync(join(work, 'backfill.sqlite'));
        try {
          if (initial) {
            events.push('initial-candidates');
          } else if (args.includes('--until')) {
            extractPasses++;
            events.push(`extract-candidates-${extractPasses}`);
            if (extractPasses === 1) {
              db.exec(
                "INSERT INTO registry_requested_names VALUES ('ТЕСТ АЛИАС', 'decl:1', 'ТЕСТ АЛИАС ООД');",
              );
            } else if (extractPasses === 2) {
              db.exec("INSERT INTO registry_company_hits VALUES ('ТЕСТ АЛИАС', '999000301');");
            }
          } else {
            events.push('decide');
            assert.equal(
              hasPendingRegistryWork(join(work, 'backfill.sqlite')),
              false,
              'all pending registry work settled before decide',
            );
          }
        } finally {
          db.close();
        }
      },
    },
    {
      runId: 'converge',
      register: registerOnePerson,
      catchUp: async (dbPath, _slot, _apply, args) => {
        const extend = args.includes('--extend-baseline');
        events.push(extend ? 'catch-up-extend' : 'catch-up-initial');
        const db = new DatabaseSync(dbPath);
        try {
          if (!extend) {
            db.exec(
              "UPDATE registry_entry_state SET baseline_status = 'ready', baseline_completed_at = '2026-11-20T01:00:00Z'",
            );
          } else if (extractPasses === 1) {
            db.exec(
              "INSERT OR REPLACE INTO registry_company_searches VALUES ('ТЕСТ АЛИАС', '2026-11-20', 1, 1, 'found');",
            );
          } else if (extractPasses === 2) {
            db.exec(
              "INSERT OR REPLACE INTO registry_deeds (eik, outcome, fetched_at) VALUES ('999000301', 'ok', '2026-11-20');",
            );
          }
        } finally {
          db.close();
        }
      },
    },
  );
  await runRebuild({}, run.ops);
  assert.deepEqual(events, [
    'initial-candidates',
    'catch-up-initial',
    'extract-candidates-1',
    'catch-up-extend',
    'extract-candidates-2',
    'catch-up-extend',
    'extract-candidates-3',
    'decide',
  ]);

  // Case B: loop is bounded to 3 passes even if pending work never clears.
  const bounded = builtSlot(t);
  const boundedEvents = [];
  let n = 0;
  const boundedRun = slotRun(
    {
      ...bounded,
      runDeclarations: (work, initial, args) => {
        if (initial) {
          boundedEvents.push('initial-candidates');
          return;
        }
        if (args.includes('--until')) {
          n++;
          boundedEvents.push(`extract-candidates-${n}`);
          const db = new DatabaseSync(join(work, 'backfill.sqlite'));
          try {
            db.exec(
              `INSERT OR IGNORE INTO registry_requested_names VALUES ('ТЕСТ НЕИЗЧЕРПАЕМ ${n}', 'decl:1', 'ТЕСТ ${n}');`,
            );
          } finally {
            db.close();
          }
          return;
        }
        boundedEvents.push('decide');
      },
    },
    {
      runId: 'bounded',
      catchUp: async (_dbPath, _slot, _apply, args) => {
        boundedEvents.push(
          args.includes('--extend-baseline') ? 'catch-up-extend' : 'catch-up-initial',
        );
      },
    },
  );
  await boundedRun.ops.import();
  await boundedRun.ops.local(new Map());
  assert.deepEqual(boundedEvents, [
    'initial-candidates',
    'catch-up-initial',
    'extract-candidates-1',
    'catch-up-extend',
    'extract-candidates-2',
    'catch-up-extend',
    'extract-candidates-3',
    'catch-up-extend',
    'decide',
  ]);
});

test('advanceStageProgress and resetStageProgress maintain separate monotonic counters per stage', (t) => {
  resetStageProgress();
  t.after(() => resetStageProgress());

  assert.equal(advanceStageProgress('declarations'), 1);
  assert.equal(advanceStageProgress('declarations', 4), 5);
  assert.equal(advanceStageProgress('precompute'), 1);
  assert.equal(advanceStageProgress('declarations', 0), 6);
  assert.equal(advanceStageProgress('declarations', -3), 7);
  assert.equal(advanceStageProgress('declarations', Number.NaN), 8);
  assert.equal(advanceStageProgress('precompute', 2), 3);

  resetStageProgress();
  assert.equal(advanceStageProgress('declarations'), 1);
  assert.equal(advanceStageProgress('precompute'), 1);
});

test('consecutive step, sqlite, and fillSlot calls in the same stage emit strictly increasing progress', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rebuild-monotonic-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  resetStageProgress();
  let fakeNow = Date.now();
  const clock = t.mock.method(Date, 'now', () => (fakeNow += 6_000));
  const logged = [];
  t.mock.method(console, 'log', (line) => logged.push(line));
  const forwardedStdout = [];
  // `node --test` reports the results of this file in binary chunks on the same stream: swallowing them hides
  // the tests that finish meanwhile from the summary.
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (chunk, ...rest) => {
    if (typeof chunk !== 'string') return write(chunk, ...rest);
    forwardedStdout.push(chunk);
    return true;
  });
  t.mock.method(process.stderr, 'write', () => true);
  process.env.SIGMA_RUN_ID = 'test-monotonic';
  t.after(() => {
    clock.mock.restore();
    progress('__test_reset__', 0, undefined, true);
    resetStageProgress();
    delete process.env.SIGMA_RUN_ID;
  });

  const stageEvents = (stageName) =>
    logged
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter((e) => e?.event === 'declarations_progress' && e.stage === stageName)
      .map((e) => e.completed);

  // 1. Consecutive child spawns in the same stage (`declarations`) never reset back to 0.
  await step('declarations', [
    '-e',
    `console.log('substep-1'); console.log(JSON.stringify({ event: 'declarations_progress', stage: 'extract', completed: 1 }));`,
  ]);
  const afterFirstStep = stageEvents('declarations');
  assert.deepEqual(afterFirstStep, [1, 2, 3]);
  assert.ok(
    forwardedStdout.some((s) => s.includes('"event":"rebuild_detail"')),
    'child progress is forwarded as rebuild_detail',
  );

  await step('declarations', ['-e', `console.log('substep-2'); console.error('substep-2-err');`]);
  const afterSecondStep = stageEvents('declarations');
  assert.deepEqual(afterSecondStep, [1, 2, 3, 4, 5, 6]);

  // 2. Consecutive sqlite() runs in the same stage (`precompute`) stay strictly increasing.
  const sqlDb = join(dir, 'sql.sqlite');
  await sqlite(
    'precompute',
    sqlDb,
    `CREATE TABLE n1 AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 2000000)
     SELECT x FROM c;`,
  );
  const afterFirstSql = stageEvents('precompute');
  assert.ok(afterFirstSql.length >= 1, 'first sqlite run emitted progress');

  await sqlite(
    'precompute',
    sqlDb,
    `CREATE TABLE n2 AS WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 2000000)
     SELECT x FROM c;`,
  );
  const afterSecondSql = stageEvents('precompute');
  assert.ok(
    afterSecondSql.length > afterFirstSql.length,
    'second sqlite run emitted additional progress',
  );
  for (let i = 1; i < afterSecondSql.length; i++)
    assert.ok(
      afterSecondSql[i] > afterSecondSql[i - 1],
      `sqlite completed must strictly increase: ${afterSecondSql}`,
    );
  assert.ok(
    afterSecondSql[afterFirstSql.length] > afterFirstSql.at(-1),
    'second sqlite run continues above the first high-water mark',
  );

  // 3. Consecutive fillSlot() calls in the same stage (`ship`) advance monotonically by chunk row counts.
  const snap = join(dir, 'snap.sqlite');
  const db = new DatabaseSync(snap);
  db.exec(`CREATE TABLE parent (id INTEGER PRIMARY KEY);
    CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id));
    INSERT INTO parent VALUES (1), (2);
    INSERT INTO child VALUES (1, 1), (2, 1), (3, 2);`);
  db.close();

  const fillOpts = {
    label: 'ship',
    apply: () => {},
    read: () => [{}],
    served: new Set(['parent', 'child']),
  };
  fillSlot('sigma-test', snap, dir, fillOpts);
  assert.deepEqual(stageEvents('ship'), [2, 5]);
  fillSlot('sigma-test', snap, dir, fillOpts);
  assert.deepEqual(stageEvents('ship'), [2, 5, 7, 10]);

  // 4. Re-entering a stage via `stage(name)` preserves its high-water mark instead of resetting to 0.
  assert.equal(advanceStageProgress('verify', 5), 5);
  const ops = slotOps({
    target: { name: 'sigma-test', id: '00000000-0000-4000-8000-000000000001' },
    live: { name: 'sigma-live', id: '00000000-0000-4000-8000-000000000002' },
    runId: 'test-monotonic',
    commit: null,
    work: dir,
    today: '2026-11-29',
    apply: () => {},
    verifyRead: () => [],
    liveSleep: () => {},
  });
  await assert.rejects(() => ops.verify(), /holds no finished ship/);
  assert.deepEqual(stageEvents('verify'), [5]);
});

test('local slot build wires sync-eop-catalog with --from-dir and skip flags cleanly', async (t) => {
  assert.deepEqual(resolveEopCatalogOptions([], {}), {
    skipEopCatalog: false,
    eopCatalogDir: null,
  });
  assert.deepEqual(resolveEopCatalogOptions(['--skip-eop-catalog'], {}), {
    skipEopCatalog: true,
    eopCatalogDir: null,
  });
  assert.deepEqual(
    resolveEopCatalogOptions([], {
      SIGMA_SKIP_EOP_CATALOG: '1',
      SIGMA_EOP_CATALOG_DIR: ' /tmp/eop-snap ',
    }),
    {
      skipEopCatalog: true,
      eopCatalogDir: '/tmp/eop-snap',
    },
  );
  assert.deepEqual(buildEopCatalogStepArgs('/tmp/backfill.sqlite'), [
    'scripts/eop/sync-eop-catalog.mjs',
    '--db',
    '/tmp/backfill.sqlite',
  ]);
  assert.deepEqual(
    buildEopCatalogStepArgs('/tmp/backfill.sqlite', { eopCatalogDir: '/tmp/eop-snap' }),
    [
      'scripts/eop/sync-eop-catalog.mjs',
      '--db',
      '/tmp/backfill.sqlite',
      '--from-dir',
      '/tmp/eop-snap',
    ],
  );

  // Default full rebuild runs eop-catalog against the snapshot before ship
  const s1 = builtSlot(t);
  const r1 = slotRun(s1, { runId: 'run-eop-default' });
  await runRebuild({}, r1.ops);
  const eopSteps1 = r1.steps.filter((st) => st.name === 'eop-catalog');
  assert.equal(eopSteps1.length, 1);
  assert.equal(eopSteps1[0].script, 'scripts/eop/sync-eop-catalog.mjs');
  assert.ok(eopSteps1[0].args.includes('--db'));
  assert.ok(!eopSteps1[0].args.includes('--from-dir'));

  // With eopCatalogDir set, passes --from-dir for deterministic offline replay
  const s2 = builtSlot(t);
  const r2 = slotRun(s2, { runId: 'run-eop-dir', eopCatalogDir: '/tmp/eop-snap' });
  await runRebuild({}, r2.ops);
  const eopSteps2 = r2.steps.filter((st) => st.name === 'eop-catalog');
  assert.equal(eopSteps2.length, 1);
  assert.deepEqual(eopSteps2[0].args.slice(-2), ['--from-dir', '/tmp/eop-snap']);

  // With skipEopCatalog enabled, the stage is omitted cleanly
  const s3 = builtSlot(t);
  const r3 = slotRun(s3, { runId: 'run-eop-skip', skipEopCatalog: true });
  await runRebuild({}, r3.ops);
  assert.equal(r3.steps.filter((st) => st.name === 'eop-catalog').length, 0);
});
