// Whether the assistant is switched on. There is no separate setting: it is on where everything that a turn
// needs is in place, and off everywhere else. The root loader, /assistant and POST /assistant/chat all ask here,
// so the button never leads to a page or an endpoint that refuses. The answer goes to the browser as yes or no.

import { resolveMaxSteps, resolveRowsReadBudget } from './limit-setting';
import { hasModelQuota, type ModelQuotaEnv } from './model-quota';

export interface ProvisioningEnv extends ModelQuotaEnv {
  BGGPT_API_KEY?: string;
  MAX_STEPS?: string;
  D1_ROWS_READ_BUDGET?: string;
}

/** What keeps the assistant off, for the log: names of settings, never a value. */
export function missingForAssistant(env: ProvisioningEnv): string | undefined {
  if (!env.BGGPT_API_KEY) return 'BGGPT_API_KEY is not set';
  // A model call must have a shared budget to be counted against (issue #135).
  if (!hasModelQuota(env))
    return 'BGGPT_DAILY_CALLS, BGGPT_RATE_LIMIT_RPM or REPORTS is missing or invalid';
  // A damaged per-turn limit stops the turn: the default could be looser than what was meant.
  if (!resolveMaxSteps(env.MAX_STEPS) || !resolveRowsReadBudget(env.D1_ROWS_READ_BUDGET))
    return 'MAX_STEPS or D1_ROWS_READ_BUDGET is invalid';
  return undefined;
}

export const isAssistantProvisioned = (env: ProvisioningEnv): boolean =>
  missingForAssistant(env) === undefined;
