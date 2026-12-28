import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

/**
 * Builds the site once before the lane, so it never tests an older build. A production build, because the
 * development server answers differently: no edge cache, no Content-Security-Policy, and a failing CSV export.
 */
export default function build(): void {
  const cli = join(
    dirname(createRequire(import.meta.url).resolve('@react-router/dev/package.json')),
    'bin.js',
  );
  execFileSync(process.execPath, [cli, 'build'], {
    cwd: resolve(import.meta.dirname, '../..'),
    // Vitest sets NODE_ENV=test, which would put React's development build in the bundle.
    env: { ...process.env, NODE_ENV: 'production' },
    stdio: ['ignore', 'ignore', 'inherit'],
    timeout: 300_000,
  });
}
