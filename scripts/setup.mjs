#!/usr/bin/env node
// One-time local setup: install deps, apply D1 migrations, seed sample data.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { posix, relative, resolve, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const apiDir = resolve(root, 'apps/web');
const seedFile = resolve(root, 'scripts/seed.sql');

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

/** The setup steps, over a function that runs pnpm with the given arguments in the given directory. */
export function setup(pnpm) {
  // Local D1 state lives under apps/web/.wrangler — run migrate + seed from there so the api worker's
  // `wrangler dev` sees the same database. The file goes in as a relative path: on Windows wrangler is
  // itself a `.cmd` shim, and a checkout path with a space must not travel through it as an argument.
  const d1 = (...args) => pnpm(['exec', 'wrangler', 'd1', ...args], apiDir);
  const execute = (file) =>
    d1('execute', 'sigma', '--local', '--file', relative(apiDir, file).replaceAll('\\', '/'));

  pnpm(['install'], root);
  d1('migrations', 'apply', 'sigma', '--local');
  execute(seedFile);
}

function main() {
  try {
    const { cmd, prefix } = pnpmCommand();
    console.log('==> Sigma local setup');
    setup((args, cwd) => {
      console.log(`==> pnpm ${args.join(' ')}`);
      try {
        execFileSync(cmd, [...prefix, ...args], { stdio: 'inherit', cwd });
      } catch (error) {
        const why = error.code ? ` (${error.code}: ${cmd})` : '';
        throw new Error(
          `\`pnpm ${args.join(' ')}\` failed${why}. Fix what it reports above, then re-run: pnpm run setup`,
        );
      }
    });
    console.log('\n==> Done. Start everything with: pnpm dev');
  } catch (error) {
    console.error(`\n!! ${error.message}`);
    process.exitCode = 1;
  }
}

// The module URL is the real path: a checkout reached through a symlink must not end in a silent no-op.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  main();
