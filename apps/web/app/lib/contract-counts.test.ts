import { describe, expect, it } from 'vitest';
import {
  contractCountNote,
  euShareNote,
  frameworkFact,
  listedContractsText,
  outdatedNote,
} from './contract-counts';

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

  // The count of the summed contracts is precomputed and the rest is read live.
  it.each([
    // Contracts moved away: fewer rows than summed contracts.
    [
      { contracts: 4, missingValue: 2, frameworkAgreements: 1, listedContracts: 3 },
      '3 записа (по обобщение, което се обновява: 4 договора със стойност)',
      'със стойност по обобщение, което се обновява; сега в списъка са 3, от тях 2 без стойност и 1 рамково споразумение',
    ],
    // Between two groups of statements of the refresh: more rows than the parts explain.
    [
      { contracts: 1, missingValue: 2, frameworkAgreements: 1, listedContracts: 5 },
      '5 записа (по обобщение, което се обновява: 1 договор със стойност)',
      'със стойност по обобщение, което се обновява; сега в списъка са 5, от тях 2 без стойност и 1 рамково споразумение',
    ],
    // The same number, of which one is known to have no value.
    [
      { contracts: 3, missingValue: 1, frameworkAgreements: 0, listedContracts: 3 },
      '3 записа (по обобщение, което се обновява: 3 договора със стойност)',
      'със стойност по обобщение, което се обновява; сега в списъка са 3, от тях 1 без стойност',
    ],
    [
      { contracts: 2, missingValue: 0, frameworkAgreements: 0, listedContracts: 0 },
      '0 записа (по обобщение, което се обновява: 2 договора със стойност)',
      'със стойност по обобщение, което се обновява; сега в списъка са 0',
    ],
  ])('are not a part and its whole when they do not add up (%o)', (c, listed, note) => {
    expect(listedContractsText(c)).toBe(listed);
    expect(contractCountNote(c)).toBe(note);
  });
});

describe('the notes beside the other numbers of a profile', () => {
  it('say when a total is of an older state', () => {
    expect(outdatedNote({ totalsOutdated: false })).toBeUndefined();
    expect(outdatedNote({ totalsOutdated: true })).toBe('по обобщение, което се обновява');
  });

  it('say why there is no share of EU funding', () => {
    const note = (euSharePct: number | null, euFundingKnown: boolean) =>
      euShareNote({ euSharePct, euFundingKnown });
    expect(note(0, true)).toBeUndefined();
    expect(note(null, false)).toBe('няма данни за финансирането на договорите със стойност');
    expect(note(null, true)).toBe('не се изчислява без обща стойност над 0\u00a0€');
  });

  it.each([
    ['a known ceiling', 2, 90_000, 0, /^2 · таван 90\sхил\.\s€$/, /^таван, а не изразходвана сума/],
    [
      'some ceilings unknown',
      3,
      90_000,
      1,
      /^3 · таван поне 90\sхил\.\s€$/,
      /^сборът е непълен: за 1 рамково споразумение таванът не е известен; таван, а не/,
    ],
    ['no ceiling known', 1, null, 1, /^1 · таванът не е известен$/, /^не влизат в сумите/],
  ])('give the ceiling of framework agreements: %s', (_, n, eur, missing, value, sub) => {
    const fact = frameworkFact({
      frameworkAgreements: n,
      frameworkCeilingEur: eur,
      frameworkCeilingMissing: missing,
    });
    expect(fact.value).toMatch(value);
    expect(fact.sub).toMatch(sub);
    if (eur === null) expect(fact.value).not.toContain('€');
  });
});
