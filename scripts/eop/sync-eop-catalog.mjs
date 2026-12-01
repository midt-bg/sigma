#!/usr/bin/env node
// Sync and load ЦАИС ЕОП Indicative Annual Procurement Plans (чл. 230а ЗОП) and Active Published
// Tenders from service.eop.bg into verified gzip-JSONL snapshots, local SQLite, or Cloudflare D1.
//
// Usage (run under node --import ./scripts/cacbg/register-ts.mjs scripts/eop/sync-eop-catalog.mjs):
//   --only plans|active|all      which catalog(s) to process (default: all)
//   --year <YYYY>                plan year to fetch/load (default: 2027)
//   --out <dir>                  download from service.eop.bg and write verified snapshot files
//   --from-dir <dir>             read & verify SHA-256 snapshot from <dir> (no network)
//   --db <sqlite>                load into a local SQLite database
//   --d1 <name> [--remote --yes] load into D1 in bounded SQL chunks (500 rows/chunk)
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  ACTIVE_TENDER_COLS,
  ACTIVE_TENDER_STAT_COLS,
  PROCUREMENT_PLAN_COLS,
  PROCUREMENT_PLAN_STAT_COLS,
  computeActiveTenderStats,
  computePlanStats,
  fetchAllActiveTenders,
  fetchAllAnnualPlans,
  normalizeActiveTender,
  normalizeAnnualPlan,
} from '../../packages/ingest/src/eop-catalog.ts';
import {
  assertD1TargetAuthorized,
  insertStatements,
  sqlIdent,
  sqlLiteral,
  wranglerFileSender,
} from '../ship-related-persons.mjs';

const root = resolve(import.meta.dirname, '../..');
const webDir = resolve(root, 'apps/web');

export const DEFAULT_YEAR = 2027;
export const DEFAULT_CHUNK_ROWS = 500;

export function parseArgs(argv) {
  const opts = {
    only: 'all',
    year: DEFAULT_YEAR,
    out: null,
    fromDir: null,
    db: null,
    d1: null,
    remote: false,
    yes: false,
    chunkSize: DEFAULT_CHUNK_ROWS,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    if (arg === '--only') opts.only = next();
    else if (arg.startsWith('--only=')) opts.only = arg.slice('--only='.length);
    else if (arg === '--year') opts.year = Number(next());
    else if (arg.startsWith('--year=')) opts.year = Number(arg.slice('--year='.length));
    else if (arg === '--out') opts.out = next();
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length);
    else if (arg === '--from-dir') opts.fromDir = next();
    else if (arg.startsWith('--from-dir=')) opts.fromDir = arg.slice('--from-dir='.length);
    else if (arg === '--db') opts.db = next();
    else if (arg.startsWith('--db=')) opts.db = arg.slice('--db='.length);
    else if (arg === '--d1') opts.d1 = next();
    else if (arg.startsWith('--d1=')) opts.d1 = arg.slice('--d1='.length);
    else if (arg === '--chunk-size') opts.chunkSize = Number(next());
    else if (arg.startsWith('--chunk-size='))
      opts.chunkSize = Number(arg.slice('--chunk-size='.length));
    else if (arg === '--remote') opts.remote = true;
    else if (arg === '--yes') opts.yes = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }

  if (!['plans', 'active', 'all'].includes(opts.only)) {
    throw new Error(`Invalid --only value '${opts.only}': expected plans, active, or all`);
  }
  if (!Number.isInteger(opts.year) || opts.year < 2000 || opts.year > 2100) {
    throw new Error(`Invalid --year value: ${opts.year}`);
  }
  if (!Number.isInteger(opts.chunkSize) || opts.chunkSize < 1) {
    throw new Error(`Invalid --chunk-size value: ${opts.chunkSize}`);
  }
  if (opts.out && opts.fromDir) {
    throw new Error('Cannot pass both --out and --from-dir');
  }
  if (opts.remote && !opts.d1) {
    throw new Error('--remote requires --d1 <name>');
  }
  if (opts.remote && !opts.yes) {
    throw new Error('Refusing --remote D1 load without explicit --yes confirmation');
  }
  if (!opts.out && !opts.db && !opts.d1) {
    throw new Error('Specify at least one target: --out <dir>, --db <sqlite>, or --d1 <name>');
  }
  return opts;
}

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function encodeJsonlGz(rows) {
  const text = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
  return gzipSync(Buffer.from(text, 'utf8'));
}

export function decodeJsonlGz(buf) {
  const text = gunzipSync(buf).toString('utf8').trim();
  if (!text) return [];
  return text.split('\n').map((line) => JSON.parse(line));
}

export function plansFileName(year) {
  return `plans-${year}.jsonl.gz`;
}

export const ACTIVE_FILE_NAME = 'active-tenders.jsonl.gz';
export const MANIFEST_FILE_NAME = 'manifest.json';

/** Write gzipped JSONL snapshot files and a SHA-256 manifest to `dir`. */
export function writeSnapshotDir(
  dir,
  {
    syncedAt,
    year,
    plans = null,
    plansSourceTotal = 0,
    activeTenders = null,
    activeSourceTotal = 0,
  },
) {
  mkdirSync(dir, { recursive: true });
  const files = {};

  if (plans !== null) {
    const file = plansFileName(year);
    const gz = encodeJsonlGz(plans);
    writeFileSync(join(dir, file), gz);
    files[file] = {
      kind: 'procurement_plans',
      year,
      rows: plans.length,
      sourceTotal: plansSourceTotal,
      sha256: sha256Hex(gz),
    };
  }

  if (activeTenders !== null) {
    const gz = encodeJsonlGz(activeTenders);
    writeFileSync(join(dir, ACTIVE_FILE_NAME), gz);
    files[ACTIVE_FILE_NAME] = {
      kind: 'active_tenders',
      year: null,
      rows: activeTenders.length,
      sourceTotal: activeSourceTotal,
      sha256: sha256Hex(gz),
    };
  }

  const manifest = { syncedAt, year, files };
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(join(dir, MANIFEST_FILE_NAME), manifestJson, 'utf8');
  return { manifest, manifestSha256: sha256Hex(Buffer.from(manifestJson, 'utf8')) };
}

/** Read and strictly SHA-256-verify a snapshot directory against its manifest.json. */
export function readSnapshotDir(dir, { only = 'all', year = DEFAULT_YEAR } = {}) {
  const manifestPath = join(dir, MANIFEST_FILE_NAME);
  if (!existsSync(manifestPath)) {
    throw new Error(`Snapshot manifest missing: ${manifestPath}`);
  }
  const manifestBuf = readFileSync(manifestPath);
  const manifest = JSON.parse(manifestBuf.toString('utf8'));
  const manifestSha256 = sha256Hex(manifestBuf);
  const files = manifest?.files ?? {};

  const loadVerified = (fileName) => {
    const entry = files[fileName];
    if (!entry || typeof entry.sha256 !== 'string') {
      throw new Error(`Snapshot manifest does not list ${fileName}`);
    }
    const filePath = join(dir, fileName);
    if (!existsSync(filePath)) {
      throw new Error(`Snapshot file missing: ${filePath}`);
    }
    const gz = readFileSync(filePath);
    const actualSha = sha256Hex(gz);
    if (actualSha !== entry.sha256) {
      throw new Error(
        `SHA-256 mismatch for ${fileName}: expected ${entry.sha256}, got ${actualSha}`,
      );
    }
    const rows = decodeJsonlGz(gz);
    if (typeof entry.rows === 'number' && rows.length !== entry.rows) {
      throw new Error(
        `Row count mismatch for ${fileName}: manifest says ${entry.rows}, file has ${rows.length}`,
      );
    }
    return { rows, sourceTotal: entry.sourceTotal ?? rows.length, sha256: actualSha };
  };

  const wantPlans = only === 'plans' || only === 'all';
  const wantActive = only === 'active' || only === 'all';

  const plansData = wantPlans ? loadVerified(plansFileName(year)) : null;
  const activeData = wantActive ? loadVerified(ACTIVE_FILE_NAME) : null;

  return {
    syncedAt: manifest.syncedAt ?? new Date().toISOString(),
    year,
    manifestSha256,
    plans: plansData ? plansData.rows : null,
    plansSourceTotal: plansData ? plansData.sourceTotal : 0,
    activeTenders: activeData ? activeData.rows : null,
    activeSourceTotal: activeData ? activeData.sourceTotal : 0,
  };
}

/** Deduplicate normalized rows by primary key (keeping last occurrence). */
export function dedupeByKey(rows, keyField) {
  const map = new Map();
  for (const row of rows) map.set(row[keyField], row);
  return [...map.values()];
}

/** Load plans and/or active tenders directly into a local SQLite database file. */
export function loadCatalogIntoSqlite(
  dbPath,
  {
    syncedAt,
    year = DEFAULT_YEAR,
    manifestSha256 = null,
    plans = null,
    plansSourceTotal = 0,
    activeTenders = null,
    activeSourceTotal = 0,
  },
) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('BEGIN');
    const summary = {};

    if (plans !== null) {
      const deduped = dedupeByKey(plans, 'item_id');
      const stats = computePlanStats(deduped);
      db.prepare('DELETE FROM procurement_plans WHERE year = ?').run(year);
      const insertPlan = db.prepare(
        `INSERT INTO procurement_plans (${PROCUREMENT_PLAN_COLS.join(', ')}) VALUES (${PROCUREMENT_PLAN_COLS.map(() => '?').join(', ')})`,
      );
      for (const row of deduped) {
        insertPlan.run(...PROCUREMENT_PLAN_COLS.map((col) => row[col] ?? null));
      }
      db.exec(`INSERT INTO procurement_plans_fts(procurement_plans_fts) VALUES('rebuild');`);
      db.prepare('DELETE FROM procurement_plan_stats WHERE year = ?').run(year);
      const insertStat = db.prepare(
        `INSERT INTO procurement_plan_stats (${PROCUREMENT_PLAN_STAT_COLS.join(', ')}) VALUES (${PROCUREMENT_PLAN_STAT_COLS.map(() => '?').join(', ')})`,
      );
      for (const row of stats) {
        insertStat.run(...PROCUREMENT_PLAN_STAT_COLS.map((col) => row[col] ?? null));
      }
      db.prepare(
        `INSERT OR REPLACE INTO eop_catalog_sync (kind, synced_at, row_count, source_total, year, manifest_sha256)
         VALUES ('procurement_plans', ?, ?, ?, ?, ?)`,
      ).run(syncedAt, deduped.length, plansSourceTotal, year, manifestSha256);
      summary.plans = deduped.length;
      summary.planStats = stats.length;
    }

    if (activeTenders !== null) {
      const deduped = dedupeByKey(activeTenders, 'tender_id');
      const stats = computeActiveTenderStats(deduped);
      db.exec('DELETE FROM active_tenders;');
      const insertTender = db.prepare(
        `INSERT INTO active_tenders (${ACTIVE_TENDER_COLS.join(', ')}) VALUES (${ACTIVE_TENDER_COLS.map(() => '?').join(', ')})`,
      );
      for (const row of deduped) {
        insertTender.run(...ACTIVE_TENDER_COLS.map((col) => row[col] ?? null));
      }
      db.exec(`INSERT INTO active_tenders_fts(active_tenders_fts) VALUES('rebuild');`);
      db.exec('DELETE FROM active_tender_stats;');
      const insertStat = db.prepare(
        `INSERT INTO active_tender_stats (${ACTIVE_TENDER_STAT_COLS.join(', ')}) VALUES (${ACTIVE_TENDER_STAT_COLS.map(() => '?').join(', ')})`,
      );
      for (const row of stats) {
        insertStat.run(...ACTIVE_TENDER_STAT_COLS.map((col) => row[col] ?? null));
      }
      db.prepare(
        `INSERT OR REPLACE INTO eop_catalog_sync (kind, synced_at, row_count, source_total, year, manifest_sha256)
         VALUES ('active_tenders', ?, ?, ?, NULL, ?)`,
      ).run(syncedAt, deduped.length, activeSourceTotal, manifestSha256);
      summary.activeTenders = deduped.length;
      summary.activeTenderStats = stats.length;
    }

    db.exec('COMMIT');
    return summary;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // already rolled back
    }
    throw err;
  } finally {
    db.close();
  }
}

function replaceInsertStatements(table, cols, rows) {
  return insertStatements(table, [...cols], rows).map((stmt) =>
    stmt.replace(/^INSERT INTO /, 'INSERT OR REPLACE INTO '),
  );
}

function syncMetaSql({ kind, syncedAt, rowCount, sourceTotal, year, manifestSha256 }) {
  return (
    'INSERT OR REPLACE INTO eop_catalog_sync (kind, synced_at, row_count, source_total, year, manifest_sha256) VALUES (' +
    `${sqlLiteral(kind)}, ${sqlLiteral(syncedAt)}, ${rowCount}, ${sourceTotal}, ${year === null ? 'NULL' : year}, ${sqlLiteral(manifestSha256)});\n`
  );
}

/** Build ordered bounded SQL batches for loading procurement_plans into D1. */
export function buildD1PlanBatches(
  year,
  plans,
  stats,
  { syncedAt, sourceTotal, manifestSha256 = null },
  { chunkSize = DEFAULT_CHUNK_ROWS } = {},
) {
  const deduped = dedupeByKey(plans, 'item_id');
  const batches = [
    [`plans-${year}-clear`, `DELETE FROM ${sqlIdent('procurement_plans')} WHERE year = ${year};\n`],
  ];
  for (let i = 0, part = 0; i < deduped.length; i += chunkSize, part++) {
    const chunk = deduped.slice(i, i + chunkSize);
    batches.push([
      `plans-${year}-${String(part).padStart(4, '0')}`,
      replaceInsertStatements('procurement_plans', PROCUREMENT_PLAN_COLS, chunk).join(''),
    ]);
  }
  batches.push([
    `plans-${year}-fts`,
    `INSERT INTO ${sqlIdent('procurement_plans_fts')}(${sqlIdent('procurement_plans_fts')}) VALUES('rebuild');\n`,
  ]);
  const statSql = [
    `DELETE FROM ${sqlIdent('procurement_plan_stats')} WHERE year = ${year};\n`,
    ...replaceInsertStatements('procurement_plan_stats', PROCUREMENT_PLAN_STAT_COLS, stats),
    syncMetaSql({
      kind: 'procurement_plans',
      syncedAt,
      rowCount: deduped.length,
      sourceTotal,
      year,
      manifestSha256,
    }),
  ].join('');
  batches.push([`plans-${year}-stats-sync`, statSql]);
  return { batches, rowCount: deduped.length, statCount: stats.length };
}

/** Build ordered bounded SQL batches for loading active_tenders into D1. */
export function buildD1ActiveBatches(
  activeTenders,
  stats,
  { syncedAt, sourceTotal, manifestSha256 = null },
  { chunkSize = DEFAULT_CHUNK_ROWS } = {},
) {
  const deduped = dedupeByKey(activeTenders, 'tender_id');
  const batches = [['active-clear', `DELETE FROM ${sqlIdent('active_tenders')};\n`]];
  for (let i = 0, part = 0; i < deduped.length; i += chunkSize, part++) {
    const chunk = deduped.slice(i, i + chunkSize);
    batches.push([
      `active-${String(part).padStart(4, '0')}`,
      replaceInsertStatements('active_tenders', ACTIVE_TENDER_COLS, chunk).join(''),
    ]);
  }
  batches.push([
    'active-fts',
    `INSERT INTO ${sqlIdent('active_tenders_fts')}(${sqlIdent('active_tenders_fts')}) VALUES('rebuild');\n`,
  ]);
  const statSql = [
    `DELETE FROM ${sqlIdent('active_tender_stats')};\n`,
    ...replaceInsertStatements('active_tender_stats', ACTIVE_TENDER_STAT_COLS, stats),
    syncMetaSql({
      kind: 'active_tenders',
      syncedAt,
      rowCount: deduped.length,
      sourceTotal,
      year: null,
      manifestSha256,
    }),
  ].join('');
  batches.push(['active-stats-sync', statSql]);
  return { batches, rowCount: deduped.length, statCount: stats.length };
}

function defaultAuthorizeRemoteD1(d1Name, env = process.env) {
  const info = JSON.parse(
    execFileSync('wrangler', ['d1', 'info', d1Name, '--json'], {
      cwd: webDir,
      encoding: 'utf8',
      env,
    }),
  );
  assertD1TargetAuthorized({
    remote: true,
    shipEnv: env.SIGMA_SHIP_ENV ?? '',
    d1Name,
    expectedId: env.SIGMA_D1_ID ?? '',
    resolvedId: info.uuid ?? info.database_id ?? '',
    resolvedName: info.name ?? '',
  });
}

/** Load plans and/or active tenders into D1 via bounded SQL chunks with remote authorization guard. */
export function loadCatalogIntoD1({
  d1Name,
  remote = false,
  yes = false,
  payload,
  chunkSize = DEFAULT_CHUNK_ROWS,
  apply = null,
  authorize = defaultAuthorizeRemoteD1,
}) {
  if (remote) {
    if (!yes) throw new Error('Refusing --remote D1 load without explicit --yes confirmation');
    authorize(d1Name);
  }
  const workDir = apply ? null : mkdtempSync(join(tmpdir(), 'sigma-eop-catalog-'));
  const send =
    apply ??
    wranglerFileSender({
      d1Name,
      remote,
      dir: workDir,
      cwd: webDir,
    });
  try {
    const summary = { batches: 0 };
    if (payload.plans !== null) {
      const deduped = dedupeByKey(payload.plans, 'item_id');
      const stats = computePlanStats(deduped);
      const { batches, rowCount, statCount } = buildD1PlanBatches(
        payload.year,
        deduped,
        stats,
        {
          syncedAt: payload.syncedAt,
          sourceTotal: payload.plansSourceTotal,
          manifestSha256: payload.manifestSha256 ?? null,
        },
        { chunkSize },
      );
      for (const [label, sql] of batches) {
        send(label, sql);
        summary.batches += 1;
      }
      summary.plans = rowCount;
      summary.planStats = statCount;
    }
    if (payload.activeTenders !== null) {
      const deduped = dedupeByKey(payload.activeTenders, 'tender_id');
      const stats = computeActiveTenderStats(deduped);
      const { batches, rowCount, statCount } = buildD1ActiveBatches(
        deduped,
        stats,
        {
          syncedAt: payload.syncedAt,
          sourceTotal: payload.activeSourceTotal,
          manifestSha256: payload.manifestSha256 ?? null,
        },
        { chunkSize },
      );
      for (const [label, sql] of batches) {
        send(label, sql);
        summary.batches += 1;
      }
      summary.activeTenders = rowCount;
      summary.activeTenderStats = statCount;
    }
    return summary;
  } finally {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }
}

/** Orchestrate fetch/read + optional snapshot write + optional SQLite/D1 loads. */
export async function runSync(opts, deps = {}) {
  const now = deps.now ?? (() => new Date().toISOString());
  const fetchPlans = deps.fetchPlans ?? fetchAllAnnualPlans;
  const fetchActive = deps.fetchActive ?? fetchAllActiveTenders;
  const log = deps.log ?? console.log;

  let payload;
  if (opts.fromDir) {
    payload = readSnapshotDir(opts.fromDir, { only: opts.only, year: opts.year });
  } else {
    const syncedAt = now();
    const wantPlans = opts.only === 'plans' || opts.only === 'all';
    const wantActive = opts.only === 'active' || opts.only === 'all';

    let plans = null;
    let plansSourceTotal = 0;
    if (wantPlans) {
      const fetched = await fetchPlans({ year: opts.year, fetch: deps.fetch, sleep: deps.sleep });
      plansSourceTotal = fetched.sourceTotal;
      plans = dedupeByKey(
        fetched.items
          .map((raw) => normalizeAnnualPlan(raw, syncedAt))
          .filter((row) => row !== null),
        'item_id',
      );
    }

    let activeTenders = null;
    let activeSourceTotal = 0;
    if (wantActive) {
      const fetched = await fetchActive({ fetch: deps.fetch, sleep: deps.sleep });
      activeSourceTotal = fetched.sourceTotal;
      activeTenders = dedupeByKey(
        fetched.items
          .map(({ status, raw }) => normalizeActiveTender(raw, syncedAt, status))
          .filter((row) => row !== null),
        'tender_id',
      );
    }

    payload = {
      syncedAt,
      year: opts.year,
      manifestSha256: null,
      plans,
      plansSourceTotal,
      activeTenders,
      activeSourceTotal,
    };

    if (opts.out) {
      const written = writeSnapshotDir(opts.out, payload);
      payload.manifestSha256 = written.manifestSha256;
    }
  }

  const result = {
    syncedAt: payload.syncedAt,
    year: payload.year,
    manifestSha256: payload.manifestSha256,
    plansCount: payload.plans?.length ?? null,
    activeTendersCount: payload.activeTenders?.length ?? null,
  };

  if (opts.db) {
    result.sqlite = loadCatalogIntoSqlite(opts.db, payload);
  }
  if (opts.d1) {
    result.d1 = loadCatalogIntoD1({
      d1Name: opts.d1,
      remote: opts.remote,
      yes: opts.yes,
      payload,
      chunkSize: opts.chunkSize,
      apply: deps.applyD1 ?? null,
      authorize: deps.authorizeD1 ?? defaultAuthorizeRemoteD1,
    });
  }

  log(JSON.stringify({ event: 'eop_catalog_sync_complete', ...result }));
  return result;
}

if (import.meta.main) {
  await runSync(parseArgs(process.argv.slice(2)));
}
