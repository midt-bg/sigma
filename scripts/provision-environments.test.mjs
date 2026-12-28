import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseOptions, run } from './provision-environments.mjs';

// GitHub is imitated throughout: every id, login and team is invented and nothing leaves the process.
const REPO = 'test-org/test-repo';
const ENV = `repos/${REPO}/environments/production`;
const IDS = {
  'orgs/test-org/teams/release': 501,
  'orgs/test-org/teams/other': 502,
  'users/test-user': 601,
};
const MAIN = { type: 'branch', name: 'main' };
const TAGS = { type: 'tag', name: 'v*' };

/** The environments API over a plain state. `failAt` breaks one write, by its position. */
function fakeGitHub(initial = {}, { failAt = 0 } = {}) {
  const state = {
    waitTimer: 0,
    reviewers: [],
    preventSelfReview: false,
    mode: 'any',
    refs: [],
    bypass: false,
    other: [],
    ...structuredClone(initial),
  };
  const writes = [];
  const api = (method, path, body) => {
    if (method === 'GET') {
      if (path in IDS) return { id: IDS[path] };
      if (path === ENV) {
        const rules = state.other.map((type) => ({ type }));
        if (state.waitTimer) rules.push({ type: 'wait_timer', wait_timer: state.waitTimer });
        if (state.reviewers.length) {
          rules.push({
            type: 'required_reviewers',
            prevent_self_review: state.preventSelfReview,
            reviewers: state.reviewers.map(({ type, id }) => ({
              type,
              reviewer: { id, [type === 'User' ? 'login' : 'slug']: `name-${id}` },
            })),
          });
        }
        if (state.mode !== 'any') rules.push({ type: 'branch_policy' });
        return {
          name: 'production',
          can_admins_bypass: state.bypass,
          protection_rules: rules,
          deployment_branch_policy:
            state.mode === 'any'
              ? null
              : {
                  protected_branches: state.mode === 'protected',
                  custom_branch_policies: state.mode === 'custom',
                },
        };
      }
      if (path === `${ENV}/deployment-branch-policies?per_page=100`) {
        return { total_count: state.refs.length, branch_policies: structuredClone(state.refs) };
      }
      throw new Error(`gh api GET ${path} failed: HTTP 404`);
    }
    writes.push({ method, path, body });
    if (writes.length === failAt) throw new Error(`gh api ${method} ${path} failed: HTTP 502`);
    if (method === 'PUT' && path === ENV) {
      // As GitHub does: what the body says replaces the whole set of rules.
      state.waitTimer = body.wait_timer ?? 0;
      state.reviewers = body.reviewers ?? [];
      state.preventSelfReview = body.prevent_self_review ?? false;
      state.mode = body.deployment_branch_policy.custom_branch_policies ? 'custom' : 'protected';
    } else if (method === 'POST' && path === `${ENV}/deployment-branch-policies`) {
      assert.equal(state.mode, 'custom', 'GitHub takes a ref only in custom mode');
      state.refs.push(body);
    } else {
      throw new Error(`unexpected ${method} ${path}`);
    }
    return null;
  };
  return { api, state, writes };
}

function go(github, ...args) {
  const lines = [];
  const code = run(parseOptions(['--repo', REPO, ...args]), github.api, (line) => lines.push(line));
  const output = lines.join('\n');
  return { code, output, confirm: output.match(/--confirm ([0-9a-f]{12})/)?.[1] };
}
const TEAM = ['--reviewer-team', 'test-org/release'];
const apply = (github, ...args) =>
  go(github, ...args, '--apply', '--confirm', go(github, ...args).confirm);

const PROTECTED = {
  waitTimer: 30,
  reviewers: [{ type: 'Team', id: 501 }],
  preventSelfReview: true,
  mode: 'custom',
  refs: [MAIN, TAGS],
};

test('without --apply it only reads, and says what it would change', () => {
  const github = fakeGitHub({ waitTimer: 30, mode: 'custom', refs: [MAIN] });
  const { code, output, confirm } = go(github, ...TEAM);
  assert.equal(code, 2);
  assert.deepEqual(github.writes, []);
  assert.match(output, /\* reviewers: none {2}→ {2}Team test-org\/release \(501\)/);
  assert.match(output, /\* no self-approval: off {2}→ {2}on/);
  assert.match(output, /^ {4}wait timer: 30 min$/m);
  assert.match(output, /\* deploys from: branch main {2}→ {2}branch main, tag v\*/);
  assert.ok(confirm);
});

test('without named reviewers it shows the rest and offers no write', () => {
  const github = fakeGitHub();
  const { code, output, confirm } = go(github);
  assert.equal(code, 2);
  assert.match(output, /No reviewers named/);
  assert.equal(confirm, undefined);
});

test('production without reviewers is never reported as in order', () => {
  const github = fakeGitHub({ ...PROTECTED, reviewers: [], preventSelfReview: false });
  assert.equal(go(github).code, 2);
});

test('a write without named reviewers, or without a code, is refused before any call', () => {
  assert.throws(() => parseOptions(['--apply', '--confirm', 'abc']), /owner’s decision/);
  assert.throws(() => parseOptions([...TEAM, '--apply']), /--confirm/);
  assert.throws(() => parseOptions([...TEAM, '--confirm', 'abc']), /--apply/);
});

test('a write keeps main, v* and any other ref, and the wait timer it was not asked to change', () => {
  const extra = { type: 'branch', name: 'hotfix/*' };
  const github = fakeGitHub({ waitTimer: 30, mode: 'custom', refs: [extra, MAIN] });
  const { code, output } = apply(github, ...TEAM);
  assert.equal(code, 0);
  assert.match(output, /Also allowed now: branch hotfix\/\*\. Kept/);
  assert.equal(github.state.waitTimer, 30);
  assert.equal(github.state.preventSelfReview, true);
  assert.deepEqual(github.state.reviewers, [{ type: 'Team', id: 501 }]);
  assert.deepEqual(github.state.refs, [extra, MAIN, TAGS]);
  assert.ok(github.writes.every(({ method }) => method !== 'DELETE'));
});

test('an environment open to every ref ends with main and v* only', () => {
  const github = fakeGitHub();
  assert.equal(apply(github, ...TEAM).code, 0);
  assert.deepEqual(github.state.refs, [MAIN, TAGS]);
});

test('a second run changes nothing', () => {
  const github = fakeGitHub();
  apply(github, ...TEAM);
  const before = github.writes.length;
  const { code, output } = go(github, ...TEAM);
  assert.equal(code, 0);
  assert.match(output, /Nothing to change/);
  assert.equal(github.writes.length, before);
  assert.equal(go(fakeGitHub(PROTECTED)).code, 0);
});

test('the wait timer can be raised and never lowered', () => {
  const github = fakeGitHub(PROTECTED);
  assert.throws(() => go(github, ...TEAM, '--wait-timer', '10'), /would shorten/);
  assert.throws(() => go(github, ...TEAM, '--wait-timer', '0'), /would shorten/);
  assert.equal(apply(github, ...TEAM, '--wait-timer', '45').code, 0);
  assert.equal(github.state.waitTimer, 45);
});

test('a code for another change, or for settings that have moved since, writes nothing', () => {
  const github = fakeGitHub(PROTECTED);
  const { confirm, output } = go(github, '--reviewer-team', 'test-org/other');
  assert.match(output, /Would no longer approve: name-501/);
  const other = ['--reviewer-user', 'test-user', '--apply', '--confirm', confirm];
  assert.throws(() => go(github, ...other), /not for this change/);
  github.state.waitTimer = 60;
  const stale = ['--reviewer-team', 'test-org/other', '--apply', '--confirm', confirm];
  assert.throws(() => go(github, ...stale), /not for this change/);
  assert.deepEqual(github.writes, []);
});

test('an interrupted write leaves production closed, says so, and a new run finishes it', () => {
  const github = fakeGitHub({}, { failAt: 2 });
  assert.throws(() => apply(github, ...TEAM), /HTTP 502[\s\S]*may be incomplete/);
  assert.equal(github.state.mode, 'custom');
  assert.deepEqual(github.state.refs, []);
  assert.equal(github.state.reviewers.length, 1);
  assert.equal(apply(github, ...TEAM).code, 0);
  assert.deepEqual(github.state.refs, [MAIN, TAGS]);
});

test('a setting the script does not own but the write moved is reported', () => {
  const github = fakeGitHub({ other: ['custom_gate'] });
  const api = (method, path, body) => {
    const answer = github.api(method, path, body);
    if (method === 'PUT') github.state.bypass = true;
    return answer;
  };
  assert.throws(() => apply({ api }, ...TEAM), /administrator bypass/);
});

test('an answer it does not understand is refused, not read as "no rules"', () => {
  const truncated = fakeGitHub(PROTECTED);
  const cut = (method, path, body) => {
    const answer = truncated.api(method, path, body);
    if (path.includes('deployment-branch-policies')) answer.total_count = 140;
    return answer;
  };
  assert.throws(() => go({ api: cut }, ...TEAM), /whole list/);
  assert.throws(() => go({ api: () => ({ message: 'x' }) }, ...TEAM), /unexpected shape/);
  // A missing environment is not created.
  const elsewhere = fakeGitHub();
  assert.throws(() => run(parseOptions(['--repo', 'a/b']), elsewhere.api, () => {}), /404/);
  assert.deepEqual(elsewhere.writes, []);
});

test('arguments that could change the API path are refused', () => {
  for (const args of [
    ['--repo', 'a/b/../c'],
    ['--reviewer-team', 'release'],
    ['--reviewer-team', 'test-org/../x'],
    ['--reviewer-user', '../x'],
    ['--wait-timer', '-1'],
    ['--wait-timer', '43201'],
    ['--unknown'],
    Array.from({ length: 7 }, (_, i) => ['--reviewer-user', `user-${i}`]).flat(),
  ]) {
    assert.throws(() => parseOptions(args), undefined, args.join(' '));
  }
});

test('the command line reaches GitHub only through gh, and reads unless told to write', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-gh-'));
  try {
    const calls = join(dir, 'calls');
    const gh = join(dir, 'gh');
    writeFileSync(
      gh,
      `#!${process.execPath}
const args = process.argv.slice(2);
require('node:fs').appendFileSync(${JSON.stringify(calls)}, args.join(' ') + '\\n');
const path = args[3];
if (path.endsWith('/teams/release')) console.log('{"id":501}');
else if (path === ${JSON.stringify(ENV)}) console.log('{"name":"production","protection_rules":[],"deployment_branch_policy":null}');
else { console.error('HTTP 404'); process.exit(1); }
`,
    );
    chmodSync(gh, 0o755);
    const cli = (...args) =>
      spawnSync(process.execPath, ['scripts/provision-environments.mjs', '--repo', REPO, ...args], {
        encoding: 'utf8',
        env: { PATH: `${dir}${delimiter}${process.env.PATH}` },
      });
    assert.equal(cli(...TEAM).status, 2);
    const refused = cli(...TEAM, '--apply', '--confirm', '000000000000');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /Nothing was written/);
    const missing = cli('--reviewer-team', 'test-org/none');
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /HTTP 404/);
    for (const line of readFileSync(calls, 'utf8').trim().split('\n')) {
      assert.match(line, /^api --method GET /);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
