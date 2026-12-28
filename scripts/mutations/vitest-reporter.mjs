// The vitest counterpart of node-reporter.mjs, the same lines for the same reader. The built-in json
// reporter leaves out errors that belong to no test: those of hooks, of a file and of the run itself.
import { writeFileSync } from 'node:fs';

const textOf = (error) => String(error.stack ?? error.message ?? error);

/** The name --testNamePattern is matched against: the suites and the test, joined with a space. */
const nameOf = (task) =>
  task.type === 'module'
    ? task.moduleId
    : task.parent.type === 'module'
      ? task.name
      : `${nameOf(task.parent)} ${task.name}`;

export default class {
  onInit(vitest) {
    this.output = vitest.config.outputFile;
  }

  onTestRunEnd(modules, unhandled) {
    const results = [];
    // An entry per error: a test keeps those of its hooks beside its own, and one must not hide the other.
    const failed = (name, errors) => {
      for (const error of errors) results.push({ name, status: 'failed', message: textOf(error) });
    };
    for (const module of modules) {
      for (const test of module.children.allTests()) {
        const { state, errors } = test.result();
        // Tests left out by the name pattern are listed as skipped; they are not results.
        if (state === 'passed') results.push({ name: nameOf(test), status: state, message: '' });
        else if (state === 'failed') failed(nameOf(test), errors);
      }
      for (const suite of module.children.allSuites()) failed(nameOf(suite), suite.errors());
      failed(nameOf(module), module.errors());
    }
    failed('(outside the tests)', unhandled);
    writeFileSync(this.output, results.map((r) => `${JSON.stringify(r)}\n`).join(''));
  }
}
