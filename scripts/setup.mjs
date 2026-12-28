#!/usr/bin/env node
// One-time local setup: install deps, apply D1 migrations, load the sample data and its rollups.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { posix, relative, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const apiDir = resolve(root, 'apps/web');

/**
 * How to start pnpm without a shell: the command and the arguments that go before pnpm's own. On Windows
 * pnpm is a `.cmd` shim, which execFileSync neither finds by its bare name (ENOENT) nor may start without
 * `shell: true` (EINVAL). `pnpm run` names its real entry point in `npm_execpath`, so that is what starts.
 * Other package managers set the same variable, hence the check that it is pnpm.
 */
export function pnpmCommand({
  entry = process.env.npm_execpath,
  platform = process.platform,
  node = process.execPath,
} = {}) {
  if (!entry) {
    if (platform === 'win32')
      throw new Error('On Windows, setup has to be started by pnpm. Run: pnpm run setup');
    return { cmd: 'pnpm', prefix: [] };
  }
  const name = (platform === 'win32' ? win32 : posix).basename(entry);
  if (!/^pnpm(\.[cm]?js|\.exe)?$/i.test(name))
    throw new Error(`Setup needs pnpm, but ${name} started it. Run: pnpm run setup`);
  return /\.[cm]?js$/i.test(name) ? { cmd: node, prefix: [entry] } : { cmd: entry, prefix: [] };
}

const OLD_SAMPLES = `This local database holds sample records from an earlier setup, whose links do not open.
   Nothing was deleted, and today's samples were left out: beside the old ones they would be counted twice.
   For a clean start: pnpm teardown, then pnpm run setup. Teardown erases ALL local state of the web and ETL
   workers (D1, KV, R2), a corpus loaded with \`pnpm run import\` included.`;
const OTHER_RECORDS = `This local database already holds records that are not samples, from an import that finished or stopped
   halfway. Nothing was deleted, and the sample data was left out: it would be counted together with them.
   To finish an import, run it again. For the samples instead: pnpm teardown, then pnpm run setup. Teardown
   erases ALL local state of the web and ETL workers (D1, KV, R2).`;

/**
 * The setup steps. `pnpm(args, cwd, { capture })` runs pnpm and, with `capture`, returns what it printed;
 * `warn` tells the developer why the sample data was not loaded.
 */
export function setup(pnpm, warn) {
  // Local D1 state lives under apps/web/.wrangler — run everything from there so the api worker's
  // `wrangler dev` sees the same database. Files go in as relative paths: on Windows wrangler is itself a
  // `.cmd` shim, and a checkout path with a space must not travel through it as an argument.
  const d1 = (args, options) => pnpm(['exec', 'wrangler', 'd1', ...args], apiDir, options);
  const execute = (script, flags = [], options) => {
    const file = relative(apiDir, resolve(root, 'scripts', script)).replaceAll('\\', '/');
    return d1(['execute', 'sigma', '--local', ...flags, '--file', file], options);
  };

  pnpm(['install'], root);
  d1(['migrations', 'apply', 'sigma', '--local']);
  const answer = execute('setup-state.sql', ['--json'], { capture: true });
  const [state] = JSON.parse(answer.slice(answer.indexOf('['))).at(-1).results;
  if (state.old_samples) return warn(OLD_SAMPLES);
  if (state.other_records) return warn(OTHER_RECORDS);
  execute('seed.sql');
  // The pages read rollups, not the base tables, and the import builds them with the same file.
  execute('precompute.sql');
}

function main() {
  try {
    const { cmd, prefix } = pnpmCommand();
    console.log('==> Sigma local setup');
    setup(
      (args, cwd, { capture = false } = {}) => {
        console.log(`==> pnpm ${args.join(' ')}`);
        const stdio = ['inherit', capture ? 'pipe' : 'inherit', 'inherit'];
        try {
          return execFileSync(cmd, [...prefix, ...args], { stdio, cwd, encoding: 'utf8' });
        } catch (error) {
          // With --json wrangler reports its error on stdout.
          if (capture && error.stdout) console.error(error.stdout);
          const why = error.code ? ` (${error.code}: ${cmd})` : '';
          throw new Error(
            `\`pnpm ${args.join(' ')}\` failed${why}. Fix what it reports above, then re-run: pnpm run setup`,
          );
        }
      },
      (message) => console.warn(`\n!! ${message}`),
    );
    console.log('\n==> Done. Start everything with: pnpm dev');
  } catch (error) {
    console.error(`\n!! ${error.message}`);
    process.exitCode = 1;
  }
}

// The module URL is the real path: a checkout reached through a symlink must not end in a silent no-op.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  main();
