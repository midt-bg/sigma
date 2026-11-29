import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileDigest } from './cacbg/build-proof.mjs';
import {
  assertD1TargetAuthorized,
  SHIP_TARGETS,
  resolveD1Name,
  insertStatements,
  chunkStatements,
  runShip,
  schemaFromRows,
  assertShippedCounts,
  readCountsWithRetry,
  readShippedCounts,
  chunkTables,
  READBACK_MAX_TABLES,
  sqlLiteral,
  sqlIdent,
  TABLES,
  WIPE_ORDER,
  stagedDropSql,
  swapSql,
  ShipYield,
  wranglerFileSender,
} from './ship-related-persons.mjs';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('sqlLiteral escapes quotes, strips NUL, and NULLs non-finite/absent', () => {
  assert.equal(sqlLiteral(null), 'NULL');
  assert.equal(sqlLiteral(undefined), 'NULL');
  assert.equal(sqlLiteral(42), '42');
  assert.equal(sqlLiteral(Infinity), 'NULL');
  assert.equal(sqlLiteral(NaN), 'NULL');
  assert.equal(sqlLiteral("Д'Артанян"), "'Д''Артанян'"); // single quote doubled — injection-safe
  assert.equal(sqlLiteral('a\x00b'), "'ab'"); // NUL stripped
  // boolean/bigint map to explicit SQL forms, never String(v) → 'true' / a mistyped literal (ydimitrof #226)
  assert.equal(sqlLiteral(true), '1');
  assert.equal(sqlLiteral(false), '0');
  assert.equal(sqlLiteral(9007199254740993n), '9007199254740993');
});

test('sqlIdent double-quotes and escapes identifiers', () => {
  assert.equal(sqlIdent('persons'), '"persons"');
  assert.equal(sqlIdent('we"ird'), '"we""ird"');
});

test('insertStatements builds a valid multi-row INSERT with escaped values', () => {
  const stmts = insertStatements(
    'persons',
    ['id', 'name'],
    [
      { id: 'person:a', name: 'Иван' },
      { id: 'person:b', name: "О'Брайън" },
    ],
  );
  assert.equal(stmts.length, 1);
  assert.match(stmts[0], /^INSERT INTO "persons" \("id", "name"\) VALUES\n/);
  assert.match(stmts[0], /\('person:a','Иван'\)/);
  assert.match(stmts[0], /\('person:b','О''Брайън'\)/); // escaped
  assert.match(stmts[0], /;\n$/);
});

test('insertStatements batches by row count (MAX_BATCH_ROWS)', () => {
  const rows = Array.from({ length: 900 }, (_, i) => ({ id: `p${i}`, name: `n${i}` }));
  const stmts = insertStatements('persons', ['id', 'name'], rows);
  // 900 rows / 400-row cap → 3 statements (400 + 400 + 100)
  assert.equal(stmts.length, 3);
  assert.ok(stmts.every((s) => s.startsWith('INSERT INTO "persons"')));
});

test('insertStatements yields nothing for empty columns or rows', () => {
  assert.deepEqual(insertStatements('persons', [], [{ id: 'x' }]), []);
  assert.deepEqual(insertStatements('persons', ['id'], []), []);
});

test('TABLES ships parents before children and covers the served related-persons schema', () => {
  // Suppressions are NOT a served table (ADR-0031) — they are applied at load, so nothing to ship here.
  assert.ok(!TABLES.includes('link_suppressions'), 'suppressions must not ship to prod');
  assert.equal(TABLES[0], 'persons'); // parent first, so children never reference a missing row
  for (const t of [
    'persons',
    'declarations',
    'declared_interests',
    'interest_links',
    'interest_link_authorities',
    'interest_link_evidence',
  ]) {
    assert.ok(TABLES.includes(t), `missing ${t}`);
  }
});

test('the evidence seal ships AFTER the links it references, and is wiped BEFORE them', () => {
  // D1 enforces foreign keys, so ordering is not cosmetic: inserting a seal before its link fails,
  // and deleting a link while a seal still references it fails the re-seed at interest_links.
  assert.ok(
    TABLES.indexOf('interest_link_evidence') > TABLES.indexOf('interest_links'),
    'a seal inserted before its link violates the FK',
  );
  assert.ok(
    WIPE_ORDER.indexOf('interest_link_evidence') < WIPE_ORDER.indexOf('interest_links'),
    'a link deleted while its seal survives violates the FK',
  );
});

test('every shipped table is wiped, and every wiped table is real', () => {
  // A table added to TABLES but forgotten in WIPE_ORDER accumulates stale rows on every re-ship —
  // the surface would then carry evidence for links that no longer exist.
  for (const t of TABLES) assert.ok(WIPE_ORDER.includes(t), `${t} ships but is never wiped`);
});

test('declarations shipments leave registry name search outcomes and hits in place', () => {
  for (const table of ['registry_company_searches', 'registry_company_hits']) {
    assert.ok(!TABLES.includes(table));
    assert.ok(!WIPE_ORDER.includes(table));
  }
});

test('--with-registry refuses protected remote targets and allows local and dev', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sigma-registry-ship-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workDb = join(dir, 'work.sqlite');
  const db = new DatabaseSync(workDb);
  try {
    const migrations = join(import.meta.dirname, '../packages/db/migrations');
    for (const file of readdirSync(migrations).sort())
      if (file.endsWith('.sql')) db.exec(readFileSync(join(migrations, file), 'utf8'));
  } finally {
    db.close();
  }
  writeFileSync(
    `${workDb}.audited.json`,
    JSON.stringify({ complete: true, sha256: await fileDigest(workDb) }),
  );

  const cases = [
    {
      name: 'production',
      shipEnv: 'production',
      d1Name: 'sigma-dev-test',
      remote: true,
      allowed: false,
    },
    { name: 'staging', shipEnv: 'staging', d1Name: 'sigma-dev-test', remote: true, allowed: false },
    { name: 'unknown', shipEnv: '', d1Name: 'sigma-dev-test', remote: true, allowed: false },
    ...[
      'sigma',
      'sigma-blue',
      'sigma-green',
      'sigma-stage',
      'sigma-stage-blue',
      'sigma-stage-green',
    ].map((d1Name) => ({ name: d1Name, shipEnv: 'dev', d1Name, remote: true, allowed: false })),
    { name: 'local', shipEnv: '', d1Name: '', remote: false, allowed: true },
    { name: 'remote-dev', shipEnv: 'dev', d1Name: 'sigma-dev-test', remote: true, allowed: true },
  ];
  for (const { name, shipEnv, d1Name, remote, allowed } of cases) {
    const emit = join(dir, name);
    // --emit exercises the CLI target guard and only writes SQL files.
    const result = spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, 'ship-related-persons.mjs'),
        '--work-db',
        workDb,
        '--with-registry',
        '--emit',
        emit,
        ...(remote ? ['--remote', '--yes'] : []),
      ],
      { env: { ...process.env, SIGMA_SHIP_ENV: shipEnv, SIGMA_D1_NAME: d1Name }, encoding: 'utf8' },
    );
    if (allowed) {
      assert.equal(result.status, 0, result.stderr);
      const files = readdirSync(emit);
      assert.ok(files.some((file) => file.endsWith('_prepare_registry_deeds.sql')));
      assert.ok(!files.some((file) => /registry_company_(searches|hits)/.test(file)));
    } else {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /--with-registry is only allowed for local or dev databases/);
      assert.equal(existsSync(emit), false);
    }
  }
});

test('assertD1TargetAuthorized: declared env + allowlisted name + (name↔id) before a remote wipe (T48)', () => {
  const ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const ok = {
    remote: true,
    shipEnv: 'production',
    d1Name: 'sigma-blue',
    expectedId: ID,
    resolvedId: ID,
    resolvedName: 'sigma-blue',
  };
  // --local (remote=false) is exempt — no durable blast radius, so any/absent env/ids pass.
  assert.doesNotThrow(() =>
    assertD1TargetAuthorized({
      remote: false,
      shipEnv: '',
      d1Name: 'sigma',
      expectedId: '',
      resolvedId: '',
    }),
  );
  // remote: declared env + allowlisted name + matching (name→id) pair is allowed.
  assert.doesNotThrow(() => assertD1TargetAuthorized(ok));
  // production is blue-green: the partner slot `sigma-green` is also allowed for env=production.
  assert.doesNotThrow(() =>
    assertD1TargetAuthorized({ ...ok, d1Name: 'sigma-green', resolvedName: 'sigma-green' }),
  );
  // missing / unknown declared env → cannot anchor authorization → refuse.
  assert.throws(() => assertD1TargetAuthorized({ ...ok, shipEnv: '' }), /SIGMA_SHIP_ENV must name/);
  assert.throws(
    () => assertD1TargetAuthorized({ ...ok, shipEnv: 'prod' }),
    /SIGMA_SHIP_ENV must name/,
  );
  // THE T48 CASE: a consistent-but-wrong pair (staging name + its own id) when PRODUCTION was declared — the
  // repo policy refuses it even though name and id agree with each other.
  assert.throws(
    () => assertD1TargetAuthorized({ ...ok, d1Name: 'sigma-stage', resolvedId: ID }),
    /not an allowed target for SIGMA_SHIP_ENV='production'/,
  );
  // THE MIRROR CASE (#226): BOTH real prod blue-green slots under a non-production declared env → refuse (meant
  // dev, wiped prod). Regression guard — a stale PRODUCTION_SLOTS previously omitted `sigma-blue`, so naming the
  // real prod slot from a dev run slipped past this denylist, collapsing two defenses (name + id) to one.
  assert.throws(
    () => assertD1TargetAuthorized({ ...ok, shipEnv: 'dev', d1Name: 'sigma-blue' }),
    /is a PRODUCTION slot but SIGMA_SHIP_ENV='dev'/,
  );
  assert.throws(
    () => assertD1TargetAuthorized({ ...ok, shipEnv: 'dev', d1Name: 'sigma-green' }),
    /is a PRODUCTION slot but SIGMA_SHIP_ENV='dev'/,
  );
  // no expected id → cannot verify → refuse.
  assert.throws(
    () => assertD1TargetAuthorized({ ...ok, expectedId: '' }),
    /SIGMA_D1_ID must be set/,
  );
  // name resolves to nothing (unknown/typo at Cloudflare) → refuse.
  assert.throws(
    () => assertD1TargetAuthorized({ ...ok, resolvedId: '' }),
    /could not resolve a database id/,
  );
  // name resolves to a DIFFERENT id than the Environment expects → refuse (the core wrong-target guard).
  assert.throws(
    () => assertD1TargetAuthorized({ ...ok, resolvedId: 'ffffffff-0000-0000-0000-000000000000' }),
    /D1 target mismatch/,
  );
  // a non-production env with its own (non-prod) name + matching id passes.
  assert.doesNotThrow(() =>
    assertD1TargetAuthorized({
      ...ok,
      shipEnv: 'staging',
      d1Name: 'sigma-stage',
      resolvedName: 'sigma-stage',
    }),
  );
  // THE RENDERED-CONFIG CASE: the deploy renders the config from SIGMA_D1_ID, so `wrangler d1 info <name>`
  // answers SIGMA_D1_ID itself and the id check above cannot fail. A staging run whose SIGMA_D1_ID fell back
  // to production's id is caught by the name Cloudflare gives that id.
  assert.throws(
    () =>
      assertD1TargetAuthorized({
        ...ok,
        shipEnv: 'staging',
        d1Name: 'sigma-stage-blue',
        resolvedName: 'sigma-green',
      }),
    /SIGMA_D1_ID aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee is the database 'sigma-green', not 'sigma-stage-blue'/,
  );
  assert.throws(
    () => assertD1TargetAuthorized({ ...ok, resolvedName: '' }),
    /is the database 'unknown', not 'sigma-blue'/,
  );
  assert.ok(SHIP_TARGETS.production.includes('sigma-blue'));
  assert.ok(SHIP_TARGETS.production.includes('sigma-green'));
  assert.ok(!SHIP_TARGETS.production.includes('sigma')); // there is no slot named `sigma` (#226)
});

test('resolveD1Name refuses the prod default on a remote ship but keeps it for --local', () => {
  // The prod-wipe footgun: --remote with an unset SIGMA_D1_NAME must NOT silently fall back to 'sigma'.
  assert.throws(
    () => resolveD1Name({ remote: true, envName: undefined }),
    /must be set for a --remote/,
  );
  assert.throws(() => resolveD1Name({ remote: true, envName: '' }), /must be set for a --remote/);
  assert.equal(resolveD1Name({ remote: true, envName: 'sigma-stage' }), 'sigma-stage'); // explicit is fine
  assert.equal(resolveD1Name({ remote: false, envName: undefined }), 'sigma'); // --local has no blast radius
});

test('related_persons_internal (relative-name PII) is NOT shipped to the served D1', () => {
  // No served query reads it; shipping PII we never surface is a latent exposure. It stays in the
  // build/work DB only. If a real read path is ever added, ship it deliberately and revisit anonymization.
  assert.ok(!TABLES.includes('related_persons_internal'));
});

// The first full-corpus ship put 516k rows through in one hour, p90 batch 18.2s, and the database then
// returned „internal error" for hours. Chunking bounds what a single request carries; these lock the
// boundaries so a refactor cannot quietly restore the one-request-per-table shape.
test('chunkStatements splits into request-sized groups and preserves order', () => {
  const stmts = Array.from({ length: 7 }, (_, i) => `S${i};`);
  assert.deepEqual(chunkStatements(stmts, 3), [
    ['S0;', 'S1;', 'S2;'],
    ['S3;', 'S4;', 'S5;'],
    ['S6;'],
  ]);
  assert.deepEqual(chunkStatements(stmts, 100), [stmts], 'fits in one request');
  assert.deepEqual(chunkStatements([], 3), [], 'nothing to ship, nothing to send');
});

test('chunkStatements refuses a non-positive size rather than looping forever', () => {
  assert.throws(() => chunkStatements(['a'], 0), /positive integer/);
  assert.throws(() => chunkStatements(['a'], -1), /positive integer/);
  assert.throws(() => chunkStatements(['a'], 1.5), /positive integer/);
});

// The ship wipes, then writes over SEVERAL requests with no cross-request transaction. Before this, a
// failure part-way exited 0 and the surface silently served a partial corpus — while the READ path
// (EOP hydrate) already refused on a row-count mismatch. Same standard on the destructive side.
test('assertShippedCounts passes when the target holds exactly what was shipped', () => {
  assert.doesNotThrow(() =>
    assertShippedCounts({ persons: 3, interest_links: 2 }, { persons: 3, interest_links: 2 }),
  );
});

// ── readCountsWithRetry — a flaky live readback must not become a false verdict ──────────────────────
// The readback is `wrangler d1 execute --remote --json`, a network call that intermittently times out.
// When it did, the run FAILED over data that had actually shipped, and skipped the reindex behind it
// (runs 32775600033, 33207492181). These pin: transient failures retry, real drift passes through.
const RC_TABLES = ['persons', 'interest_links'];

test('readCountsWithRetry returns the answer once a transient failure clears', () => {
  let calls = 0;
  const attempt = () => {
    calls += 1;
    if (calls < 3) throw new Error('Command failed: wrangler d1 execute (timeout)');
    return { persons: 3, interest_links: 2 };
  };
  const out = readCountsWithRetry(attempt, RC_TABLES, { attempts: 4, sleep: () => {} });
  assert.deepEqual(out, { persons: 3, interest_links: 2 });
  assert.equal(calls, 3, 'it must keep trying, not give up on the first throw');
});

test('readCountsWithRetry retries an INCOMPLETE answer (a table missing), not just a throw', () => {
  let calls = 0;
  const attempt = () => {
    calls += 1;
    return calls < 2 ? { persons: 3 } : { persons: 3, interest_links: 2 }; // interest_links missing first
  };
  const out = readCountsWithRetry(attempt, RC_TABLES, { attempts: 3, sleep: () => {} });
  assert.deepEqual(out, { persons: 3, interest_links: 2 });
  assert.equal(calls, 2);
});

test('readCountsWithRetry returns {} after exhausting attempts — the guard still fails closed', () => {
  let calls = 0;
  const attempt = () => {
    calls += 1;
    throw new Error('sustained failure');
  };
  const out = readCountsWithRetry(attempt, RC_TABLES, { attempts: 3, sleep: () => {} });
  assert.deepEqual(out, {}, 'a genuinely unreadable target yields {} so assertShippedCounts fails');
  assert.equal(calls, 3, 'it must exhaust exactly the budget');
});

test('readCountsWithRetry does NOT retry a COMPLETE answer that disagrees — real drift passes through', () => {
  let calls = 0;
  const attempt = () => {
    calls += 1;
    return { persons: 3, interest_links: 0 }; // a real partial ship: 0 is a number, a complete answer
  };
  const out = readCountsWithRetry(attempt, RC_TABLES, { attempts: 4, sleep: () => {} });
  assert.deepEqual(out, { persons: 3, interest_links: 0 });
  assert.equal(calls, 1, 'a complete answer must be returned immediately, drift or not');
});

test('readCountsWithRetry backs off between attempts', () => {
  const waits = [];
  let calls = 0;
  const attempt = () => {
    calls += 1;
    if (calls < 3) throw new Error('transient');
    return { persons: 1, interest_links: 1 };
  };
  readCountsWithRetry(attempt, RC_TABLES, { attempts: 4, sleep: (ms) => waits.push(ms) });
  assert.deepEqual(
    waits,
    [2000, 4000],
    'linear backoff before attempts 2 and 3, none before the first',
  );
});

test('readCountsWithRetry does NOT back off after the FINAL failed attempt', () => {
  // The exhaustion path: 3 attempts, all failing, must sleep only BETWEEN them (before 2 and 3), never
  // after the last — a trailing sleep burns 6s before returning {} for nothing. The success-path backoff
  // test above cannot see this; only a fully-failing run does.
  const waits = [];
  const attempt = () => {
    throw new Error('sustained failure');
  };
  readCountsWithRetry(attempt, RC_TABLES, { attempts: 3, sleep: (ms) => waits.push(ms) });
  assert.deepEqual(waits, [2000, 4000], 'two sleeps for three attempts, none trailing the last');
});

test('readCountsWithRetry retries a NON-FINITE cell (NaN / string / null), not just a missing table', () => {
  // A present-but-malformed cell is what `typeof x === "number"` let slip: `typeof NaN === "number"` is
  // true, so a NaN (from a non-numeric wrangler cell) was accepted as an answer instead of retried. Each
  // of these must be treated as an incomplete answer — a row count is a non-negative integer or nothing.
  for (const bad of [Number.NaN, '2', null, 2.5, -1, Infinity]) {
    let calls = 0;
    const attempt = () => {
      calls += 1;
      return calls < 2 ? { persons: 3, interest_links: bad } : { persons: 3, interest_links: 2 };
    };
    const out = readCountsWithRetry(attempt, RC_TABLES, { attempts: 3, sleep: () => {} });
    assert.deepEqual(out, { persons: 3, interest_links: 2 }, `retried past ${String(bad)}`);
    assert.equal(calls, 2, `a non-finite ${String(bad)} must not count as an answer`);
  }
});

test('readCountsWithRetry defaults to 4 attempts (not 1) when none is given', () => {
  // Pins the default budget: a mutant lowering it to 1 would give up after the first throw and return {}.
  let calls = 0;
  const attempt = () => {
    calls += 1;
    if (calls < 4) throw new Error('transient');
    return { persons: 1, interest_links: 1 };
  };
  const out = readCountsWithRetry(attempt, RC_TABLES, { sleep: () => {} }); // no `attempts`
  assert.deepEqual(out, { persons: 1, interest_links: 1 });
  assert.equal(calls, 4, 'the default budget must be 4, so it recovers on the fourth try');
});

test('readCountsWithRetry treats a degenerate `attempts` as the default 4, never 0 or forever', () => {
  // 0 / negative / NaN / fraction would make ZERO attempts (return {} having never read); Infinity would
  // loop forever. All must fall back to 4 — so a persistent failure terminates at exactly 4 reads.
  for (const bad of [0, -3, Number.NaN, 2.5, Infinity]) {
    let calls = 0;
    const attempt = () => {
      calls += 1;
      throw new Error('sustained failure');
    };
    const out = readCountsWithRetry(attempt, RC_TABLES, { attempts: bad, sleep: () => {} });
    assert.deepEqual(out, {}, `degenerate ${String(bad)} still fails closed`);
    assert.equal(calls, 4, `degenerate ${String(bad)} must run exactly the default 4 attempts`);
  }
});

test('readCountsWithRetry uses a REAL sleep by default — the backoff must fire in production', () => {
  // Finding 1's regression guard. Every other test injects a no-op sleep, so a mutant reverting the
  // default `sleep = sleepSync` back to `() => {}` would slip past them all. With no sleep injected, one
  // transient failure must cost a real ~2s backoff before the recovering read — proof the default blocks.
  let calls = 0;
  const attempt = () => {
    calls += 1;
    if (calls < 2) throw new Error('transient');
    return { persons: 1, interest_links: 1 };
  };
  const started = Date.now();
  const out = readCountsWithRetry(attempt, RC_TABLES); // no options at all → real sleepSync, 4 attempts
  const elapsed = Date.now() - started;
  assert.deepEqual(out, { persons: 1, interest_links: 1 });
  assert.ok(elapsed >= 1900, `expected a real ~2s backoff, waited only ${elapsed}ms`);
});

// ── readShippedCounts — the PRODUCTION wiring, not just the helper in isolation ──────────────────────
// Codex flagged that the tests exercised readCountsWithRetry directly but nothing pinned that
// readShippedCounts actually wraps its wrangler read in that retry with a real backoff. The `deps` seam
// injects a fake reader + recording sleep so these run without touching wrangler.
const RS_EXPECTED = { persons: 3, interest_links: 2 };

test('readShippedCounts wraps the read in a retry with real backoff — not a one-shot', () => {
  // Kills the mutant that reverts readShippedCounts to a single wrangler call: a one-shot would return the
  // first (failing) read; the wiring must retry past two transient failures and forward the 2s/4s schedule.
  const waits = [];
  let calls = 0;
  const readOnce = () => {
    calls += 1;
    if (calls < 3) throw new Error('Command failed: wrangler d1 execute (timeout)');
    return { persons: 3, interest_links: 2 };
  };
  const out = readShippedCounts('sigma-db', true, RS_EXPECTED, {
    readOnce,
    sleep: (ms) => waits.push(ms),
  });
  assert.deepEqual(out, { persons: 3, interest_links: 2 });
  assert.equal(calls, 3, 'readShippedCounts must retry the read, not call it once');
  assert.deepEqual(waits, [2000, 4000], 'and forward the real linear backoff');
});

test('readShippedCounts inherits the default 4-attempt budget', () => {
  // No `attempts` in deps → the helper default (4) must apply through the wiring, so it recovers on the 4th.
  let calls = 0;
  const readOnce = () => {
    calls += 1;
    if (calls < 4) throw new Error('transient');
    return { persons: 3, interest_links: 2 };
  };
  const out = readShippedCounts('sigma-db', true, RS_EXPECTED, { readOnce, sleep: () => {} });
  assert.deepEqual(out, { persons: 3, interest_links: 2 });
  assert.equal(calls, 4);
});

// ── the readback must fit the LOCAL engine's compound-SELECT cap ────────────────────────────────────
// The six shipped tables went out as one six-term UNION ALL. Remote D1 allows 500 terms; the local
// runtime (workerd) allows 5 — measured: 5 answer, 6 return `too many terms in compound SELECT`. So a
// local ship read back as „target has no answer" for every table, over data that had just shipped, and
// the run died before the reindex. These pin the split that keeps every query under the cap.
const SHIP_TABLES = [
  'persons',
  'declarations',
  'declared_interests',
  'interest_links',
  'interest_link_evidence',
  'interest_link_authorities',
];
const SHIP_EXPECTED = Object.fromEntries(SHIP_TABLES.map((t, i) => [t, i + 1]));

test('chunkTables never emits a group wider than the cap, and loses no table', () => {
  for (const n of [1, 4, 5, 6, 9]) {
    const tables = SHIP_TABLES.concat(Array.from({ length: 9 }, (_, i) => `t${i}`)).slice(0, n);
    const groups = chunkTables(tables);
    assert.ok(
      groups.every((g) => g.length <= READBACK_MAX_TABLES),
      `a group exceeded ${READBACK_MAX_TABLES} for n=${n}`,
    );
    assert.deepEqual(groups.flat(), tables, `chunking dropped or reordered a table for n=${n}`);
  }
});

test('readShippedCounts asks in chunks under the cap — never one six-table query', () => {
  // The actual regression. A six-term readback is precisely what the local engine refuses.
  const asked = [];
  const readOnce = (group) => {
    asked.push(group);
    return Object.fromEntries(group.map((t) => [t, SHIP_EXPECTED[t]]));
  };
  const out = readShippedCounts('sigma', false, SHIP_EXPECTED, { readOnce, sleep: () => {} });
  assert.ok(asked.length > 1, 'six tables must not be read in a single query');
  assert.ok(
    asked.every((g) => g.length <= READBACK_MAX_TABLES),
    `a readback asked for more than ${READBACK_MAX_TABLES} tables at once`,
  );
  // Merged across chunks, the answer is still the whole picture — so the guard sees every table.
  assert.deepEqual(out, SHIP_EXPECTED);
  assert.deepEqual(
    asked.flat(),
    SHIP_TABLES,
    'every shipped table must be asked about exactly once',
  );
});

test('a chunk that never answers leaves ITS tables unanswered — the guard still fails closed', () => {
  // Splitting must not soften the verdict: the tables in a dead chunk have to stay missing, so
  // assertShippedCounts reports them rather than passing a partial ship.
  const readOnce = (group) => {
    if (group.includes('interest_link_evidence')) throw new Error('wrangler timeout');
    return Object.fromEntries(group.map((t) => [t, SHIP_EXPECTED[t]]));
  };
  const out = readShippedCounts('sigma', false, SHIP_EXPECTED, {
    readOnce,
    sleep: () => {},
    attempts: 2,
  });
  assert.equal(out.persons, 1, 'a healthy chunk must still report');
  assert.ok(!('interest_link_evidence' in out), 'a dead chunk must not invent an answer');
  assert.throws(
    () => assertShippedCounts(SHIP_EXPECTED, out),
    /interest_link_evidence: shipped 5, target has no answer/,
  );
});

test('a REMOTE readback is chunked too — both engines cap compound SELECT at 5', () => {
  // An earlier revision kept remote on one query, assuming only workerd capped compound SELECT. Measured
  // against a staging database, the remote rejects six terms exactly like the local one — which is why
  // the scheduled ship had been failing verification ever since the sixth table landed. Pinning this
  // stops the „remote is different" assumption from coming back.
  const asked = [];
  const readOnce = (group) => {
    asked.push(group);
    return Object.fromEntries(group.map((t) => [t, SHIP_EXPECTED[t]]));
  };
  const out = readShippedCounts('sigma-stage-green', true, SHIP_EXPECTED, {
    readOnce,
    sleep: () => {},
  });
  assert.ok(
    asked.length > 1,
    'the remote path must split too — six terms are rejected there as well',
  );
  assert.ok(
    asked.every((g) => g.length <= READBACK_MAX_TABLES),
    `a remote readback asked for more than ${READBACK_MAX_TABLES} tables at once`,
  );
  assert.deepEqual(
    asked.flat(),
    SHIP_TABLES,
    'every shipped table must be asked about exactly once',
  );
  assert.deepEqual(out, SHIP_EXPECTED);
});

test('a chunk cannot answer for a table outside its own group', () => {
  // readCountsWithRetry checks the group but returns the reader's whole object. If a merge copied that
  // wholesale, a reader answering beyond its group could pre-seed a count for a table whose own group
  // later dies — and the guard would verify a table nobody actually read. Fail-closed must not depend
  // on the reader being well-behaved.
  const readOnce = (group) => {
    if (group.includes('persons')) return SHIP_EXPECTED; // over-answers: every table, not just its own
    throw new Error('wrangler timeout'); // ...and every later group dies
  };
  const out = readShippedCounts('sigma', false, SHIP_EXPECTED, {
    readOnce,
    sleep: () => {},
    attempts: 2,
  });
  for (const t of SHIP_TABLES.slice(READBACK_MAX_TABLES)) {
    assert.ok(!(t in out), `${t} was answered by another group's reader`);
  }
  assert.throws(() => assertShippedCounts(SHIP_EXPECTED, out), /target has no answer/);
});

test('an INHERITED count never stands in for one the target did not report', () => {
  // The last hole in „fails closed unconditionally": both the completeness check and the merge used a
  // bare lookup / `in`, which walk the prototype chain. With Object.prototype carrying the expected
  // numbers, a group that exhausted to {} still „had" every count — and verification passed over a
  // target that answered for nothing. Own properties only, in the reader, the merge AND the guard.
  const polluted = [];
  try {
    for (const t of SHIP_TABLES) {
      Object.defineProperty(Object.prototype, t, {
        value: SHIP_EXPECTED[t],
        configurable: true,
        enumerable: false,
        writable: true,
      });
      polluted.push(t);
    }
    const readOnce = () => {
      throw new Error('wrangler timeout'); // every group dies; nothing is ever really read
    };
    const out = readShippedCounts('sigma', false, SHIP_EXPECTED, {
      readOnce,
      sleep: () => {},
      attempts: 2,
    });
    for (const t of SHIP_TABLES) {
      assert.ok(!Object.hasOwn(out, t), `${t} was fabricated from the prototype`);
    }
    assert.throws(
      () => assertShippedCounts(SHIP_EXPECTED, out),
      /target has no answer/,
      'the guard must not read counts through a prototype either',
    );
  } finally {
    for (const t of polluted) delete Object.prototype[t];
  }
});

test('an INHERITED count is not a complete answer — the reader must own what it reports', () => {
  // Covers the completeness check specifically (the test above only exercises the merge, because its
  // reader always throws). Here the reader RETURNS an object whose counts live on the prototype: `in`
  // and a bare lookup would call that a complete answer and hand it straight back.
  const polluted = [];
  try {
    for (const t of SHIP_TABLES) {
      Object.defineProperty(Object.prototype, t, {
        value: SHIP_EXPECTED[t],
        configurable: true,
        enumerable: false,
        writable: true,
      });
      polluted.push(t);
    }
    // ONE chunk's worth of tables, deliberately: with two chunks the reader is called twice anyway and
    // a call count could not tell „retried" apart from „second group".
    const oneChunk = Object.fromEntries(
      SHIP_TABLES.slice(0, READBACK_MAX_TABLES).map((t) => [t, SHIP_EXPECTED[t]]),
    );
    let calls = 0;
    const readOnce = () => {
      calls += 1;
      return {}; // owns nothing; every expected key is only inherited
    };
    const out = readShippedCounts('sigma', false, oneChunk, {
      readOnce,
      sleep: () => {},
      attempts: 3,
    });
    assert.equal(calls, 3, 'an answer owning nothing must be retried to exhaustion, not accepted');
    for (const t of Object.keys(oneChunk)) {
      assert.ok(!Object.hasOwn(out, t), `${t} came from the prototype`);
    }
    assert.throws(() => assertShippedCounts(oneChunk, out), /target has no answer/);
  } finally {
    for (const t of polluted) delete Object.prototype[t];
  }
});

test('a polluted prototype SETTER cannot seed counts for a chunk that never answered', () => {
  // The accumulator itself was the last hole: `counts[t] = …` invokes an inherited setter, so writing a
  // healthy chunk's count could define own values for tables in a chunk that later died.
  const victim = SHIP_TABLES[SHIP_TABLES.length - 1];
  let installed = false;
  try {
    Object.defineProperty(Object.prototype, SHIP_TABLES[0], {
      configurable: true,
      enumerable: false,
      set(v) {
        // A healthy write smuggles in a count for a table nobody read.
        Object.defineProperty(this, victim, {
          value: SHIP_EXPECTED[victim],
          enumerable: true,
          configurable: true,
          writable: true,
        });
        Object.defineProperty(this, SHIP_TABLES[0], {
          value: v,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      },
      get() {
        return undefined;
      },
    });
    installed = true;
    const readOnce = (group) => {
      if (group.includes(victim)) throw new Error('wrangler timeout');
      return Object.fromEntries(group.map((t) => [t, SHIP_EXPECTED[t]]));
    };
    const out = readShippedCounts('sigma', false, SHIP_EXPECTED, {
      readOnce,
      sleep: () => {},
      attempts: 2,
    });
    assert.ok(!Object.hasOwn(out, victim), `${victim} was seeded by a prototype setter`);
    assert.throws(() => assertShippedCounts(SHIP_EXPECTED, out), /target has no answer/);
  } finally {
    if (installed) delete Object.prototype[SHIP_TABLES[0]];
  }
});

test('a full six-table readback still verifies clean when every chunk answers', () => {
  // The happy path across the split: chunking is invisible to the caller.
  const readOnce = (group) => Object.fromEntries(group.map((t) => [t, SHIP_EXPECTED[t]]));
  const out = readShippedCounts('sigma', false, SHIP_EXPECTED, { readOnce, sleep: () => {} });
  assert.doesNotThrow(() => assertShippedCounts(SHIP_EXPECTED, out));
});

test('readShippedCounts short-circuits to {} when nothing was expected', () => {
  // No numeric expectations → no tables to read → no wrangler call at all.
  let calls = 0;
  const readOnce = () => {
    calls += 1;
    return {};
  };
  const out = readShippedCounts('sigma-db', true, {}, { readOnce, sleep: () => {} });
  assert.deepEqual(out, {});
  assert.equal(calls, 0, 'an empty expectation must never touch the reader');
});

test('assertShippedCounts fails on a short table and names the numbers', () => {
  assert.throws(
    () => assertShippedCounts({ persons: 3, interest_links: 2 }, { persons: 3, interest_links: 1 }),
    (e) =>
      /interest_links: shipped 2, target has 1/.test(e.message) &&
      /verification FAILED/.test(e.message),
  );
});

test('assertShippedCounts fails closed when the read-back returned nothing', () => {
  assert.throws(
    () => assertShippedCounts({ persons: 3 }, {}),
    /persons: shipped 3, target has no answer/,
  );
});

test('assertShippedCounts ignores tables the ship skipped as absent', () => {
  assert.doesNotThrow(() =>
    assertShippedCounts({ persons: 1, gone: 'absent (skipped)' }, { persons: 1 }),
  );
});

// These drive the REAL ship path, not the helpers in isolation. That distinction is the whole point:
// with the previous shape — helpers unit-tested, main() calling them — reverting the call site to one
// request per table, and deleting the verification line outright, BOTH left the suite fully green.
const shipHarness = (over = {}) => {
  const calls = [];
  const naps = [];
  const source = over.source ?? {
    persons: { rowCount: 5, statements: ['A;', 'B;', 'C;', 'D;', 'E;'] },
    declarations: { rowCount: 1, statements: ['F;'] },
  };
  const opts = {
    tables: over.tables ?? ['persons', 'declarations'],
    readTable: (t) => source[t] ?? null,
    readSchema:
      over.readSchema ??
      ((ts) =>
        Object.fromEntries(ts.map((t) => [t, { sql: `CREATE TABLE ${t}(id)`, indexes: [] }]))),
    apply: (name, sql) => calls.push([name, sql]),
    sleep: (ms) => naps.push(ms),
    readCounts: over.readCounts ?? ((expected) => ({ ...expected })),
    maxStatements: over.maxStatements ?? 2,
    paceMs: 500,
  };
  return { calls, naps, opts, run: () => runShip(opts) };
};

test('runShip uploads staging before the swap and paces every request', () => {
  const h = shipHarness();
  assert.deepEqual(h.run(), { persons: 5, declarations: 1 });
  const names = h.calls.map(([name]) => name);
  assert.equal(names[0], 'clear_staging');
  assert.equal(names[1], 'prepare_persons');
  assert.equal(names.at(-1), 'publish');
  assert.ok(names.indexOf('publish') > names.indexOf('declarations.0'));
  assert.ok(!names.includes('0_wipe'));
  assert.equal(h.naps.length, h.calls.length - 1);
});

test('runShip refuses a target that lacks a shipped table before any request', () => {
  const h = shipHarness({ readSchema: () => ({}) });
  assert.throws(() => h.run(), /target lacks table persons/);
  assert.equal(h.calls.length, 0);
});

test('the swap preserves the live tables on a short staging table or a foreign-key failure', () => {
  for (const failure of ['short', 'foreign-key']) {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`PRAGMA foreign_keys=ON;
        CREATE TABLE persons(id PRIMARY KEY);
        CREATE TABLE declarations(id PRIMARY KEY,person_id REFERENCES persons(id));
        INSERT INTO persons VALUES(1); INSERT INTO declarations VALUES(1,1);`);
      assert.throws(
        () =>
          runShip({
            tables: ['persons', 'declarations'],
            wipeTables: ['declarations', 'persons'],
            paceMs: 0,
            sleep() {},
            readCounts: (x) => x,
            readSchema: (tables) =>
              schemaFromRows(
                db.prepare('SELECT type, tbl_name, sql FROM sqlite_master').all(),
                tables,
              ),
            readTable(table) {
              return {
                rowCount: 1,
                statements: [
                  table === 'persons'
                    ? 'INSERT INTO "persons" VALUES(2);'
                    : `INSERT INTO "declarations" VALUES(2,${failure === 'foreign-key' ? 999 : 2});`,
                ],
              };
            },
            apply(label, sql) {
              if (label === 'publish' && failure === 'short')
                db.exec('DELETE FROM rp_next_declarations');
              db.exec(sql);
            },
          }),
        failure === 'short' ? /incomplete_staging/ : /FOREIGN KEY/,
      );
      assert.equal(db.prepare('SELECT id FROM persons').get().id, 1);
      assert.equal(db.prepare('SELECT person_id FROM declarations').get().person_id, 1);
    } finally {
      db.close();
    }
  }
});

test('the swap moves whole generations: children follow their parents and the replaced one stays', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE persons(id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE declarations(id INTEGER PRIMARY KEY,person_id REFERENCES persons(id));
      CREATE INDEX idx_declarations_person ON declarations(person_id);
      INSERT INTO persons VALUES(1,'old'); INSERT INTO declarations VALUES(1,1);`);
    const rows = {
      persons: [{ id: 2, name: 'new' }],
      declarations: [{ id: 2, person_id: 2 }],
    };
    const ship = () =>
      runShip({
        tables: Object.keys(rows),
        wipeTables: ['declarations', 'persons'],
        paceMs: 0,
        sleep() {},
        maxStatements: 5,
        readCounts: (expected) =>
          Object.fromEntries(
            Object.keys(expected).map((t) => [
              t,
              db.prepare(`SELECT count(*) n FROM "${t}"`).get().n,
            ]),
          ),
        readSchema: (tables) =>
          schemaFromRows(db.prepare('SELECT type, tbl_name, sql FROM sqlite_master').all(), tables),
        readTable(table) {
          const columns = db
            .prepare(`PRAGMA table_info("${table}")`)
            .all()
            .map((c) => c.name);
          return {
            rowCount: rows[table].length,
            statements: insertStatements(table, columns, rows[table]),
          };
        },
        apply(_label, sql) {
          db.exec(sql);
        },
      });
    ship();
    assert.deepEqual(
      db
        .prepare('SELECT * FROM declarations')
        .all()
        .map((r) => ({ ...r })),
      rows.declarations,
    );
    assert.equal(db.prepare('SELECT name FROM rp_prev_persons').get().name, 'old');
    const ddl = Object.fromEntries(
      db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type='table'")
        .all()
        .map((r) => [r.name, r.sql]),
    );
    assert.match(ddl.declarations, /REFERENCES "?persons"?\(id\)/);
    assert.match(ddl.rp_prev_declarations, /REFERENCES "rp_prev_persons"\(id\)/);
    assert.equal(
      db.prepare("SELECT tbl_name FROM sqlite_master WHERE name='idx_declarations_person'").get()
        .tbl_name,
      'declarations',
    );
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    ship(); // a second publication replaces the previous generation without a name clash
    assert.equal(db.prepare('SELECT name FROM rp_prev_persons').get().name, 'new');
  } finally {
    db.close();
  }
});

test('runShip verifies what landed — a short table fails the run', () => {
  const h = shipHarness({ readCounts: (expected) => ({ ...expected, persons: 4 }) });
  assert.throws(() => h.run(), /ship verification FAILED[\s\S]*persons: shipped 5, target has 4/);
});

test('runShip fails the run when the read-back itself could not answer', () => {
  const h = shipHarness({ readCounts: () => ({}) });
  assert.throws(() => h.run(), /no answer/);
});

test('a swallowing prototype setter cannot drop a table out of the verification', () => {
  // The summary is what the guard compares against. It was built with `summary[table] = …`, so an
  // inherited setter that accepts the write without defining an own property left NO entry — and
  // Object.entries then skipped that table in both the expected set and the readback. A shipped table
  // would simply never be verified: a pass with nothing checked, which is the worst possible „green".
  let installed = false;
  try {
    Object.defineProperty(Object.prototype, 'declarations', {
      configurable: true,
      enumerable: false,
      set() {
        /* swallow: no own property is ever defined */
      },
      get() {
        return undefined;
      },
    });
    installed = true;
    const h = shipHarness({ tables: ['persons', 'declarations'] });
    const summary = h.run();
    assert.ok(
      Object.hasOwn(summary, 'declarations'),
      'the shipped table vanished from the summary the guard verifies',
    );
  } finally {
    if (installed) delete Object.prototype.declarations;
  }
});

test('runShip refuses a missing source table before any request', () => {
  const h = shipHarness({ tables: ['persons', 'declarations', 'ghost'] });
  assert.throws(() => h.run(), /missing ghost/);
  assert.equal(h.calls.length, 0);
});

test('leftover staging tables are dropped children first, so a parent drop never trips a staged foreign key', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE rp_next_persons(id PRIMARY KEY);
    CREATE TABLE rp_next_declarations(id PRIMARY KEY, person_id REFERENCES rp_next_persons(id));
    INSERT INTO rp_next_persons VALUES(1); INSERT INTO rp_next_declarations VALUES(1,1);`);
  db.exec(stagedDropSql(['persons', 'declarations'], ['declarations', 'persons']));
  assert.equal(
    db.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'rp_next_%'").get().n,
    0,
  );
});

test('runShip reports progress in a container run, so a long upload is not a stall', (t) => {
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  process.env.SIGMA_RUN_ID = 'test-run';
  t.after(() => delete process.env.SIGMA_RUN_ID);
  shipHarness().run();
  assert.deepEqual(JSON.parse(lines[0]), {
    event: 'declarations_progress',
    stage: 'publish',
    completed: 1,
  });
});

test('the publish receipt rides in the swap and makes a second attempt a no-op', () => {
  const schema = {
    persons: { sql: 'CREATE TABLE persons(id)', indexes: [] },
    declarations: { sql: 'CREATE TABLE declarations(id)', indexes: [] },
  };
  const reads = [
    { table: 'persons', rowCount: 1 },
    { table: 'declarations', rowCount: 0 },
  ];
  const sql = swapSql(schema, reads, ['declarations', 'persons'], 'run-42');
  const statements = sql.split('\n');
  // The receipt is written after the renames, inside the same batch.
  const receipt = statements.findIndex((line) => line.startsWith('INSERT INTO rp_generation'));
  const lastRename = statements.findLastIndex((line) => line.includes('RENAME TO "persons"'));
  assert.ok(receipt > lastRename && lastRename > 0);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS rp_generation/);
  assert.match(sql, /INSERT INTO rp_generation VALUES\('run-42'/);
  assert.ok(!swapSql(schema, reads, ['declarations', 'persons']).includes('rp_generation'));

  // A target already serving this run is left alone: no requests, no re-verification.
  const h = shipHarness();
  assert.deepEqual(runShip({ ...h.opts, runId: 'run-42', published: 'run-42' }), {});
  assert.equal(h.calls.length, 0);
});

test('a container stop between two requests yields instead of leaving half an upload', () => {
  const h = shipHarness();
  let sent = 0;
  assert.throws(
    () =>
      runShip({
        ...h.opts,
        apply: (name, sql) => {
          sent++;
          h.calls.push([name, sql]);
        },
        yielding: () => sent >= 3,
      }),
    ShipYield,
  );
  assert.equal(h.calls.length, 3);
  assert.ok(!h.calls.some(([name]) => name === 'publish'));
});

// The wrangler calls the sender makes, answered by a script: each --file and each --command in turn.
function scriptedWrangler(answers) {
  const calls = [];
  const exec = (cmd, args) => {
    assert.equal(cmd, 'wrangler');
    const kind = args.includes('--file') ? 'file' : 'command';
    calls.push(kind);
    const answer = answers[kind].shift();
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { exec, calls };
}
const failed = (stderr) =>
  Object.assign(new Error('Command failed: wrangler d1 execute'), { stderr });

test('a target without the receipt table holds no receipt: the file is sent again', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ship-sender-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = scriptedWrangler({
    file: [failed('D1_ERROR: 7009'), ''],
    command: [failed('✘ [ERROR] no such table: rp_receipt: SQLITE_ERROR')],
  });
  const send = wranglerFileSender({
    d1Name: 'sigma-test',
    remote: true,
    dir,
    cwd: dir,
    waitMs: () => 0,
    exec: w.exec,
    sleep: () => {},
  });
  t.mock.method(console, 'error', () => {});
  send('clear_staging', 'DROP TABLE IF EXISTS x;');
  assert.deepEqual(w.calls, ['file', 'command', 'file']);
  assert.deepEqual(readdirSync(dir), [], 'the file is removed afterwards');
});

test('a receipt read that fails for another reason stops the sender', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ship-sender-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = scriptedWrangler({
    file: [failed('Not currently importing anything')],
    command: [failed('fetch failed'), failed('fetch failed'), failed('fetch failed')],
  });
  const send = wranglerFileSender({
    d1Name: 'sigma-test',
    remote: true,
    dir,
    cwd: dir,
    waitMs: () => 0,
    exec: w.exec,
    sleep: () => {},
  });
  assert.throws(() => send('publish', 'SELECT 1;'), /cannot tell whether publish was applied/);
  assert.deepEqual(w.calls, ['file', 'command', 'command', 'command']);
});

test('a repeatable file is sent again when its receipt cannot be read, with the given environment', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ship-sender-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envs = [];
  const w = scriptedWrangler({
    file: [failed('Not currently importing anything'), ''],
    command: [failed('fetch failed'), failed('fetch failed'), failed('fetch failed')],
  });
  const send = wranglerFileSender({
    d1Name: 'sigma-test',
    remote: true,
    dir,
    cwd: dir,
    waitMs: () => 0,
    env: { MARK: 'job-env' },
    repeatable: true,
    exec: (cmd, args, opts) => {
      envs.push(opts.env?.MARK);
      return w.exec(cmd, args, opts);
    },
    sleep: () => {},
  });
  t.mock.method(console, 'error', () => {});
  send('reindex-officials-001', 'SELECT 1;');
  assert.deepEqual(w.calls, ['file', 'command', 'command', 'command', 'file']);
  assert.ok(
    envs.every((e) => e === 'job-env'),
    'wrangler runs with the job environment',
  );
});
