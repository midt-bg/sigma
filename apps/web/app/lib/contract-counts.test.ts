import { describe, expect, it } from 'vitest';
import { contractCountNote, listedContractsText } from './contract-counts';

const counts = (contracts: number, missingValue = 0, frameworkAgreements = 0) => ({
  contracts,
  missingValue,
  frameworkAgreements,
  listedContracts: contracts + missingValue + frameworkAgreements,
});

describe('the two contract counts of a profile', () => {
  it('are one number when every listed contract has a value', () => {
    expect(listedContractsText(counts(12))).toBe('12 договора');
    expect(contractCountNote(counts(12))).toBeUndefined();
  });

  it.each([
    [
      counts(4, 2, 1),
      '7 записа, от тях 4 договора със стойност',
      'със стойност; в списъка са 7 — още 2 без стойност и 1 рамково споразумение',
    ],
    [
      counts(1, 0, 3),
      '4 записа, от тях 1 договор със стойност',
      'със стойност; в списъка са 4 — още 3 рамкови споразумения',
    ],
    [
      counts(0, 2, 1),
      '3 записа, от тях 0 договора със стойност',
      'със стойност; в списъка са 3: 2 без стойност и 1 рамково споразумение',
    ],
    [
      counts(0, 1),
      '1 запис, от тях 0 договора със стойност',
      'със стойност; в списъка е 1: 1 без стойност',
    ],
  ])('are told apart when they differ (%o)', (c, listed, note) => {
    expect(listedContractsText(c)).toBe(listed);
    expect(contractCountNote(c)).toBe(note);
  });

  it('gives the length of the list even when nothing explains the difference', () => {
    // The rollup of the sums can be older than the list, which is counted live.
    expect(contractCountNote({ ...counts(5), listedContracts: 6 })).toBe(
      'със стойност; в списъка са 6',
    );
  });
});
