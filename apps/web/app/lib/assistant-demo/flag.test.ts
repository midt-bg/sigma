import { describe, expect, it } from 'vitest';
import { assistantDemoEnabled } from './flag';

const enabled = (value: string | undefined, host = 'dev.example.org') =>
  assistantDemoEnabled({ SIGMA_ASSISTANT_DEMO_MODE: value }, new Request(`https://${host}/`));

describe('assistantDemoEnabled', () => {
  it('is off without a value and with any value but the exact one', () => {
    expect(assistantDemoEnabled({}, new Request('https://dev.example.org/'))).toBe(false);
    for (const value of [undefined, '', 'MOCK', 'Mock', ' mock', 'true', '1', 'on'])
      expect(enabled(value), String(value)).toBe(false);
  });

  it('is on with `mock`, but never on the production address', () => {
    expect(enabled('mock')).toBe(true);
    expect(enabled('mock', 'sigma.midt.bg')).toBe(false);
  });
});
