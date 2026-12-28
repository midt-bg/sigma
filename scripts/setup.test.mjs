import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pnpmCommand } from './setup.mjs';

// Windows is a substituted platform here: these tests pin what setup would start there, they do not run it.
const NODE = 'C:\\Program Files\\nodejs\\node.exe';
const onWindows = (entry) => pnpmCommand({ entry, platform: 'win32', node: NODE });

test('on Windows pnpm starts through node or its own executable, not by the bare name of its .cmd shim', () => {
  const script = 'C:\\Program Files\\nodejs\\node_modules\\corepack\\pnpm\\10.33.0\\bin\\pnpm.cjs';
  assert.deepEqual(onWindows(script), { cmd: NODE, prefix: [script] });
  const standalone = 'C:\\Users\\Test User\\AppData\\Local\\pnpm\\pnpm.exe';
  assert.deepEqual(onWindows(standalone), { cmd: standalone, prefix: [] });
});

test('without pnpm behind it, setup says what to run instead', () => {
  assert.throws(() => onWindows(''), /started by pnpm\. Run: pnpm run setup$/);
  assert.throws(
    () => onWindows('C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'),
    /npm-cli\.js started it\. Run: pnpm run setup$/,
  );
  assert.throws(
    () => pnpmCommand({ entry: '/usr/lib/node_modules/npm/bin/npm-cli.js', platform: 'linux' }),
    /npm-cli\.js started it\. Run: pnpm run setup$/,
  );
});

test('elsewhere `node scripts/setup.mjs` still finds pnpm on PATH', () => {
  assert.deepEqual(pnpmCommand({ entry: '', platform: 'linux' }), { cmd: 'pnpm', prefix: [] });
});

/** Run the real script in a checkout whose path has a space, with a stand-in for pnpm that records its calls. */
function runSetup(t, { failOn = '', symlinked = false } = {}) {
  const checkout = join(realpathSync(mkdtempSync(join(tmpdir(), 'sigma-setup-'))), 'моят проект');
  t.after(() => rmSync(join(checkout, '..'), { recursive: true, force: true }));
  for (const dir of ['scripts', 'apps/web']) mkdirSync(join(checkout, dir), { recursive: true });
  const script = join(checkout, 'scripts/setup.mjs');
  copyFileSync(join(import.meta.dirname, 'setup.mjs'), script);
  for (const file of readdirSync(import.meta.dirname).filter((name) => name.endsWith('.sql')))
    copyFileSync(join(import.meta.dirname, file), join(checkout, 'scripts', file));
  const log = join(checkout, 'calls.jsonl');
  const entry = join(checkout, 'pnpm.cjs');
  writeFileSync(
    entry,
    `const args = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
if (${JSON.stringify(failOn)} && args.includes(${JSON.stringify(failOn)})) process.exit(1);
if (args.includes('--json')) console.log(JSON.stringify([{ results: [{ old_samples: 0, other_contracts: 0 }] }]));\n`,
  );
  const link = join(checkout, '../link');
  if (symlinked) symlinkSync(checkout, link);
  const { status, stderr } = spawnSync(
    process.execPath,
    [symlinked ? join(link, 'scripts/setup.mjs') : script],
    {
      encoding: 'utf8',
      env: { ...process.env, npm_execpath: entry },
    },
  );
  const calls = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  return { checkout, status, stderr, calls };
}

test('setup runs in a checkout path with a space, and each file it hands over is there', (t) => {
  const { checkout, status, stderr, calls } = runSetup(t);
  assert.equal(status, 0, stderr);
  assert.deepEqual(calls[0], { args: ['install'], cwd: checkout });
  const files = calls.filter((c) => c.args.includes('--file'));
  assert.ok(files.length > 0);
  for (const { args, cwd } of files) {
    const file = args[args.indexOf('--file') + 1];
    assert.ok(!file.includes(' '), `${file} would pass the space on to wrangler's shim`);
    assert.ok(existsSync(join(cwd, file)), `${file} from ${cwd}`);
  }
});

test('a failed step is named, with the command that runs this script and not pnpm’s own `setup`', (t) => {
  for (const [failOn, step] of [
    ['install', 'pnpm install'],
    ['migrations', 'pnpm exec wrangler d1 migrations apply sigma --local'],
    [
      '--json',
      'pnpm exec wrangler d1 execute sigma --local --json --file ../../scripts/setup-state.sql',
    ],
  ]) {
    const { status, stderr, calls } = runSetup(t, { failOn });
    assert.equal(status, 1);
    assert.ok(stderr.includes(`\`${step}\` failed`), stderr);
    assert.match(stderr, /re-run: pnpm run setup$/m);
    assert.doesNotMatch(stderr, /pnpm setup|at .*setup\.mjs/);
    assert.ok(calls.at(-1).args.includes(failOn), 'nothing runs after the failed step');
  }
});

test('setup runs in a checkout reached through a symlink too', (t) => {
  const { status, calls } = runSetup(t, { symlinked: true });
  assert.equal(status, 0);
  assert.ok(calls.length > 1);
});
