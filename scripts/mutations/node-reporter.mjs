// A node:test reporter for scripts/check-mutations.mjs: one JSON line per finished test, with the message
// of the assertion that failed. The printed reporters are for people and change between Node versions.
export default async function* report(source) {
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const skipped = data.skip !== undefined || data.todo !== undefined;
    const error = data.details?.error;
    yield `${JSON.stringify({
      name: data.name,
      status: skipped ? 'skipped' : type === 'test:pass' ? 'passed' : 'failed',
      message: String(error?.cause?.message ?? error?.message ?? ''),
    })}\n`;
  }
}
