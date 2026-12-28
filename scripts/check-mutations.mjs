#!/usr/bin/env node
// Recorded mutations (#294): proof that the tests of the import guard and of the related-persons ship still
// notice the faults they were written for. Coverage says a line ran, not that a test would object to it.
//
//   1. The tests named in scripts/mutations/recorded.mjs run on a clean copy of the tree and must pass.
//   2. Then each mutation is applied to a temporary copy of its own and the same command runs there.
//   3. The check fails when a mutation no longer applies, when its tests still pass, or when they fail with
//      another message than the recorded one: a script that does not start turns every test red too.
//
// The working tree is only ever read. Copies, test output and the tests' own temporary files live in one
// folder under the system temp directory, removed at the end and on SIGINT, SIGTERM and SIGHUP.
//
//   node scripts/check-mutations.mjs [--only=<id>,<id>] [--jobs=3] [--timeout-s=300]
//
// How to add a mutation: docs/review-testing.md. Self-tests: scripts/check-mutations.test.mjs, which also
// pass --root and --list to run it over small trees of their own.

import { spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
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
import { constants, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPORTER = join(HERE, 'mutations/node-reporter.mjs');

// ── pure helpers ───────────────────────────────────────────────────────────────

const isInside = (parent, path) => {
  const rel = relative(parent, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** What is wrong with a recorded list, before anything runs. */
export function listErrors(mutations) {
  if (!Array.isArray(mutations) || mutations.length === 0)
    return ['the list of mutations is empty'];
  const errors = [];
  const seen = new Set();
  for (const { id, edits = [], runs = [] } of mutations) {
    if (!/^[a-z0-9-]+$/.test(id ?? '')) errors.push(`bad id ${JSON.stringify(id)}`);
    if (seen.has(id)) errors.push(`${id}: listed twice`);
    seen.add(id);
    if (edits.length === 0) errors.push(`${id}: changes nothing`);
    if (runs.length === 0) errors.push(`${id}: runs no test`);
    for (const path of [...edits.map((e) => e.file), ...runs.map((r) => r.test)])
      if (!path || !isInside('/tree', resolve('/tree', path)))
        errors.push(`${id}: ${path} is not a path inside the repository`);
    for (const { test, runner, fails = [] } of runs) {
      if (!['node', 'vitest'].includes(runner)) errors.push(`${id}: unknown runner ${runner}`);
      if (fails.length === 0) errors.push(`${id}: names no test of ${test} that must fail`);
      for (const { name, message } of fails)
        if (!name || !(message instanceof RegExp) || message.test(''))
          errors.push(`${id}: "${name}" needs a pattern for its failure message`);
    }
  }
  return errors;
}

/** The text with one edit applied. The replaced fragment must be there exactly once. */
export function applyEdit(text, { file, from, to }) {
  const found = from ? text.split(from).length - 1 : 0;
  if (found !== 1) throw new Error(`the fragment is in ${file} ${found} times, expected once`);
  if (from === to) throw new Error(`the edit of ${file} changes nothing`);
  return text.replace(from, () => to);
}

/** Every test a run names: those that must fail and those that must keep passing. */
const namesOf = (run) => [...run.fails.map((f) => f.name), ...(run.passes ?? [])];

/** Why a run on clean code is no baseline. `results` maps a test name to { status, message }. */
export function cleanProblems(run, results) {
  return namesOf(run).flatMap((name) => {
    const got = results.get(name);
    if (!got) return [`"${name}" did not run`];
    return got.status === 'passed' ? [] : [`"${name}" ${got.status}: ${firstLines(got.message)}`];
  });
}

/** Why a run on mutated code does not show that the tests notice the mutation. */
export function mutantProblems(run, results) {
  const problems = [];
  for (const { name, message } of run.fails) {
    const got = results.get(name);
    if (!got) problems.push(`"${name}" did not run`);
    else if (got.status === 'passed') problems.push(`SURVIVED: "${name}" still passes`);
    else if (got.status !== 'failed') problems.push(`"${name}" ${got.status}`);
    else if (!message.test(got.message))
      problems.push(
        `"${name}" failed for another reason, expected ${message}: ${firstLines(got.message)}`,
      );
  }
  for (const name of run.passes ?? []) {
    const got = results.get(name);
    if (got?.status !== 'passed')
      problems.push(
        `"${name}" must keep passing, but ${got ? `${got.status}: ${firstLines(got.message)}` : 'did not run'}`,
      );
  }
  return problems;
}

const firstLines = (text) => text.trim().split('\n').slice(0, 6).join('\n      ') || '(no message)';

/** The arguments of one test run, relative to `dir`. Only the named tests run. */
export function commandOf(run, output) {
  const pattern = `^(?:${namesOf(run)
    .map((n) => n.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'))
    .join('|')})$`;
  if (run.runner === 'node')
    return {
      dir: '.',
      args: [
        '--test',
        `--test-name-pattern=${pattern}`,
        `--test-reporter=${pathToFileURL(REPORTER)}`,
        `--test-reporter-destination=${output}`,
        run.test,
      ],
    };
  // A workspace test: vitest runs in the package, where its config is.
  const dir = /^(?:apps|packages)\/[^/]+/.exec(run.test)?.[0] ?? '.';
  return {
    dir,
    args: [
      join(relative(dir, '.') || '.', 'node_modules/vitest/vitest.mjs'),
      'run',
      relative(dir, run.test),
      `--testNamePattern=${pattern}`,
      '--reporter=json',
      `--outputFile=${output}`,
      '--maxWorkers=1',
    ],
  };
}

function readResults(runner, output) {
  if (!existsSync(output)) return new Map();
  const text = readFileSync(output, 'utf8');
  if (runner === 'node')
    return new Map(
      text
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .map((t) => [t.name, t]),
    );
  return new Map(
    JSON.parse(text)
      .testResults.flatMap((file) => file.assertionResults)
      // Tests left out by the name pattern are listed as skipped or pending; they are not results.
      .filter((t) => t.status === 'passed' || t.status === 'failed')
      .map((t) => [t.fullName, { status: t.status, message: t.failureMessages.join('\n') }]),
  );
}

// ── the copy ───────────────────────────────────────────────────────────────────

// Build output, local databases and files with credentials (.env, .dev.vars) stay behind.
const NOT_COPIED =
  /^(?:\.git|node_modules|data|dist|build|coverage|scratch|\.wrangler|\.turbo|\.react-router|\.pnpm-store|\.worktrees|\.codex-workers|\.policy-source|\.env.*|\.dev\.vars.*|\.npmrc|wrangler\.deploy\..*|.*\.log)$/;

/** A copy of the sources under `to`, with its own node_modules folders. */
function copyTree(root, to) {
  mkdirSync(to, { recursive: true });
  const visit = (dir) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.name === 'node_modules' && entry.isDirectory()) linkModules(root, to, path);
      if (NOT_COPIED.test(entry.name)) continue;
      if (entry.isDirectory()) {
        mkdirSync(join(to, path));
        visit(path);
      } else if (entry.isFile()) copyFileSync(join(root, path), join(to, path));
      // A link could lead a write back into the working tree; the repository has none.
    }
  };
  visit('');
}

/**
 * A real node_modules folder with a link per package, not one link to the whole folder: vitest keeps its
 * cache in node_modules/.vite, and that would land in the working tree. A workspace package is linked to
 * its copy, or a mutation in it would never be loaded.
 */
function linkModules(root, to, dir) {
  mkdirSync(join(to, dir));
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.name.startsWith('@') && entry.isDirectory()) linkModules(root, to, path);
    else if (entry.isSymbolicLink()) {
      const target = resolve(root, dir, readlinkSync(join(root, path)));
      const inTree =
        isInside(root, target) && !relative(root, target).split(sep).includes('node_modules');
      symlinkSync(inTree ? join(to, relative(root, target)) : target, join(to, path));
    } else if (entry.isDirectory() && !entry.name.startsWith('.'))
      symlinkSync(join(root, path), join(to, path));
  }
}

function mutate(dir, edits) {
  for (const edit of edits) {
    const file = join(dir, edit.file);
    if (!existsSync(file)) throw new Error(`${edit.file} does not exist`);
    writeFileSync(file, applyEdit(readFileSync(file, 'utf8'), edit));
  }
}

// ── running ────────────────────────────────────────────────────────────────────

const running = new Set();

/** Each test run leads a process group, so a stop also reaches the scripts the tests start. */
function stopRunning() {
  for (const child of running)
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
}

const removeTemp = (temp) =>
  rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });

/**
 * Only what a test needs from the environment. One mutation sends every write to a production slot; the
 * tests' fake wrangler catches it, and without the credentials and the real home folder nothing else could
 * carry it out.
 */
function testEnv(temp) {
  const env = { HOME: join(temp, 'home'), TMPDIR: join(temp, 'tmp'), NO_COLOR: '1', CI: 'true' };
  for (const name of ['PATH', 'LANG', 'LC_ALL', 'TZ'])
    if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}

function execute({ copy, temp, run, timeoutMs, output }) {
  const { dir, args } = commandOf(run, output);
  return new Promise((done) => {
    const child = spawn(process.execPath, args, {
      cwd: join(copy, dir),
      env: testEnv(temp),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    running.add(child);
    let tail = '';
    const keep = (chunk) => (tail = (tail + chunk).slice(-4000));
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }, timeoutMs);
    const finish = (error) => {
      clearTimeout(timer);
      running.delete(child);
      if (error) return done({ problem: `could not start: ${error.message}` });
      if (timedOut) return done({ problem: `no result after ${timeoutMs / 1000} s` });
      let results;
      try {
        results = readResults(run.runner, output);
      } catch (cause) {
        return done({ problem: `unreadable test results: ${cause.message}` });
      }
      done(results.size === 0 ? { problem: `no test ran:\n      ${tail.trim()}` } : { results });
    };
    child.on('error', finish);
    child.on('close', () => finish());
  });
}

/** Runs `work` over the items, at most `jobs` at a time, results in the order of the items. */
async function pool(items, jobs, work) {
  const out = [];
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, lane));
  return out;
}

/** Checks every mutation; returns the ones that are not caught as [{ id, problems }]. */
async function check({ root, mutations, jobs, timeoutMs, temp, log }) {
  const seconds = (from) => `${((performance.now() - from) / 1000).toFixed(1)} s`;
  for (const name of ['home', 'tmp', 'out']) mkdirSync(join(temp, name));
  let outputs = 0;
  const attempt = (copy, run) =>
    execute({ copy, temp, run, timeoutMs, output: join(temp, 'out', String(outputs++)) });

  // The same command on clean code and on mutated code. Mutations that share a command share its clean run.
  const clean = join(temp, 'clean');
  copyTree(root, clean);
  const keyOf = (run) => JSON.stringify([run.test, namesOf(run)]);
  const baseline = new Map(mutations.flatMap((m) => m.runs).map((run) => [keyOf(run), { run }]));
  const cleanTasks = [...baseline.values()].map((entry) => {
    entry.problems = new Promise((settle) => (entry.settle = settle));
    return async () => {
      const { run, settle } = entry;
      const started = performance.now();
      const { problem, results } = await attempt(clean, run);
      const problems = problem ? [problem] : cleanProblems(run, results);
      log(
        `  ${problems.length ? 'RED ON CLEAN CODE' : 'clean'}  ${run.test} (${seconds(started)}): ` +
          namesOf(run).join('; '),
      );
      settle(problems.map((p) => `clean code, ${run.test}: ${p}`));
    };
  });

  const mutationTasks = mutations.map(({ id, edits, runs }) => async () => {
    const problems = (
      await Promise.all(runs.map((run) => baseline.get(keyOf(run)).problems))
    ).flat();
    const started = performance.now();
    if (problems.length === 0) {
      const copy = join(temp, id);
      copyTree(root, copy);
      try {
        mutate(copy, edits);
        for (const run of runs) {
          const { problem, results } = await attempt(copy, run);
          problems.push(
            ...(problem ? [problem] : mutantProblems(run, results)).map((p) => `${run.test}: ${p}`),
          );
        }
      } catch (error) {
        problems.push(`NOT APPLIED: ${error.message}`);
      }
      removeTemp(copy);
    }
    log(`${problems.length ? '✖' : '✔'} ${id} (${seconds(started)})`);
    for (const problem of problems) log(`    ${problem}`);
    return { id, problems };
  });

  // Clean runs come first in the queue, so a mutation only ever waits for runs that have already started.
  const done = await pool([...cleanTasks, ...mutationTasks], jobs, (task) => task());
  const verdicts = done.slice(cleanTasks.length);
  return verdicts.filter((v) => v.problems.length > 0);
}

// ── entry point ────────────────────────────────────────────────────────────────

const positive = (raw, name) => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer`);
  return n;
};

async function main() {
  const { values: cli } = parseArgs({
    options: {
      root: { type: 'string', default: resolve(HERE, '..') },
      list: { type: 'string', default: join(HERE, 'mutations/recorded.mjs') },
      only: { type: 'string' },
      jobs: { type: 'string', default: '3' },
      'timeout-s': { type: 'string', default: '300' },
    },
  });
  const jobs = positive(cli.jobs, 'jobs');
  const timeoutMs = positive(cli['timeout-s'], 'timeout-s') * 1000;
  const root = realpathSync(cli.root);
  const { MUTATIONS } = await import(pathToFileURL(resolve(cli.list)).href);
  const errors = listErrors(MUTATIONS);
  const only = cli.only?.split(',');
  for (const id of only ?? [])
    if (!MUTATIONS.some((m) => m.id === id)) errors.push(`--only names no mutation: ${id}`);
  if (errors.length > 0) throw new Error(errors.join('\n'));
  const mutations = only ? MUTATIONS.filter((m) => only.includes(m.id)) : MUTATIONS;

  const base = realpathSync(tmpdir());
  if (base === root || isInside(root, base))
    throw new Error(`the temp directory ${base} is inside the working tree`);
  const temp = mkdtempSync(join(base, 'sigma-mutations-'));
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    process.once(signal, () => {
      stopRunning();
      removeTemp(temp);
      process.exit(128 + constants.signals[signal]);
    });

  const started = performance.now();
  try {
    console.log(`${mutations.length} recorded mutations, ${jobs} at a time`);
    const missed = await check({ root, mutations, jobs, timeoutMs, temp, log: console.log });
    const took = `${((performance.now() - started) / 1000).toFixed(0)} s`;
    if (missed.length > 0) {
      console.error(`\n${missed.length} of ${mutations.length} mutations not caught (${took})`);
      process.exitCode = 1;
    } else console.log(`\nall ${mutations.length} mutations caught (${took})`);
  } finally {
    stopRunning();
    removeTemp(temp);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
