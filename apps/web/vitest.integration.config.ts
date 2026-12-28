import { defineConfig } from 'vitest/config';

// The integration lane (#94): the production build of the Worker in local workerd, on a D1 with every
// migration. Apart from the unit suite, so it neither slows it down nor enters its coverage figures. Run it with
//   pnpm --filter @sigma/web exec vitest run --config vitest.integration.config.ts
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/integration/**/*.test.ts'],
    globalSetup: ['test/integration/build.ts'],
    // Local workerd otherwise asks workers.cloudflare.com for a sample `request.cf` at every start.
    env: { CLOUDFLARE_CF_FETCH_ENABLED: 'false', WRANGLER_SEND_METRICS: 'false' },
    maxWorkers: 2,
    // Ceilings against a hang, not targets: each file starts a workerd and applies all migrations first.
    hookTimeout: 120_000,
    testTimeout: 60_000,
  },
});
