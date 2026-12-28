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
import { dirname, join, matchesGlob, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyEdit, listErrors, mutate } from './check-mutations.mjs';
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

/** The file and every source it imports from this repository, relative to the root. */
function sourcesOf(file, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  if (!/\.(?:mjs|ts)$/.test(file)) return seen;
  const text = readFileSync(join(ROOT, file), 'utf8');
  for (const [, name] of text.matchAll(/^(?:import|export|\}).*? ?from ['"]([^'"]+)['"]/gm)) {
    const [scope, workspace] = name.split('/');
    // Any file of a workspace package may matter, its package.json stands for all of them.
    if (scope === '@sigma') seen.add(`packages/${workspace}/package.json`);
    if (!name.startsWith('.')) continue;
    const path = relative(ROOT, resolve(ROOT, dirname(file), name));
    const found = [path, `${path}.ts`, `${path}/index.ts`].find(
      (p) => /\.\w+$/.test(p) && existsSync(join(ROOT, p)),
    );
    assert.ok(found, `${file} imports ${name}, which was not found`);
    sourcesOf(found, seen);
  }
  return seen;
}

test('the workflow runs when anything the check runs or reads changes', () => {
  const workflow = readFileSync(join(ROOT, '.github/workflows/mutations.yml'), 'utf8');
  const lists = [...workflow.matchAll(/^ {4}paths:.*\n((?: {6}.*\n)+)/gm)].map(([, block]) =>
    [...block.matchAll(/^ {6}- '?([^'\n]+)'?$/gm)].map(([, pattern]) => pattern),
  );
  assert.equal(lists.length, 2, 'one list for push and one for pull_request');
  assert.deepEqual(lists[0], lists[1]);
  const files = [
    '.github/workflows/mutations.yml',
    'scripts/mutations/node-reporter.mjs',
    'scripts/mutations/vitest-reporter.mjs',
    'scripts/mutations/recorded.mjs',
    // The command itself and "type": "module"; what is installed and where. The settings of pnpm can move
    // the dependencies (modulesDir) while the lockfile stays the same.
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    '.npmrc',
    // The ship reads the triggers from the migrations.
    'packages/db/migrations/0003_related_persons_foundation.sql',
    ...sourcesOf('scripts/check-mutations.mjs'),
    ...MUTATIONS.flatMap((m) => m.edits.flatMap((e) => [...sourcesOf(e.file)])),
    ...MUTATIONS.flatMap((m) => m.runs.flatMap((r) => [...sourcesOf(r.test)])),
  ];
  // vitest takes the settings of the package, and those of the root through them.
  for (const { runner, test: file } of MUTATIONS.flatMap((m) => m.runs)) {
    if (runner !== 'vitest') continue;
    const dir = file.split('/').slice(0, 2).join('/');
    files.push(`${dir}/package.json`, `${dir}/tsconfig.json`, 'tsconfig.base.json');
    files.push(...sourcesOf(`${dir}/vitest.config.ts`));
  }
  assert.ok(files.includes('vitest.shared.ts'), 'the settings of vitest were not followed');
  for (const file of new Set(files))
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
  // An installed dependency is a link to the real one, so the edit would not stay in the copy.
  for (const file of [
    'node_modules/x/i.mjs',
    'packages/a/node_modules/x/i.mjs',
    'a/../node_modules/x',
  ])
    assert.match(errorsWith({ edits: [{ file, from: 'x', to: 'y' }] }), /installed dependency/);
  assert.match(errorsWith({ runs: [] }), /runs no test/);
  const runWith = (change) => errorsWith({ runs: [{ ...good.runs[0], ...change }] });
  assert.match(runWith({ runner: 'jest' }), /unknown runner/);
  assert.match(runWith({ fails: [] }), /names no test/);
  // A pattern that an empty message satisfies accepts any failure at all.
  assert.match(runWith({ fails: [{ name: 'n', message: /.*/ }] }), /needs a pattern/);
  // So does one that only repeats which text assert.match() did not find: any crash leaves it out.
  const absent = /^The input did not match the regular expression \/FAILED\//;
  assert.match(runWith({ fails: [{ name: 'n', message: absent }] }), /must also say/);
  const cause = /^The input did not match the regular expression \/FAILED\/[^]*short by one/;
  assert.equal(runWith({ fails: [{ name: 'n', message: cause }] }), '');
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
  assert.match(output, /✖ does-not-start .*\n.*no test ran, exit code [1-9][^]*SyntaxError/);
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

test('fails when clean code is red outside the named tests', async (t) => {
  const outside = {
    'a hook after the tests':
      "import { after } from 'node:test'; after(() => { throw new Error('boom'); });",
    'an error after the tests': "setTimeout(() => { throw new Error('boom'); }, 50);",
    'an exit code': "process.on('exit', () => { process.exitCode = 3; });",
    'a signal': "process.on('exit', () => process.kill(process.pid, 'SIGKILL'));",
  };
  const expected = {
    'a hook after the tests': /clean code, guard\.test\.mjs: unexpected failure of ".*": boom/,
    'an error after the tests': /unexpected failure of "\(after the tests\)": .*boom/,
    'an exit code': /clean code, guard\.test\.mjs: exit code 3 without a failed test/,
    'a signal': /clean code, guard\.test\.mjs: the tests were stopped by SIGKILL/,
  };
  for (const [what, source] of Object.entries(outside)) {
    const tree = fixture(t, [mutation('no-limit', NO_LIMIT, [LIMIT])], {
      guardTest: `${GUARD_TEST}${source}\n`,
    });
    const { status, output } = await run(tree);
    assert.equal(status, 1, `${what}: ${output}`);
    assert.match(output, expected[what]);
    assert.match(output, /1 of 1 mutations not caught/);
  }
});

test('fails when mutated code also breaks something no one named', async (t) => {
  // Each of these is quiet on clean code. The named test fails as recorded, so only the rest can object.
  const onMutated = {
    'a hook after the tests':
      "import { after } from 'node:test'; after(() => { if (allowed(9)) throw new Error('boom'); });",
    'a hook of a suite':
      "import { after, describe } from 'node:test'; describe('suite', () => { after(() => { if (allowed(9)) throw new Error('boom'); }); test('labels a number', () => {}); });",
    'an error after the tests':
      "if (allowed(9)) setTimeout(() => { throw new Error('boom'); }, 50);",
    'a signal':
      "process.on('exit', () => { if (allowed(9)) process.kill(process.pid, 'SIGKILL'); });",
    'an exit code': "process.on('exit', () => { if (allowed(9)) process.exitCode = 3; });",
  };
  const expected = {
    'a signal': /the tests were stopped by SIGKILL/,
    'an exit code': /exit code 3 on mutated code, expected 1/,
  };
  for (const [what, source] of Object.entries(onMutated)) {
    const tree = fixture(t, [mutation('no-limit', NO_LIMIT, [LIMIT], [LABEL.name])], {
      guardTest: `${GUARD_TEST}${source}\n`,
    });
    const { status, output } = await run(tree);
    assert.equal(status, 1, `${what}: ${output}`);
    assert.doesNotMatch(output, /RED ON CLEAN CODE/, what);
    assert.match(output, expected[what] ?? /unexpected failure of ".*": .*boom/);
  }
});

test('reads vitest the same way: names, messages, and the hooks its json report leaves out', async (t) => {
  const suite = (hook) => `import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { allowed } from './guard.mjs';
describe('guard', () => {
  ${hook}
  it('refuses above the limit', () => expect(allowed(9), 'the limit is gone').toBe(false));
  it('is left out', () => expect(1).toBe(2));
});
`;
  const caught = {
    ...mutation('no-limit', NO_LIMIT, []),
    runs: [
      {
        runner: 'vitest',
        test: 'guard.test.mjs',
        fails: [
          { name: 'guard refuses above the limit', message: /^AssertionError: the limit is gone/ },
        ],
      },
    ],
  };
  const tree = (hook) => {
    const made = fixture(t, [caught], { guardTest: suite(hook) });
    symlinkSync(
      realpathSync(join(ROOT, 'node_modules/vitest')),
      join(made.root, 'node_modules/vitest'),
    );
    return made;
  };
  const [good, clean, mutated, sameTest] = await Promise.all([
    run(tree('')),
    run(tree("afterAll(() => { throw new Error('boom'); });")),
    run(tree("afterAll(() => { if (allowed(9)) throw new Error('boom'); });")),
    run(tree("afterEach(() => { if (allowed(9)) throw new Error('boom'); });")),
  ]);
  assert.equal(good.status, 0, good.output);
  assert.equal(clean.status, 1, clean.output);
  assert.match(
    clean.output,
    /clean code, guard\.test\.mjs: unexpected failure of "guard": Error: boom/,
  );
  assert.equal(mutated.status, 1, mutated.output);
  assert.match(
    mutated.output,
    /✖ no-limit .*\n +guard\.test\.mjs: unexpected failure of "guard": Error: boom/,
  );
  // The hook fails inside the test that was expected to fail, so both errors carry its name.
  assert.equal(sameTest.status, 1, sameTest.output);
  assert.match(
    sameTest.output,
    /✖ no-limit .*\n.*unexpected failure of "guard refuses above the limit": Error: boom/,
  );
});

test('an edit cannot reach the original through a link', async (t) => {
  const edit = { file: 'node_modules/external/i.mjs', from: '1', to: '2' };
  const tree = fixture(t, [{ ...mutation('dependency', {}, [LIMIT]), edits: [edit] }]);
  mkdirSync(join(tree.root, 'node_modules/external'));
  writeFileSync(join(tree.root, edit.file), 'export const one = 1;\n');
  // run() compares the whole tree before and after.
  const { status, output } = await run(tree);
  assert.equal(status, 1, output);
  assert.match(output, /node_modules\/external\/i\.mjs is an installed dependency/);

  // And should a link ever get into a copy by another way, the write itself refuses.
  const copy = join(tree.dir, 'copy');
  mkdirSync(copy);
  symlinkSync(tree.root, join(copy, 'linked'));
  const before = snapshot(tree.root);
  assert.throws(
    () => mutate(copy, [{ file: 'linked/guard.mjs', ...NO_LIMIT }]),
    /leads out of the copy/,
  );
  assert.deepEqual(snapshot(tree.root), before);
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
