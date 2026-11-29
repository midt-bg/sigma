// Shared Node pipeline for the Container and the existing Actions job. Local mode never calls Wrangler.
import { execFileSync } from 'node:child_process';
import { personSnapshot, reportPersonChanges } from './cacbg/person-changes.mjs';
import { auditUntilClean } from './cacbg/audit-passes.mjs';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { corpusStore, CORPUS_STAMP, CORPUS_VERSION, digest } from './cacbg/corpus.mjs';
import { retryD1 } from './d1-retry.mjs';
import { importSql } from './cacbg/import-sql.mjs';
import { progress, stageExitCode, STOP_SIGNALS } from './cacbg/progress.mjs';
import {
  assertD1TargetAuthorized,
  parseWranglerJson,
  TABLES,
  wranglerFileSender,
} from './ship-related-persons.mjs';
const flag = (n) => process.argv.includes(`--${n}`);
const value = (n) => {
  const i = process.argv.indexOf(`--${n}`);
  return i < 0 ? null : process.argv[i + 1];
};
const remote = flag('remote');
const work = resolve(value('work-dir') ?? 'data/work/declarations-job');
const db = join(work, 'backfill.sqlite');
const raw = resolve(process.env.CACBG_RAW ?? 'scratch/cacbg/raw');
const staging = resolve(process.env.CACBG_STAGING ?? 'scratch/cacbg/staging');
const env = {
  ...process.env,
  CACBG_DB: db,
  CACBG_REGISTRY_DB: db,
  CACBG_RAW: raw,
  CACBG_STAGING: staging,
  TR_CACHE_DB: join(work, 'verdicts.sqlite'),
};
// The container is stopped with a signal to its whole process group. `execFileSync` blocks the event
// loop, so without a handler Node's default disposition would kill this process before the stage that
// is doing the work can accept what it has and exit 75. The handler is deliberately empty: the stage
// below gets the same signal and its exit code carries the decision up; a stage that the signal kills
// outright yields as well (`stageExitCode`).
for (const signal of STOP_SIGNALS) process.on(signal, () => {});

let stage = 'fetch';
const setStage = (next) => {
  stage = next;
  progress(stage, 0, undefined, true);
};
// A slot rebuild runs the job in two halves: `--until candidates` writes the companies the declarations
// name. Once the registry has read those deeds into the snapshot, `--from extract` reuses that snapshot
// and runs identity resolution again against the fuller register.
const ORDER = [
  'fetch',
  'snapshot',
  'extract',
  'candidates',
  'decide',
  'load',
  'audit',
  'publish',
  'reindex',
];
const bound = (name, fallback) => {
  const given = value(name) ?? fallback;
  if (!ORDER.includes(given)) throw Error(`--${name} takes one of: ${ORDER.join(', ')}`);
  return ORDER.indexOf(given);
};
const first = bound('from', 'fetch');
const last = bound('until', 'reindex');
if (first > last) throw Error('--from comes after --until');
const doing = (name) => {
  const at = ORDER.indexOf(name);
  return at >= first && at <= last;
};
const execScript = (script, args = []) =>
  execFileSync(process.execPath, ['--import', './scripts/cacbg/register-ts.mjs', script, ...args], {
    env,
    stdio: 'inherit',
  });
const stopOn = (script, error) => {
  console.log(
    JSON.stringify({
      event: 'declarations_error',
      stage,
      script,
      exitCode: error.status ?? null,
      signal: error.signal ?? null,
    }),
  );
  process.exit(stageExitCode(error));
};
const run = (script, args = []) => {
  try {
    return execScript(script, args);
  } catch (error) {
    stopOn(script, error);
  }
};
const wrangler = (args, output = false) =>
  execFileSync('wrangler', args, {
    cwd: resolve('apps/web'),
    env,
    encoding: 'utf8',
    stdio: output ? 'pipe' : 'inherit',
    maxBuffer: 32 * 1024 * 1024,
  });
// A call that converges — a schema file every run re-applies, a chunk that deletes and re-inserts its own
// rows, an export, a read — survives wrangler's import-status race and D1's short faults by being repeated
// (scripts/d1-retry.mjs). Files go through `repeatableFile` below. The one write that does not converge, the column
// added below, stays `wrangler()`.
const repeatable = (args, output = false, before = () => {}) =>
  retryD1(
    () => {
      before();
      return wrangler(args, output);
    },
    { label: `${args[1]} ${String(args.at(-1)).split('/').at(-1)}`.slice(0, 120) },
  );
const d1 = process.env.SIGMA_D1_NAME;
mkdirSync(work, { recursive: true });
// A FILE that converges goes with its receipt (scripts/d1-retry.mjs): wrangler's false error after the file
// landed is answered by the receipt instead of costing an attempt — on Stage it came on about every other
// search-index chunk, three times in a row once, and the plain repeat gave up on a file that had landed. A
// receipt that cannot be read is answered by sending the file again, which is harmless for these.
const sendFile = remote
  ? wranglerFileSender({
      d1Name: d1,
      remote: true,
      dir: work,
      cwd: resolve('apps/web'),
      env,
      repeatable: true,
    })
  : null;
const repeatableFile = (label, sql) => sendFile(label, sql);
const migration = (name) => readFileSync(resolve(`packages/db/migrations/${name}.sql`), 'utf8');
if (remote) {
  if (!flag('yes')) throw Error('--remote requires --yes');
  const info = JSON.parse(repeatable(['d1', 'info', d1, '--json'], true));
  assertD1TargetAuthorized({
    remote,
    shipEnv: env.SIGMA_SHIP_ENV ?? '',
    d1Name: d1,
    expectedId: env.SIGMA_D1_ID,
    resolvedId: info.uuid ?? info.database_id,
    resolvedName: info.name,
  });
  run('scripts/wrangler-render.mjs', ['apps/web/wrangler.jsonc']);
  copyFileSync('apps/web/wrangler.deploy.jsonc', 'apps/web/wrangler.jsonc');
}
const r2 = flag('r2');
// A slot rebuild (ADR-0048) reads the corpus from R2 but publishes nothing itself.
const rebuild = env.SIGMA_REBUILD === '1';
if (
  r2 &&
  ((!remote && !rebuild) || env.CACBG_CORPUS_URL !== 'http://declarations.r2' || !env.SIGMA_RUN_ID)
)
  throw Error('R2 requires a logical run ID and the private Container corpus binding');
const corpus = corpusStore(raw);
let sourceStamp;
if (r2) {
  const accepted = await corpus.get('accepted.json');
  const receipt = accepted ? JSON.parse(accepted) : null;
  if (receipt?.runId === env.SIGMA_RUN_ID && receipt.audit === true && receipt.published === true) {
    console.log(JSON.stringify({ event: 'declarations_job_complete', ...receipt }));
    process.exit(0); // Publication completed before the previous container's status was recorded.
  }
  const stamp = await corpus.get(CORPUS_STAMP);
  const parsed = stamp ? JSON.parse(stamp) : null;
  if (
    parsed?.runId === env.SIGMA_RUN_ID &&
    parsed.schemaVersion === CORPUS_VERSION &&
    parsed.incomplete === false
  )
    sourceStamp = stamp;
}
if (doing('fetch') && !sourceStamp && !flag('skip-fetch')) {
  setStage('fetch');
  run(
    'scripts/cacbg/fetch.mjs',
    // A rebuild cannot yield: its container holds the whole build, so the fetch runs to the end.
    r2 && !rebuild
      ? ['--deadline-minutes', '60', '--yield-on-deadline']
      : ['--deadline-minutes', rebuild ? '600' : '180'],
  );
}
if (r2) {
  sourceStamp ??= await corpus.get(CORPUS_STAMP);
  if (!sourceStamp || JSON.parse(sourceStamp).runId !== env.SIGMA_RUN_ID)
    throw Error('No complete corpus for this logical run');
}
if (doing('snapshot')) {
  setStage('snapshot');
}
if (doing('snapshot') && remote) {
  for (const name of [
    '0003_related_persons_foundation',
    '0009_interest_link_evidence',
    '0010_publishing_gate_constraints',
    '0012_person_redirects',
    '0014_person_profile',
    '0015_person_observations',
    '0018_person_entities',
    '0022_person_relatives',
    '0032_registry_company_name_search',
  ])
    repeatableFile(name, migration(name));
  // Observation tables are idempotent; add the role boundary once, independently of job retries.
  repeatableFile(
    'registry-identity-schema',
    migration('0017_registry_identity_observations').replace(
      'ALTER TABLE registry_roles ADD COLUMN uncertain_after TEXT;',
      '',
    ),
  );
  const columns = parseWranglerJson(
    repeatable(
      ['d1', 'execute', d1, '--remote', '--json', '--command', 'PRAGMA table_info(registry_roles)'],
      true,
    ),
  );
  if (!columns.flatMap((r) => r.results ?? []).some((c) => c.name === 'uncertain_after'))
    wrangler([
      'd1',
      'execute',
      d1,
      '--remote',
      '--yes',
      '--command',
      'ALTER TABLE registry_roles ADD COLUMN uncertain_after TEXT',
    ]);
  for (const name of ['0019_registry_scoped_birthdates', '0020_registry_company_history'])
    repeatableFile(name, migration(name));
  const tables = [
    ...new Set([
      'bidders',
      'contracts',
      'tenders',
      'authorities',
      'registry_deeds',
      'registry_roles',
      'registry_persons',
      'registry_identity_observations',
      'registry_identity_snapshots',
      'registry_company_history',
      // Search outcomes and hits are maintained by the registry workflow; this job exports requests via TABLES.
      'registry_company_searches',
      'registry_company_hits',
      // The public-ownership lists: the loader tells a day job from a held position by them (ADR-0040 §5).
      'state_owned_eik',
      'public_owned_eik',
      ...TABLES,
    ]),
  ];
  const sql = join(work, 'source.sql');
  // A repeated export starts from no file, never from a half-written one.
  repeatable(
    [
      'd1',
      'export',
      d1,
      '--remote',
      '--skip-confirmation',
      ...tables.flatMap((t) => ['--table', t]),
      '--output',
      sql,
    ],
    false,
    () => rmSync(sql, { force: true }),
  );
  rmSync(db, { force: true });
  console.log('Importing the D1 snapshot into the working SQLite database …');
  importSql(db, sql);
  console.log('Working SQLite database imported; checking table counts …');
  const local = new DatabaseSync(db, { readOnly: true });
  for (const t of tables) {
    const answer = parseWranglerJson(
      repeatable(
        ['d1', 'execute', d1, '--remote', '--json', '--command', `SELECT COUNT(*) n FROM ${t}`],
        true,
      ),
    );
    if (local.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n !== answer[0]?.results[0]?.n)
      throw Error(`Incomplete source export: ${t}`);
  }
  local.close();
  rmSync(sql, { force: true });
} else if (doing('snapshot')) {
  const source = value('source-db');
  if (!source) throw Error('Local job requires --source-db');
  if (resolve(source) === db) throw Error('Source and work DB must differ');
  rmSync(db, { force: true });
  const localSource = new DatabaseSync(source, { readOnly: true });
  localSource.prepare('VACUUM INTO ?').run(db);
  localSource.close();
  const local = new DatabaseSync(db);
  try {
    local.exec(migration('0032_registry_company_name_search'));
  } finally {
    local.close();
  }
} else if (!existsSync(db)) {
  // A later half goes on in the work database the first one left, with whatever was written into it in
  // between (the rebuild's catch-up register pass); a fresh copy of the source would drop that.
  throw Error(
    `--from ${ORDER[first]} goes on in the work database of the first half; none at ${db}`,
  );
}
// Preserve the baseline outside the tables the loader rebuilds, including across resumed stages.
const personBaseline = join(work, 'person-before.json');
if (doing('snapshot')) {
  try {
    const source = new DatabaseSync(db, { readOnly: true });
    try {
      writeFileSync(personBaseline, JSON.stringify(personSnapshot(source)));
    } finally {
      source.close();
    }
  } catch (error) {
    console.warn(
      JSON.stringify({ event: 'declarations_person_report_unavailable', reason: String(error) }),
    );
  }
}
if (doing('extract')) {
  setStage('extract');
  run('scripts/cacbg/extract.mjs'); // registry was hydrated before identity extraction
}
if (doing('candidates')) {
  setStage('candidates');
  run('scripts/cacbg/load.mjs', ['--emit-candidates']);
}
if (doing('decide')) {
  setStage('decide');
  run('scripts/tr/decide.mjs', [
    '--links-file',
    join(staging, 'candidate-links.jsonl'),
    '--registry-db',
    db,
  ]);
}
if (doing('load')) {
  setStage('load');
  run('scripts/cacbg/load.mjs');
}
if (doing('audit')) {
  setStage('audit');
  // A link the audit will not vouch for stays off the surface and the update goes on (audit-passes.mjs).
  const kept = join(work, 'audit-withheld.json');
  const list = join(staging, 'audit-withheld.json');
  try {
    auditUntilClean({
      audit: () => execScript('scripts/cacbg/audit.mjs'),
      verdict: () => (existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')) : null),
      reload: (links, pass) => {
        // Each pass is progress the coordinator can see: a reload and a second audit together can
        // outlast its stall limit, and they are the run moving, not the run stuck.
        progress('audit', 2 * pass - 1, undefined, true);
        console.log(JSON.stringify({ event: 'declarations_links_withheld', pass, links }));
        writeFileSync(kept, JSON.stringify({ links }));
        env.CACBG_WITHHOLD_LIST = kept;
        run('scripts/cacbg/load.mjs');
        progress('audit', 2 * pass, undefined, true);
      },
    });
  } catch (error) {
    stopOn('scripts/cacbg/audit.mjs', error);
  }
}
if (doing('audit')) {
  // Observability only: a missing baseline or report failure must never stop publication.
  try {
    const built = new DatabaseSync(db, { readOnly: true });
    try {
      reportPersonChanges(
        JSON.parse(readFileSync(personBaseline, 'utf8')),
        built,
        join(work, 'person-changes.json'),
      );
    } finally {
      built.close();
    }
  } catch (error) {
    console.warn(
      JSON.stringify({ event: 'declarations_person_report_unavailable', reason: String(error) }),
    );
  }
}
if (doing('publish') && remote) {
  setStage('publish');
  run('scripts/ship-related-persons.mjs', ['--work-db', db, '--remote', '--yes']);
  setStage('reindex');
  const emitRefreshGroup = (group, extraEnv = {}) =>
    execFileSync(
      process.execPath,
      ['--import', './scripts/cacbg/register-ts.mjs', 'scripts/emit-refresh-group.mjs', group],
      { env: { ...env, SIGMA_OFFICIAL_PERSON_IDS_JSON: '', ...extraEnv }, encoding: 'utf8' },
    );
  const applyReindex = (name, sql) => repeatableFile(name, sql);

  applyReindex('reindex-entities', emitRefreshGroup('entity-search-index'));

  // The full official search query exceeded D1's per-query CPU limit once the contract corpus reached
  // ~200k rows. Rebuild it in small person chunks; each emitted file is one atomic delete+insert for its
  // chunk, and old rows remain available until their replacement succeeds.
  const reindexDb = new DatabaseSync(db, { readOnly: true });
  const officialIds = reindexDb
    .prepare(
      `SELECT DISTINCT person_id FROM interest_links
       WHERE status='published' AND interest_class IN ('private_ownership','family_ownership')
       ORDER BY person_id`,
    )
    .all()
    .map((row) => row.person_id);
  reindexDb.close();
  const chunkSize = 25;
  for (let offset = 0; offset < officialIds.length; offset += chunkSize) {
    const ids = officialIds.slice(offset, offset + chunkSize);
    applyReindex(
      `reindex-officials-${String(offset / chunkSize + 1).padStart(3, '0')}`,
      emitRefreshGroup('official-search-index', {
        SIGMA_OFFICIAL_PERSON_IDS_JSON: JSON.stringify(ids),
      }),
    );
  }
  wrangler([
    'd1',
    'execute',
    d1,
    '--remote',
    '--yes',
    '--command',
    `DELETE FROM search_index WHERE kind='official' AND ref NOT IN (
       SELECT DISTINCT person_id FROM interest_links
       WHERE status='published' AND interest_class IN ('private_ownership','family_ownership')
     )`,
  ]);
  // Everyone else with a page, after the officials are final.
  repeatableFile(
    'person-search-index',
    readFileSync(resolve('scripts/person-search-index.sql'), 'utf8'),
  );
  if (r2) {
    const stamp = await corpus.get(CORPUS_STAMP);
    if (!stamp || digest(stamp) !== digest(sourceStamp))
      throw Error('Published corpus stamp changed');
    await corpus.put(
      'accepted.json',
      Buffer.from(
        JSON.stringify({
          runId: env.SIGMA_RUN_ID,
          completedAt: new Date().toISOString(),
          corpusHash: digest(sourceStamp),
          corpus: JSON.parse(sourceStamp),
          audit: true,
          published: true,
        }),
      ),
    );
  }
} else if (doing('audit'))
  run('scripts/ship-related-persons.mjs', ['--work-db', db, '--emit', join(work, 'ship')]);
// A half-run carries no receipt: only the stage that audited what it loaded may claim one.
console.log(
  JSON.stringify(
    doing('audit')
      ? {
          event: 'declarations_job_complete',
          runId: env.SIGMA_RUN_ID ?? null,
          audit: true,
          published: doing('publish') && remote,
        }
      : { event: 'declarations_job_paused', runId: env.SIGMA_RUN_ID ?? null, stage },
  ),
);
