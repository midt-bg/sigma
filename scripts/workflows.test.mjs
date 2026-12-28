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

test('the SBOM workflow runs for release tags, reads only and reaches no deploy secret', () => {
  const { text } = workflows.find(({ name }) => name === 'sbom.yml');
  const code = text.replace(/^\s*#.*$/gm, '');
  assert.match(code, /^on:\n {2}push:\n {4}tags: \['v\*'\]\n/m);
  assert.deepEqual(code.match(/^ *permissions:\n(?: +\S.*\n)+/gm), [
    'permissions:\n  contents: read\n',
  ]);
  assert.doesNotMatch(code, /secrets|environment:|github\.token|continue-on-error/);
});

test('the SBOM workflow lists the tagged commit and fails when there is no file to keep', () => {
  const { text } = workflows.find(({ name }) => name === 'sbom.yml');
  const steps = text.split(/^ {6}(?=- )/m).slice(1);
  const only = (pattern) => {
    const found = steps.filter((step) => pattern.test(step));
    assert.equal(found.length, 1, `one step with ${pattern}`);
    assert.doesNotMatch(found[0], /^ +if:/m);
    return found[0];
  };
  assert.match(text, /^ {6}TAG: \$\{\{ github\.ref_name \}\}$/m);
  // The whole line: nothing after it that would swallow a failure.
  only(/^ {10}node scripts\/sbom\.mjs "\$GITHUB_SHA" --version "\$TAG" --out "\$SBOM"$/m);
  const upload = only(/uses: actions\/upload-artifact@[0-9a-f]{40} /);
  assert.match(upload, /^ {10}path: \$\{\{ env\.SBOM \}\}$/m);
  assert.match(upload, /^ {10}if-no-files-found: error$/m);
});
