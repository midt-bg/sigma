import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEdit, listErrors } from './check-mutations.mjs';
import { MUTATIONS } from './mutations/recorded.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SCRIPT = join(HERE, 'check-mutations.mjs');

// ── the recorded list against the current tree ─────────────────────────────────

test('every recorded mutation is complete and still applies', () => {
  assert.deepEqual(listErrors(MUTATIONS), []);
  for (const { id, edits, runs } of MUTATIONS) {
    const texts = new Map();
    for (const edit of edits) {
      const text = texts.get(edit.file) ?? readFileSync(join(ROOT, edit.file), 'utf8');
      assert.doesNotThrow(
        () => texts.set(edit.file, applyEdit(text, edit)),
        `${id} does not apply`,
      );
    }
    for (const { test: file } of runs) assert.ok(existsSync(join(ROOT, file)), `${id}: no ${file}`);
  }
});

test('the workflow runs when a mutated file or one of its tests changes', () => {
  const workflow = readFileSync(join(ROOT, '.github/workflows/mutations.yml'), 'utf8');
  const lists = [...workflow.matchAll(/^ {4}paths:.*\n((?: {6}.*\n)+)/gm)].map(([, block]) =>
    [...block.matchAll(/^ {6}- '?([^'\n]+)'?$/gm)].map(([, pattern]) => pattern),
  );
  assert.equal(lists.length, 2, 'one list for push and one for pull_request');
  assert.deepEqual(lists[0], lists[1]);
  const files = MUTATIONS.flatMap((m) => [
    ...m.edits.map((e) => e.file),
    ...m.runs.map((r) => r.test),
  ]);
  for (const file of files)
    assert.ok(
      lists[0].some((pattern) => matchesGlob(file, pattern)),
      `${file} is in no path of the workflow`,
    );
});

test('a list that could not prove anything is refused', () => {
  const good = {
    id: 'a',
    edits: [{ file: 'a.mjs', from: 'x', to: 'y' }],
    runs: [{ runner: 'node', test: 'a.test.mjs', fails: [{ name: 'n', message: /^m/ }] }],
  };
  assert.deepEqual(listErrors([good]), []);
  assert.match(listErrors([]).join(), /empty/);
  assert.match(listErrors([good, good]).join(), /listed twice/);
  const errorsWith = (change) => listErrors([{ ...good, ...change }]).join();
  assert.match(errorsWith({ edits: [] }), /changes nothing/);
  assert.match(
    errorsWith({ edits: [{ file: '../a.mjs', from: 'x', to: 'y' }] }),
    /not a path inside/,
  );
  assert.match(
    errorsWith({ edits: [{ file: '/etc/a', from: 'x', to: 'y' }] }),
    /not a path inside/,
  );
  assert.match(errorsWith({ runs: [] }), /runs no test/);
  const runWith = (change) => errorsWith({ runs: [{ ...good.runs[0], ...change }] });
  assert.match(runWith({ runner: 'jest' }), /unknown runner/);
  assert.match(runWith({ fails: [] }), /names no test/);
  // A pattern that an empty message satisfies accepts any failure at all.
  assert.match(runWith({ fails: [{ name: 'n', message: /.*/ }] }), /needs a pattern/);
});

// ── the script over small trees of its own ─────────────────────────────────────

const GUARD = `import { limit } from '@fixture/limit';
export const allowed = (n) => n < limit;
export const label = (n) => 'n=' + n;
`;
// The test writes where vitest and the scripts under test write: beside the sources and in node_modules.
const GUARD_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { allowed, label } from './guard.mjs';
writeFileSync(new URL('./written-by-a-test', import.meta.url), '');
writeFileSync(new URL('./node_modules/.cache-of-a-test', import.meta.url), '');
test('refuses above the limit', () => assert.equal(allowed(9), false, 'the limit is gone'));
test('labels a number', () => assert.equal(label(1), 'n=1', 'the label is wrong'));
`;

const mutation = (id, edit, fails, passes = []) => ({
  id,
  edits: [{ file: 'guard.mjs', ...edit }],
  runs: [{ runner: 'node', test: 'guard.test.mjs', fails, passes }],
});
const LIMIT = { name: 'refuses above the limit', message: /^the limit is gone/ };
const LABEL = { name: 'labels a number', message: /^the label is wrong/ };
const NO_LIMIT = { from: 'n < limit', to: 'true' };

/** Mutations as source: the list is a module, and its patterns are regular expressions. */
const listSource = (mutations) => {
  const source = (v) =>
    v instanceof RegExp
      ? String(v)
      : Array.isArray(v)
        ? `[${v.map(source)}]`
        : v && typeof v === 'object'
          ? `{${Object.entries(v).map(([k, x]) => `${k}:${source(x)}`)}}`
          : JSON.stringify(v);
  return `export const MUTATIONS = ${source(mutations)};\n`;
};

/** A tree with a workspace package, a list beside it and a temp directory of its own. */
function fixture(t, mutations, { guard = GUARD, guardTest = GUARD_TEST } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'check-mutations-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'tree');
  const temp = join(dir, 'temp');
  for (const path of [temp, join(root, 'packages/limit'), join(root, 'node_modules/@fixture')])
    mkdirSync(path, { recursive: true });
  const write = (file, text) => writeFileSync(join(root, file), text);
  write(
    'packages/limit/package.json',
    '{"name":"@fixture/limit","type":"module","exports":"./i.mjs"}',
  );
  write('packages/limit/i.mjs', 'export const limit = 5;\n');
  symlinkSync('../../packages/limit', join(root, 'node_modules/@fixture/limit'));
  write('guard.mjs', guard);
  write('guard.test.mjs', guardTest);
  write('.env', 'not-for-a-copy=1');
  const list = join(dir, 'list.mjs');
  writeFileSync(list, listSource(mutations));
  return { dir, root, temp, list };
}

/** Everything a write would change: names, contents, link targets and modification times. */
function snapshot(root) {
  return readdirSync(root, { recursive: true })
    .sort()
    .map((name) => {
      const path = join(root, name);
      const stat = lstatSync(path);
      const content = stat.isSymbolicLink()
        ? readlinkSync(path)
        : stat.isFile()
          ? readFileSync(path, 'utf8')
          : '';
      return [name, stat.mode, stat.mtimeMs, content];
    });
}

function start({ root, temp, list }, args = [], env = {}) {
  const child = spawn(process.execPath, [SCRIPT, `--root=${root}`, `--list=${list}`, ...args], {
    env: { ...process.env, TMPDIR: temp, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', (text) => (output += text));
  const ended = new Promise((done) =>
    child.on('close', (status, signal) => done({ status, signal, output })),
  );
  return { child, ended };
}

const run = async (tree, args) => {
  const before = snapshot(tree.root);
  const result = await start(tree, args).ended;
  assert.deepEqual(snapshot(tree.root), before, 'the working tree changed');
  assert.deepEqual(readdirSync(tree.temp), [], 'the temporary folder was left behind');
  return result;
};

test('passes when the named test fails with the recorded message, and leaves nothing behind', async (t) => {
  const inWorkspace = {
    ...mutation('limit-raised', {}, [LIMIT], [LABEL.name]),
    edits: [{ file: 'packages/limit/i.mjs', from: '5', to: '50' }],
  };
  const { status, output } = await run(
    fixture(t, [mutation('no-limit', NO_LIMIT, [LIMIT], [LABEL.name]), inWorkspace]),
  );
  assert.equal(status, 0, output);
  // The second one is seen only if the copy loads its own workspace package, not the original.
  assert.match(output, /✔ no-limit/);
  assert.match(output, /✔ limit-raised/);
  assert.match(output, /all 2 mutations caught/);
});

test('fails for a mutation that is not applied, not noticed, or noticed for another reason', async (t) => {
  const { status, output } = await run(
    fixture(t, [
      mutation('caught', NO_LIMIT, [LIMIT]),
      mutation('gone', { from: 'n <= limit', to: 'true' }, [LIMIT]),
      mutation('ambiguous', { from: 'export', to: '' }, [LIMIT]),
      mutation('survivor', { from: 'n < limit', to: 'n <= limit' }, [LIMIT]),
      mutation('does-not-start', { from: 'n < limit', to: 'n < ' }, [LIMIT]),
      mutation('throws', { from: 'n < limit', to: "(() => { throw new Error('boom'); })()" }, [
        LIMIT,
      ]),
      mutation(
        'breaks-more',
        {
          from: GUARD.slice(GUARD.indexOf('export')),
          to: 'export const allowed = () => true, label = () => 0;',
        },
        [LIMIT],
        [LABEL.name],
      ),
    ]),
  );
  assert.equal(status, 1, output);
  assert.match(output, /✔ caught/);
  assert.match(output, /✖ gone .*\n +NOT APPLIED: the fragment is in guard\.mjs 0 times/);
  assert.match(output, /✖ ambiguous .*\n +NOT APPLIED: the fragment is in guard\.mjs 2 times/);
  assert.match(output, /✖ survivor .*\n.*SURVIVED: "refuses above the limit" still passes/);
  assert.match(output, /✖ does-not-start .*\n.*"refuses above the limit" did not run/);
  assert.match(output, /✖ throws .*\n.*failed for another reason, expected .*: boom/);
  assert.match(output, /✖ breaks-more .*\n.*"labels a number" must keep passing, but failed/);
  assert.match(output, /6 of 7 mutations not caught/);
});

test('fails when a named test is red or missing on clean code', async (t) => {
  const missing = { name: 'renamed since', message: /^x/ };
  const { status, output } = await run(
    fixture(t, [mutation('red', NO_LIMIT, [LABEL]), mutation('renamed', NO_LIMIT, [missing])], {
      guard: GUARD.replace("'n='", "'N='"),
    }),
  );
  assert.equal(status, 1, output);
  assert.match(
    output,
    /✖ red .*\n +clean code, guard\.test\.mjs: "labels a number" failed: the label is wrong/,
  );
  assert.match(output, /✖ renamed .*\n +clean code, guard\.test\.mjs: "renamed since" did not run/);
});

test('fails when a test does not finish in time', async (t) => {
  const hang = { from: 'n < limit', to: '(() => { for (;;); })()' };
  const { status, output } = await run(fixture(t, [mutation('hang', hang, [LIMIT])]), [
    '--timeout-s=5',
  ]);
  assert.equal(status, 1, output);
  assert.match(output, /✖ hang .*\n.*no result after 5 s/);
});

test('the tests get neither the credentials nor the home folder of whoever runs the check', async (t) => {
  const tree = fixture(t, [mutation('no-limit', NO_LIMIT, [LIMIT])], {
    guardTest: `${GUARD_TEST}
import { existsSync } from 'node:fs';
if (process.env.CLOUDFLARE_API_TOKEN || process.env.SIGMA_D1_NAME) throw new Error('leaked');
if (process.env.HOME === ${JSON.stringify(process.env.HOME ?? '/')}) throw new Error('real home');
if (existsSync(new URL('./.env', import.meta.url))) throw new Error('copied .env');
`,
  });
  const env = { CLOUDFLARE_API_TOKEN: 'synthetic', SIGMA_D1_NAME: 'synthetic' };
  const { status, output } = await start(tree, [], env).ended;
  assert.equal(status, 0, output);
});

for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
])
  test(`${signal} in the middle of a mutation stops the tests, cleans up and leaves the tree alone`, async (t) => {
    // On mutated code the test starts a process of its own and waits for it, as the ship tests do.
    const guardTest = (marker) => `${GUARD_TEST}
import { spawnSync } from 'node:child_process';
if (allowed(9)) spawnSync(process.execPath, ['-e', ${JSON.stringify(
      `require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000)`,
    )}]);
`;
    const tree = fixture(t, [mutation('no-limit', NO_LIMIT, [LIMIT])]);
    const marker = join(tree.dir, 'started');
    writeFileSync(join(tree.root, 'guard.test.mjs'), guardTest(marker));
    const before = snapshot(tree.root);
    const { child, ended } = start(tree);
    const pid = await until(() => existsSync(marker) && Number(readFileSync(marker, 'utf8')));
    child.kill(signal);
    const { status, output } = await ended;
    assert.equal(status, code, output);
    assert.deepEqual(snapshot(tree.root), before, 'the working tree changed');
    assert.deepEqual(readdirSync(tree.temp), [], 'the temporary folder was left behind');
    await until(() => !alive(pid));
  });

const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

async function until(ready) {
  for (let i = 0; i < 600; i++) {
    const value = ready();
    if (value) return value;
    await new Promise((wake) => setTimeout(wake, 100));
  }
  throw new Error('waited a minute in vain');
}

test('refuses to work when the temp directory is inside the tree', async (t) => {
  const tree = fixture(t, [mutation('no-limit', NO_LIMIT, [LIMIT])]);
  const before = snapshot(tree.root);
  const { status, output } = await start({ ...tree, temp: join(tree.root, 'packages') }).ended;
  assert.equal(status, 1);
  assert.match(output, /is inside the working tree/);
  assert.deepEqual(snapshot(tree.root), before);
});
