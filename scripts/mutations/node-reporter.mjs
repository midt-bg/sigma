// A node:test reporter for scripts/check-mutations.mjs: one JSON line per finished test, with the message
// of the assertion that failed. The printed reporters are for people and change between Node versions.
//
// A failed hook arrives as a failed entry too, named after its suite or, outside a suite, after the file.
// Node does not report one case: a t.after() hook that throws in a test that has already failed.
const line = (name, status, message = '') => `${JSON.stringify({ name, status, message })}\n`;

export default async function* report(source) {
  for await (const { type, data } of source) {
    // An error thrown after the tests have ended belongs to none of them; Node only mentions it.
    if (
      type === 'test:diagnostic' &&
      /asynchronous activity after the test ended/.test(data.message)
    )
      yield line('(after the tests)', 'failed', data.message);
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const error = data.details?.error;
    // A suite that is red only because of a test in it says nothing that the test has not said.
    if (error?.failureType === 'subtestsFailed') continue;
    const skipped = data.skip !== undefined || data.todo !== undefined;
    yield line(
      data.name,
      skipped ? 'skipped' : type === 'test:pass' ? 'passed' : 'failed',
      String(error?.cause?.message ?? error?.message ?? ''),
    );
  }
}
