#!/usr/bin/env node
// Wrangler config renderer. The committed apps/*/wrangler.{toml,jsonc} hold safe zero-UUID
// dummies for the resource IDs (`database_id` for D1, `id` for KV) so `wrangler dev` and the
// vite cloudflare plugin parse cleanly and miniflare keys local state by stable values.
// `wrangler deploy` needs the real IDs — this script substitutes them from env vars and
// writes a sibling `wrangler.deploy.<ext>` that the package `deploy` script passes via
// `--config`. Optional deploy-time name env vars (`SIGMA_WEB_NAME`, `SIGMA_ETL_NAME`,
// `SIGMA_WORKFLOW_NAME`, `SIGMA_REGISTRY_WORKFLOW_NAME`, `SIGMA_DECLARATIONS_WORKFLOW_NAME`,
// `SIGMA_REBUILD_WORKFLOW_NAME`,
// `SIGMA_DECLARATIONS_BUCKET`, `SIGMA_SHIP_ENV`, `SIGMA_D1_NAME`,
// `SIGMA_CSV_CACHE_NAME`, `SIGMA_REPORTS_NAME`, `SIGMA_VECTORIZE_NAME`) explicitly override
// resource names for alternate environments while leaving committed names unchanged when unset.
// `SIGMA_ASSISTANT_DEMO_MODE=mock` turns the assistant demo on, in Dev alone (docs/deploy.md).
//
// usage: node scripts/wrangler-render.mjs <path/to/wrangler.toml|jsonc>

import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';

// Sentinel <- env var. The sentinels appear verbatim in the committed wrangler.* files;
// the values come from the environment at deploy time. Add a row to extend (e.g. a future KV).
const SENTINELS = {
  '00000000-0000-0000-0000-000000000000': 'SIGMA_D1_ID', // D1 database_id (UUID v4 shape)
};

// Required at deploy: every rate limiter the worker relies on must be bound, and Cloudflare requires
// rate-limit namespace_ids to be account-unique — a duplicate silently merges two buckets.
// ASSISTANT_RATE_LIMITER is the most important to assert: unlike the others (which fail OPEN), it fails
// CLOSED in prod, so a dropped/typo'd binding silently 503s every assistant request rather than merely
// disabling a throttle (review #80, follow-up).
const REQUIRED_RATE_LIMITERS = [
  'CSV_RATE_LIMITER',
  'AGG_RATE_LIMITER',
  'SEARCH_RATE_LIMITER',
  'SUGGEST_RATE_LIMITER',
  'ASSISTANT_RATE_LIMITER',
];

// A rate-limit namespace_id is account-wide, not scoped to the Worker, so two environments that bind the
// same id count one client in one bucket: testing Stage would spend the tester's production budget.
// Production keeps the committed ids; every other environment (SIGMA_SHIP_ENV) gets its own set and must
// name every limiter the config binds.
const RATE_LIMIT_NAMESPACE_IDS = {
  staging: {
    CSV_RATE_LIMITER: '2026102101',
    AGG_RATE_LIMITER: '2026102102',
    SEARCH_RATE_LIMITER: '2026102103',
    ASSISTANT_RATE_LIMITER: '2026102105',
    SUGGEST_RATE_LIMITER: '2026102107',
  },
  dev: {
    CSV_RATE_LIMITER: '2026102111',
    AGG_RATE_LIMITER: '2026102112',
    SEARCH_RATE_LIMITER: '2026102113',
    ASSISTANT_RATE_LIMITER: '2026102115',
    SUGGEST_RATE_LIMITER: '2026102117',
  },
};

const input = process.argv[2];
if (!input) {
  console.error('usage: wrangler-render.mjs <wrangler.toml|wrangler.jsonc>');
  process.exit(2);
}

const assistantDemoMode = assistantDemo(process.env.SIGMA_ASSISTANT_DEMO_MODE);

const src = readFileSync(input, 'utf8');
let out = src;
const missing = [];
for (const [sentinel, envVar] of Object.entries(SENTINELS)) {
  if (!src.includes(sentinel)) continue;
  const real = process.env[envVar];
  if (!real) {
    missing.push(envVar);
    continue;
  }
  out = out.split(sentinel).join(real);
}

if (missing.length) {
  console.error(`✘ wrangler-render: ${input} needs ${missing.join(', ')}`);
  console.error(
    '  set them in .env.local (then: set -a; source .env.local; set +a) or as repo secrets for CI.',
  );
  process.exit(1);
}

const ext = extname(input);
if (ext === '.json' || ext === '.jsonc') {
  const names = {
    webName: process.env.SIGMA_WEB_NAME || '',
    d1Name: process.env.SIGMA_D1_NAME || '',
    csvCacheName: process.env.SIGMA_CSV_CACHE_NAME || '',
    reportsName: process.env.SIGMA_REPORTS_NAME || '',
    vectorizeName: process.env.SIGMA_VECTORIZE_NAME || '',
    // Production is the committed config, so it renders exactly as before.
    shipEnv: process.env.SIGMA_SHIP_ENV === 'production' ? '' : process.env.SIGMA_SHIP_ENV || '',
    assistantDemoMode,
  };
  if (Object.values(names).some(Boolean)) {
    out = renderJson(out, names);
  }
  // Most rate limiters fail OPEN at runtime (apps/web/workers/rate-limit.ts), so a missing binding or a
  // namespace_id collision would silently disable a limiter rather than erroring; ASSISTANT_RATE_LIMITER
  // fails CLOSED, where the same misconfig instead 503s the whole endpoint. Catch both here so the deploy
  // fails loudly instead of shipping a silently-broken limiter either way.
  assertRateLimiters(out, input);
} else if (ext === '.toml') {
  const names = {
    etlName: process.env.SIGMA_ETL_NAME || '',
    workflowName: process.env.SIGMA_WORKFLOW_NAME || '',
    registryWorkflowName: process.env.SIGMA_REGISTRY_WORKFLOW_NAME || '',
    declarationsWorkflowName: process.env.SIGMA_DECLARATIONS_WORKFLOW_NAME || '',
    rebuildWorkflowName: process.env.SIGMA_REBUILD_WORKFLOW_NAME || '',
    declarationsBucket: process.env.SIGMA_DECLARATIONS_BUCKET || '',
    shipEnv: process.env.SIGMA_SHIP_ENV || '',
    d1Name: process.env.SIGMA_D1_NAME || '',
    etlParked: etlSchedule(process.env.SIGMA_ETL_SCHEDULE) === 'off',
    cronMinute: cronMinute(process.env.SIGMA_ETL_CRON_MINUTE),
    sourceCommit: process.env.SIGMA_SOURCE_COMMIT || '',
  };
  // Every name that renderToml can substitute has to open the gate. Listing only the older four made
  // this fail OPEN: a config that sets just the newer ones skipped the rendering without a word, and the
  // deploy went out carrying the committed PRODUCTION names.
  if (Object.values(names).some(Boolean)) {
    out = renderToml(out, names);
  }
}

const outPath = join(dirname(input), basename(input).replace(/^wrangler\./, 'wrangler.deploy.'));
writeFileSync(outPath, out);
console.log(`wrangler-render: ${input} → ${outPath}`);

function assertRateLimiters(text, source) {
  // wrangler.jsonc is JSONC: strip line comments and trailing commas before JSON.parse.
  const obj = JSON.parse(stripJsonLineComments(text).replace(/,(\s*[}\]])/g, '$1'));
  const limiters = (obj.unsafe?.bindings ?? []).filter((b) => b?.type === 'ratelimit');
  const errors = [];

  for (const name of REQUIRED_RATE_LIMITERS) {
    if (!limiters.some((b) => b.name === name)) errors.push(`missing rate-limit binding ${name}`);
  }

  const seen = new Map();
  for (const b of limiters) {
    const id = String(b.namespace_id ?? '').trim();
    if (!id) {
      errors.push(`rate-limit binding ${b.name} has an empty namespace_id`);
      continue;
    }
    if (seen.has(id)) {
      errors.push(`namespace_id ${id} is shared by ${seen.get(id)} and ${b.name}`);
    } else {
      seen.set(id, b.name);
    }
  }

  if (errors.length) {
    console.error(`✘ wrangler-render: ${source} rate-limit config invalid:`);
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
  }
}

function renderJson(text, names) {
  // JSONC: strip line comments AND trailing commas before JSON.parse (mirrors assertRateLimiters).
  const obj = JSON.parse(stripJsonLineComments(text).replace(/,(\s*[}\]])/g, '$1'));
  if (names.webName) obj.name = names.webName;
  if (names.d1Name && Array.isArray(obj.d1_databases)) {
    for (const db of obj.d1_databases) {
      if (db && typeof db === 'object') db.database_name = names.d1Name;
    }
  }
  if (Array.isArray(obj.r2_buckets)) {
    // Target buckets by BINDING, not blanket: a single name var must not rename every bucket
    // (e.g. staging's SIGMA_CSV_CACHE_NAME would otherwise clobber the REPORTS bucket too).
    for (const bucket of obj.r2_buckets) {
      if (!bucket || typeof bucket !== 'object') continue;
      if (names.csvCacheName && bucket.binding === 'CSV_CACHE')
        bucket.bucket_name = names.csvCacheName;
      if (names.reportsName && bucket.binding === 'REPORTS') bucket.bucket_name = names.reportsName;
    }
  }
  if (names.vectorizeName && Array.isArray(obj.vectorize)) {
    for (const index of obj.vectorize) {
      if (index && typeof index === 'object') index.index_name = names.vectorizeName;
    }
  }
  if (names.shipEnv) {
    const ids = RATE_LIMIT_NAMESPACE_IDS[names.shipEnv];
    if (!ids)
      throw new Error(
        `SIGMA_SHIP_ENV must be production, ${Object.keys(RATE_LIMIT_NAMESPACE_IDS).join(', ')}; got ${JSON.stringify(names.shipEnv)}`,
      );
    for (const binding of obj.unsafe?.bindings ?? []) {
      if (binding?.type !== 'ratelimit') continue;
      if (!ids[binding.name])
        throw new Error(`no ${names.shipEnv} namespace_id for rate-limit binding ${binding.name}`);
      binding.namespace_id = ids[binding.name];
    }
  }
  if (names.assistantDemoMode)
    obj.vars = { ...obj.vars, SIGMA_ASSISTANT_DEMO_MODE: names.assistantDemoMode };
  return `${JSON.stringify(obj, null, 2)}\n`;
}

function stripJsonLineComments(text) {
  return text.replace(/^\s*\/\/.*$/gm, '');
}

function renderToml(text, names) {
  let section = '';
  let workflowBinding = '';
  let bucketBinding = '';
  return text
    .split('\n')
    .map((line) => {
      const sectionMatch = line.match(/^\s*(\[\[?[^\]]+\]?\])\s*$/);
      if (sectionMatch) {
        section = sectionMatch[1];
        workflowBinding = '';
        bucketBinding = '';
      }

      const bindingMatch = line.match(/^\s*binding\s*=\s*"([^"]+)"/);
      if (bindingMatch && section === '[[workflows]]') workflowBinding = bindingMatch[1];
      if (bindingMatch && section === '[[r2_buckets]]') bucketBinding = bindingMatch[1];

      if (section === '' && names.etlName) {
        line = replaceTomlStringValue(line, 'name', names.etlName);
      } else if (section === '[[workflows]]') {
        const workflowName =
          {
            REGISTRY: names.registryWorkflowName,
            DECLARATIONS_RUN: names.declarationsWorkflowName,
            REBUILD_RUN: names.rebuildWorkflowName,
          }[workflowBinding] ?? names.workflowName;
        if (workflowName) line = replaceTomlStringValue(line, 'name', workflowName);
      } else if (
        section === '[[r2_buckets]]' &&
        names.declarationsBucket &&
        // By BINDING, as the JSONC path already does: renaming every bucket in the file would hand the
        // declarations name to the next bucket this config gains.
        bucketBinding === 'DECLARATIONS_CORPUS'
      ) {
        line = replaceTomlStringValue(line, 'bucket_name', names.declarationsBucket);
      } else if (section === '[vars]') {
        // The declarations container reads its target from these vars (ADR-0045).
        if (names.d1Name) line = replaceTomlStringValue(line, 'SIGMA_D1_NAME', names.d1Name);
        if (names.shipEnv) line = replaceTomlStringValue(line, 'SIGMA_SHIP_ENV', names.shipEnv);
        if (names.declarationsBucket)
          line = replaceTomlStringValue(line, 'DECLARATIONS_BUCKET', names.declarationsBucket);
        if (names.sourceCommit)
          line = replaceTomlStringValue(line, 'SIGMA_SOURCE_COMMIT', names.sourceCommit);
      }
      if (section === '[triggers]' && names.etlParked)
        line = line.replace(/^(\s*crons\s*=\s*).*$/, '$1[]');
      else if (section === '[triggers]' && names.cronMinute && /^\s*crons\s*=/.test(line))
        line = line.replace(/"\d+ /g, `"${names.cronMinute} `);
      if (names.d1Name) line = replaceTomlStringValue(line, 'database_name', names.d1Name);
      return line;
    })
    .join('\n');
}

/**
 * SIGMA_ETL_SCHEDULE: `on` (or unset) keeps the committed crons; `off` renders the ETL config with
 * `crons = []`, so `wrangler triggers deploy` removes its Cron Triggers — the ETL is parked, its Workflows
 * still answer a manual trigger. Rolling a release back parks the new ETL this way, with no code upload
 * (docs/runbooks/release-rollback.md). Anything else is refused: a typo must not decide whether
 * production keeps refreshing.
 */
function etlSchedule(value) {
  const schedule = value || 'on';
  if (schedule !== 'on' && schedule !== 'off')
    throw new Error(`SIGMA_ETL_SCHEDULE must be on or off, got ${JSON.stringify(value)}`);
  return schedule;
}

/**
 * SIGMA_ASSISTANT_DEMO_MODE: unset, the web config is rendered without the variable and the site has no demo;
 * `mock` shows the assistant demo with invented data. It is for Dev alone: any other value or environment is
 * refused, whichever config is being rendered.
 */
function assistantDemo(value) {
  if (!value) return '';
  if (value !== 'mock')
    throw new Error(
      `SIGMA_ASSISTANT_DEMO_MODE must be mock or unset, got ${JSON.stringify(value)}`,
    );
  if (process.env.SIGMA_SHIP_ENV !== 'dev')
    throw new Error(
      `SIGMA_ASSISTANT_DEMO_MODE is for SIGMA_SHIP_ENV=dev only, got ${JSON.stringify(process.env.SIGMA_SHIP_ENV ?? '')}`,
    );
  return value;
}

/**
 * SIGMA_ETL_CRON_MINUTE: unset keeps the committed minute of every cron; a minute 0–59 replaces it. The
 * deploy sets it for staging, so Stage and production do not hit the same sources in the same minute;
 * `scheduled` tells the ticks apart without the minute. Anything else is refused.
 */
function cronMinute(value) {
  if (!value) return '';
  if (!/^\d{1,2}$/.test(value) || Number(value) > 59)
    throw new Error(`SIGMA_ETL_CRON_MINUTE must be a minute 0–59, got ${JSON.stringify(value)}`);
  return String(Number(value));
}

function replaceTomlStringValue(line, key, value) {
  return line.replace(
    new RegExp(`^(\\s*${key}\\s*=\\s*")([^"]*)(".*)$`),
    (_match, prefix, _current, suffix) => `${prefix}${escapeTomlBasicString(value)}${suffix}`,
  );
}

function escapeTomlBasicString(value) {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
