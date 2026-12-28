// The faults the tests must notice (#294). Each one either reached a pull request whose description called
// the behaviour covered, or removes a guard that stands before published data is replaced.
//
// `edits` is the exact change: `from` must be in the file once. `fails` names the tests that must go red and
// the beginning of the message they must fail with. When a test fails because an expected text is absent, the
// pattern also names what is there instead: any crash leaves that text absent. `passes` names a test that
// must stay green, which shows that the script still works and only the guarantee is gone.
// scripts/check-mutations.mjs runs the list, docs/review-testing.md describes how to extend it.

const SHIP = 'scripts/ship-related-persons.mjs';
const SHIP_E2E = 'scripts/ship-e2e.test.mjs';
const IMPORT = 'scripts/import.mjs';
const IMPORT_GUARD = 'scripts/import-guard.test.mjs';

export const MUTATIONS = [
  {
    id: 'ship-one-request-per-table',
    what: 'A whole table goes up as one request again, the shape that took the database down for hours.',
    edits: [
      {
        file: SHIP,
        from: 'chunkStatements(statements, maxStatements).forEach(',
        to: '[statements].forEach(',
      },
    ],
    runs: [
      {
        runner: 'node',
        test: SHIP_E2E,
        fails: [
          {
            name: 'a real ship run leaves the target holding exactly what the work DB held',
            message:
              /^interest_links must be chunked, got .*"prepare_interest_links\.sql","interest_links\.0\.sql","prepare_/,
          },
        ],
      },
    ],
  },
  {
    id: 'ship-without-verification',
    what: 'The counts read back from the target are never compared with what was sent.',
    edits: [
      {
        file: SHIP,
        from: '  assertShippedCounts(stagedCounts, readCounts(stagedCounts));\n',
        to: '',
      },
      { file: SHIP, from: '  assertShippedCounts(summary, readCounts(summary));\n', to: '' },
    ],
    runs: [
      {
        runner: 'node',
        test: SHIP_E2E,
        fails: [
          {
            name: 'a request that never landed fails the run',
            // Without the comparison the short table reaches the swap, where the staging guard stops it.
            message:
              /^The input did not match the regular expression \/ship verification FAILED\/[^]*CHECK constraint failed: incomplete_staging/,
          },
        ],
      },
      {
        runner: 'node',
        test: SHIP_E2E,
        fails: [
          {
            name: 'a read-back that answers with a non-number fails closed',
            message: /^an unanswered count must fail the run/,
          },
        ],
      },
    ],
  },
  {
    id: 'ship-bypasses-runship',
    what: 'main() writes the rows itself: no staging, no swap, no verification.',
    edits: [
      {
        file: SHIP,
        from: '    summary = runShip({\n',
        to: `    summary = (({ tables, readTable, apply }) => {
      const rows = {};
      for (const table of tables) {
        const { rowCount, statements } = readTable(table);
        apply(table, statements.join(''));
        rows[table] = rowCount;
      }
      return rows;
    })({
`,
      },
    ],
    runs: [
      {
        runner: 'node',
        test: SHIP_E2E,
        fails: [
          {
            name: 'a real ship run leaves the target holding exactly what the work DB held',
            message: /^persons did not land as built: the target has 2, the work DB 1\n/,
          },
        ],
      },
    ],
  },
  {
    id: 'ship-to-a-production-slot',
    what: 'Every file goes to a production database, whatever target was named.',
    edits: [
      {
        file: SHIP,
        from: `    : wranglerFileSender({
        d1Name,
        remote,
`,
        to: `    : wranglerFileSender({
        d1Name: PRODUCTION_SLOTS[0],
        remote: true,
`,
      },
    ],
    runs: [
      {
        runner: 'node',
        test: SHIP_E2E,
        fails: [
          {
            name: 'a real ship run leaves the target holding exactly what the work DB held',
            message: /^Expected values to be strictly deep-equal:[^]*'sigma-blue'/,
          },
        ],
      },
    ],
  },
  {
    id: 'import-guard-asks-only-contracts',
    what: 'The guard probes one table while the full derive empties twenty.',
    edits: [
      {
        file: IMPORT,
        from: "fullClearTables(readFileSync(resolve(root, 'scripts/normalize-raw.sql'), 'utf8'))",
        to: "['contracts']",
      },
    ],
    runs: [
      {
        runner: 'node',
        test: IMPORT_GUARD,
        fails: [
          {
            name: 'a corpus with NO contracts but populated tenders still refuses',
            message: /^the load must not start while tenders are populated/,
          },
          {
            name: 'the probe covers every table the SQL clears, not a subset',
            message:
              /^probe is missing authority_category_basis: SELECT \(SELECT EXISTS\(SELECT 1 FROM contracts\)\) AS "contracts"$/,
          },
        ],
        passes: ['refuses a partial-window full derive over a populated corpus, before the load'],
      },
    ],
  },
  {
    id: 'full-clear-marker-removed',
    what: 'normalize-raw.sql no longer marks the block the guard reads its tables from.',
    edits: [
      {
        file: 'scripts/normalize-raw.sql',
        from: '-- @full-clear — everything',
        to: '-- everything',
      },
    ],
    runs: [
      {
        runner: 'node',
        test: IMPORT_GUARD,
        fails: [
          {
            name: 'the hand-written list still matches what the SQL clears',
            message: /^normalize-raw\.sql lost its @full-clear marker/,
          },
        ],
      },
      {
        runner: 'vitest',
        test: 'packages/ingest/src/refresh-full-clear.test.ts',
        fails: [
          {
            name: 'fullClearTables keeps the marker and the block adjacent',
            message: /^AssertionError: expected 0 to be greater than or equal to 5/,
          },
        ],
        passes: ['fullClearTables takes only the marked block, and only unqualified deletes'],
      },
    ],
  },
  {
    id: 'import-guard-ignores-an-unanswered-probe',
    what: 'A probe that could not read every table counts as an empty corpus.',
    edits: [
      {
        file: IMPORT,
        from: 'safeD1(`SELECT ${probe}`)[0];',
        to: 'safeD1(`SELECT ${probe}`)[0] ?? {};',
      },
      {
        file: IMPORT,
        from: 'if (!row || tables.some((table) => !(table in row))) {',
        to: 'if (false) {',
      },
    ],
    runs: [
      {
        runner: 'node',
        test: IMPORT_GUARD,
        fails: [
          {
            name: 'refuses when the probe cannot answer for every cleared table',
            message:
              /^The input did not match the regular expression \/could not read the corpus\/[^]*refusing --derive=full: the load window starts/,
          },
          {
            name: 'refuses when a probed table does not exist, and does not take that for an empty corpus',
            message: /^the load must not start on an unanswered probe/,
          },
        ],
        passes: ['refuses a partial-window full derive over a populated corpus, before the load'],
      },
    ],
  },
  {
    id: 'import-guard-after-the-load',
    what: 'The guard refuses, but only after the load has already run.',
    edits: [
      {
        file: IMPORT,
        from: `assertDeriveWindowSafe(deriveMode, windowFrom);

try {
  run('node', ['scripts/load-eop.mjs', '--apply', ...loadFlags, ...passthru]);
`,
        to: `
try {
  run('node', ['scripts/load-eop.mjs', '--apply', ...loadFlags, ...passthru]);
  assertDeriveWindowSafe(deriveMode, windowFrom);
`,
      },
    ],
    runs: [
      {
        runner: 'node',
        test: IMPORT_GUARD,
        fails: [
          {
            name: 'refuses a partial-window full derive over a populated corpus, before the load',
            message: /^the load must not start after a refusal/,
          },
        ],
        passes: ['an empty corpus is the initial backfill and passes'],
      },
    ],
  },
];
