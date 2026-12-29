import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { COMMANDS, main, parseArgs, readHistory } from './rollback-plan.mjs';
import { TAKEDOWN_LISTS } from './release-readiness.mjs';
import { buildPersonRelatives } from './cacbg/relatives.mjs';
import { fingerprint } from './cacbg/suppressions.mjs';

const runbook = readFileSync(
  new URL('../docs/runbooks/release-rollback.md', import.meta.url),
  'utf8',
);
const uuid = (digit) => `${digit.repeat(8)}-${digit.repeat(4)}-4000-8000-${digit.repeat(12)}`;
const BOOKMARK = '00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683';
const LARGE = {
  'from-version': uuid('a'),
  'from-commit': 'a'.repeat(40),
  'live-slot': 'sigma-blue',
  'live-slot-id': uuid('1'),
  'to-version': uuid('b'),
  'to-commit': 'b'.repeat(40),
  'target-slot': 'sigma-green',
  'target-slot-id': uuid('2'),
  withdrawals: 'none',
};
const SAME_SLOT = { 'target-slot': 'sigma-blue', 'target-slot-id': uuid('1') };
const CLEAN = {
  complete: true,
  main: true,
  ancestor: true,
  takedownsEver: false,
  migrationsChanged: false,
  dataVersions: { from: 10, to: 10 },
};
const argv = (values) =>
  Object.entries(values).flatMap(([name, value]) =>
    value === undefined ? [] : [`--${name}`, value],
  );

/** One run over a history that is given, not read. */
function plan(changes = {}, history = {}) {
  const out = [];
  const err = [];
  const code = main(argv({ ...LARGE, ...changes }), {
    history: () => {
      if (history instanceof Error) throw history;
      return { ...CLEAN, ...history };
    },
    log: (text) => out.push(text),
    error: (text) => err.push(text),
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('every command is the one the runbook gives', () => {
  for (const [name, command] of Object.entries(COMMANDS))
    assert.ok(runbook.includes(command), `${name}: ${command}`);
  assert.ok(runbook.includes('\n## Връщане след оттегляне\n'));
});

test('a switched slot: web goes back and no database is touched', () => {
  const { code, out, err } = plan();
  assert.deepEqual([code, err], [0, '']);
  assert.match(out, /Нищо не е изпълнено/);
  assert.match(out, /голяма промяна/);
  assert.ok(out.includes(`${uuid('a')} → ${uuid('b')}`));
  assert.ok(out.includes(`sigma-blue (${uuid('1')}) → sigma-green (${uuid('2')})`));
  assert.ok(out.includes(`wrangler rollback ${uuid('b')} --name sigma`));
  assert.ok(out.includes(`SIGMA_D1_ID=${uuid('1')} SIGMA_ETL_SCHEDULE=off`));
  assert.doesNotMatch(out, /time-travel/);
});

test('the steps come in the order of the runbook', () => {
  const { out } = plan({ ...SAME_SLOT, bookmark: BOOKMARK });
  const at = [
    'раздел 1.',
    "env | grep '^SIGMA_'",
    'wrangler-render.mjs',
    'triggers deploy',
    'раздел 2,',
    'СПРЕТЕ ТУК, ако нещо',
    'раздел 3, „Първо: оттеглените данни“',
    'СПРЕТЕ ТУК и ако е спряна дори една връзка',
    'wrangler rollback',
    'time-travel restore',
    'Purge Everything',
    'post-deploy-check.mjs',
    'раздел 3, „Time Travel, стъпка',
    'раздел 4, докрай',
  ].map((text) => out.indexOf(text));
  assert.ok(!at.includes(-1), String(at));
  assert.deepEqual(
    at,
    [...at].sort((a, b) => a - b),
  );
});

test('the same slot is restored only with a bookmark', () => {
  const restored = plan({ ...SAME_SLOT, bookmark: BOOKMARK });
  assert.equal(restored.code, 0);
  assert.ok(
    restored.out.includes(`wrangler d1 time-travel restore sigma-blue --bookmark=${BOOKMARK}\n`),
  );
  const web = plan(SAME_SLOT);
  assert.equal(web.code, 0);
  assert.doesNotMatch(web.out, /time-travel|промяна в миграциите/);
  assert.match(plan(SAME_SLOT, { migrationsChanged: true }).out, /промяна в миграциите/);
});

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('nothing goes back while anything writes, and nothing runs again before the takedown lists are checked', () => {
  for (const values of [{}, SAME_SLOT, { ...SAME_SLOT, bookmark: BOOKMARK }]) {
    const { out } = plan(values);
    const gate = out.slice(out.indexOf('След паркирането'), out.indexOf('3. Върнете web'));
    assert.ok(out.indexOf('triggers deploy') < out.indexOf('След паркирането'));
    assert.match(gate, /раздел 2, за всеки ред/);
    assert.match(gate, /потоците, GitHub Deploy и ръчните скриптове/);
    assert.match(gate, /нещо върви или чака или ако последният ход/);
    assert.match(gate, /няма успешен край: тогава връщане няма/);
    assert.match(
      gate,
      /Преди ВСЕКИ повторен ход: \S+, раздел 4, стъпка 2, с комитите на\s+поправките на входа\. Без „checked“ и „fixes“/,
    );
    assert.match(gate, /Deploy, таг v\* и „Re-run jobs“ са забранени до стъпка 11 на същия раздел/);
    // The commands and the proofs are in one place only.
    assert.doesNotMatch(out, /workflows|_complete|accepted\.json|maxWindowDays/);
    // A new run is never offered ahead of that check.
    const again = out.search(/[Пп]уснете нов ход/);
    assert.ok(again === -1 || again > out.indexOf('раздел 4, стъпка 2'));
  }
  assert.doesNotMatch(
    runbook,
    /workflows instances|workflows trigger|_refresh_complete|maxWindowDays/,
  );
  assert.ok(runbook.includes('Преди **всеки** повторен ход'));
});

test('the sections that the plan and the runbook lean on say what they are cited for', () => {
  const corruption = read('docs/runbooks/data-corruption.md');
  const section = (n) =>
    corruption.match(new RegExp(`^## ${n}\\. [\\s\\S]*?(?=^## )`, 'm'))?.[0] ?? '';
  const cited = [...plan().out.matchAll(/data-corruption\.md, раздел (\d)/g)].map(([, n]) => n);
  assert.deepEqual(cited, ['1', '2', '3', '4', '4']);
  assert.match(section(1), /interest_links WHERE status = 'suppressed'/);
  assert.match(section(2), /GitHub Deploy/);
  // Only a restored database leaves the new ETL on an older schema.
  const restored = plan({ ...SAME_SLOT, bookmark: BOOKMARK }).out;
  assert.match(restored, /раздел 3, „Time Travel, стъпка\s+по стъпка“, стъпка 4\. Без „OK“/);
  assert.match(section(3), /### Time Travel, стъпка по стъпка[\s\S]*^4\. Сверете схемата с кода/m);
  assert.match(section(4), /^2\. \*\*Спешните оттегляния/m);
  assert.match(section(4), /^ *Минава само при `checked` и `fixes` с броя на всички корекции/m);
  assert.match(section(4), /SIGMA_ETL_SCHEDULE=off/);
  assert.match(section(4), /^11\. \*\*Върнете графика/m);
  assert.match(
    section(2),
    /До раздел 4, стъпка 11 не пускайте Deploy с `component: site`, таг `v\*` или „Re-run jobs“/,
  );
  assert.match(section(4), /^4\. \*\*Догонете/m);
  // Every workflow that writes a slot is in the table of section 2.
  for (const file of ['wrangler.toml', 'wrangler.rebuild-runner.toml'])
    for (const [, name] of read(`apps/etl/${file}`).matchAll(
      /\[\[workflows\]\]\nbinding = "\w+"\nname = "([^"]+)"/g,
    ))
      assert.match(section(2), new RegExp(`^ *\\| \`${name}\``, 'm'), name);
});

test('the ETL is brought to the slot web reads by section 4, with its schedule parked', () => {
  const last = (values) => {
    const { out } = plan(values);
    return out.slice(out.indexOf('7. Изпълнете'));
  };
  assert.ok(last({}).includes(`обслужва, е\n   sigma-green (${uuid('2')}).`));
  assert.match(last({}), /ETL-ът остава вързан за sigma-blue/);
  assert.ok(last(SAME_SLOT).includes(`обслужва, е\n   sigma-blue (${uuid('1')}).`));
  assert.doesNotMatch(last(SAME_SLOT), /остава вързан/);
  for (const values of [{}, SAME_SLOT])
    assert.match(
      last(values),
      /Без „checked“ и „fixes“ .*действително внедрения ETL[^.]*графикът остава паркиран/,
    );
});

test('there is one rule for every way back: nothing was ever withdrawn, corrected or stopped', () => {
  // Web alone, another slot, a bookmark.
  const ways = [SAME_SLOT, {}, { ...SAME_SLOT, bookmark: BOOKMARK }];
  for (const values of ways) {
    assert.equal(plan(values).code, 0);
    for (const [answer, history] of [
      [{}, { takedownsEver: true }],
      [{ withdrawals: 'present' }, {}],
      [{ withdrawals: undefined }, {}],
      // A withdrawal may wait on main.
      [{}, { main: false }],
    ]) {
      const { code, out, err } = plan({ ...values, ...answer }, history);
      assert.deepEqual([code, out], [1, '']);
      assert.match(err, /„Връщане след оттегляне“/);
      assert.match(err, /пълно изграждане в празния слот/);
    }
  }
  assert.match(plan({}, { takedownsEver: true }).err, /само ако никога нищо не е оттегляно/);
  assert.match(plan({}, { main: false }).err, /липсва origin\/main/);
  // No answer opens the way again.
  for (const old of ['--target-checked=yes', '--target-as-of=2026-03-01T05:00:00Z'])
    assert.equal(main([...argv(LARGE), old], { history: () => CLEAN, error: () => {} }), 2);

  // The runbooks say the same, and none of them looks for single links in the older slot any more.
  const flat = (name) => read(`docs/runbooks/${name}`).replaceAll(/\s+/g, ' ');
  const corruption = flat('data-corruption.md');
  for (const text of [corruption, flat('release-rollback.md')])
    assert.match(text, /\*\*само ако никога нищо не е оттегляно, коригирано или спирано\*\*/);
  const rule = corruption.slice(
    corruption.indexOf('### Първо: оттеглените данни'),
    corruption.indexOf('### Връщане на слот или Time Travel'),
  );
  assert.match(rule, /е с 0 реда \(`all 0`\)/);
  assert.match(rule, /Изключения и сверка на отделни ключове в старото копие няма/);
  assert.doesNotMatch(rule, /предишен слот>|withdrawn\.jsonl|built\.json|urgent-takedown/);
  const rows = read('docs/runbooks/data-corruption.md')
    .split('\n')
    .filter((line) => /^\| .*\*\*(връщане на слота|Time Travel)\*\*/.test(line));
  assert.equal(rows.length, 2);
  for (const row of rows)
    assert.match(row, /раздел 2 е изпълнен и \*\*никога нищо не е оттегляно\*\*/);
  assert.match(flat('release-rollback.md'), /Предишният слот и копие от Time Travel не стават/);
});

test('the cache is cleared right after what was brought back, not after the runs that take hours', () => {
  for (const values of [{}, SAME_SLOT, { ...SAME_SLOT, bookmark: BOOKMARK }])
    assert.match(plan(values).out, /^5\. Веднага след това изчистете кеша: .*Purge Everything/m);
  assert.match(runbook, /^5\. \*\*Веднага след това изчистете кеша\*\*/m);
  const corruption = read('docs/runbooks/data-corruption.md');
  const at = (part) => {
    assert.equal(corruption.split(part).length, 2, part);
    return corruption.indexOf(part);
  };
  assert.match(corruption, /\*\*връщане на слота\*\* \([^|]*, стъпки 3–5: и кешът, веднага\)/);
  const restored = at('wrangler d1 time-travel restore <жив слот>');
  const purged = at('**Веднага след възстановяването изчистете кеша**');
  assert.ok(restored < purged && purged < at('4. Сверете схемата с кода:'));
  const first = at('1. След връщане на слот или база кешът вече трябва да е изчистен');
  assert.ok(first < at('4. **Догонете целия период**'));
  assert.ok(first < at('`wrangler workflows trigger sigma-declarations`, до `Completed` (часове)'));
});

test('a slot is switched only after the declarations run that may still stop a link in the live one', () => {
  const text = read('docs/runbooks/production-cutover.md');
  const step = text.slice(
    text.indexOf('0. **Задръжте графика**'),
    text.indexOf('1. **Махнете временния Worker'),
  );
  assert.match(step, /Изчакайте, докато в живия слот нищо не пише/);
  for (const flow of ['sigma-refresh', 'sigma-registry', 'sigma-declarations'])
    assert.ok(step.includes(`\`${flow}\``), flow);
  // The run of the schedule is in the container and in no list of workflows; it ends in one of two ways.
  assert.match(step, /Ход на декларациите от графика не личи в този списък/);
  const run = read('apps/etl/src/declarations.ts');
  for (const proof of ['declarations_run_failed', 'runId']) {
    assert.ok(step.includes(proof), proof);
    assert.ok(run.includes(proof), proof);
  }
  assert.match(step, /accepted\.json/);
  assert.match(step, /стъпка 2 чете двата слота \*\*след\*\* него/);
});

test('no list is written straight over the file that is read', () => {
  for (const name of readdirSync(new URL('../docs/runbooks/', import.meta.url))) {
    if (!name.endsWith('.md')) continue;
    const text = read(`docs/runbooks/${name}`);
    // Every redirection to a file next to the checkout, and every file a script writes there.
    for (const [written, file] of text.matchAll(/>\s*(\.\.\/[\w.-]+\.jsonl?(?:\.tmp)?)/g)) {
      assert.ok(file.endsWith('.tmp'), `${name}: ${written}`);
      const ready = file.replace(/\.tmp$/, '');
      assert.ok(text.includes(`mv ${file} ${ready}`), `${name}: ${ready}`);
    }
    for (const [, file] of text.matchAll(/writeFileSync\('([^']+)'/g)) {
      assert.ok(file.endsWith('.tmp'), `${name}: ${file}`);
      assert.ok(text.includes(`renameSync('${file}', '${file.replace(/\.tmp$/, '')}')`));
    }
  }
});

test('nothing is left to fill in', () => {
  for (const values of [{}, SAME_SLOT, { ...SAME_SLOT, bookmark: BOOKMARK }])
    assert.doesNotMatch(plan(values).out, /<[^>]*>/);
});

test('a withdrawal, or no word about one, is refused and sent to its own procedure', () => {
  const cases = [
    [{ withdrawals: undefined }, {}, /не е посочено/],
    [{ withdrawals: 'present' }, {}, /отбелязано е, че нещо е оттегляно/],
    [{}, { takedownsEver: true }, /отбелязано е --withdrawals none, но/],
    [{}, { ancestor: false }, /не може да се провери/],
    [{}, { complete: false }, /не може да се провери/],
    [{}, new Error('git: bad object'), /не може да се провери/],
  ];
  for (const [values, history, reason] of cases) {
    const { code, out, err } = plan(values, history);
    assert.deepEqual([code, out], [1, ''], String(reason));
    assert.match(err, reason);
    assert.match(err, /„Връщане след оттегляне“/);
    assert.doesNotMatch(err, /wrangler/);
  }
});

test('values that contradict each other are refused', () => {
  const cases = [
    [{ 'to-version': uuid('a') }, {}, /една и съща версия/],
    [{ 'to-commit': 'a'.repeat(40) }, {}, /един и същ комит/],
    [{ 'target-slot': 'sigma-blue' }, {}, /не си съответстват/],
    [{ 'target-slot-id': uuid('1') }, {}, /не си съответстват/],
    [{ bookmark: BOOKMARK }, {}, /слотовете са различни/],
    [SAME_SLOT, { dataVersions: { from: 10, to: 9 } }, /по различни правила/],
    [SAME_SLOT, { dataVersions: { from: 10, to: null } }, /версия на данните няма и 10/],
  ];
  for (const [values, history, reason] of cases) {
    const { code, out, err } = plan(values, history);
    assert.deepEqual([code, out], [1, ''], String(reason));
    assert.match(err, reason);
  }
});

test('an argument that is missing or not of its shape never reaches a command', () => {
  for (const name of Object.keys(LARGE).filter((key) => key !== 'withdrawals')) {
    assert.throws(() => parseArgs(argv({ ...LARGE, [name]: undefined })), new RegExp(`--${name}`));
    assert.throws(() => parseArgs(argv({ ...LARGE, [name]: 'x; echo' })), new RegExp(`--${name}`));
  }
  for (const values of [
    { withdrawals: 'не' },
    { bookmark: '$(id)' },
    { ...SAME_SLOT, bookmark: 'a-b' },
    { ...SAME_SLOT, bookmark: BOOKMARK.slice(0, -1) },
    { ...SAME_SLOT, bookmark: `${BOOKMARK}-00000001` },
    { 'live-slot': 'sigma-stage-blue' },
    { 'to-commit': 'b'.repeat(12) },
    { 'to-version': `${uuid('b')}\n` },
    { other: 'x' },
  ]) {
    const { code, out } = plan(values);
    assert.deepEqual([code, out], [2, ''], JSON.stringify(values));
  }
});

test('an argument given twice is refused, whichever answer comes last', () => {
  const asked = { ...LARGE, ...SAME_SLOT, bookmark: BOOKMARK };
  const run = (extra) => {
    const out = [];
    const err = [];
    const code = main([...argv(asked), ...extra], {
      history: () => CLEAN,
      log: (text) => out.push(text),
      error: (text) => err.push(text),
    });
    return { code, out, err: err.join('\n') };
  };
  assert.equal(run([]).code, 0);
  for (const [name, value] of Object.entries(asked))
    for (const extra of [[`--${name}`, value], [`--${name}=${value}`]]) {
      const { code, out, err } = run(extra);
      assert.deepEqual([code, out], [2, []], name);
      assert.match(err, new RegExp(`--${name} е подаден повече от веднъж`));
    }
  assert.equal(plan({ withdrawals: 'present' }).code, 1);
  const twice = main([...argv({ withdrawals: 'present' }), ...argv(asked)], {
    history: () => CLEAN,
    log: () => assert.fail('printed a plan'),
    error: () => {},
  });
  assert.equal(twice, 2);
});

test('the history is read from git: takedowns, migrations, data versions and the order of the commits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-plan-'));
  try {
    const git = (...args) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    const commit = (path, text) => {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
      git('add', '.');
      git('commit', '-q', '-m', 'test: step');
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q');
    const read = (to, from) => readHistory({ from, to, cwd: dir });

    const bare = commit('README.md', 'a');
    const start = commit('packages/db/data-version.json', '{"version": 1}');
    const code = commit('README.md', 'b');
    assert.deepEqual(read(start, code), {
      complete: true,
      main: false,
      ancestor: true,
      takedownsEver: false,
      migrationsChanged: false,
      dataVersions: { from: 1, to: 1 },
    });
    assert.equal(read(bare, code).dataVersions.to, null);
    assert.equal(read(code, start).ancestor, false);
    const schema = commit('packages/db/migrations/0001_x.sql', 'SELECT 1;');
    assert.equal(read(code, schema).migrationsChanged, true);
    // Taken back later, it was still there between the two versions.
    git('rm', '-q', 'packages/db/migrations/0001_x.sql');
    git('commit', '-q', '-m', 'test: taken back');
    assert.equal(git('diff', code, 'HEAD'), '');
    assert.equal(read(code, git('rev-parse', 'HEAD')).migrationsChanged, true);
    // The lists as they were first added, with nothing in them.
    for (const list of TAKEDOWN_LISTS) commit(list, '');
    assert.equal(read(schema, git('rev-parse', 'HEAD')).takedownsEver, false);
    const listed = git('rev-parse', 'HEAD');
    assert.throws(() => read('c'.repeat(40), code));
    // One line in either list is enough, and it counts for good: taken back, and older than both versions.
    for (const list of TAKEDOWN_LISTS) {
      git('checkout', '-q', '--detach', listed);
      assert.equal(read(schema, commit(list, '{}\n')).takedownsEver, true);
      const back = commit(list, '');
      const later = commit('README.md', list);
      assert.equal(git('diff', '--name-only', listed, later), 'README.md');
      assert.equal(read(back, later).takedownsEver, true);
    }
    // Written and taken back on a branch, which brings nothing to the release but its history.
    git('checkout', '-q', '-b', 'side', listed);
    commit(TAKEDOWN_LISTS[0], '{}\n');
    commit(TAKEDOWN_LISTS[0], '');
    git('checkout', '-q', '--detach', listed);
    const other = commit('other.md', 'x');
    assert.equal(read(listed, other).takedownsEver, false);
    git('merge', '-q', '--no-ff', '-m', 'test: merge', 'side');
    assert.equal(git('diff', other, 'HEAD'), '');
    assert.equal(read(listed, git('rev-parse', 'HEAD')).takedownsEver, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a line that was only ever in a merge counts, whatever the git settings of the operator', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-plan-'));
  try {
    const git = (...args) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    const fill = (text) => {
      for (const path of TAKEDOWN_LISTS) writeFileSync(join(dir, path), text);
    };
    git('init', '-q');
    for (const path of TAKEDOWN_LISTS) mkdirSync(dirname(join(dir, path)), { recursive: true });
    fill('');
    mkdirSync(join(dir, 'packages/db'), { recursive: true });
    writeFileSync(join(dir, 'packages/db/data-version.json'), '{"version": 1}');
    git('add', '.');
    git('commit', '-q', '-m', 'test: start');
    const start = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-b', 'side');
    git('commit', '-q', '--allow-empty', '-m', 'test: side');
    git('checkout', '-q', '-');
    const ever = () =>
      readHistory({ from: git('rev-parse', 'HEAD'), to: start, cwd: dir }).takedownsEver;
    git('merge', '-q', '--no-ff', '--no-commit', 'side');
    assert.equal(ever(), false);
    // Withdrawn on main after the released commit.
    fill('{}\n');
    git('commit', '-q', '-a', '-m', 'test: merge');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const released = { from: start, to: start, cwd: dir };
    assert.equal(readHistory(released).takedownsEver, true);
    assert.equal(readHistory(released).main, true);
    git('update-ref', '-d', 'refs/remotes/origin/main');
    assert.equal(readHistory(released).takedownsEver, false);
    // Taken back in a merge as well, so no ordinary commit ever shows the line.
    git('checkout', '-q', '--detach', start);
    git('commit', '-q', '--allow-empty', '-m', 'test: other');
    const other = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-');
    git('merge', '-q', '--no-ff', '--no-commit', other);
    fill('');
    git('commit', '-q', '-a', '-m', 'test: merge');
    // The runbooks read the same history by hand: their commands are run as they are written there. The deployed
    // commit is the first one, the line came after it, and only the fetched main holds it.
    const end = git('rev-parse', 'HEAD');
    git('checkout', '-q', '--detach', start);
    writeFileSync(join(dir, '.git/FETCH_HEAD'), `${end}\t\tbranch 'main' of test\n`);
    const commands = ['data-corruption.md', 'production-cutover.md']
      .map((name) => readFileSync(new URL(`../docs/runbooks/${name}`, import.meta.url), 'utf8'))
      .join('\n')
      .replaceAll(/\\\n\s*/g, '')
      .split('\n')
      .filter((line) => /^\s*git log .*--format= /.test(line))
      .map((line) =>
        line
          .trim()
          .replace('<source_commit>..<таг>', `${start}..${end}`)
          .replace('"$1" -- "${lists[1]}"', `${end} -- ${TAKEDOWN_LISTS.join(' ')}`)
          .replace(/ > \S+$/, ''),
      );
    assert.equal(commands.length, 4);
    assert.doesNotMatch(commands.join('\n'), /<|lists/);
    const seen = () => {
      assert.equal(readHistory({ from: end, to: start, cwd: dir }).takedownsEver, true);
      for (const command of commands)
        assert.match(
          execFileSync('bash', ['-c', command], { cwd: dir, encoding: 'utf8' }),
          /\{\}/,
          command,
        );
    };
    for (const setting of ['off', 'combined', 'dense-combined', 'first-parent', 'separate']) {
      git('config', 'log.diffMerges', setting);
      seen();
    }
    git('config', 'color.ui', 'always');
    git('config', 'log.follow', 'true');
    writeFileSync(join(dir, '.git/info/attributes'), '*.jsonl -diff\n');
    seen();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A checkout with the fingerprints of the project, next to files the runbooks write, and a script of a runbook in it. */
function runbookScript(name, about) {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-plan-'));
  const checkout = join(dir, 'checkout');
  mkdirSync(join(checkout, 'scripts/cacbg'), { recursive: true });
  copyFileSync(
    new URL('./cacbg/suppressions.mjs', import.meta.url),
    join(checkout, 'scripts/cacbg/suppressions.mjs'),
  );
  const text = readFileSync(new URL(`../docs/runbooks/${name}`, import.meta.url), 'utf8');
  const [script] = [...text.matchAll(/^ *(node -e "\n[^"]*"(?: \S+)?)$/gm)]
    .map(([, found]) => found)
    .filter((found) => found.includes(about));
  return {
    checkout,
    write: (file, content) => writeFileSync(join(checkout, file), content),
    keys: (...keys) => JSON.stringify([{ results: keys.map((link_key) => ({ link_key })) }]),
    row: (key, salt, key_version) =>
      `${JSON.stringify({ fp: fingerprint(key, salt), key_version })}\n`,
    look: (SUPPRESSION_SALT, SUPPRESSION_KEY_VERSION, from = '', to = '') => {
      const env = { ...process.env, SUPPRESSION_SALT, SUPPRESSION_KEY_VERSION };
      const done = spawnSync('bash', ['-c', script.replace(from, to)], { cwd: checkout, env });
      return { status: done.status, out: `${done.stdout}`, err: `${done.stderr}` };
    },
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('the runbook looks for a withdrawn link under the salt of its own version', () => {
  const { write, keys, row, look, remove } = runbookScript('production-cutover.md', 'withdrawn');
  try {
    write(
      '../withdrawn.jsonl',
      row('a|1', 'old', '1') + row('b|2', 'new', '2') + row('c|3', 'new', '2'),
    );
    write('../built.json', keys('b|2', 'c|3', 'd|4'));
    write('../live.json', keys('a|1', 'b|2'));
    const line = (key, salt, status = '-') => `FOUND ${fingerprint(key, salt)} ${key} ${status}\n`;
    // Nothing of the first version is in the slot. The live one proves its salt and does not stand in for the slot.
    assert.deepEqual(look('old', '1'), {
      status: 0,
      out: 'all versions 1 2\n../built.json key_version 1 fingerprints 1 found 0\n',
      err: '',
    });
    assert.equal(
      look('old', '1', '../built.json', '../live.json').out,
      `all versions 1 2\n${line('a|1', 'old')}../live.json key_version 1 fingerprints 1 found 1\n`,
    );
    assert.equal(
      look('new', '2').out,
      `all versions 1 2\n${line('b|2', 'new')}${line('c|3', 'new')}../built.json key_version 2 fingerprints 2 found 2\n`,
    );
    // It says whether the link is still published there: the other slot may no longer have it at all.
    write(
      '../built.json',
      JSON.stringify([{ results: [{ link_key: 'b|2', status: 'published' }] }]),
    );
    assert.match(
      look('new', '2').out,
      new RegExp(line('b|2', 'new', 'published').replace('|', '\\|')),
    );
    // Another salt finds nothing even where the link is; a version without rows, no salt and an empty slot are refused.
    assert.match(look('new', '1', '../built.json', '../live.json').out, / found 0$/m);
    for (const [salt, version] of [
      ['new', '3'],
      ['', '2'],
      ['new', ''],
    ])
      assert.match(look(salt, version).err, /STOP: /);
    // Refused for a version without rows, and still says which ones there are.
    assert.equal(look('new', '3').out, 'all versions 1 2\n');
    write('../built.json', keys());
    assert.equal(look('new', '2').status, 1);
    assert.match(look('new', '2').err, /STOP: /);
  } finally {
    remove();
  }
});

test('the runbook finds a link published again under the salt of any version', () => {
  const { checkout, write, keys, row, look, remove } = runbookScript(
    'data-corruption.md',
    'REPUBLISHED',
  );
  const shown = (...found) =>
    JSON.stringify([{ results: found.map((link_key) => ({ link_key, status: 'published' })) }]);
  try {
    execFileSync('git', ['init', '-q'], { cwd: checkout });
    write('scripts/cacbg/link-suppressions.jsonl', row('b|2', 'new', '2'));
    write('../corrections.jsonl', row('a|1', 'old', '1') + row('c|3', 'new', '2'));
    write('../suppressed.json', keys());
    write('../suppressed-2.json', keys());
    write('../published.json', shown('a|1', 'd|4'));
    assert.deepEqual(look('new', '2'), {
      status: 0,
      out: 'published 2 back 0 key_version 2 listed 2\nall versions 2 1\n',
      err: '',
    });
    assert.deepEqual(look('old', '1'), {
      status: 1,
      out: 'REPUBLISHED a|1\npublished 2 back 1 key_version 1 listed 1\nall versions 2 1\n',
      err: '',
    });
    for (const [salt, version] of [
      ['', '2'],
      ['new', ''],
    ])
      assert.match(look(salt, version).err, /STOP: /);
    // Withdrawn in the database alone, so no list holds it.
    write('../suppressed-2.json', keys('d|4'));
    assert.match(look('new', '2').out, /^REPUBLISHED d\|4$/m);
    // Not counted as published, and still told in the profile: a corrected link has to be gone or suppressed.
    write(
      '../published.json',
      JSON.stringify([
        {
          results: [
            { link_key: 'c|3', status: 'held' },
            { link_key: 'e|5', status: 'published' },
          ],
        },
      ]),
    );
    assert.match(look('new', '2').out, /^REPUBLISHED c\|3\npublished 1 back 1 /);
    write('../published.json', shown());
    assert.equal(look('new', '2').status, 1);
  } finally {
    remove();
  }
});

test('a link stopped by a run that ended after the first list is still checked after the restore', () => {
  const text = readFileSync(
    new URL('../docs/runbooks/data-corruption.md', import.meta.url),
    'utf8',
  );
  const again = runbookScript('data-corruption.md', 'suppressed-live');
  const back = runbookScript('data-corruption.md', 'REPUBLISHED');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE interest_links (link_key TEXT, status TEXT);
    INSERT INTO interest_links VALUES ('a|1', 'suppressed'), ('b|2', 'published'), ('c|3', 'published')`);
  // Both lists as the runbook reads them from the live slot: before the writes stop, and after the last run ended.
  const read = (file) => {
    const [, sql] = text.match(new RegExp(`"(SELECT [^"]*)" > \\.\\./${file}\\.json`));
    return JSON.stringify([{ results: db.prepare(sql).all() }]);
  };
  const list = () => readFileSync(join(again.checkout, '../suppressed.json'), 'utf8');
  try {
    const first = read('suppressed');
    again.write('../suppressed.json', first);
    // The answer of a failed command: no rows to add, and the first list is left as it was.
    for (const failed of ['', '{"error":{"text":"failed"}}']) {
      again.write('../suppressed-live.json', failed);
      assert.notEqual(again.look().status, 0);
      assert.equal(list(), first);
    }
    // The run that was under way stops one link and lets go of the one stopped before.
    db.exec(`UPDATE interest_links SET status = 'suppressed' WHERE link_key = 'b|2';
      UPDATE interest_links SET status = 'published' WHERE link_key = 'a|1'`);
    again.write('../suppressed-live.json', read('suppressed-live'));
    assert.deepEqual(again.look(), { status: 0, out: 'first 1 now 1 all 2\n', err: '' });
    assert.equal(list(), back.keys('a|1', 'b|2'));
    assert.equal(again.look().out, 'first 2 now 1 all 2\n');
    // A write that breaks off leaves the list as it was, and the same command can be run again.
    again.write('../suppressed.json', first);
    const refused = again.look('', '', 'node -e', "trap '' XFSZ; ulimit -f 0; node -e");
    assert.notEqual(refused.status, 0);
    assert.equal(list(), first);
    assert.equal(again.look().out, 'first 1 now 1 all 2\n');

    // The older slot publishes that link again and holds nothing stopped itself.
    execFileSync('git', ['init', '-q'], { cwd: back.checkout });
    back.write('scripts/cacbg/link-suppressions.jsonl', '');
    back.write('../corrections.jsonl', '');
    back.write('../suppressed-2.json', back.keys());
    back.write(
      '../published.json',
      JSON.stringify([{ results: [{ link_key: 'b|2', status: 'published' }] }]),
    );
    back.write('../suppressed.json', first);
    assert.equal(back.look('salt', '1').status, 0, 'the first list alone does not see it');
    back.write('../suppressed.json', list());
    assert.equal(back.look('salt', '1').status, 1);
    assert.match(back.look('salt', '1').out, /^REPUBLISHED b\|2$/m);
  } finally {
    again.remove();
    back.remove();
  }
  // It comes after the proof that nothing writes and before any way back, and an earlier check does not count.
  const at = (part) => {
    assert.equal(text.split(part).length, 2, part);
    return text.indexOf(part);
  };
  const reading = at('### Накрая: прочетете спрените връзки отново');
  assert.ok(at('4. **Докажете края на всеки процес, който пише в D1.**') < reading);
  assert.ok(reading < at('## 3. Изберете път за връщане'));
  assert.match(text, /успешен край и след това спрените връзки са \[прочетени отново\]/);
  assert.match(text, /само по него се проверява условието в раздел 3/);
  assert.match(text, /общият `suppressed\.json` от \[края на раздел 2\]\([^)]*\) е с 0 реда/);
});

test('a link withdrawn by hand leaves no sum in search, no named relative and no tie between companies', () => {
  const root = new URL('..', import.meta.url);
  const read = (path) => readFileSync(new URL(path, root), 'utf8');
  const [stop, clear, proof] = [
    ...read('docs/runbooks/related-persons-suppression.md').matchAll(
      /^wrangler d1 execute <DB> --remote (?:\\\n +)?--command "([^"]*)"$/gm,
    ),
  ].map(([, sql]) => sql);
  const db = new DatabaseSync(':memory:');
  for (const file of readdirSync(new URL('packages/db/migrations/', root)).sort())
    if (file.endsWith('.sql')) db.exec(read(`packages/db/migrations/${file}`));
  // Two people with a stake in the same two companies; the third company is only the second person's.
  db.exec(`INSERT INTO authorities (id, name) VALUES ('a', 'Община Тест');
    INSERT INTO tenders (id, source_id, title, authority_id, procedure_type) VALUES ('t', 't', 'Т', 'a', 'открита процедура')`);
  for (const n of [1, 2, 3])
    db.exec(`INSERT INTO bidders (id, name, bulstat, eik_normalized, eik_valid, kind)
        VALUES ('b${n}', 'ТЕСТ ${n} ЕООД', '${n}', '${n}', 1, 'company');
      INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, contract_number, amount_eur)
        VALUES ('c${n}', 't', 'b${n}', 1000, 'EUR', '2024-05-01', '${n}', 1000)`);
  const person = (id, companies) => {
    db.exec(`INSERT INTO persons (id, name) VALUES ('${id}', 'Пробно ${id}');
      INSERT INTO declarations (id, person_id, xml_file, folder_year, declared_year, template, institution, position, source_url)
        VALUES ('d${id}', '${id}', '${id}.xml', '2024', '2024', 'assets', 'Тест', 'Пример', 'https://example.invalid/')`);
    for (const n of companies)
      db.exec(`INSERT INTO interest_links (id, link_key, person_id, bidder_id, eik, entity_key, matcher_version, publish_tier,
          relation, interest_class, first_declared_year, last_declared_year, status)
        VALUES ('${id}${n}', '${id}|${n}', '${id}', 'b${n}', '${n}', 'Т', 'v', 'A_eik', 'owns', 'private_ownership', '2024', '2024', 'published');
        INSERT INTO interest_link_evidence (link_key, evidence_kind, lookup_date, rules_version, live_status)
        VALUES ('${id}|${n}', 'confirmed', '2024-06-01', 'r', 'live')`);
  };
  person('p', [1, 2]);
  person('q', [1, 2, 3]);
  // Both also declared a stake of the same relative, whom the register lists at the third company.
  const relative = 'f'.repeat(64);
  db.exec(`INSERT INTO registry_persons (indent, name) VALUES ('${relative}', 'Проба Примерова Тестова');
    INSERT INTO registry_roles (eik, sub_uic, field_ident, role, subject_kind, subject_id, subject_name, entry_number, added_on)
      VALUES ('3', '3', '00190', 'partner', 'person', '${relative}', 'Проба Примерова Тестова', '1', '2020-01-01')`);
  for (const id of ['p', 'q'])
    db.exec(`INSERT INTO interest_links (id, link_key, person_id, bidder_id, eik, entity_key, matcher_version, publish_tier,
        relation, interest_class, first_declared_year, last_declared_year, status)
      VALUES ('${id}f', '${id}|3|family', '${id}', 'b3', '3', 'Т', 'v', 'A_eik', 'related', 'family_ownership', '2024', '2024', 'published');
      INSERT INTO interest_link_observations VALUES ('${id}|3|family', 'd${id}', 'shares', 'annual', '2024');
      INSERT INTO related_persons_internal (id, declaration_id, related_name, related_kind)
      VALUES ('r${id}', 'd${id}', 'Проба Примерова Тестова', 'stake_holder')`);
  // The index and the ties as the site computes them, before the withdrawal.
  db.exec(
    execFileSync(
      process.execPath,
      [
        '--import',
        './scripts/cacbg/register-ts.mjs',
        'scripts/emit-refresh-group.mjs',
        'official-search-index',
      ],
      {
        cwd: fileURLToPath(root),
        encoding: 'utf8',
        env: { ...process.env, SIGMA_OFFICIAL_PERSON_IDS_JSON: '["p","q"]' },
      },
    ),
  );
  const precompute = read('scripts/precompute.sql');
  const ties = precompute.indexOf('WITH surfaced AS (');
  const buildTies = () => db.exec(precompute.slice(ties, precompute.indexOf(';', ties)));
  buildTies();
  buildPersonRelatives(db);
  const sums = () =>
    db
      .prepare('SELECT ref, kind, amount FROM search_index ORDER BY ref')
      .all()
      .map((r) => [r.ref, r.kind, r.amount]);
  const pairs = () =>
    db
      .prepare(
        'SELECT a_bidder_id a, b_bidder_id b, occurrences n FROM company_links ORDER BY 1, 2',
      )
      .all()
      .map((r) => `${r.a}${r.b} ${r.n}`);
  const named = () =>
    db
      .prepare('SELECT person_id FROM person_relatives ORDER BY 1')
      .all()
      .map((r) => r.person_id);
  const left = () => Object.values(db.prepare(proof).get());
  assert.deepEqual(sums(), [
    ['p', 'official', 2000],
    ['q', 'official', 3000],
  ]);
  assert.deepEqual(pairs(), ['b1b2 2', 'b1b3 1', 'b2b3 1']);
  assert.deepEqual(named(), ['p', 'q']);
  assert.deepEqual(left(), [0, 0, 0]);

  // The links alone: the sum and the relative stay, and the proof says so.
  for (const key of ['p|1', 'p|3|family']) db.exec(stop.replace('<link_key>', key));
  assert.deepEqual(left(), [1, 1, 1]);
  db.exec(clear);
  assert.deepEqual(left(), [0, 0, 0]);
  // The other person keeps the sum, the relative and the tie that they too stand behind.
  assert.deepEqual(sums(), [
    ['p', 'official', null],
    ['q', 'official', 3000],
  ]);
  assert.deepEqual(named(), ['q']);
  assert.deepEqual(pairs(), ['b1b2 1', 'b1b3 1', 'b2b3 1']);
  db.exec(stop.replace('<link_key>', 'q|1'));
  assert.deepEqual(left(), [1, 0, 2]);
  db.exec(clear);
  assert.deepEqual(left(), [0, 0, 0]);
  assert.deepEqual(sums(), [
    ['p', 'official', null],
    ['q', 'official', null],
  ]);
  assert.deepEqual(pairs(), ['b2b3 1']);
  // What is left is what the site would compute anew.
  db.exec('DELETE FROM company_links');
  buildTies();
  buildPersonRelatives(db);
  assert.deepEqual(pairs(), ['b2b3 1']);
  assert.deepEqual(named(), ['q']);
  // The last link of a person: no longer an official with a stake, still found by name.
  db.exec(stop.replace('<link_key>', 'p|2'));
  assert.deepEqual(left(), [1, 0, 0]);
  db.exec(clear);
  assert.deepEqual(left(), [0, 0, 0]);
  assert.deepEqual(sums()[0], ['p', 'person', null]);
  assert.equal(
    db.prepare("SELECT COUNT(*) n FROM search_index WHERE search_index MATCH 'пробно'").get().n,
    2,
  );

  // The way to put a new slot in service asks for all of it; an older slot has none.
  assert.match(
    read('docs/runbooks/production-cutover.md'),
    /related-persons-suppression\.md#urgent-takedown-cannot-wait-for-a-ship\)/,
  );
});

test('the takedowns of the deployed ETL: listed, or corrected at the input by a commit it holds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rollback-plan-'));
  const checkout = join(dir, 'checkout');
  const git = (...args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trim();
  const write = (file, content) => writeFileSync(join(checkout, file), content);
  const row = (key, key_version = '1') =>
    `${JSON.stringify({ fp: fingerprint(key, 'salt'), key_version })}\n`;
  const [listed] = readFileSync(
    new URL('../docs/runbooks/data-corruption.md', import.meta.url),
    'utf8',
  ).match(/^ {3}listed\(\) \{[\s\S]*?^ {3}\}$/m);
  const commit = (message) => {
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const run = (...args) => {
    const done = spawnSync('bash', ['-c', `${listed}\nlisted "$@"`, 'bash', ...args], {
      cwd: checkout,
      env: {
        ...process.env,
        SUPPRESSION_SALT: 'salt',
        SUPPRESSION_KEY_VERSION: '1',
        // The origin is this same folder, also where git may open no connection at all.
        GIT_ALLOW_PROTOCOL: 'file',
      },
    });
    return { status: done.status, out: `${done.stdout}`, err: `${done.stderr}` };
  };
  try {
    mkdirSync(join(checkout, 'scripts/cacbg'), { recursive: true });
    copyFileSync(
      new URL('./cacbg/suppressions.mjs', import.meta.url),
      join(checkout, 'scripts/cacbg/suppressions.mjs'),
    );
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'commit.gpgsign', 'false');
    git('remote', 'add', 'origin', '.');
    write('scripts/cacbg/link-suppressions.jsonl', row('a|1'));
    write('scripts/cacbg/link-corrections.jsonl', '');
    const before = commit('before');
    // Both were stopped by hand; the second one because its input was wrong.
    const keys = (...found) =>
      JSON.stringify([{ results: found.map((link_key) => ({ link_key })) }]);
    write('../suppressed.json', keys('a|1', 'b|2'));
    write('../suppressed-2.json', keys('b|2'));
    assert.deepEqual(
      [run(before).status, run(before).out],
      [1, 'MISSING b|2\n'],
      'no line and no fix',
    );
    write('scripts/cacbg/link-corrections.jsonl', row('b|2'));
    const fix = commit('fix the input');
    // The line is deleted by the next change, as its runbook asks.
    write('scripts/cacbg/link-corrections.jsonl', '');
    const after = commit('delete the line');
    const unnamed = run(after);
    assert.equal(unnamed.status, 1);
    assert.match(unnamed.err, /STOP: /);
    assert.deepEqual(
      [run(after, fix).status, run(after, fix).out],
      [0, 'CORRECTED b|2\nchecked 3\nfixes 1\n'],
    );
    // A correction does not answer for another link, nor under another salt.
    write('../suppressed-2.json', keys('c|3'));
    assert.match(run(after, fix).out, /^MISSING c\|3$/m);
    assert.equal(run(after, fix).status, 1);
    write('scripts/cacbg/link-corrections.jsonl', row('c|3', '0'));
    const old = commit('another version');
    assert.match(run(old, fix).out, /^MISSING c\|3$/m);
    // A fix that the deployed commit does not hold.
    git('checkout', '-q', '--detach');
    const elsewhere = commit('elsewhere');
    assert.match(run(old, elsewhere).out, /^STOP: /m);
    // Corrected after the deployed commit, and the line is gone again: the lists look the same.
    git('checkout', '-q', 'main');
    const text = readFileSync(join(checkout, 'scripts/cacbg/link-corrections.jsonl'), 'utf8');
    write('../suppressed-2.json', keys('b|2'));
    assert.equal(run(old, fix).status, 0);
    write('scripts/cacbg/link-corrections.jsonl', text + row('d|4'));
    commit('a later correction');
    write('scripts/cacbg/link-corrections.jsonl', text);
    commit('delete the later line');
    assert.equal(git('diff', old, 'HEAD'), '');
    assert.match(run(old, fix).out, /^STOP: .*корекция$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the script starts nothing but reading git commands and opens no connection', () => {
  const source = readFileSync(new URL('./rollback-plan.mjs', import.meta.url), 'utf8');
  assert.deepEqual(source.match(/\b(execFileSync|execSync|exec|spawn|spawnSync|fetch)\(/g), [
    'execFileSync(',
  ]);
  const verbs = [...source.matchAll(/\bgit\(\s*'([a-z-]+)'/g)].map(([, verb]) => verb);
  assert.deepEqual([...new Set(verbs)].sort(), [
    'cat-file',
    'diff',
    'for-each-ref',
    'log',
    'ls-tree',
    'merge-base',
    'rev-list',
    'rev-parse',
    'show',
  ]);
});
