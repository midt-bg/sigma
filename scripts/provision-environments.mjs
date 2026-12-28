#!/usr/bin/env node
// The protection rules of the `production` GitHub environment: compare them with the ones the project needs
// and, only when told to, write the difference (docs/deploy.md, „Правилата на средата production“).
//
//   node scripts/provision-environments.mjs [--repo owner/name] [--reviewer-team org/slug]...
//     [--reviewer-user login]... [--wait-timer minutes] [--apply --confirm code]
//
// Without --apply it only reads. The rules live in the repository's settings, not in a workflow, so a click
// that changes them passes no review; this is the record they are checked against:
//   - required reviewers, and nobody approves a deployment they started (prevent_self_review);
//   - deployments only from the refs in REFS. `main` is there because release-readiness.yml runs from it in
//     this environment: without it the check of the settings before a release cannot start;
//   - the wait timer is kept, or raised with --wait-timer.
//
// It never removes a ref, never lowers the wait timer and never writes without reviewers named on the command
// line: who approves production is the owner's decision, so there is no default. The ones named replace the
// current list, and whoever would drop out of it is listed. A write needs --apply and the code that a run
// without it printed for exactly this change; if the settings read just before the write are not the ones it
// was printed for, nothing is written. A rule GitHub returns in a form not known here is a refusal, never „no
// rule“.
//
// It calls GitHub through `gh`, with the rights of the person running it. Exit codes: 0 nothing to change or
// applied, 1 refused or failed, 2 there is a difference, or refs beyond REFS are allowed.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { isMain } from './check-docs.mjs';

export const ENVIRONMENT = 'production';
export const REFS = [
  { type: 'branch', name: 'main' },
  { type: 'tag', name: 'v*' },
];
// Limits of GitHub's environments API.
const MAX_REVIEWERS = 6;
const MAX_WAIT_MINUTES = 43_200;

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
// With `_`: accounts managed by an enterprise are called login_company.
const LOGIN = /^[A-Za-z0-9_-]+$/;
const TEAM = /^([A-Za-z0-9-]+)\/([A-Za-z0-9_-]+)$/;

const refKey = (ref) => `${ref.type} ${ref.name}`;
const reviewerKey = (reviewer) => `${reviewer.type}:${reviewer.id}`;
const sorted = (list, key) => [...list].sort((a, b) => key(a).localeCompare(key(b), 'en'));

function need(condition, message) {
  if (!condition) throw new Error(message);
}

/** The arguments, checked before any of them reaches an API path. */
export function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string', default: 'midt-bg/sigma' },
      'reviewer-team': { type: 'string', multiple: true, default: [] },
      'reviewer-user': { type: 'string', multiple: true, default: [] },
      'wait-timer': { type: 'string' },
      apply: { type: 'boolean', default: false },
      confirm: { type: 'string' },
    },
  });
  const teams = [...new Set(values['reviewer-team'])];
  const users = [...new Set(values['reviewer-user'])];
  need(REPO.test(values.repo), '--repo takes owner/name');
  for (const team of teams) need(TEAM.test(team), '--reviewer-team takes organisation/team-slug');
  for (const user of users) need(LOGIN.test(user), '--reviewer-user takes a GitHub login');
  need(
    teams.length + users.length <= MAX_REVIEWERS,
    `GitHub allows at most ${MAX_REVIEWERS} reviewers`,
  );
  let waitTimer = null;
  if (values['wait-timer'] !== undefined) {
    need(/^\d{1,5}$/.test(values['wait-timer']), '--wait-timer takes whole minutes');
    waitTimer = Number(values['wait-timer']);
    need(waitTimer <= MAX_WAIT_MINUTES, `--wait-timer is at most ${MAX_WAIT_MINUTES} minutes`);
  }
  need(
    !values.apply || teams.length + users.length > 0,
    '--apply needs at least one --reviewer-team or --reviewer-user: who approves production is the owner’s decision',
  );
  need(
    !values.apply || values.confirm,
    '--apply needs --confirm with the code of a run without it',
  );
  need(values.apply || !values.confirm, '--confirm goes with --apply');
  return {
    repo: values.repo,
    teams,
    users,
    waitTimer,
    apply: values.apply,
    confirm: values.confirm ?? null,
  };
}

/** `gh api`: the only way this script reaches GitHub. */
export function ghApi(method, path, body) {
  const args = ['api', '--method', method, path];
  if (body !== undefined) args.push('--input', '-');
  const result = spawnSync('gh', args, {
    encoding: 'utf8',
    input: body === undefined ? undefined : JSON.stringify(body),
  });
  if (result.error) throw new Error(`gh could not be started: ${result.error.message}`);
  need(result.status === 0, `gh api ${method} ${path} failed: ${result.stderr.trim()}`);
  return result.stdout.trim() === '' ? null : JSON.parse(result.stdout);
}

const environmentPath = (repo) => `repos/${repo}/environments/${ENVIRONMENT}`;

const OWN_RULES = ['required_reviewers', 'wait_timer', 'branch_policy'];

/**
 * The environment as it is. The write replaces the whole set of rules, so one read wrong would be dropped: only
 * a rule that is not there at all counts as „none“, and anything incomplete or of another shape is refused.
 */
export function readEnvironment(api, repo) {
  // A missing environment fails here (404). It is not created: a mistyped --repo would get a new, empty one.
  const env = api('GET', environmentPath(repo));
  need(
    env?.name === ENVIRONMENT && Array.isArray(env.protection_rules),
    'GitHub returned an environment of an unexpected shape',
  );
  const understood = (condition, what) =>
    need(condition, `GitHub returned ${what}; it is not read as „none“. Check it in Settings.`);
  const types = env.protection_rules.map((r) => r?.type);
  understood(
    types.every((type) => typeof type === 'string' && type !== ''),
    'a protection rule without a type',
  );
  for (const type of OWN_RULES) {
    understood(types.filter((t) => t === type).length <= 1, `more than one ${type} rule`);
  }
  const rule = (type) => env.protection_rules.find((r) => r.type === type);

  const waitRule = rule('wait_timer');
  understood(
    !waitRule || (Number.isInteger(waitRule.wait_timer) && waitRule.wait_timer >= 0),
    'a wait_timer rule without a valid number of minutes',
  );
  const reviewersRule = rule('required_reviewers');
  understood(
    !reviewersRule ||
      (Array.isArray(reviewersRule.reviewers) && reviewersRule.reviewers.length > 0),
    'a required_reviewers rule without a list of reviewers',
  );
  understood(
    !reviewersRule || typeof reviewersRule.prevent_self_review === 'boolean',
    'a required_reviewers rule that does not say whether self-approval is allowed',
  );
  const reviewers = (reviewersRule?.reviewers ?? []).map((entry) => {
    const { type, reviewer } = entry ?? {};
    understood(
      ['User', 'Team'].includes(type) && Number.isInteger(reviewer?.id),
      'a reviewer that is neither a user nor a team with an id',
    );
    return { type, id: reviewer.id, name: reviewer.login ?? reviewer.slug ?? String(reviewer.id) };
  });
  understood(
    typeof env.can_admins_bypass === 'boolean',
    'no answer on whether administrators can bypass the rules (can_admins_bypass)',
  );
  // null is „any branch or tag“; otherwise exactly one of the two is on.
  const policy = env.deployment_branch_policy;
  understood(
    policy === null
      ? !rule('branch_policy')
      : typeof policy?.custom_branch_policies === 'boolean' &&
          typeof policy.protected_branches === 'boolean' &&
          policy.custom_branch_policies !== policy.protected_branches,
    'a policy for deployment branches and tags of an unexpected shape',
  );
  const refMode = !policy ? 'any' : policy.custom_branch_policies ? 'custom' : 'protected';
  let refs = [];
  if (refMode === 'custom') {
    const page = api('GET', `${environmentPath(repo)}/deployment-branch-policies?per_page=100`);
    need(
      Array.isArray(page?.branch_policies) && page.total_count === page.branch_policies.length,
      'GitHub did not return the whole list of deployment branches and tags',
    );
    refs = page.branch_policies.map(({ type, name }) => ({ type, name }));
    understood(
      refs.every(({ type, name }) => ['branch', 'tag'].includes(type) && name),
      'a deployment branch or tag without a type or a name',
    );
  }
  return {
    waitTimer: waitRule?.wait_timer ?? 0,
    reviewers: sorted(reviewers, reviewerKey),
    preventSelfReview: reviewersRule?.prevent_self_review ?? false,
    refMode,
    refs: sorted(refs, refKey),
    adminsCanBypass: env.can_admins_bypass,
    otherRules: types.filter((type) => !OWN_RULES.includes(type)),
  };
}

/** Logins and team slugs to the numeric ids the environments API takes. */
export function resolveReviewers(api, { teams, users }) {
  const resolved = [
    ...teams.map((team) => {
      const [, org, slug] = TEAM.exec(team);
      return { type: 'Team', id: api('GET', `orgs/${org}/teams/${slug}`)?.id, name: team };
    }),
    ...users.map((user) => ({ type: 'User', id: api('GET', `users/${user}`)?.id, name: user })),
  ];
  for (const { id, name } of resolved) need(Number.isInteger(id), `No id for reviewer ${name}`);
  return sorted(resolved, reviewerKey);
}

/** The rules the environment should have: what is there now, tightened. `reviewers: null` — none named. */
export function desiredEnvironment(current, { reviewers, waitTimer }) {
  need(
    waitTimer === null || waitTimer >= current.waitTimer,
    `--wait-timer ${waitTimer} would shorten the wait of ${current.waitTimer} minutes; the script only raises it`,
  );
  const have = new Set(current.refs.map(refKey));
  return {
    waitTimer: waitTimer ?? current.waitTimer,
    reviewers: reviewers ?? current.reviewers,
    preventSelfReview: true,
    refMode: 'custom',
    refs: sorted([...current.refs, ...REFS.filter((ref) => !have.has(refKey(ref)))], refKey),
  };
}

const RULES = {
  reviewers: (s) => s.reviewers.map((r) => `${r.type} ${r.name} (${r.id})`).join(', ') || 'none',
  'no self-approval': (s) => (s.preventSelfReview ? 'on' : 'off'),
  'wait timer': (s) => `${s.waitTimer} min`,
  'deploys from': (s) =>
    s.refMode === 'custom'
      ? s.refs.map(refKey).join(', ') || 'nothing'
      : s.refMode === 'any'
        ? 'any branch or tag'
        : 'protected branches',
};
// Compared by id: a renamed team is the same reviewer.
const SAME = { reviewers: (s) => s.reviewers.map(reviewerKey).join() };

/** One row per rule: what it is, what it would be, and whether that is a change. */
export function compare(current, desired) {
  return Object.entries(RULES).map(([rule, show]) => {
    const key = SAME[rule] ?? show;
    return {
      rule,
      now: show(current),
      then: show(desired),
      changed: key(current) !== key(desired),
    };
  });
}

/** Names this change and no other: the repository, the rules now and the rules after. */
export function confirmationCode(repo, current, desired) {
  return createHash('sha256')
    .update(JSON.stringify([repo, ENVIRONMENT, current, desired]))
    .digest('hex')
    .slice(0, 12);
}

/**
 * Writes the rules, then adds the missing refs. In this order an interruption leaves production closed rather
 * than open: GitHub accepts a list of refs only once the environment is set to use one, so between the two
 * calls it may refuse every deployment. Running the script again finishes the job.
 */
export function applyEnvironment(api, repo, current, desired) {
  api('PUT', environmentPath(repo), {
    wait_timer: desired.waitTimer,
    prevent_self_review: desired.preventSelfReview,
    reviewers: desired.reviewers.map(({ type, id }) => ({ type, id })),
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
    // Left out, GitHub takes it as true.
    can_admins_bypass: current.adminsCanBypass,
  });
  // Read again: a list kept from an earlier use of custom refs comes back with the setting.
  const have = new Set(readEnvironment(api, repo).refs.map(refKey));
  for (const ref of desired.refs.filter((r) => !have.has(refKey(r)))) {
    api('POST', `${environmentPath(repo)}/deployment-branch-policies`, ref);
  }
}

const extraRefs = (refs) => {
  const known = new Set(REFS.map(refKey));
  return refs.map(refKey).filter((key) => !known.has(key));
};

/** The last word on a state with nothing left to write: in order only without refs beyond REFS. */
function verdict(state, message, log) {
  log(message);
  const extra = extraRefs(state.refs);
  if (extra.length === 0) return 0;
  log(
    `WARNING: production can also be deployed from: ${extra.join(', ')}. The script removes nothing; if they are not needed, remove them in Settings → Environments → ${ENVIRONMENT}.`,
  );
  return 2;
}

function notes(current, desired, reviewersNamed) {
  const kept = new Set(desired.reviewers.map(reviewerKey));
  const dropped = current.reviewers.filter((r) => !kept.has(reviewerKey(r))).map((r) => r.name);
  const extra = extraRefs(current.refs);
  return [
    !reviewersNamed &&
      'No reviewers named: the list above is the current one. A write needs --reviewer-team or --reviewer-user.',
    dropped.length > 0 && `Would no longer approve: ${dropped.join(', ')}.`,
    extra.length > 0 &&
      `Also allowed now: ${extra.join(', ')}. Kept; remove by hand in Settings if not needed.`,
    current.adminsCanBypass &&
      'Administrators can bypass these rules. The script does not change that (Settings → Environments).',
    current.otherRules.length > 0 &&
      `Rules of a type not known here: ${current.otherRules.join(', ')}. The script does not write while there are any: what a write does to them is not known.`,
    'GitHub asks for one approval, whoever is on the list: name a team or at least two people, so that someone other than the one deploying can always approve.',
  ].filter(Boolean);
}

export function run(options, api, log = console.log) {
  const { repo } = options;
  const named = options.teams.length + options.users.length > 0;
  const current = readEnvironment(api, repo);
  const desired = desiredEnvironment(current, {
    reviewers: named ? resolveReviewers(api, options) : null,
    waitTimer: options.waitTimer,
  });
  const rows = compare(current, desired);
  log(`${repo}, environment ${ENVIRONMENT}`);
  for (const { rule, now, then, changed } of rows) {
    log(changed ? `  * ${rule}: ${now}  →  ${then}` : `    ${rule}: ${now}`);
  }
  for (const note of notes(current, desired, named)) log(`  - ${note}`);

  // No reviewers now and none named is a gap even when every other rule is in place.
  if (!rows.some((row) => row.changed)) {
    if (desired.reviewers.length === 0) {
      log('Production has no reviewers.');
      return 2;
    }
    return verdict(current, 'Nothing to change.', log);
  }
  const code = confirmationCode(repo, current, desired);
  if (!options.apply) {
    log(
      named
        ? `Nothing was written. To write exactly this, repeat with --apply --confirm ${code}`
        : 'Nothing was written.',
    );
    return 2;
  }
  need(
    options.confirm === code,
    'The --confirm code is not for this change (the arguments or the settings differ). Nothing was written; run without --apply and read the difference again.',
  );
  need(
    current.otherRules.length === 0,
    `Nothing was written: the environment has rules of a type not known here (${current.otherRules.join(', ')}), and a write could drop them.`,
  );
  let after;
  let revived;
  try {
    applyEnvironment(api, repo, current, desired);
    after = readEnvironment(api, repo);
    const wanted = new Set(desired.refs.map(refKey));
    revived = after.refs.filter((ref) => !wanted.has(refKey(ref)));
    const left = compare(after, { ...desired, refs: sorted([...desired.refs, ...revived], refKey) })
      .filter((row) => row.changed)
      .map((row) => row.rule);
    // Not ours to set, so a write must not have moved them either.
    if (after.adminsCanBypass !== current.adminsCanBypass) left.push('administrator bypass');
    if (after.otherRules.join() !== current.otherRules.join()) left.push('other protection rules');
    need(left.length === 0, `GitHub reports a difference in: ${left.join(', ')}`);
  } catch (error) {
    throw new Error(
      `${error.message}\nThe write may be incomplete, and production may refuse every deployment until it is finished. Run without --apply to see the state.`,
    );
  }
  if (revived.length > 0) {
    const names = revived.map(refKey).join(', ');
    log(
      current.refMode === 'custom'
        ? `Added by someone else while this was being written: ${names}.`
        : `The environment did not use its own list of branches and tags, but an older one was still kept: it came back with the write (${names}). It could not be seen before.`,
    );
  }
  return verdict(after, 'Applied and read back.', log);
}

if (isMain(import.meta.url, process.argv[1])) {
  try {
    process.exitCode = run(parseOptions(process.argv.slice(2)), ghApi);
  } catch (error) {
    console.error(`provision-environments: ${error.message}`);
    process.exitCode = 1;
  }
}
