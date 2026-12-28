// The filters the three lists share. One definition of each, or the same address would mean one set of contracts in
// the contracts list and another in the companies and the authorities.
import { prefixIn } from './prefix-in';

// A real signed_at year is YYYY at the head of the date; everything else (null, empty, malformed)
// lands in the "unknown" bucket, whose facet value/filter token is this sentinel (a non-empty string
// so it survives the URL round-trip — getMulti drops falsy tokens).
export const YEAR_KNOWN = "substr(c.signed_at, 1, 4) GLOB '[0-9][0-9][0-9][0-9]'";
export const YEAR_UNKNOWN = 'unknown';

/** „Неизвестна": no date, a malformed one, or a year after the current. */
export function yearUnknown(): { sql: string; params: unknown[] } {
  // `NOT (GLOB)` is NULL (falsy) for a NULL signed_at, so spell out the NULL case to match the facet.
  return {
    sql: `(c.signed_at IS NULL OR NOT (${YEAR_KNOWN}) OR CAST(substr(c.signed_at, 1, 4) AS INTEGER) > ?)`,
    params: [new Date().getUTCFullYear()],
  };
}

/** The contracts signed in one of `years`, read by the index on the date unless „Неизвестна" is among them. */
export function signedIn(years: readonly string[]): { sql: string; params: unknown[] } {
  const real = years.filter((year) => year !== YEAR_UNKNOWN);
  const parts = [
    ...(real.length ? [prefixIn('c.signed_at', 4, real)] : []),
    ...(real.length < years.length ? [yearUnknown()] : []),
  ];
  return {
    sql: `(${parts.map((part) => part.sql).join(' OR ')})`,
    params: parts.flatMap((part) => part.params),
  };
}

export function normalizeEu(eu: unknown): 'eu' | 'national' | null {
  return eu === 'eu' || eu === 'national' ? eu : null;
}

/**
 * Whether the companies and the authorities are counted from the contracts themselves: their totals hold neither
 * sectors nor years nor funding. Such a count is right also while the totals are missing.
 */
export function countedLive(p: {
  sectors?: readonly string[];
  years?: readonly string[];
  eu?: string | null;
}): boolean {
  return Boolean(p.sectors?.length || p.years?.length || normalizeEu(p.eu));
}
