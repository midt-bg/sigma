import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const DIR = '.github/workflows';
const workflows = readdirSync(DIR)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({ name, text: readFileSync(`${DIR}/${name}`, 'utf8') }));

/** The jobs of a workflow by indentation, the way every file here is written (prettier keeps it so). */
function jobsOf(text) {
  const body = text.split(/^jobs:$/m)[1] ?? '';
  return body
    .split(/^ {2}(?=[\w-]+:$)/m)
    .slice(1)
    .map((block) => ({ name: block.slice(0, block.indexOf(':')), block }));
}

test('every job has a time limit of its own, not GitHub’s six hours', () => {
  const jobs = workflows.flatMap(({ name, text }) =>
    jobsOf(text).map((job) => ({ ...job, file: name })),
  );
  assert.ok(jobs.length >= 8, `found only ${jobs.length} jobs`);
  for (const { file, name, block } of jobs) {
    assert.match(block, /^ {4}timeout-minutes: [1-9]\d*$/m, `${file}, job ${name}`);
  }
});
