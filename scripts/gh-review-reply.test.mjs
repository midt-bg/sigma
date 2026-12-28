// Coverage for the shell-safe review-reply helper (see the gh-review-reply.sh header). The bug it exists
// for: a headless run inlined a Bulgarian reply — „typographic quotes" and all — into a double-quoted shell
// argument, the ASCII " ended the string early and the rest was parsed as shell. The helper hands the body
// to gh by reference (`-F body=@file`), so the shell never sees it.
//
// The tests drive the real script with a stubbed `gh` first on PATH. The stub never reaches the network: it
// records its argv and, as gh would, reads the file behind `body=@…` at the moment of the call. It does not
// prove that GitHub accepts the mutation.
//
// Run: node --test scripts/gh-review-reply.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./gh-review-reply.sh', import.meta.url));

const FAKE_GH = `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const argv = process.argv.slice(2);
const file = argv.find((a) => a.startsWith('body=@'))?.slice('body=@'.length);
const body = file && readFileSync(file, 'utf8');
appendFileSync(process.env.GH_FAKE_LOG, JSON.stringify({ argv, file, body }) + '\\n');
if (process.env.GH_FAKE_EXIT !== '0') console.error('gh: refused');
process.exit(Number(process.env.GH_FAKE_EXIT));
`;

/**
 * Runs the helper with the arguments `args(dir)` gives. `file` is written to <dir>/body.md, `stdin` is piped
 * in, `ghExit` is what the stub exits with. `left` lists what the run left in its TMPDIR.
 */
function run(args, { file, stdin = '', ghExit = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gh-reply-'));
  try {
    const log = join(dir, 'calls.log');
    const tmp = join(dir, 'tmp');
    mkdirSync(join(dir, 'bin'));
    mkdirSync(tmp);
    writeFileSync(join(dir, 'bin/gh'), FAKE_GH);
    chmodSync(join(dir, 'bin/gh'), 0o755);
    if (file !== undefined) writeFileSync(join(dir, 'body.md'), file);
    const res = spawnSync('bash', [SCRIPT, ...args(dir)], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 30_000,
      input: stdin,
      env: {
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        TMPDIR: tmp,
        GH_FAKE_LOG: log,
        GH_FAKE_EXIT: String(ghExit),
      },
    });
    const calls = existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse)
      : [];
    const { status, stdout, stderr } = res;
    return { status, stdout, stderr, calls, left: readdirSync(tmp), dirEntries: readdirSync(dir) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const fromFile = (file, options) =>
  run((dir) => ['THREAD_ID', join(dir, 'body.md')], { file, ...options });
const fromStdin = (stdin, options) => run(() => ['THREAD_ID', '-'], { stdin, ...options });

// Everything a shell could trip over or expand, in one Bulgarian reply.
const BODY = [
  'Потвърждение (вече заведено): „пълна" година — не грешка.',
  `Кавички " ' и „“, апострофи \`touch pwned\`, $(touch pwned), \${HOME} $PATH, \\n, !!, * ; & | > x`,
  '@файл',
  '',
  '  отстъп и празен ред накрая  ',
  '',
].join('\n');

test('a wrong set of arguments exits 2 with the usage and never calls gh', () => {
  for (const args of [
    [],
    ['THREAD_ID'],
    ['THREAD_ID', 'a', 'b'],
    ['--resolve'],
    ['--resolve', ''],
    ['--resolve', 'THREAD_ID', 'extra'],
    ['--help', '-'],
    ['', '-'],
  ]) {
    const { status, stderr, calls } = run(() => args, { stdin: 'text' });
    assert.equal(status, 2, JSON.stringify(args));
    assert.match(stderr, /usage:/);
    assert.deepEqual(calls, []);
  }
});

test('a body path that is missing or not a regular file exits 1 before gh', () => {
  for (const path of ['nowhere.md', 'tmp', '/dev/stdin']) {
    const { status, stderr, calls } = run(() => ['THREAD_ID', path], { stdin: 'text' });
    assert.equal(status, 1, path);
    assert.match(stderr, /HALT: body file not readable/);
    assert.deepEqual(calls, []);
  }
});

test('an empty body, or one of only spaces of any kind and line breaks, is refused before gh', () => {
  for (const body of [
    '',
    ' ',
    '\n',
    '\n\n\n',
    ' \t \r\n  \n',
    '\u00a0',
    '\u2003\u3000\n\u202f',
    '\ufeff\u200b\n',
  ]) {
    for (const reply of [fromFile, fromStdin]) {
      const { status, stdout, stderr, calls, left } = reply(body);
      assert.equal(status, 1, `${reply.name} ${JSON.stringify(body)}`);
      assert.match(stderr, /HALT: body is empty or only whitespace/);
      assert.equal(stdout, '');
      assert.deepEqual(calls, []);
      assert.deepEqual(left, []);
    }
  }
});

test('a body from a file reaches gh word for word, by reference', () => {
  const { status, stdout, calls, dirEntries } = fromFile(BODY);
  assert.equal(status, 0);
  assert.match(stdout, /REPLIED THREAD_ID/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body, BODY);
  assert.ok(calls[0].argv.includes('id=THREAD_ID'));
  assert.ok(!calls[0].argv.some((a) => a.includes('пълна')), 'the text itself is not an argument');
  assert.ok(!dirEntries.includes('pwned'), 'nothing in the text was executed');
  assert.ok(dirEntries.includes('body.md'), 'the file of the caller stays');
});

test('a body on stdin reaches gh word for word, and its temp file is gone afterwards', () => {
  const { status, stdout, calls, left, dirEntries } = fromStdin(BODY);
  assert.equal(status, 0);
  assert.match(stdout, /REPLIED THREAD_ID/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body, BODY);
  assert.ok(!dirEntries.includes('pwned'), 'nothing in the text was executed');
  assert.match(calls[0].file, /\/tmp\/[^/]+$/, 'the temp file was in the TMPDIR that is checked');
  assert.deepEqual(left, []);
});

test('a refusal from gh is a failure, without a success line or a leftover temp file', () => {
  const resolveThread = (_, options) => run(() => ['--resolve', 'THREAD_ID'], options);
  for (const call of [fromFile, fromStdin, resolveThread]) {
    const { status, stdout, stderr, calls, left } = call('text', { ghExit: 4 });
    assert.equal(status, 4);
    assert.match(stderr, /gh: refused/);
    assert.doesNotMatch(stdout, /REPLIED|RESOLVED/);
    assert.equal(calls.length, 1);
    assert.deepEqual(left, []);
  }
});

test('only --resolve resolves a thread, and it posts nothing', () => {
  for (const reply of [fromFile, fromStdin]) {
    const { argv } = reply('text').calls[0];
    assert.ok(argv.some((a) => a.includes('addPullRequestReviewThreadReply')));
    assert.ok(!argv.some((a) => /resolve/i.test(a)));
  }
  const { status, stdout, calls } = run(() => ['--resolve', 'THREAD_ID']);
  assert.equal(status, 0);
  assert.match(stdout, /RESOLVED THREAD_ID/);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].argv.some((a) => a.includes('resolveReviewThread')));
  assert.ok(calls[0].argv.includes('id=THREAD_ID'));
  assert.ok(!calls[0].argv.some((a) => a.includes('addPullRequestReviewThreadReply')));
});
