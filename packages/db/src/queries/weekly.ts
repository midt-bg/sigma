// The weekly report: the contracts signed from a Monday to the Sunday after it, read straight from `contracts` and
// never from a rollup. The page /weeks/:iso and scripts/weekly-report.mjs both show the model built here.
//
// Every read of `contracts` is a range over signed_at, so its index gives the rows of the week and no others; the
// joins only ever start from those rows (LEFT JOIN and CROSS JOIN keep `contracts` the outer loop).
//
// All reads of a page are one batch. The refresh writes while pages are read, and a batch is one transaction, so
// the parts of a report always come from the same data and add up.

import type { EntityKind, SectorRef } from '@sigma/api-contract';
import {
  addDays,
  cleanName,
  entityName,
  isoWeekOf,
  parseIsoWeek,
  shiftIsoWeek,
  todayIso,
  type IsoWeek,
} from '@sigma/shared';
import { authoritySlug, companySlug, contractSlug } from './identity';
import { VALUE_VERDICTS, type ValueVerdict } from './methodology';
import { SERIES_START_YEAR } from './partial-years';
import { sectorRef } from './sectors';

/** The notice of an awarded contract is published within 30 days of signing: until so many days after a week
 *  ends, contracts signed in it may still arrive. */
export const WEEK_CLOSE_DAYS = 30;
/** With fewer contracts of a known number of offers a share is noise, so only the counts are shown. */
export const WEEK_MIN_OFFER_SAMPLE = 20;
const TOP = 10;
/** The weeks /weeks shows with their numbers. */
const LISTED_WEEKS = 26;

const SERIES_START = `${SERIES_START_YEAR}-01-01`;
/** The first week with contracts of the series; it begins on 30 December 2019. */
const FIRST_WEEK = isoWeekOf(SERIES_START);

/** The first and the last day whose contracts are counted. */
export interface CountedDays {
  from: string;
  through: string;
}

/** The days of a period that are in the series, from 1 January 2020 to today: as in /trends, a contract dated
 *  before or after them is a mistake or not a fact yet. Every read below is bound to what this returns. */
function countedDays(first: string, last: string, today: string): CountedDays {
  return {
    from: first < SERIES_START ? SERIES_START : first,
    through: last > today ? today : last,
  };
}
const bounds = ({ from, through }: CountedDays) => [from, addDays(through, 1)] as const;

/**
 * - `running`: the week is not over;
 * - `filling`: it is over, but the data is too recent or does not reach past it, so contracts may be missing;
 * - `final`: the data was refreshed once the time for publishing had passed;
 * - `unknown`: there is no date of a refresh to tell by.
 */
export type WeekStatus = 'running' | 'filling' | 'final' | 'unknown';

export interface WeekDataDates {
  /** The last signing date up to today, in the whole database. From home_totals, where the refresh writes it in
   *  one batch with the contracts themselves, so it is true of them even when the refresh stops half-way. */
  asOf: string | null;
  /** When a refresh last got past the contracts, the earliest of all sources. From data_freshness and not from
   *  home_totals, whose date a refresh moves before it has written a single contract. */
  refreshedAt: string | null;
}

/** The first day a refresh of the data can make the week final. */
export function weekFinalFrom(week: IsoWeek): string {
  return addDays(week.nextMonday, WEEK_CLOSE_DAYS);
}

/** Decided by the refresh. That the data holds a later contract is needed too, but proves nothing by itself: one
 *  contract published early says nothing about the ones still to come. */
export function weekStatus(
  week: IsoWeek,
  { asOf, refreshedAt, today }: WeekDataDates & { today: string },
): WeekStatus {
  if (today < week.nextMonday) return 'running';
  if (!refreshedAt) return 'unknown';
  const refreshedInTime = refreshedAt.slice(0, 10) >= weekFinalFrom(week);
  const reachesPast = asOf !== null && asOf.slice(0, 10) >= week.nextMonday;
  return refreshedInTime && reachesPast ? 'final' : 'filling';
}

/** The week of an address, or null when there is no such week or it is outside the series. */
export function coveredWeek(iso: string, today = todayIso()): IsoWeek | null {
  const week = parseIsoWeek(iso);
  return week && week.monday >= FIRST_WEEK.monday && week.monday <= today ? week : null;
}

/** Every week of the series, newest first. */
export function coveredWeeks(today = todayIso()): IsoWeek[] {
  const weeks: IsoWeek[] = [];
  for (let week = isoWeekOf(today); week.monday >= FIRST_WEEK.monday; week = shiftIsoWeek(week, -1))
    weeks.push(week);
  return weeks;
}

export interface WeekSum {
  /** All contracts signed in the period. */
  contracts: number;
  /** Those whose value is summed, and the sum over exactly them. */
  priced: number;
  valueEur: number;
}

export interface WeekTotals extends WeekSum {
  /** How each contract's value stands in the sum, by the verdicts of the methodology; together, every contract. */
  verdicts: Record<ValueVerdict, number>;
  offers: { single: number; known: number; unknown: number };
}

export interface WeekSummary extends WeekSum {
  week: IsoWeek;
  counted: CountedDays;
  status: WeekStatus;
}

export interface WeekTopContract {
  slug: string;
  subject: string;
  signedAt: string;
  authoritySlug: string;
  authorityName: string;
  bidderSlug: string;
  bidderName: string;
  /** Null when the number of offers is unknown. */
  offers: number | null;
  valueEur: number;
  verdict: string;
}

export interface WeekTopAuthority {
  slug: string;
  name: string;
  contracts: number;
  valueEur: number;
}

export interface WeeklyReport extends WeekDataDates {
  week: IsoWeek;
  counted: CountedDays;
  status: WeekStatus;
  /** The day the report was made. */
  today: string;
  totals: WeekTotals;
  /** The week before, or null when it is outside the series. */
  previous: WeekSummary | null;
  /** Monday to Sunday, the days without a contract and those outside `counted` too. */
  days: (WeekSum & { date: string })[];
  /** By value; `sector` is null for the contracts without a CPV division or with an unknown one. */
  sectors: (WeekSum & { division: string; sector: SectorRef | null })[];
  topContracts: WeekTopContract[];
  topAuthorities: WeekTopAuthority[];
}

const RANGE = 'c.signed_at >= ?1 AND c.signed_at < ?2';
const SUMS = `COUNT(*) AS contracts, COUNT(c.amount_eur) AS priced,
              COALESCE(SUM(c.amount_eur), 0) AS valueEur`;

/** One SELECT of a page and what its rows become. */
interface Read<T> {
  statement: D1PreparedStatement;
  result: (rows: never[]) => T;
}
const read = <Row, T>(statement: D1PreparedStatement, result: (rows: Row[]) => T): Read<T> => ({
  statement,
  result,
});

/** The results of several reads over the same data. */
async function readTogether<T extends unknown[]>(
  db: D1Database,
  reads: { [K in keyof T]: Read<T[K]> },
): Promise<T> {
  const answers = await db.batch<never>(reads.map((r) => r.statement));
  return reads.map((r, i) => r.result(answers[i]!.results)) as T;
}

function dataDates(db: D1Database): Read<WeekDataDates> {
  return read(
    db.prepare(`SELECT (SELECT as_of FROM home_totals WHERE id = 1) AS asOf,
                       (SELECT MIN(refreshed_at) FROM data_freshness) AS refreshedAt`),
    ([row]: WeekDataDates[]) => row!,
  );
}

function weekTotals(db: D1Database, days: CountedDays): Read<WeekTotals> {
  const verdictKeys = Object.keys(VALUE_VERDICTS) as ValueVerdict[];
  type Row = WeekSum & { single: number; known: number } & Record<ValueVerdict, number>;
  return read(
    db
      .prepare(
        `SELECT ${SUMS}, COUNT(CASE WHEN c.bids_received = 1 THEN 1 END) AS single,
                COUNT(CASE WHEN c.bids_received >= 1 THEN 1 END) AS known,
                ${verdictKeys.map((key) => `COUNT(CASE WHEN ${VALUE_VERDICTS[key]} THEN 1 END) AS "${key}"`).join(', ')}
         FROM contracts c WHERE ${RANGE}`,
      )
      .bind(...bounds(days)),
    (rows: Row[]) => {
      const row = rows[0]!;
      return {
        contracts: row.contracts,
        priced: row.priced,
        valueEur: row.valueEur,
        verdicts: Object.fromEntries(verdictKeys.map((key) => [key, row[key]])) as Record<
          ValueVerdict,
          number
        >,
        offers: { single: row.single, known: row.known, unknown: row.contracts - row.known },
      };
    },
  );
}

function sumsByDay(db: D1Database, days: CountedDays): Read<Map<string, WeekSum>> {
  return read(
    db
      .prepare(
        `SELECT substr(c.signed_at, 1, 10) AS day, ${SUMS}
         FROM contracts c WHERE ${RANGE} GROUP BY day`,
      )
      .bind(...bounds(days)),
    (rows: (WeekSum & { day: string })[]) => new Map(rows.map(({ day, ...sum }) => [day, sum])),
  );
}

const NOTHING: WeekSum = { contracts: 0, priced: 0, valueEur: 0 };
const daysOf = (week: IsoWeek) => Array.from({ length: 7 }, (_, i) => addDays(week.monday, i));

function sectors(db: D1Database, days: CountedDays): Read<WeeklyReport['sectors']> {
  return read(
    db
      .prepare(
        `SELECT COALESCE(substr(t.cpv_code, 1, 2), '') AS division, ${SUMS}
         FROM contracts c LEFT JOIN tenders t ON t.id = c.tender_id
         WHERE ${RANGE} GROUP BY division ORDER BY valueEur DESC, contracts DESC, division`,
      )
      .bind(...bounds(days)),
    (rows: (WeekSum & { division: string })[]) =>
      rows.map((row) => ({ ...row, sector: sectorRef(row.division) })),
  );
}

interface TopContractRow {
  id: string;
  subject: string;
  signedAt: string;
  authorityId: string;
  authorityName: string;
  bidderId: string;
  bidderName: string;
  bidderKind: EntityKind;
  bids: number | null;
  valueEur: number;
  verdict: string;
}

/** Ranked by the value that is summed, so by the estimate where the sum holds that instead. */
function topContracts(db: D1Database, days: CountedDays): Read<WeekTopContract[]> {
  return read(
    db
      .prepare(
        `SELECT c.id, COALESCE(NULLIF(c.contract_subject, ''), t.title) AS subject,
                c.signed_at AS signedAt, t.authority_id AS authorityId, a.name AS authorityName,
                c.bidder_id AS bidderId, b.name AS bidderName, b.kind AS bidderKind,
                c.bids_received AS bids, c.amount_eur AS valueEur, c.value_flag AS verdict
         FROM (SELECT c.id FROM contracts c WHERE ${RANGE} AND c.amount_eur IS NOT NULL
               ORDER BY c.amount_eur DESC, c.id LIMIT ${TOP}) top
         CROSS JOIN contracts c ON c.id = top.id
         CROSS JOIN tenders t ON t.id = c.tender_id
         CROSS JOIN authorities a ON a.id = t.authority_id
         CROSS JOIN bidders b ON b.id = c.bidder_id
         ORDER BY c.amount_eur DESC, c.id`,
      )
      .bind(...bounds(days)),
    (rows: TopContractRow[]) =>
      rows.map((r) => ({
        slug: contractSlug(r.id),
        subject: r.subject,
        signedAt: r.signedAt,
        authoritySlug: authoritySlug(r.authorityId),
        authorityName: cleanName(r.authorityName),
        bidderSlug: companySlug(r.bidderId),
        bidderName: entityName(cleanName(r.bidderName), r.bidderKind),
        offers: r.bids !== null && r.bids >= 1 ? r.bids : null,
        valueEur: r.valueEur,
        verdict: r.verdict,
      })),
  );
}

/** As authority_totals sums them: by the authority of the procedure, over the contracts with a value. */
function topAuthorities(db: D1Database, days: CountedDays): Read<WeekTopAuthority[]> {
  return read(
    db
      .prepare(
        `SELECT top.id, a.name, top.contracts, top.valueEur
         FROM (SELECT t.authority_id AS id, ${SUMS}
               FROM contracts c CROSS JOIN tenders t ON t.id = c.tender_id
               WHERE ${RANGE} AND c.amount_eur IS NOT NULL
               GROUP BY t.authority_id ORDER BY valueEur DESC, t.authority_id LIMIT ${TOP}) top
         CROSS JOIN authorities a ON a.id = top.id
         ORDER BY top.valueEur DESC, top.id`,
      )
      .bind(...bounds(days)),
    (rows: { id: string; name: string; contracts: number; valueEur: number }[]) =>
      rows.map(({ id, name, ...sum }) => ({
        slug: authoritySlug(id),
        name: cleanName(name),
        ...sum,
      })),
  );
}

/** The report of a covered week (`coveredWeek`). */
export async function getWeeklyReport(
  db: D1Database,
  week: IsoWeek,
  today = todayIso(),
): Promise<WeeklyReport> {
  const counted = countedDays(week.monday, week.sunday, today);
  const before = shiftIsoWeek(week, -1);
  const countedBefore = countedDays(before.monday, before.sunday, today);
  const [dates, totals, previous, byDay, bySector, contracts, authorities] = await readTogether<
    [
      WeekDataDates,
      WeekTotals,
      WeekTotals,
      Map<string, WeekSum>,
      WeeklyReport['sectors'],
      WeekTopContract[],
      WeekTopAuthority[],
    ]
  >(db, [
    dataDates(db),
    weekTotals(db, counted),
    weekTotals(db, countedBefore),
    sumsByDay(db, counted),
    sectors(db, counted),
    topContracts(db, counted),
    topAuthorities(db, counted),
  ]);
  return {
    week,
    counted,
    ...dates,
    today,
    status: weekStatus(week, { ...dates, today }),
    totals,
    previous:
      before.monday < FIRST_WEEK.monday
        ? null
        : {
            week: before,
            counted: countedBefore,
            status: weekStatus(before, { ...dates, today }),
            contracts: previous.contracts,
            priced: previous.priced,
            valueEur: previous.valueEur,
          },
    days: daysOf(week).map((date) => ({ date, ...(byDay.get(date) ?? NOTHING) })),
    sectors: bySector,
    topContracts: contracts,
    topAuthorities: authorities,
  };
}

/** The latest weeks with their sums, newest first. */
export async function getRecentWeeks(
  db: D1Database,
  today = todayIso(),
): Promise<WeekDataDates & { weeks: WeekSummary[] }> {
  const weeks = coveredWeeks(today).slice(0, LISTED_WEEKS);
  const [dates, byDay] = await readTogether<[WeekDataDates, Map<string, WeekSum>]>(db, [
    dataDates(db),
    sumsByDay(db, countedDays(weeks.at(-1)!.monday, weeks[0]!.sunday, today)),
  ]);
  return {
    ...dates,
    weeks: weeks.map((week) => {
      const sum = { ...NOTHING };
      for (const day of daysOf(week)) {
        const found = byDay.get(day) ?? NOTHING;
        sum.contracts += found.contracts;
        sum.priced += found.priced;
        sum.valueEur += found.valueEur;
      }
      return {
        week,
        counted: countedDays(week.monday, week.sunday, today),
        status: weekStatus(week, { ...dates, today }),
        ...sum,
      };
    }),
  };
}
