import type { LoadedPersonProfile } from './person-profile.server';
import type { InterestObservation, TimelineContracts } from '@sigma/db';
import type { PersonRole, ConflictLink, PersonDeclaration } from '@sigma/api-contract';
import type { PublicStake } from '@sigma/db';
import { hasPublicStake } from './public-stake';

export interface TimelineCompany {
  eik: string;
  name: string;
  href: string | null;
  roles: PersonRole[];
  links: ConflictLink[];
  observations: InterestObservation[];
  contracts: TimelineContracts[];
  declarations: PersonDeclaration[];
  asOf: string | null;
  /** A held position, shown with the offices: a public enterprise (ADR-0047), or the organization the person
   *  files declarations for as a member of its bodies. */
  publicEnterprise: boolean;
  /** The public stake in the company, as far as the sources establish it. */
  publicStake?: PublicStake;
  /** Shown with the offices: a public enterprise, or a company with an established public stake, however
   *  small, in which the person holds a seat rather than a share. */
  heldSeat: boolean;
}
// Owning a part of the company — by the register or by a declaration — is a share, not a seat.
const OWNER_ROLES = new Set(['sole_owner', 'partner', 'trader']);
/** The person's tie to the company is a seat, not a share: no registered ownership and only declared management.
 *  A seat in a company with a public stake is held like one at a public enterprise. */
export const seatOnly = (
  roles: Pick<PersonRole, 'role'>[],
  links: Pick<ConflictLink, 'relation'>[],
) => !roles.some((r) => OWNER_ROLES.has(r.role)) && links.every((l) => l.relation === 'manages');
/** The companies with a public stake in which the person holds a seat and no share: their contracts are not the
 *  person's (`heldSeats` of the activity scope). */
export function heldSeatEiks(
  roles: PersonRole[],
  links: ConflictLink[],
  stakes: Record<string, PublicStake> | undefined,
): string[] {
  return Object.keys(stakes ?? {}).filter(
    (eik) =>
      hasPublicStake(stakes![eik]) &&
      seatOnly(
        roles.filter((r) => r.company.eik === eik),
        links.filter((l) => l.eik === eik),
      ),
  );
}
export function timelineCompanies(p: LoadedPersonProfile): TimelineCompany[] {
  const companies = new Map<string, TimelineCompany>();
  const get = (eik: string, name: string, href: string | null) => {
    if (!companies.has(eik))
      companies.set(eik, {
        eik,
        name,
        href,
        roles: [],
        links: [],
        observations: [],
        contracts: [],
        declarations: [],
        asOf: null,
        publicEnterprise: false,
        heldSeat: false,
      });
    return companies.get(eik)!;
  };
  for (const link of p.links)
    get(link.eik, link.company, `/companies/${link.eik}`).links.push(link);
  for (const role of p.person?.roles ?? [])
    get(role.company.eik, role.company.name, role.company.href).roles.push(role);
  for (const contracts of p.timeline.contracts)
    get(contracts.eik, contracts.company, `/companies/${contracts.eik}`).contracts.push(contracts);
  for (const c of companies.values()) {
    c.observations = p.timeline.observations.filter((o) => o.eik === c.eik);
    c.declarations = p.declarations.filter((d) => d.companyEiks.includes(c.eik));
    c.asOf = p.timeline.reads.find((r) => r.eik === c.eik)?.asOf ?? null;
    c.publicEnterprise =
      c.roles.some((r) => !!r.company.ownershipKind || !!r.company.office) && !c.links.length;
    c.publicStake = p.publicStakes?.[c.eik];
    c.heldSeat =
      c.publicEnterprise || (hasPublicStake(c.publicStake) && seatOnly(c.roles, c.links));
    c.roles = [
      ...new Map(c.roles.map((r) => [`${r.role}|${r.addedOn}|${r.removedOn}`, r])).values(),
    ];
  }
  return [...companies.values()].sort(
    (a, b) =>
      Number(b.heldSeat) - Number(a.heldSeat) ||
      Number(!!b.links.length) - Number(!!a.links.length) ||
      b.contracts.reduce((s, c) => s + c.eligible, 0) -
        a.contracts.reduce((s, c) => s + c.eligible, 0) ||
      a.name.localeCompare(b.name, 'bg'),
  );
}
export const positiveObservation = (o: Pick<InterestObservation, 'timing'>) =>
  ['annual', 'current'].includes(o.timing);

// ---- The timeline as intervals -------------------------------------------------------------------------

/**
 * One run of consecutive office years at one institution, as its declarations show it.
 *
 * The years are what a declaration proves; the exact days are not. So the span covers whole years, and
 * says where inside them the edges are known: the start by an entry declaration (filed within a month of
 * taking office), the end by an exit declaration. An edge without one is drawn faded over its year.
 */
export interface OfficeSpan {
  from: string;
  to: string;
  /** The entry filing inside the first year: the office began no later than this. */
  knownStart: string | null;
  /** The exit filing inside the last year: the office had ended by this. */
  knownEnd: string | null;
}

const isType = (d: PersonDeclaration, type: string) => (d.type ?? '').toLowerCase() === type;

export function officeSpans(docs: PersonDeclaration[]): OfficeSpan[] {
  // The same office years the red numbers use: a year, an institution and a position.
  const years = [
    ...new Set(
      docs
        .filter((d) => d.institution?.trim() && d.position?.trim() && /^\d{4}$/.test(d.year ?? ''))
        .map((d) => +d.year!),
    ),
  ].sort((a, b) => a - b);
  const runs: number[][] = [];
  for (const y of years) {
    const run = runs.at(-1);
    if (run && run.at(-1) === y - 1) run.push(y);
    else runs.push([y]);
  }
  return runs.map((run) => {
    const first = run[0]!,
      last = run.at(-1)!;
    const inYear = (year: number, type: string) =>
      docs
        .filter((d) => isType(d, type) && d.year === String(year) && d.declaredOn)
        .map((d) => d.declaredOn!.slice(0, 10))
        .filter((day) => day.startsWith(String(year)))
        .sort();
    const knownStart = inYear(first, 'entry')[0] ?? null;
    const knownEnd = inYear(last, 'vacate').at(-1) ?? null;
    return { from: `${first}-01-01`, to: knownEnd ?? `${last}-12-31`, knownStart, knownEnd };
  });
}

/** The narrowest a year is drawn, in px: the same number as in `.person-time` (styles/consistency.css). */
const YEAR_PX = 76;
/** The shortest span the axis draws, in percent of its width: a single day would not be seen. */
const MIN_SPAN = 0.15;

/** The years as one axis: where a day falls on it and what a span of days takes, both in percent. */
export function timelineAxis(years: number[]) {
  const first = Date.UTC(years[0] ?? 1970, 0, 1);
  const length = Date.UTC((years.at(-1) ?? 1970) + 1, 0, 1) - first;
  const x = (day: string) => Math.max(0, Math.min(100, ((Date.parse(day) - first) / length) * 100));
  return {
    x,
    span: (from: string, to: string) => {
      const width = Math.max(MIN_SPAN, x(to) - x(from));
      return { left: Math.min(x(from), 100 - width), width };
    },
    minWidth: years.length * YEAR_PX,
  };
}
export type TimelineAxis = ReturnType<typeof timelineAxis>;

/**
 * Procurements stacked into as few rows as their links fit without overlapping, earliest first. A link is the
 * box `.time-procurement` draws (styles/consistency.css): the span, or 16 px before its end where it is shorter,
 * and 8 px after it. Measured on the narrowest axis; on a wider one the links only move apart.
 */
export function packLanes<T extends { announcedAt: string | null; signedAt: string }>(
  items: T[],
  axis: TimelineAxis,
): T[][] {
  const lanes: { end: number; items: T[] }[] = [];
  const boxes = items.map((item) => {
    const { left, width } = axis.span(item.announcedAt ?? item.signedAt, item.signedAt);
    const start = (left / 100) * axis.minWidth;
    const end = ((left + width) / 100) * axis.minWidth;
    return { item, start: Math.min(start, end - 16), end: end + 8 };
  });
  for (const { item, start, end } of boxes.sort((a, b) => a.start - b.start || a.end - b.end)) {
    const lane = lanes.find((l) => l.end <= start);
    if (lane) {
      lane.items.push(item);
      lane.end = end;
    } else lanes.push({ end, items: [item] });
  }
  return lanes.map((l) => l.items);
}

/** Inside one of the inclusive day spans. */
export const insideSpans = (spans: [string, string][] | undefined, day: string | null) =>
  !!day && (spans ?? []).some(([a, b]) => a <= day && day <= b);

/** Consecutive years as inclusive day spans: `['2019','2020','2022']` → 2019–2020 and 2022. */
export function yearSpans(years: string[]): [string, string][] {
  const sorted = [...new Set(years)].map(Number).sort((a, b) => a - b);
  const out: [number, number][] = [];
  for (const y of sorted) {
    const last = out.at(-1);
    if (last && last[1] === y - 1) last[1] = y;
    else out.push([y, y]);
  }
  return out.map(([a, b]) => [`${a}-01-01`, `${b}-12-31`]);
}
export function timelineYears(p: LoadedPersonProfile, companies: TimelineCompany[]) {
  const years = [
    ...p.declarations.map((d) => d.year),
    ...companies.flatMap((c) => [
      ...c.contracts.map((r) => r.year),
      ...c.observations.map((o) => o.reportedYear),
      ...c.roles.flatMap((r) => [r.addedOn?.slice(0, 4), (r.removedOn ?? c.asOf)?.slice(0, 4)]),
    ]),
    // A procurement announced before the first year still starts on the axis.
    ...(p.timelineIntervals?.procurements ?? []).map((r) => r.announcedAt?.slice(0, 4)),
  ]
    .filter((y): y is string => !!y && /^\d{4}$/.test(y) && +y >= 1900 && +y <= 2200)
    .map(Number);
  if (!years.length) return [];
  const min = Math.min(...years),
    max = Math.max(...years);
  return Array.from({ length: max - min + 1 }, (_, i) => min + i);
}
