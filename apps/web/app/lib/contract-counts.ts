import { count, plural } from '@sigma/shared';

/** A profile's two contract counts and what sets them apart: the sums count `contracts`, the list behind the
 *  profile holds `listedContracts`. */
export interface ProfileContractCounts {
  contracts: number;
  listedContracts: number;
  missingValue: number;
  frameworkAgreements: number;
}

/** What the profile's list of contracts holds, with the summed ones named when they are not all of it. */
export function listedContractsText(c: ProfileContractCounts): string {
  const n = c.listedContracts;
  const summed = `${count(c.contracts)} ${plural(c.contracts, 'договор', 'договора')}`;
  if (n === c.contracts) return summed;
  return `${count(n)} ${plural(n, 'запис', 'записа')}, от тях ${summed} със стойност`;
}

/** The line under „Брой договори“ when the list holds more than the count, so that the two add up on the page.
 *  Undefined when they are the same number. */
export function contractCountNote(c: ProfileContractCounts): string | undefined {
  const n = c.listedContracts;
  if (n === c.contracts) return undefined;
  const rest = [
    c.missingValue > 0 && `${count(c.missingValue)} без стойност`,
    c.frameworkAgreements > 0 &&
      `${count(c.frameworkAgreements)} ${plural(c.frameworkAgreements, 'рамково споразумение', 'рамкови споразумения')}`,
  ].filter(Boolean);
  const listed = `със стойност; в списъка ${plural(n, 'е', 'са')} ${count(n)}`;
  if (rest.length === 0) return listed;
  return `${listed}${c.contracts > 0 ? ' — още ' : ': '}${rest.join(' и ')}`;
}
