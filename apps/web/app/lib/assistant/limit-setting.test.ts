import { describe, expect, it } from 'vitest';
import { DEFAULT_ROWS_READ_BUDGET, resolveMaxSteps, resolveRowsReadBudget } from './limit-setting';

describe('resolveMaxSteps', () => {
  it('uses the default only when the setting is absent', () => {
    expect(resolveMaxSteps(undefined)).toBe(6);
  });

  it.each(['', ' ', 'abc', '0', '-4', '4.9', '1e9', 'Infinity', '0x10'])(
    'has no answer for a damaged setting (%j)',
    (raw) => {
      expect(resolveMaxSteps(raw)).toBeUndefined();
    },
  );

  it('clamps an over-large value to the hard ceiling (never uncaps BgGPT calls)', () => {
    expect(resolveMaxSteps('9999')).toBe(20);
  });

  it('passes a sane in-range value through', () => {
    expect(resolveMaxSteps('3')).toBe(3);
    expect(resolveMaxSteps('20')).toBe(20);
  });
});

describe('resolveRowsReadBudget', () => {
  it('defaults only when absent and clamps to the ceiling', () => {
    expect(resolveRowsReadBudget(undefined)).toBe(DEFAULT_ROWS_READ_BUDGET);
    expect(resolveRowsReadBudget('1000000')).toBe(1_000_000);
    expect(resolveRowsReadBudget('999999999')).toBe(50_000_000);
  });

  it.each(['', '0', '-1', '5e6', '5 000 000', 'not-a-number'])(
    'has no answer for a damaged setting (%j)',
    (raw) => {
      expect(resolveRowsReadBudget(raw)).toBeUndefined();
    },
  );
});
