// Adversarial unit tests for the docs-integrity gate. These exist because the
// gate shipped with three edge-case bugs a happy-path run could not surface
// (PR #182 review): a URL false-positive, a non-.md false-positive, and a
// main-module guard that silently no-oped on encoded paths. Each is pinned here.
//
// The link checks (#214) run the script itself in a throwaway repo, so what is asserted is the exit code
// and the message CI would show, not the return value of a helper.
//
// Run: node --test scripts/check-docs.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  extractDocsRefs,
  linkTargets,
  isMarkdown,
  isTestFile,
  isLockedMigration,
  computeOrphans,
  isMain,
} from './check-docs.mjs';

test('extractDocsRefs finds root-relative docs refs', () => {
  assert.deepEqual(extractDocsRefs('see docs/etl.md and docs/adr/README.md.'), [
    'docs/etl.md',
    'docs/adr/README.md',
  ]);
});

test('extractDocsRefs ignores docs/*.md inside an external URL (finding #2)', () => {
  const text = 'ref https://github.com/other/repo/blob/main/docs/foo.md end';
  assert.deepEqual(extractDocsRefs(text), []);
});

test('extractDocsRefs ignores a non-root path segment', () => {
  assert.deepEqual(extractDocsRefs('packages/x/docs/y.md'), []);
});

test('extractDocsRefs does not false-match .markdown', () => {
  assert.deepEqual(extractDocsRefs('see docs/etl.markdown'), []);
});

test('linkTargets keeps internal links (inline, anchored, titled, reference-style) and skips external URLs', () => {
  const text = [
    '[a](core-scope.md) [b](https://x.dev/y/z.md) [c](adr/README.md#top)',
    '[d](etl.md "ETL doc")',
    '[ref]: v1-implementation-plan.md',
  ].join('\n');
  assert.deepEqual(linkTargets(text).sort(), [
    'adr/README.md',
    'core-scope.md',
    'etl.md',
    'v1-implementation-plan.md',
  ]);
});

test('isMarkdown rejects non-.md files that live under docs/ (finding #1)', () => {
  assert.equal(isMarkdown('docs/spec/contracts.md'), true);
  assert.equal(isMarkdown('docs/spec/schema.json'), false);
  assert.equal(isMarkdown('docs/fixtures/sample.yaml'), false);
});

test('isTestFile matches test/spec files so their fixture paths are not scanned as refs', () => {
  assert.equal(isTestFile('scripts/check-docs.test.mjs'), true);
  assert.equal(isTestFile('apps/web/app/lib/riskLogic.test.ts'), true);
  assert.equal(isTestFile('packages/x/foo.spec.tsx'), true);
  assert.equal(isTestFile('scripts/check-docs.mjs'), false);
  assert.equal(isTestFile('docs/core-scope.md'), false);
});

test('computeOrphans excludes indexed and exempt docs', () => {
  const orphans = computeOrphans(
    ['docs/a.md', 'docs/b.md', 'docs/README.md'],
    new Set(['docs/a.md']),
    new Set(['docs/README.md']),
  );
  assert.deepEqual(orphans, ['docs/b.md']);
});

test('isMain is robust to a checkout path with a space (finding #3)', () => {
  const argv = '/tmp/a b/scripts/check-docs.mjs';
  const url = pathToFileURL(argv).href; // file:///tmp/a%20b/scripts/check-docs.mjs
  assert.equal(isMain(url, argv), true);
  // the old idiom `file://${argv}` would have produced an unencoded, mismatching string
  assert.notEqual(url, `file://${argv}`);
});

test('isMain is false when imported (argv points elsewhere) and safe when argv is undefined', () => {
  assert.equal(isMain('file:///a/check-docs.mjs', '/a/some-test.mjs'), false);
  assert.equal(isMain('file:///a/check-docs.mjs', undefined), false);
});

test('isLockedMigration matches applied migrations, whose frozen text may name a doc that moved since', () => {
  assert.equal(isLockedMigration('/repo/packages/db/migrations/0000_init.sql'), true);
  assert.equal(
    isLockedMigration('packages/db/migrations/0025_joint_procurement_and_ordering_unit.sql'),
    true,
  );
  assert.equal(isLockedMigration('packages/db/src/migrations.test.ts'), false);
  assert.equal(isLockedMigration('scripts/precompute.sql'), false);
  assert.equal(isLockedMigration('packages/db/migrations/notes.sql'), false);
});

const SCRIPT = fileURLToPath(new URL('./check-docs.mjs', import.meta.url));

/**
 * Runs the gate in a repo made of `files`; docs/README.md links the docs, so none of them is an orphan.
 * `symlinks` maps a path in the repo to what the link says.
 */
function check(files, symlinks = {}) {
  const parent = mkdtempSync(join(tmpdir(), 'check-docs-'));
  const root = join(parent, 'repo');
  try {
    const docs = Object.keys(files).filter((f) => /^docs\/.*\.md$/.test(f));
    const index = docs.map((f) => `- [d](${encodeURI(f.slice('docs/'.length))})`).join('\n');
    const all = { 'docs/README.md': `# Index\n\n${index}\n`, ...files };
    for (const [path, text] of Object.entries(all)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    for (const [path, to] of Object.entries(symlinks)) symlinkSync(to, join(root, path));
    // Not in scripts/, which the gate scans: its own source names docs this repo does not have.
    mkdirSync(join(root, 'gate'));
    copyFileSync(SCRIPT, join(root, 'gate/check-docs.mjs'));
    const run = spawnSync(process.execPath, [join(root, 'gate/check-docs.mjs')], {
      encoding: 'utf8',
    });
    const errors = run.stderr.split('\n').filter((l) => l && !l.startsWith('check-docs:'));
    return { status: run.status, errors };
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

function assertOk(files) {
  assert.deepEqual(check(files), { status: 0, errors: [] });
}

/** `expected` is one `target (in file:line): reason` per broken link, in order. */
function assertBroken(files, expected) {
  assert.deepEqual(check(files), { status: 1, errors: expected.map((e) => `broken link: ${e}`) });
}

const NO_FILE = 'no such file or directory';

test('links: a missing document fails and names the file, the line and the target', () => {
  assertBroken({ 'docs/a.md': '# A\n\n[b](b.md)\n' }, [`b.md (in docs/a.md:3): ${NO_FILE}`]);
  assertOk({ 'docs/a.md': '[b](b.md)', 'docs/b.md': '# B' });
});

test('links: every way of writing a link is checked', () => {
  const forms = [
    '[x](gone.md "Title")',
    "[x](gone.md 'Title')",
    '[x](<gone.md>)',
    '[x](\n  gone.md)',
    '![x](gone.md)',
    '[`code`](gone.md)',
    '[![x](https://example.com/i.png)](gone.md)',
    '[x][ref]\n\n[ref]: gone.md',
    '[x][ref]\n\n[ref]:\n  gone.md\n  "Title"',
    '<a href="gone.md">x</a>',
    "<img alt='' src='gone.md'>",
    '- item\n\n    [x](gone.md) continues the item',
    '| a |\n|---|\n| [x](gone.md) |',
    '> [x](gone.md)',
    'a stray ` backtick\n\n[x](gone.md) and another `',
  ];
  for (const form of forms) {
    const { status, errors } = check({ 'docs/a.md': form });
    assert.equal(status, 1, form);
    assert.equal(errors.length, 1, form);
    assert.match(errors[0], /^broken link: gone\.md /, form);
  }
});

test('links: documents outside docs/ are checked too', () => {
  for (const file of [
    'README.md',
    'SECURITY.md',
    '.github/PULL_REQUEST_TEMPLATE.md',
    '.claude/commands/x.md',
    'containers/x/README.md',
    'misc/README.md',
    '.claude/agents/x/y.md',
    'apps/web/README.md',
  ])
    assertBroken({ [file]: '[x](gone.md)' }, [`gone.md (in ${file}:1): ${NO_FILE}`]);
  assertOk({ 'misc/node_modules/x/README.md': '[x](gone.md)', 'apps/web/build/x.md': '[x](y.md)' });
});

test('links: other files and directories must exist as well', () => {
  assertOk({
    'docs/a.md': '[f](../scripts/x.sql) [d](../scripts/) [d](../scripts) [l](../scripts/x.sql#L3)',
    'scripts/x.sql': '',
  });
  assertBroken(
    { 'docs/a.md': '[f](../scripts/y.sql)\n[d](../nowhere/)\n[n](b.md/)', 'docs/b.md': '' },
    [
      `../scripts/y.sql (in docs/a.md:1): ${NO_FILE}`,
      `../nowhere/ (in docs/a.md:2): ${NO_FILE}`,
      'b.md/ (in docs/a.md:3): not a directory',
    ],
  );
});

test('links: parent directories and root-relative paths resolve inside the repo', () => {
  assertOk({
    'docs/adr/a.md': '[r](../../README.md) [b](../b.md) [abs](/docs/b.md)',
    'docs/b.md': '',
    'README.md': '',
  });
  assertBroken({ 'docs/adr/a.md': '[r](../README2.md) [abs](/b.md)' }, [
    `../README2.md (in docs/adr/a.md:1): ${NO_FILE}`,
    `/b.md (in docs/adr/a.md:1): ${NO_FILE}`,
  ]);
});

test('links: leaving the repo is an error, even where the target exists or the path comes back', () => {
  const outside = 'points outside the repository';
  assertBroken({ 'docs/a.md': '[x](../../)\n[y](../../repo/docs/a.md)\n[z](/../repo)' }, [
    `../../ (in docs/a.md:1): ${outside}`,
    `../../repo/docs/a.md (in docs/a.md:2): ${outside}`,
    `/../repo (in docs/a.md:3): ${outside}`,
  ]);
});

test('links: percent-encoded paths and anchors are decoded', () => {
  const target = { 'docs/две думи.md': '# Обща част\n' };
  assertOk({
    'docs/a.md': `[x](${encodeURI('две думи.md')}#${encodeURIComponent('обща-част')}) [y](<две думи.md>)`,
    ...target,
  });
  assertBroken({ 'docs/a.md': '[x](%D0%B4%D0%B2%D0%B5.md)\n[y](100%.md)', ...target }, [
    `%D0%B4%D0%B2%D0%B5.md (in docs/a.md:1): ${NO_FILE}`,
    '100%.md (in docs/a.md:2): malformed percent-encoding',
  ]);
});

test('anchors: in the same document, in another one and in the README of a directory', () => {
  const docs = { 'docs/b.md': '# Б\n\n## Втора част\n', 'docs/adr/README.md': '# Решения\n' };
  assertOk({
    'docs/a.md': '# А\n\n[1](#а) [2](b.md#втора-част) [3](adr/#решения) [4](#)',
    ...docs,
  });
  assertBroken({ 'docs/a.md': '# А\n\n[1](#б)\n[2](b.md#трета-част)\n[3](adr/#няма)', ...docs }, [
    '#б (in docs/a.md:3): no anchor #б',
    'b.md#трета-част (in docs/a.md:4): no anchor #трета-част',
    'adr/#няма (in docs/a.md:5): no anchor #няма',
  ]);
});

test('anchors: follow the rules of GitHub for the text of a heading', () => {
  const headings = [
    ['## Как работи — рендериране през env', 'как-работи--рендериране-през-env'],
    ['## 6. Публичност, Access и `workers.dev`', '6-публичност-access-и-workersdev'],
    ['## Полето `value_flag` и _курсив_', 'полето-value_flag-и-курсив'],
    ['## **Важно**: „кавички“ (скоби) / №5', 'важно-кавички-скоби--5'],
    ['## [Връзка](https://example.com/x_(y)) в заглавие ##', 'връзка-в-заглавие'],
    ['## Къде & кога &amp; защо', 'къде--кога--защо'],
    ['## `<код>` <!-- бележка -->', 'код'],
    ['> ## В цитат', 'в-цитат'],
    ['Подчертано заглавие\n===', 'подчертано-заглавие'],
    ['Второ ниво\n---', 'второ-ниво'],
  ];
  for (const [heading, anchor] of headings)
    assertOk({ 'docs/a.md': `[x](#${anchor})\n\n${heading}\n` });
  // As written, without the rules: capitals stay different, and so does the punctuation.
  assertBroken({ 'docs/a.md': '[x](#Схемата)\n\n## Схемата\n' }, [
    '#Схемата (in docs/a.md:1): no anchor #Схемата',
  ]);
});

test('anchors: repeated headings are numbered, past a number that is already taken', () => {
  const text = '## Част\n\n## Част\n\n## Част 2\n\n## Част\n\n## Част\n';
  // GitHub: част, част-1, част-2 (its own heading), then част-3 and част-4.
  const links = ['част', 'част-1', 'част-2', 'част-3', 'част-4'].map((a) => `[x](#${a})`).join(' ');
  assertOk({ 'docs/a.md': `${links}\n\n${text}` });
  assertBroken({ 'docs/a.md': `[x](#част-5)\n\n${text}` }, [
    '#част-5 (in docs/a.md:1): no anchor #част-5',
  ]);
});

test('anchors: explicit ids count, ids and headings in code do not', () => {
  assertOk({ 'docs/a.md': '[1](#Мое-1) [2](#старо)\n\n<a id="Мое-1"></a>\n<a name="старо"></a>' });
  assertBroken({ 'docs/a.md': '[1](#a)\n[2](#b)\n\n`<a id="a"></a>`\n\n```sh\n# b\n```\n' }, [
    '#a (in docs/a.md:1): no anchor #a',
    '#b (in docs/a.md:2): no anchor #b',
  ]);
});

test('links: external addresses and examples in code are left alone', () => {
  assertOk({
    'docs/a.md': [
      '[a](https://example.com/gone.md#x) [b](mailto:a@example.com) [c](//example.com/gone.md)',
      '`[x](gone.md)` and ``a ` [x](gone.md)``',
      '```md\n[x](gone.md)\n```',
      '~~~~\n~~~\n[x](gone.md)\n~~~~',
      '- item\n\n  ```md\n  [x](gone.md)\n  ```\n\n      [x](gone.md)',
      'text\n\n    [x](gone.md)\n\n    [y](gone.md)',
      '<!-- [x](gone.md) -->',
      '[^1]: gone.md',
      '\\[x\\](gone.md)',
    ].join('\n\n'),
  });
});

test('links: a fence closes where it should, so a link after the example is still checked', () => {
  assertBroken({ 'docs/a.md': '````md\n```\n[x](one.md)\n````\n\n[y](two.md)\n' }, [
    `two.md (in docs/a.md:6): ${NO_FILE}`,
  ]);
});

test('links: a fence is not closed by one indented four or more, nor by one behind a quote marker', () => {
  const link = '[x](gone.md)';
  for (const example of [
    `\`\`\`md\n    \`\`\`\n${link}\n\`\`\``,
    `- a\n\n  \`\`\`md\n      \`\`\`\n  ${link}\n  \`\`\``,
    `\`\`\`md\n> \`\`\`\n${link}\n\`\`\``,
    `> \`\`\`md\n> ${link}\n> \`\`\``,
  ])
    assert.deepEqual(check({ 'docs/a.md': example }), { status: 0, errors: [] }, example);
});

test('links: an unclosed fence ends with its quote or list item, so the links after it are checked', () => {
  const link = '[x](gone.md)';
  for (const text of [
    `> \`\`\`md\n> code\n\n${link}`,
    `> \`\`\`md\n> code\n${link}`,
    `- \`\`\`md\n  code\n\n${link}`,
    `text\n    \`\`\`\n${link}`,
  ]) {
    const { status, errors } = check({ 'docs/a.md': text });
    assert.equal(status, 1, text);
    assert.equal(errors.length, 1, text);
  }
});

test('anchors: a heading in an HTML comment has none and does not move the numbers', () => {
  const text = '<!--\n## Част\n\n```\n-->\n\n## Част\n\n## Част\n';
  assertOk({ 'docs/a.md': `[1](#част) [2](#част-1)\n\n${text}` });
  assertBroken({ 'docs/a.md': `[3](#част-2)\n\n${text}\n<!--\n## Скрито\n-->\n\n[4](#скрито)\n` }, [
    '#част-2 (in docs/a.md:1): no anchor #част-2',
    '#скрито (in docs/a.md:17): no anchor #скрито',
  ]);
});

test('links: a rule or an underline after a bracketed line is not the target of a definition', () => {
  assertOk({ 'docs/a.md': '[Бележка]:\n---\n\n[Бележка]:\n***\n' });
});

test('links: a symlink that leads out of the repo is outside it', () => {
  const files = { 'docs/a.md': '[in](in.md) [out](out)', 'docs/b.md': '' };
  assert.deepEqual(check(files, { 'docs/in.md': 'b.md', 'docs/out': '../..' }), {
    status: 1,
    errors: ['broken link: out (in docs/a.md:1): points outside the repository'],
  });
});
