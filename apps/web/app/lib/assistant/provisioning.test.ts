import { describe, expect, it } from 'vitest';

import { memoryBucket } from './fixtures/memory-bucket';
import { isAssistantProvisioned, missingForAssistant, type ProvisioningEnv } from './provisioning';

const READY: ProvisioningEnv = {
  BGGPT_API_KEY: 'k-test',
  BGGPT_DAILY_CALLS: '100',
  BGGPT_RATE_LIMIT_RPM: '60',
  REPORTS: memoryBucket().bucket,
  MAX_STEPS: '6',
  D1_ROWS_READ_BUDGET: '5000000',
};
const QUOTA = 'BGGPT_DAILY_CALLS, BGGPT_RATE_LIMIT_RPM or REPORTS is missing or invalid';
const LIMITS = 'MAX_STEPS or D1_ROWS_READ_BUDGET is invalid';

describe('whether the assistant is on', () => {
  it('is on with everything a turn needs, and with the optional limits left out', () => {
    expect(isAssistantProvisioned(READY)).toBe(true);
    const { BGGPT_RATE_LIMIT_RPM, MAX_STEPS, D1_ROWS_READ_BUDGET, ...required } = READY;
    expect([BGGPT_RATE_LIMIT_RPM, MAX_STEPS, D1_ROWS_READ_BUDGET]).not.toContain(undefined);
    expect(isAssistantProvisioned(required)).toBe(true);
  });

  it.each<[string, Partial<ProvisioningEnv>]>([
    ['BGGPT_API_KEY is not set', { BGGPT_API_KEY: undefined }],
    ['BGGPT_API_KEY is not set', { BGGPT_API_KEY: '' }],
    [QUOTA, { BGGPT_DAILY_CALLS: undefined }],
    [QUOTA, { BGGPT_DAILY_CALLS: '0' }],
    [QUOTA, { BGGPT_DAILY_CALLS: 'много' }],
    [QUOTA, { BGGPT_RATE_LIMIT_RPM: '1 ' }],
    [QUOTA, { REPORTS: undefined }],
    [LIMITS, { MAX_STEPS: '0' }],
    [LIMITS, { MAX_STEPS: '' }],
    [LIMITS, { D1_ROWS_READ_BUDGET: '5e6' }],
  ])('is off for one reason alone: %s (%j)', (reason, wrong) => {
    const env = { ...READY, ...wrong };
    expect(isAssistantProvisioned(env)).toBe(false);
    expect(missingForAssistant(env)).toBe(reason);
    expect(missingForAssistant(env)).not.toContain('k-test');
  });
});
