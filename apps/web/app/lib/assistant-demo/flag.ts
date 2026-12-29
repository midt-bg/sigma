import { isIndexedHost } from '../indexing';

/** The assistant demo (sample data, no model) shows only with the exact value `mock`, which
 *  scripts/wrangler-render.mjs writes for Dev alone — and never on the production address, whatever is set. */
export function assistantDemoEnabled(
  env: { SIGMA_ASSISTANT_DEMO_MODE?: string },
  request: Request,
): boolean {
  return env.SIGMA_ASSISTANT_DEMO_MODE === 'mock' && !isIndexedHost(request);
}
