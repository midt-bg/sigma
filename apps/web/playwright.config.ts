import { resolve } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

// The browser checks (#95) run against the production build served by the local workerd: the strict CSP, the
// minified client bundle and the Worker in front of the router are the ones a release ships, and a dev server
// has none of the three. `pnpm test:e2e` builds, prepares the database (e2e/prepare.mjs) and runs them.
const PORT = 5273;
// The production Worker redirects plain HTTP to HTTPS, so the local server speaks HTTPS with wrangler's own
// self-signed certificate.
const BASE_URL = `https://localhost:${PORT}`;
// A second server with the assistant on: the first one shows the site as it is released, without it. Its key is
// made up, and its provider is the third server, e2e/provider.mjs, so no check asks a real model.
const ASSISTANT_PORT = 5274;
const ASSISTANT_URL = `https://localhost:${ASSISTANT_PORT}`;
const ASSISTANT_SPEC = '**/assistant.spec.ts';
const PROVIDER_PORT = 5275;
const ASSISTANT_VARS = [
  'BGGPT_API_KEY:e2e-key',
  'BGGPT_DAILY_CALLS:10000',
  'BGGPT_RATE_LIMIT_RPM:10000',
  `AI_GATEWAY_BASE_URL:http://127.0.0.1:${PROVIDER_PORT}/v1`,
];
const server = (port: number, state: string, vars: string[]) => ({
  // The build copies a local .dev.vars into build/server, and these win over it: a developer's own key reaches
  // neither server.
  // --local: no remote bindings (Workers AI, Vectorize), so no Cloudflare account and no network.
  command: `wrangler dev --config build/server/wrangler.json --local --persist-to ${state} --local-protocol https --upstream-protocol https --ip 127.0.0.1 --port ${port}${vars.map((value) => ` --var ${value}`).join('')}`,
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
      testIgnore: ['**/mobile.spec.ts', ASSISTANT_SPEC],
      use: devices['Desktop Chrome'],
    },
    { name: 'mobile', testMatch: '**/mobile.spec.ts', use: devices['Pixel 5'] },
    {
      name: 'assistant',
      testMatch: ASSISTANT_SPEC,
      use: { ...devices['Desktop Chrome'], baseURL: ASSISTANT_URL },
    },
  ],
  webServer: [
    server(PORT, '.wrangler/e2e-state', ['BGGPT_API_KEY:']),
    server(ASSISTANT_PORT, '.wrangler/e2e-assistant-state', ASSISTANT_VARS),
    {
      command: `node e2e/provider.mjs ${PROVIDER_PORT}`,
      url: `http://127.0.0.1:${PROVIDER_PORT}/ready`,
      reuseExistingServer: false,
    },
  ],
});
