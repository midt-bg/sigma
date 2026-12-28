import { count, money, plural } from '@sigma/shared';

/** A profile's two contract counts and what sets them apart: the sums count `contracts`, the list behind the
 *  profile holds `listedContracts`. The first is precomputed and the others are read live, so until the next
 *  rollup they can be of two states of the data that do not add up. */
export interface ProfileContractCounts {
  contracts: number;
  listedContracts: number;
  missingValue: number;
  frameworkAgreements: number;
}

const OUTDATED = 'по обобщение, което се обновява';

/** In place of a list or a table that is empty only because the contracts are being refreshed. */
export const REFRESHING = 'Данните за договорите се обновяват и тук още няма какво да се покаже.';

const addUp = (c: ProfileContractCounts): boolean =>
  c.contracts + c.missingValue + c.frameworkAgreements === c.listedContracts;

const agreementsText = (n: number): string =>
  `${count(n)} ${plural(n, 'рамково споразумение', 'рамкови споразумения')}`;

/** What the profile's list of contracts holds, with the summed ones named when they are not all of it. Only
 *  counts that add up are given as a part and its whole. */
export function listedContractsText(c: ProfileContractCounts): string {
  const n = c.listedContracts;
  const summed = `${count(c.contracts)} ${plural(c.contracts, 'договор', 'договора')}`;
  const listed = `${count(n)} ${plural(n, 'запис', 'записа')}`;
  if (!addUp(c)) return `${listed} (${OUTDATED}: ${summed} със стойност)`;
  if (n === c.contracts) return summed;
  return `${listed}, от тях ${summed} със стойност`;
}

/** The line under „Брой договори“ when the list holds more than the count, so that the two add up on the page,
 *  or when they are of two states of the data. Undefined when they are the same number. */
export function contractCountNote(c: ProfileContractCounts): string | undefined {
  const n = c.listedContracts;
  const inList = `в списъка ${plural(n, 'е', 'са')} ${count(n)}`;
  if (!addUp(c)) return `със стойност ${OUTDATED}; сега ${inList}`;
  if (n === c.contracts) return undefined;
  const rest = [
    c.missingValue > 0 && `${count(c.missingValue)} без стойност`,
    c.frameworkAgreements > 0 && agreementsText(c.frameworkAgreements),
  ].filter(Boolean);
  return `със стойност; ${inList}${c.contracts > 0 ? ' — още ' : ': '}${rest.join(' и ')}`;
}

/** The line under every other precomputed number of a profile whose totals are of an older state. */
export function outdatedNote(p: { totalsOutdated: boolean }): string | undefined {
  return p.totalsOutdated ? OUTDATED : undefined;
}

/** Why a profile has no share of EU funding, when it is unknown. */
export function euShareNote(euSharePct: number | null, totalEur: number): string | undefined {
  if (euSharePct != null) return undefined;
  return totalEur > 0
    ? 'няма данни за финансирането'
    : 'не се изчислява без обща стойност над 0\u00a0€';
}

/** A profile's framework agreements with their ceiling: the published one, a sum that says how many ceilings it
 *  lacks, or none. An unpublished ceiling is unknown, never 0 €. */
export function frameworkFact(p: {
  frameworkAgreements: number;
  frameworkCeilingEur: number | null;
  frameworkCeilingMissing: number;
}): { value: string; sub: string } {
  const n = count(p.frameworkAgreements);
  if (p.frameworkCeilingEur == null)
    return {
      value: `${n} · таванът не е известен`,
      sub: 'не влизат в сумите; броят се поръчките по тях',
    };
  const sub = 'таван, а не изразходвана сума — не влиза в сумите; броят се поръчките по тях';
  const ceiling = money(p.frameworkCeilingEur);
  if (p.frameworkCeilingMissing === 0) return { value: `${n} · таван ${ceiling}`, sub };
  return {
    value: `${n} · таван поне ${ceiling}`,
    sub: `сборът е непълен: за ${agreementsText(p.frameworkCeilingMissing)} таванът не е известен; ${sub}`,
  };
}
