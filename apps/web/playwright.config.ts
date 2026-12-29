import { resolve } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

// The browser checks (#95) run against the production build served by the local workerd: the strict CSP, the
// minified client bundle and the Worker in front of the router are the ones a release ships, and a dev server
// has none of the three. `pnpm test:e2e` builds, prepares the database (e2e/prepare.mjs) and runs them.
const PORT = 5273;
// The production Worker redirects plain HTTP to HTTPS, so the local server speaks HTTPS with wrangler's own
// self-signed certificate.
const BASE_URL = `https://localhost:${PORT}`;
// A second server with the assistant demo on: the first one shows the site as it is released, without it.
const DEMO_PORT = 5274;
const DEMO_URL = `https://localhost:${DEMO_PORT}`;
const DEMO_SPEC = '**/assistant-demo.spec.ts';
const server = (port: number, state: string, more = '') => ({
  // The build copies a local .dev.vars into build/server, so this server has the developer's keys. No check calls
  // the assistant today; one that does must not run with a real key.
  // --local: no remote bindings (Workers AI, Vectorize), so no Cloudflare account and no network.
  command: `wrangler dev --config build/server/wrangler.json --local --persist-to ${state} --local-protocol https --upstream-protocol https --ip 127.0.0.1 --port ${port}${more}`,
  url: `https://localhost:${port}/robots.txt`,
  ignoreHTTPSErrors: true,
  // A server left from an earlier run would hold the database that e2e/prepare.mjs has just replaced.
  reuseExistingServer: false,
  timeout: 120_000,
});
// A browser that is already installed, for a machine that cannot download Playwright's own. Unset in CI.
const executablePath = process.env.SIGMA_E2E_BROWSER || undefined;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // A check that passes only on the second attempt is a defect too, of the site or of the check.
  retries: 0,
  workers: 1,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  // The report is kept as a CI artifact. By default it would copy the commit author's name and e-mail and, with the
  // address of the run, the title of the pull request; an empty `ci` stays empty.
  captureGitInfo: { commit: false, diff: false },
  metadata: { ci: {} },
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: BASE_URL,
    locale: 'bg-BG',
    // For wrangler's certificate. The `ignoreHTTPSErrors` option is not enough: with it Chromium still opens
    // every connection once in vain, and the server logs each as an error.
    launchOptions: {
      executablePath,
      args: ['--ignore-certificate-errors'],
      // The same font on every Linux machine. Only the browser gets it, not the server.
      env: { ...process.env, FONTCONFIG_FILE: resolve(import.meta.dirname, 'e2e/fonts.conf') },
    },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'desktop',
      testIgnore: ['**/mobile.spec.ts', DEMO_SPEC],
      use: devices['Desktop Chrome'],
    },
    { name: 'mobile', testMatch: '**/mobile.spec.ts', use: devices['Pixel 5'] },
    {
      name: 'assistant-demo',
      testMatch: DEMO_SPEC,
      use: { ...devices['Desktop Chrome'], baseURL: DEMO_URL },
    },
  ],
  webServer: [
    server(PORT, '.wrangler/e2e-state'),
    server(DEMO_PORT, '.wrangler/e2e-demo-state', ' --var SIGMA_ASSISTANT_DEMO_MODE:mock'),
  ],
});
