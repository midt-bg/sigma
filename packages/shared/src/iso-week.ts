// ISO 8601 weeks („2026-W50“): Monday to Sunday, numbered in the year that holds their Thursday. All dates are
// plain `YYYY-MM-DD` strings counted in UTC, so no time zone moves a day.

export interface IsoWeek {
  /** `2026-W50` */
  iso: string;
  year: number;
  week: number;
  monday: string;
  sunday: string;
  /** The Monday after: the week is every date from `monday` on and before this one. */
  nextMonday: string;
}

const DAY_MS = 86_400_000;
const toMs = (iso: string) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
const fromMs = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** `days` after an ISO date, or before it when negative. */
export function addDays(iso: string, days: number): string {
  return fromMs(toMs(iso) + days * DAY_MS);
}

/** The week an ISO date falls in. */
export function isoWeekOf(iso: string): IsoWeek {
  const ms = toMs(iso);
  const monday = ms - ((new Date(ms).getUTCDay() + 6) % 7) * DAY_MS;
  const year = new Date(monday + 3 * DAY_MS).getUTCFullYear();
  // 4 January is always in week 1.
  const jan4 = Date.UTC(year, 0, 4);
  const firstMonday = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY_MS;
  const week = Math.round((monday - firstMonday) / (7 * DAY_MS)) + 1;
  return {
    iso: `${year}-W${String(week).padStart(2, '0')}`,
    year,
    week,
    monday: fromMs(monday),
    sunday: fromMs(monday + 6 * DAY_MS),
    nextMonday: fromMs(monday + 7 * DAY_MS),
  };
}

/** `2026-W50` → the week, or null for anything that is not one: W00, W54, W53 of a year with 52 weeks. */
export function parseIsoWeek(value: string): IsoWeek | null {
  const m = /^(\d{4})-W(\d{2})$/.exec(value);
  if (!m || m[1] === '0000') return null;
  const found = isoWeekOf(addDays(`${m[1]}-01-04`, (Number(m[2]) - 1) * 7));
  return found.iso === value ? found : null;
}

/** The week `n` weeks after (before, when negative) another one. */
export function shiftIsoWeek(week: IsoWeek, n: number): IsoWeek {
  return isoWeekOf(addDays(week.monday, n * 7));
}
