// Detail pages — scoped to a single entity, so a GROUP BY here is cheap (indexed on bidder_id /
// authority_id / tender_id). Each assembles a rich DTO: headline facts, breakdowns (Откъде печели /
// Топ изпълнители, Как купува/печели, Какво купува), the value timeline + lots, and cross-links.

import type {
  AuthorityDetail,
  AuthorityShare,
  BidDistribution,
  CompanyDetail,
  CompanyShare,
  ConsortiumParticipant,
  ContractDetail,
  ContractLotRow,
  ContractParty,
  ContractRecord,
  ContractValueTimeline,
  EntityKind,
  OwnershipKind,
  ProcedureSlice,
  SectorSpend,
} from '@sigma/api-contract';
import { CPV_SECTORS, PROCEDURE_GROUPS, procedureGroup } from '@sigma/config';
import { cleanName, entityName, isFutureDate, parseConsortiumMembers } from '@sigma/shared';
import { contractCohort, getCpvCohortStats } from './cohort';
import { listContracts } from './contracts';
import { FRAMEWORK_AGREEMENT } from './framework';
import { authoritySlug, companySlug, contractSlug } from './identity';
import { typeLabel } from './rows';
import { sectorRef } from './sectors';

const PEG = 1.95583;

/** Native value -> EUR (peg for BGN, identity for EUR, FX rate for foreign currencies). */
function eurFromNative(
  v: number | null,
  currency: string | null,
  fxRate: number | null = null,
): number | null {
  if (v == null) return null;
  const c = currency || 'BGN';
  if (c === 'EUR') return v;
  if (c === 'BGN') return v / PEG;
  return fxRate == null ? null : v * fxRate;
}

/**
 * An entity's „вероятно грешна или липсваща стойност" count is the contracts list's badge for it
 * (contractsSummary): value_low rows, summed as published, plus the rows with no usable value. This is the
 * value_low half, read with the summed rows the page already scans; framework agreements are never in it.
 */
const VALUE_LOW_SUM = `SUM(c.value_flag = 'value_low' AND c.framework IS NOT ${FRAMEWORK_AGREEMENT})`;

interface ProcRow {
  procedure_type: string;
  n: number;
  eur: number;
}

/**
 * Fold scoped per-procedure_type counts into the 7 config groups → StackedBar slices. A group shows when
 * it has value; with `counted`, also when it only has contracts — the authority page draws its bar by
 * contract count, and a group whose contracts carry no amount is still part of that count.
 */
function toProcedureMix(rows: ProcRow[], { counted = false } = {}): ProcedureSlice[] {
  const totalContracts = rows.reduce((s, r) => s + r.n, 0);
  const byGroup = new Map<string, { contracts: number; valueEur: number }>();
  for (const r of rows) {
    const g = procedureGroup(r.procedure_type).key;
    const cur = byGroup.get(g) ?? { contracts: 0, valueEur: 0 };
    cur.contracts += r.n;
    cur.valueEur += r.eur ?? 0;
    byGroup.set(g, cur);
  }
  // Of the groups that have a value: one below zero would push the shares of the rest over the whole. A sum that is
  // not above zero in all has no shares.
  const total =
    liveSum(rows) > 0 ? [...byGroup.values()].reduce((s, g) => s + Math.max(0, g.valueEur), 0) : 0;
  const out: ProcedureSlice[] = [];
  for (const g of PROCEDURE_GROUPS) {
    const agg = byGroup.get(g.key);
    if (!agg || (agg.valueEur <= 0 && !(counted && agg.contracts > 0))) continue;
    out.push({
      key: g.key,
      label: g.label,
      color: g.color,
      competitive: g.competitive,
      contracts: agg.contracts,
      valueEur: agg.valueEur,
      sharePct: total > 0 ? Math.max(0, agg.valueEur) / total : 0,
      contractSharePct: totalContracts > 0 ? agg.contracts / totalContracts : 0,
    });
  }
  return out;
}

/** What part of `whole` this is, 0–1. Null when it is no part of it: nothing above zero to share, or an amount
 *  below zero elsewhere in the sum. The margin is only for floating point. */
function share(part: number, whole: number): number | null {
  return whole > 0 && part >= 0 && part <= whole * (1 + 1e-9) ? Math.min(1, part / whole) : null;
}

/** The share of the EU-funded contracts. With the funding of none of them known, „0%“ would be an answer the data
 *  does not give. */
const euShare = (eu: number, all: number, contracts: number, known: number | undefined) =>
  contracts > 0 && known === 0 ? null : share(eu, all);

/** The sum of the contracts as they are now, from the per-procedure rows the profile reads anyway. The live
 *  parts of a profile are shares of it, not of the precomputed total, which can be of an older state. */
const liveSum = (rows: ProcRow[]): number => rows.reduce((s, r) => s + (r.eur ?? 0), 0);

/** Whether the precomputed totals are of another state of the contracts than the live reads beside them. */
function outdated(
  totals: { contracts: number; eur: number },
  live: { contracts: number; eur: number },
): boolean {
  const margin = Math.max(0.01, Math.abs(live.eur) * 1e-9);
  return totals.contracts !== live.contracts || Math.abs(totals.eur - live.eur) > margin;
}

/** The rows without a summed value, of a company or an authority. */
interface UnsummedRow {
  n: number | null;
  agreements: number | null;
  ceilings: number | null;
  ceiling_eur: number | null;
}

/** The rest of a „top“ list by a stored count of all: unknown when the list was cut nowhere and the count is
 *  of an older state. */
const more = (all: number, shown: number, limit: number, stale: boolean): number =>
  stale && shown < limit ? 0 : Math.max(0, all - shown);

/** Rows a profile's two „top“ lists hold. */
const TOP_AUTHORITIES = 6;
const TOP_CONTRACTORS = 7;

// ── Company ───────────────────────────────────────────────────────────────────────────────────

interface CompanyTotalsFull {
  bidder_id: string;
  name: string;
  kind: 'company' | 'consortium';
  ownership_kind: OwnershipKind | null;
  eik: string | null;
  eik_valid: number;
  settlement: string | null;
  won_eur: number;
  contracts: number;
  authorities: number;
  primary_sector: string | null;
  eu_eur: number;
  first_date: string | null;
  last_date: string | null;
}

/**
 * A company's totals counted live, as scripts/precompute.sql writes them. Only for one the rollup has no row
 * for: a participant or a party without a contract with a value, whose zeros are then counted ones, or any
 * company while the rollup is not there.
 */
const COMPANY_TOTALS_LIVE = `
  SELECT b.id AS bidder_id, b.name, b.kind, b.ownership_kind, b.eik_normalized AS eik, b.eik_valid, b.settlement,
         COALESCE(SUM(c.amount_eur), 0) AS won_eur, COUNT(c.id) AS contracts,
         COUNT(DISTINCT t.authority_id) AS authorities,
         (SELECT substr(t2.cpv_code, 1, 2) FROM contracts c2 JOIN tenders t2 ON t2.id = c2.tender_id
          WHERE c2.bidder_id = b.id AND c2.amount_eur IS NOT NULL AND COALESCE(t2.cpv_code, '') <> ''
          GROUP BY substr(t2.cpv_code, 1, 2)
          ORDER BY SUM(c2.amount_eur) DESC, substr(t2.cpv_code, 1, 2) LIMIT 1) AS primary_sector,
         COALESCE(SUM(CASE WHEN c.eu_funded = 1 THEN c.amount_eur END), 0) AS eu_eur,
         MIN(c.signed_at) AS first_date, MAX(c.signed_at) AS last_date
  FROM bidders b
  LEFT JOIN contracts c ON c.bidder_id = b.id AND c.amount_eur IS NOT NULL
  LEFT JOIN tenders t ON t.id = c.tender_id
  WHERE b.id = ? GROUP BY b.id`;

export async function getCompany(db: D1Database, bidderId: string): Promise<CompanyDetail | null> {
  let row = await db
    .prepare(`SELECT * FROM company_totals WHERE bidder_id = ?`)
    .bind(bidderId)
    .first<CompanyTotalsFull>();
  // Some named participants only occur in jointly awarded contracts. They still need a valid
  // destination from the graph; no joint amount is attributed to them individually.
  row ??= await db.prepare(COMPANY_TOTALS_LIVE).bind(bidderId).first<CompanyTotalsFull>();
  if (!row) return null;

  const [bidderMeta, extra, topAuth, procRows, bidsRow, suspectRow, top, recent] =
    await Promise.all([
      db
        .prepare(
          `SELECT b.legal_form, n.nuts3_name AS region FROM bidders b
         LEFT JOIN nuts_regions n ON n.nuts3 = b.nuts WHERE b.id = ?`,
        )
        .bind(bidderId)
        .first<{ legal_form: string | null; region: string | null }>(),
      db
        .prepare(
          `SELECT SUM(CASE WHEN substr(t.cpv_code,1,2) = ? THEN c.amount_eur ELSE 0 END) AS primary_eur,
                AVG(c.bids_received) AS avg_bids
         FROM contracts c JOIN tenders t ON t.id = c.tender_id
         WHERE c.bidder_id = ? AND c.amount_eur IS NOT NULL`,
        )
        .bind(row.primary_sector ?? '', bidderId)
        .first<{ primary_eur: number | null; avg_bids: number | null }>(),
      db
        .prepare(
          `SELECT t.authority_id, a.name, SUM(c.amount_eur) AS paid, COUNT(*) AS n
         FROM contracts c JOIN tenders t ON t.id = c.tender_id JOIN authorities a ON a.id = t.authority_id
         WHERE c.bidder_id = ? AND c.amount_eur IS NOT NULL
         GROUP BY t.authority_id ORDER BY paid DESC LIMIT ${TOP_AUTHORITIES}`,
        )
        .bind(bidderId)
        .all<{ authority_id: string; name: string; paid: number; n: number }>(),
      db
        .prepare(
          `SELECT t.procedure_type, COUNT(*) AS n, SUM(c.amount_eur) AS eur
         FROM contracts c JOIN tenders t ON t.id = c.tender_id
         WHERE c.bidder_id = ? AND c.amount_eur IS NOT NULL GROUP BY t.procedure_type`,
        )
        .bind(bidderId)
        .all<ProcRow>(),
      db
        .prepare(
          `SELECT SUM(CASE WHEN bids_received = 1 THEN 1 ELSE 0 END) AS one,
                SUM(CASE WHEN bids_received = 2 THEN 1 ELSE 0 END) AS two,
                SUM(CASE WHEN bids_received = 3 THEN 1 ELSE 0 END) AS three,
                SUM(CASE WHEN bids_received >= 4 THEN 1 ELSE 0 END) AS four_plus,
                -- 0 offers on an awarded contract is a source gap, not a count: „няма данни“, so the buckets add up.
                SUM(CASE WHEN bids_received IS NULL OR bids_received < 1 THEN 1 ELSE 0 END) AS unknown,
                COUNT(eu_funded) AS eu_known, ${VALUE_LOW_SUM} AS value_low
         FROM contracts c WHERE bidder_id = ? AND amount_eur IS NOT NULL`,
        )
        .bind(bidderId)
        .first<{
          one: number;
          two: number;
          three: number;
          four_plus: number;
          unknown: number;
          eu_known: number;
          value_low: number | null;
        }>(),
      // Rows with no summed value: missing ones, and framework agreements, whose ceiling is not spending.
      db
        .prepare(
          `SELECT SUM(amount_eur IS NULL AND framework IS NOT ${FRAMEWORK_AGREEMENT}) AS n,
                SUM(framework = ${FRAMEWORK_AGREEMENT}) AS agreements,
                SUM(framework = ${FRAMEWORK_AGREEMENT} AND signing_value_eur IS NOT NULL) AS ceilings,
                SUM(CASE WHEN framework = ${FRAMEWORK_AGREEMENT} THEN signing_value_eur END) AS ceiling_eur
         FROM contracts WHERE bidder_id = ? AND amount_eur IS NULL`,
        )
        .bind(bidderId)
        .first<UnsummedRow>(),
      listContracts(db, { bidder: companySlug(bidderId), sort: 'value-desc', pageSize: 7 }),
      listContracts(db, { bidder: companySlug(bidderId), sort: 'date-desc', pageSize: 7 }),
    ]);

  const wonNow = liveSum(procRows.results);
  const missingValue = suspectRow?.n ?? 0;
  const frameworkAgreements = suspectRow?.agreements ?? 0;
  const pricedNow = recent.total - missingValue - frameworkAgreements;
  const totalsOutdated = outdated(
    { contracts: row.contracts, eur: row.won_eur },
    { contracts: pricedNow, eur: wonNow },
  );
  const topAuthorities: AuthorityShare[] = topAuth.results.map((a) => ({
    slug: authoritySlug(a.authority_id),
    name: cleanName(a.name),
    paidEur: a.paid,
    contracts: a.n,
    sharePct: share(a.paid, wonNow),
  }));
  const bids: BidDistribution = {
    one: bidsRow?.one ?? 0,
    two: bidsRow?.two ?? 0,
    three: bidsRow?.three ?? 0,
    fourPlus: bidsRow?.four_plus ?? 0,
    unknown: bidsRow?.unknown ?? 0,
  };
  // Surface what we can about consortium membership without TR resolution. Every participant gets
  // eik/resolvedSlug = null in v1; the renderer flags each row as „ЕИК неустановен" so the gap is
  // explicit. For plain companies + single-name consortia the parser returns null and we emit an
  // empty array, which the renderer reads as „hide the section".
  const membership = row.kind === 'consortium' ? parseConsortiumMembers(row.name) : null;
  const participants: ConsortiumParticipant[] =
    membership?.kind === 'list'
      ? membership.members.map((name) => ({ name, eik: null, resolvedSlug: null }))
      : [];
  const membershipNote = membership?.kind === 'prose' ? membership.raw : null;
  const hasEik = row.eik_valid === 1 && Boolean(row.eik);

  return {
    slug: companySlug(bidderId),
    name: cleanName(row.name),
    displayName: entityName(cleanName(row.name), row.kind),
    kind: row.kind,
    isConsortium: row.kind === 'consortium',
    eik: row.eik,
    hasEik,
    ownershipKind: row.ownership_kind,
    settlement: row.settlement,
    region: bidderMeta?.region ?? null,
    legalForm: bidderMeta?.legal_form ?? null,
    wonEur: row.won_eur,
    contracts: row.contracts,
    authorities: row.authorities,
    sector: sectorRef(row.primary_sector),
    sectorSharePct: extra?.primary_eur != null ? share(extra.primary_eur, wonNow) : null,
    euSharePct: euShare(row.eu_eur, row.won_eur, pricedNow, bidsRow?.eu_known),
    avgBids: extra?.avg_bids != null ? Math.round(extra.avg_bids * 10) / 10 : null,
    periodFirst: row.first_date,
    periodLast: row.last_date,
    suspect: missingValue + (bidsRow?.value_low ?? 0),
    missingValue,
    listedContracts: recent.total,
    totalsOutdated,
    frameworkAgreements,
    frameworkCeilingEur: suspectRow?.ceiling_eur ?? null,
    frameworkCeilingMissing: frameworkAgreements - (suspectRow?.ceilings ?? 0),
    topAuthorities,
    moreAuthorities: more(row.authorities, topAuthorities.length, TOP_AUTHORITIES, totalsOutdated),
    procedureMix: toProcedureMix(procRows.results),
    bids,
    topContracts: top.items,
    recentContracts: recent.items,
    participants,
    membershipNote,
  };
}

/** Contracts on one page of a company's joint contracts: enough that only an exceptional company has a second. */
const PARTICIPANT_PAGE_SIZE = 100;

export interface ParticipantContract {
  id: string;
  subject: string;
  signedAt: string | null;
  valueEur: number | null;
  /** The sums hold the procedure's estimate instead of the value submitted. */
  valueReplaced: boolean;
  /** As ContractListItem.valueUnverified. */
  valueUnverified: boolean;
  frameworkAgreement: boolean;
  frameworkCeilingEur: number | null;
  authority: string;
  authorityId: string;
  groupName: string;
}

export interface ParticipantContracts {
  items: ParticipantContract[];
  /** Contracts performed jointly, on all pages. */
  joint: number;
  /** Records of framework agreements in the same list: their parties do not perform a contract together. */
  agreements: number;
  page: number;
  pageCount: number;
  pageSize: number;
}

/**
 * Source contracts of groups naming this participant, newest first; the amount belongs to the whole group.
 * Whether a row is a joint contract or the record of a framework agreement is read from the contract, not from
 * the kind of the group: one group can have both, and the daily refresh changes the kind while the members stay
 * in consortium_members until the next full precompute. A page after the last one is the last one. The page is
 * cut here and not in SQL: counting the whole list there reads more rows, for a company in no group as well.
 */
export async function getParticipantContracts(
  db: D1Database,
  bidderId: string,
  page = 1,
): Promise<ParticipantContracts> {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT c.id,COALESCE(c.contract_subject,t.title) subject,c.signed_at signedAt,
    c.amount_eur valueEur,c.value_flag flag,c.framework,c.signing_value_eur ceilingEur,
    a.name authority,a.id authorityId,b.name groupName
    FROM consortium_members m JOIN contracts c ON c.bidder_id=m.consortium_id
    JOIN bidders b ON b.id=c.bidder_id JOIN tenders t ON t.id=c.tender_id JOIN authorities a ON a.id=t.authority_id
    WHERE m.bidder_id=? ORDER BY c.signed_at DESC,c.id`,
    )
    .bind(bidderId)
    .all<{
      id: string;
      subject: string;
      signedAt: string | null;
      valueEur: number | null;
      flag: string | null;
      framework: number | null;
      ceilingEur: number | null;
      authority: string;
      authorityId: string;
      groupName: string;
    }>();
  const agreements = results.filter((r) => r.framework === FRAMEWORK_AGREEMENT).length;
  const pageCount = Math.max(1, Math.ceil(results.length / PARTICIPANT_PAGE_SIZE));
  const shown = Math.min(page, pageCount);
  return {
    items: results
      .slice((shown - 1) * PARTICIPANT_PAGE_SIZE, shown * PARTICIPANT_PAGE_SIZE)
      .map(({ flag, framework, ceilingEur, ...contract }) => {
        const frameworkAgreement = framework === FRAMEWORK_AGREEMENT;
        return {
          ...contract,
          valueReplaced: flag === 'value_suspect' && !frameworkAgreement,
          valueUnverified: flag === 'value_low' && !frameworkAgreement,
          frameworkAgreement,
          frameworkCeilingEur: frameworkAgreement ? ceilingEur : null,
        };
      }),
    joint: results.length - agreements,
    agreements,
    page: shown,
    pageCount,
    pageSize: PARTICIPANT_PAGE_SIZE,
  };
}

// ── Authority ─────────────────────────────────────────────────────────────────────────────────

interface AuthorityTotalsFull {
  authority_id: string;
  bulstat: string | null;
  name: string;
  type_group: string | null;
  settlement: string | null;
  region: string | null;
  spent_eur: number;
  contracts: number;
  suppliers: number;
  avg_eur: number;
  primary_sector: string | null;
  eu_eur: number;
  first_date: string | null;
  last_date: string | null;
}

/** An authority's totals counted live, for the same reasons as COMPANY_TOTALS_LIVE. */
const AUTHORITY_TOTALS_LIVE = `
  SELECT a.id AS authority_id, NULLIF(a.bulstat, '') AS bulstat, a.name, a.type_group, a.settlement, a.region,
         COALESCE(SUM(c.amount_eur), 0) AS spent_eur, COUNT(c.id) AS contracts,
         COUNT(DISTINCT c.bidder_id) AS suppliers, COALESCE(SUM(c.amount_eur) / COUNT(c.id), 0) AS avg_eur,
         (SELECT substr(t2.cpv_code, 1, 2) FROM contracts c2 JOIN tenders t2 ON t2.id = c2.tender_id
          WHERE t2.authority_id = a.id AND c2.amount_eur IS NOT NULL AND COALESCE(t2.cpv_code, '') <> ''
          GROUP BY substr(t2.cpv_code, 1, 2)
          ORDER BY SUM(c2.amount_eur) DESC, substr(t2.cpv_code, 1, 2) LIMIT 1) AS primary_sector,
         COALESCE(SUM(CASE WHEN c.eu_funded = 1 THEN c.amount_eur END), 0) AS eu_eur,
         MIN(c.signed_at) AS first_date, MAX(c.signed_at) AS last_date
  FROM authorities a
  LEFT JOIN tenders t ON t.authority_id = a.id
  LEFT JOIN contracts c ON c.tender_id = t.id AND c.amount_eur IS NOT NULL
  WHERE a.id = ? GROUP BY a.id`;

export async function getAuthority(
  db: D1Database,
  authorityId: string,
): Promise<AuthorityDetail | null> {
  let row = await db
    .prepare(
      `SELECT totals.*, NULLIF(a.bulstat, '') AS bulstat
       FROM authority_totals totals JOIN authorities a ON a.id = totals.authority_id
       WHERE totals.authority_id = ?`,
    )
    .bind(authorityId)
    .first<AuthorityTotalsFull>();
  // The rollup has no row for an authority without a contract with a value, though its contracts, the lists
  // and the plans link to its page.
  row ??= await db.prepare(AUTHORITY_TOTALS_LIVE).bind(authorityId).first<AuthorityTotalsFull>();
  if (!row) return null;

  const [topComp, sectorRows, procRows, bidsRow, suspectRow, recent, top] = await Promise.all([
    db
      .prepare(
        `SELECT c.bidder_id, b.name, b.kind, SUM(c.amount_eur) AS won, COUNT(*) AS n
         FROM contracts c JOIN tenders t ON t.id = c.tender_id JOIN bidders b ON b.id = c.bidder_id
         WHERE t.authority_id = ? AND c.amount_eur IS NOT NULL AND b.kind <> 'unknown'
         GROUP BY c.bidder_id ORDER BY won DESC LIMIT ${TOP_CONTRACTORS}`,
      )
      .bind(authorityId)
      .all<{
        bidder_id: string;
        name: string;
        kind: 'company' | 'consortium';
        won: number;
        n: number;
      }>(),
    db
      .prepare(
        `SELECT substr(t.cpv_code,1,2) AS division, SUM(c.amount_eur) AS eur
         FROM contracts c JOIN tenders t ON t.id = c.tender_id
         WHERE t.authority_id = ? AND c.amount_eur IS NOT NULL AND COALESCE(t.cpv_code,'') <> ''
         GROUP BY division ORDER BY eur DESC`,
      )
      .bind(authorityId)
      .all<{ division: string; eur: number }>(),
    // Every contract, with or without an amount: the page's bar counts contracts by procedure, on the
    // same set as the direct-award share beside it (procedureCompetition), so its numbers add up to that one's.
    db
      .prepare(
        `SELECT t.procedure_type, COUNT(*) AS n, SUM(c.amount_eur) AS eur
         FROM contracts c JOIN tenders t ON t.id = c.tender_id
         WHERE t.authority_id = ? GROUP BY t.procedure_type`,
      )
      .bind(authorityId)
      .all<ProcRow>(),
    db
      .prepare(
        `SELECT AVG(c.bids_received) AS avg_bids, COUNT(c.eu_funded) AS eu_known, ${VALUE_LOW_SUM} AS value_low
         FROM contracts c JOIN tenders t ON t.id = c.tender_id
         WHERE t.authority_id = ? AND c.amount_eur IS NOT NULL`,
      )
      .bind(authorityId)
      .first<{ avg_bids: number | null; eu_known: number; value_low: number | null }>(),
    // Rows with no summed value: missing ones, and framework agreements, whose ceiling is not spending.
    db
      .prepare(
        `SELECT SUM(c.framework IS NOT ${FRAMEWORK_AGREEMENT}) AS n,
                SUM(c.framework = ${FRAMEWORK_AGREEMENT}) AS agreements,
                SUM(c.framework = ${FRAMEWORK_AGREEMENT} AND c.signing_value_eur IS NOT NULL) AS ceilings,
                SUM(CASE WHEN c.framework = ${FRAMEWORK_AGREEMENT} THEN c.signing_value_eur END) AS ceiling_eur
         FROM contracts c JOIN tenders t ON t.id = c.tender_id
         WHERE t.authority_id = ? AND c.amount_eur IS NULL`,
      )
      .bind(authorityId)
      .first<UnsummedRow>(),
    listContracts(db, { authority: authoritySlug(authorityId), sort: 'date-desc', pageSize: 6 }),
    listContracts(db, { authority: authoritySlug(authorityId), sort: 'value-desc', pageSize: 6 }),
  ]);

  const spentNow = liveSum(procRows.results);
  const missingValue = suspectRow?.n ?? 0;
  const frameworkAgreements = suspectRow?.agreements ?? 0;
  const pricedNow = recent.total - missingValue - frameworkAgreements;
  const totalsOutdated = outdated(
    { contracts: row.contracts, eur: row.spent_eur },
    { contracts: pricedNow, eur: spentNow },
  );
  const topContractors: CompanyShare[] = topComp.results.map((c) => ({
    slug: companySlug(c.bidder_id),
    name: cleanName(c.name),
    displayName: entityName(cleanName(c.name), c.kind),
    kind: c.kind,
    wonEur: c.won,
    contracts: c.n,
    sharePct: share(c.won, spentNow),
  }));

  // Sectors: top 6 + a rolled-up „… още CPV категории" tail.
  const allSectors = sectorRows.results
    .map((s) => {
      const ref = sectorRef(s.division);
      return ref ? { ...ref, valueEur: s.eur } : null;
    })
    .filter(
      (x): x is { code: string; label: string; short: string; valueEur: number } => x !== null,
    );
  const top6 = allSectors.slice(0, 6);
  const tailEur = allSectors.slice(6).reduce((sum, s) => sum + s.valueEur, 0);
  const sectors: SectorSpend[] = top6.map((s) => ({
    code: s.code,
    label: s.label,
    short: s.short,
    valueEur: s.valueEur,
    sharePct: share(s.valueEur, spentNow),
  }));
  const sectorsOther: SectorSpend | null =
    tailEur > 0
      ? {
          code: '',
          label: '… още CPV категории',
          short: '… още CPV категории',
          valueEur: tailEur,
          sharePct: share(tailEur, spentNow),
        }
      : null;

  return {
    slug: authoritySlug(authorityId),
    name: cleanName(row.name),
    eik: row.bulstat,
    typeGroup: row.type_group,
    typeLabel: typeLabel(row.type_group),
    settlement: row.settlement,
    region: row.region,
    spentEur: row.spent_eur,
    contracts: row.contracts,
    suppliers: row.suppliers,
    avgEur: row.avg_eur,
    euSharePct: euShare(row.eu_eur, row.spent_eur, pricedNow, bidsRow?.eu_known),
    avgBids: bidsRow?.avg_bids != null ? Math.round(bidsRow.avg_bids * 10) / 10 : null,
    periodFirst: row.first_date,
    periodLast: row.last_date,
    suspect: missingValue + (bidsRow?.value_low ?? 0),
    missingValue,
    listedContracts: recent.total,
    totalsOutdated,
    frameworkAgreements,
    frameworkCeilingEur: suspectRow?.ceiling_eur ?? null,
    frameworkCeilingMissing: frameworkAgreements - (suspectRow?.ceilings ?? 0),
    topContractors,
    moreContractors: more(row.suppliers, topContractors.length, TOP_CONTRACTORS, totalsOutdated),
    sectors,
    sectorsOther,
    procedureMix: toProcedureMix(procRows.results, { counted: true }),
    recentContracts: recent.items,
    topContracts: top.items,
  };
}

// ── Contract ──────────────────────────────────────────────────────────────────────────────────

export interface PartyTotals {
  contracts: number;
  valueEur: number;
}

/**
 * The summed contracts of one party, counted live. The rollups hold no row for a party with none, so a
 * missing row alone does not say whether the number is a true zero or the rollup is not there: this does.
 */
export async function getPartyTotals(
  db: D1Database,
  party: { authorityId: string } | { bidderId: string },
): Promise<PartyTotals> {
  const [from, id] =
    'authorityId' in party
      ? [
          'contracts c JOIN tenders t ON t.id = c.tender_id WHERE t.authority_id = ?',
          party.authorityId,
        ]
      : ['contracts c WHERE c.bidder_id = ?', party.bidderId];
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS contracts, COALESCE(SUM(c.amount_eur), 0) AS valueEur
       FROM ${from} AND c.amount_eur IS NOT NULL`,
    )
    .bind(id)
    .first<PartyTotals>();
  if (!row) throw new Error('party totals: no row');
  return row;
}

const foldName = (s: string): string => s.toLocaleLowerCase('bg').replace(/\s+/g, ' ').trim();

interface ContractDetailRow {
  id: string;
  tender_id: string;
  contract_subject: string | null;
  contract_number: string | null;
  document_number: string | null;
  lot_id: string | null;
  signed_at: string | null;
  published_at: string | null;
  contract_kind: string | null;
  eu_funded: number | null;
  eu_programme: string | null;
  duration_days: number | null;
  amount_eur: number | null;
  signing_value: number | null;
  current_value: number | null;
  fx_rate: number | null;
  signing_value_eur: number | null;
  current_value_eur: number | null;
  value_flag: string;
  date_flag: string;
  framework: number | null;
  bids_received: number | null;
  bids_rejected: number | null;
  bids_sme: number | null;
  bids_non_eea: number | null;
  subcontractor_eik: string | null;
  subcontractor_name: string | null;
  subcontract_value: number | null;
  contract_currency: string;
  current_value_currency: string | null;
  // tender
  title: string;
  unp: string;
  procedure_type: string;
  cpv_code: string | null;
  cpv_description: string | null;
  num_lots: number | null;
  tender_awards: number;
  eop_tender_id: string | null;
  estimated_value: number | null;
  tender_currency: string;
  tender_fx_rate: number | null;
  start_date: string | null;
  end_date: string | null;
  // authority
  authority_id: string;
  authority_eik: string | null;
  authority_name: string;
  source_authority_name: string | null;
  authority_type_group: string | null;
  authority_settlement: string | null;
  // bidder
  bidder_id: string;
  bidder_name: string;
  bidder_legal_form: string | null;
  bidder_kind: EntityKind;
  bidder_eik: string | null;
  bidder_settlement: string | null;
}

interface AmendmentRow {
  value_before: number | null;
  value_after: number | null;
  value_delta: number | null;
  currency: string | null;
  published_at: string | null;
  document_number: string | null;
  description: string | null;
  value_restated: number | null;
  value_suspect: number | null;
  fx_rate: number | null;
}

// The contract's published amendments (annexes) from the served `amendments` table. Exported so the
// real-SQLite test runs this EXACT query (ordering + FX subquery), not a hand-copied mirror.
//
// Ordered by (published_at, id) ASC — the SAME keys `refresh-slice.sql` (≈L1059-1065) derives the
// served `current_value` by: `ORDER BY published_at DESC, a.id DESC` among `value_after IS NOT NULL`
// (the promote step ≈L1037-1038 sets `id = natural_key`). So the timeline's last VALUE-bearing row
// reconciles with the headline „Текуща стойност"; a trailing description-only annex (NULL value_after)
// honestly shows „—" (no value change) — the headline's `value_after IS NOT NULL` filter skips it too.
// NULL dates sort FIRST in SQLite ASC, matching the ETL treating an undated annex as never-latest
// (DESC puts NULL last), so it never displaces the value at the end. FX mirrors the same ≤10-day
// lookback as `normalize-raw.sql`'s current_value_eur (exact-date would null out a weekend/holiday
// annex while the headline converts fine). Each annex converts with ITS OWN currency + date — a
// conscious choice (more correct than the contract's single rate, but can differ from the headline €
// for a cross-currency annex).
export const AMENDMENTS_SQL = `SELECT am.value_before, am.value_after, am.value_delta, am.currency, am.published_at,
        am.document_number, am.description,
        (SELECT f.eur_per_unit FROM fx_rates f
           WHERE f.base_currency = am.currency
             AND f.rate_date <= am.published_at
             AND f.rate_date >= date(am.published_at, '-10 days')
           ORDER BY f.rate_date DESC LIMIT 1) AS fx_rate,
        am.value_restated, am.value_suspect
 FROM amendments am
 WHERE am.unp = ? AND am.contract_number = ?
 ORDER BY am.published_at, am.id`;

export async function getContract(
  db: D1Database,
  contractId: string,
): Promise<ContractRecord | null> {
  const r = await db
    .prepare(
      `SELECT c.id, c.tender_id, c.contract_subject, c.contract_number, c.document_number, c.lot_id,
              c.signed_at, c.published_at, c.contract_kind, c.eu_funded, c.eu_programme, c.duration_days,
              c.amount_eur, c.signing_value, c.current_value, c.fx_rate,
              c.signing_value_eur, c.current_value_eur, c.value_flag, c.date_flag, c.framework,
              c.bids_received, c.bids_rejected, c.bids_sme, c.bids_non_eea,
              c.subcontractor_eik, c.subcontractor_name, c.subcontract_value, c.currency AS contract_currency,
              c.ordering_unit_name AS source_authority_name,
              c.current_value_currency,
              t.title, t.source_id AS unp, t.procedure_type, t.cpv_code, t.cpv_description, t.num_lots,
              t.eop_tender_id,
              t.estimated_value, t.currency AS tender_currency, t.start_date, t.end_date,
              (SELECT f.eur_per_unit FROM fx_rates f WHERE f.base_currency = t.currency AND f.rate_date = c.signed_at) AS tender_fx_rate,
              t.authority_id, NULLIF(a.bulstat, '') AS authority_eik,
              a.name AS authority_name, a.type_group AS authority_type_group,
              a.settlement AS authority_settlement,
              c.bidder_id, b.name AS bidder_name, b.kind AS bidder_kind, b.eik_normalized AS bidder_eik,
              b.settlement AS bidder_settlement, b.legal_form AS bidder_legal_form,
              (SELECT COUNT(*) FROM contracts c2 WHERE c2.tender_id = c.tender_id) AS tender_awards
       FROM contracts c
       JOIN tenders t ON t.id = c.tender_id
       JOIN authorities a ON a.id = t.authority_id
       JOIN bidders b ON b.id = c.bidder_id
       WHERE c.id = ?`,
    )
    .bind(contractId)
    .first<ContractDetailRow>();
  if (!r) return null;

  // The cohort benchmark only exists for a clean, comparable value (the same gate contractCohort
  // applies). Test that gate HERE too, from the row we already read, so a suspect/valueless contract
  // skips the cpv_division_stats PK read entirely instead of paying for it and discarding the result
  // (the PR's own „one extra rollup read, not a second scan" goal). The division is known
  // synchronously, so when it IS read, it loads in parallel with the other detail reads.
  const hasCleanValue = r.value_flag === 'ok' && r.amount_eur != null && r.amount_eur > 0;
  const cohortDivision = hasCleanValue && r.cpv_code ? r.cpv_code.slice(0, 2) : '';
  const [authTotals, compTotals, lotRows, cohortStats, amendmentRows] = await Promise.all([
    db
      .prepare(`SELECT spent_eur, contracts FROM authority_totals WHERE authority_id = ?`)
      .bind(r.authority_id)
      .first<{ spent_eur: number; contracts: number }>(),
    db
      .prepare(`SELECT won_eur, contracts, primary_sector FROM company_totals WHERE bidder_id = ?`)
      .bind(r.bidder_id)
      .first<{ won_eur: number; contracts: number; primary_sector: string | null }>(),
    db
      .prepare(
        `SELECT l.id AS lot_id, l.title, l.estimated_value, l.value_currency AS estimated_currency, l.cpv_code,
                c2.id AS contract_id, c2.signing_value_eur,
                (SELECT f.eur_per_unit FROM fx_rates f WHERE f.base_currency = COALESCE(l.value_currency, ?) AND f.rate_date = c2.signed_at) AS estimated_fx_rate,
                b2.name AS bidder_name, b2.kind AS bidder_kind, c2.bidder_id
         FROM lots l
         LEFT JOIN contracts c2 ON c2.lot_id = l.id
         LEFT JOIN bidders b2 ON b2.id = c2.bidder_id
         WHERE l.tender_id = ? ORDER BY l.id`,
      )
      .bind(r.tender_currency, r.tender_id)
      .all<{
        lot_id: string;
        title: string;
        estimated_value: number | null;
        estimated_currency: string | null;
        cpv_code: string | null;
        contract_id: string | null;
        signing_value_eur: number | null;
        estimated_fx_rate: number | null;
        bidder_name: string | null;
        bidder_kind: EntityKind | null;
        bidder_id: string | null;
      }>(),
    cohortDivision ? getCpvCohortStats(db, cohortDivision) : Promise.resolve(null),
    db.prepare(AMENDMENTS_SQL).bind(r.unp, r.contract_number).all<AmendmentRow>(),
  ]);

  // value_low values ARE populated (counted in sums) but stay labelled, so include them here so the
  // „стойност с непотвърдена достоверност" note still renders on the tiny/zero-value contracts.
  const suspect =
    r.value_flag === 'value_suspect' ||
    r.value_flag === 'annex_suspect' ||
    r.value_flag === 'annex_total_suspect' ||
    r.value_flag === 'review' ||
    r.value_flag === 'value_low';
  const dateSuspect = r.date_flag === 'signed_after_publication' || isFutureDate(r.signed_at);
  // #307 — annex_total_suspect is a KNOWN exact 2× double-count in current_value. Its current_value_eur is
  // already NULL (excluded from aggregates), so the native fallback below would resurface the doubled figure
  // under an "unverified" label. Blank it instead: a known-wrong number is worse than an honest gap.
  const currentValueDoubled = r.value_flag === 'annex_total_suspect';
  const signingEur =
    r.signing_value_eur ?? eurFromNative(r.signing_value, r.contract_currency, r.fx_rate);
  const currentCurrency = r.current_value_currency || r.contract_currency;
  const currentFxRate = currentCurrency === r.contract_currency ? r.fx_rate : null;
  const currentRaw = currentValueDoubled
    ? null
    : (r.current_value_eur ?? eurFromNative(r.current_value, currentCurrency, currentFxRate));
  const procedureEstimatedEur = eurFromNative(
    r.estimated_value,
    r.tender_currency,
    r.tender_fx_rate,
  );

  // Lots — only when the prepiska actually has lot rows.
  let lots = null as ContractDetail['lots'];
  let currentLotEstimatedEur = null as number | null;
  if (lotRows.results.length > 0) {
    const seen = new Set<string>();
    const rows: ContractLotRow[] = [];
    let estimatedTotal = 0;
    let signedTotal = 0;
    for (const l of lotRows.results) {
      if (seen.has(l.lot_id)) continue; // a lot may match >1 contract row; keep the first
      seen.add(l.lot_id);
      const est = eurFromNative(
        l.estimated_value,
        l.estimated_currency ?? r.tender_currency,
        l.estimated_fx_rate,
      );
      if (l.lot_id === r.lot_id) currentLotEstimatedEur = est;
      if (est != null) estimatedTotal += est;
      if (l.signing_value_eur != null) signedTotal += l.signing_value_eur;
      rows.push({
        lotLabel: l.lot_id.split(':').pop() ?? l.lot_id,
        subject: l.title,
        contractId: l.contract_id ? contractSlug(l.contract_id) : null,
        contractorSlug: l.bidder_id ? companySlug(l.bidder_id) : null,
        contractorName: l.bidder_name
          ? entityName(cleanName(l.bidder_name), l.bidder_kind ?? 'company')
          : null,
        estimatedEur: est,
        signingEur: l.signing_value_eur,
        isCurrent: l.lot_id === r.lot_id,
      });
    }
    // Lot labels are numeric strings ("1".."103"). The SQL `ORDER BY l.id` collates the full lot id
    // as text, so they come back lexically (1, 10, 100, 2…). Re-sort the assembled rows with a
    // numeric-aware comparator so the table reads 1, 2, 3 … 10 … 100 (falls back to lexical for any
    // non-numeric label).
    rows.sort((a, b) => a.lotLabel.localeCompare(b.lotLabel, 'bg', { numeric: true }));
    lots = {
      unp: r.unp,
      numLots: r.num_lots,
      rows,
      estimatedTotalEur: estimatedTotal || null,
      signedTotalEur: signedTotal || null,
    };
  }

  const value: ContractValueTimeline = {
    estimatedEur: currentLotEstimatedEur ?? procedureEstimatedEur,
    procedureEstimatedEur,
    signingEur,
    currentEur: !currentValueDoubled && r.current_value == null ? signingEur : currentRaw,
    deltaPct:
      !suspect && currentRaw != null && signingEur != null && signingEur !== 0
        ? (currentRaw - signingEur) / signingEur
        : null,
    suspect,
    flag: (r.value_flag ?? 'ok') as ContractValueTimeline['flag'],
    currentValueDoubled,
  };

  const authority: ContractParty = {
    slug: authoritySlug(r.authority_id),
    name: cleanName(r.authority_name),
    displayName: cleanName(r.authority_name),
    orderingUnit:
      r.source_authority_name && foldName(r.source_authority_name) !== foldName(r.authority_name)
        ? cleanName(r.source_authority_name)
        : null,
    typeLabel: typeLabel(r.authority_type_group),
    settlement: r.authority_settlement,
    eik: r.authority_eik,
    sector: null,
    totalContracts: authTotals?.contracts ?? 0,
    totalEur: authTotals?.spent_eur ?? 0,
  };
  const bidder: ContractParty = {
    legalForm: r.bidder_legal_form ?? null,
    slug: companySlug(r.bidder_id),
    name: cleanName(r.bidder_name),
    displayName: entityName(cleanName(r.bidder_name), r.bidder_kind),
    orderingUnit: null,
    kind: r.bidder_kind,
    typeLabel: null,
    settlement: r.bidder_settlement,
    eik: r.bidder_eik,
    sector: sectorRef(compTotals?.primary_sector ?? null),
    totalContracts: compTotals?.contracts ?? 0,
    totalEur: compTotals?.won_eur ?? 0,
  };

  // Declared subcontractor ("Подизпълнител" in the АОП feed) — sparse (~0.8% of contracts). Value is
  // in the contract's native currency; normalise to EUR (fixed BGN peg) to match the rest of the UI.
  const subcontractor =
    r.subcontractor_name && r.subcontractor_name.trim()
      ? {
          name: cleanName(r.subcontractor_name),
          eik: r.subcontractor_eik,
          valueEur:
            r.subcontract_value == null
              ? null
              : r.contract_currency === 'EUR'
                ? r.subcontract_value
                : r.subcontract_value / 1.95583,
        }
      : null;

  // Framework call-off detection (query-time, works on current data). When the parent procedure has
  // more awarded contracts than lots, the extra awards are call-offs against one framework / DSP
  // procedure rather than one-contract-per-lot — so the procedure-level estimate is the whole
  // framework ceiling, not this single award. `frameworkAwards` carries the award count when so, else null.
  const frameworkAwards = r.tender_awards > Math.max(r.num_lots ?? 0, 1) ? r.tender_awards : null;

  // Amendment (annex) history — the recorded sequence behind signing → current. Native annex values
  // are normalised to EUR (peg / FX by the annex's own date) to match the rest of the page. Oldest first.
  const amendments: ContractDetail['amendments'] = amendmentRows.results.map((am) => {
    const beforeEur = eurFromNative(am.value_before, am.currency, am.fx_rate);
    const afterEur = eurFromNative(am.value_after, am.currency, am.fx_rate);
    // #305 residual: a suspected double-count we could NOT correct from the основание text. Its
    // value_after is the untrusted doubled figure, so suppress it (and the derived delta) rather than
    // show a number we can't stand behind — the UI marks the row „непотвърден тотал".
    const suspect = am.value_suspect === 1;
    return {
      date: am.published_at,
      documentNumber: am.document_number,
      description: am.description?.trim() || null,
      valueAfterEur: suspect ? null : afterEur,
      // Compute delta from the SAME before/after we display, so the row is self-consistent (after −
      // before == delta) even when the source's recorded value_delta disagrees with them. When only
      // one of before/after is known, the recorded delta can't be reconciled against valueAfterEur —
      // show „—" rather than a figure that might not add up.
      deltaEur: suspect
        ? null
        : beforeEur != null && afterEur != null
          ? afterEur - beforeEur
          : null,
      // #305 Tier-2: the served value_after was rewritten from the основание text (a double-count total
      // restated to the true value) — let the UI mark the corrected row.
      restated: am.value_restated === 1,
      suspect,
    };
  });

  const detail: ContractDetail = {
    id: contractSlug(r.id),
    subject: r.contract_subject?.trim() || r.title,
    unp: r.unp,
    contractNumber: r.contract_number,
    documentNumber: r.document_number,
    eopTenderId: r.eop_tender_id,
    lotLabel: r.lot_id ? (r.lot_id.split(':').pop() ?? null) : null,
    signedAt: r.signed_at,
    publishedAt: r.published_at,
    dateSuspect,
    startDate: r.start_date,
    endDate: r.end_date,
    contractKind: r.contract_kind,
    cpvCode: r.cpv_code,
    cpvDescription: r.cpv_description,
    sector: sectorRef(r.cpv_code ? r.cpv_code.slice(0, 2) : null),
    procedureLabel: r.procedure_type === 'неизвестна' ? 'Неизвестна' : r.procedure_type,
    bidsReceived: r.bids_received,
    bidsRejected: r.bids_rejected,
    bidsSme: r.bids_sme,
    bidsNonEea: r.bids_non_eea,
    euFunded: r.eu_funded == null ? null : r.eu_funded === 1,
    euProgramme: r.eu_programme,
    durationDays: r.duration_days,
    value,
    frameworkAwards,
    frameworkAgreement: r.framework === FRAMEWORK_AGREEMENT,
    authority,
    bidder,
    lots,
    subcontractor,
    cohort: contractCohort(r.amount_eur, r.value_flag, cohortDivision, cohortStats),
    amendments,
  };

  return {
    ...detail,
    sourceNames: {
      authority: r.source_authority_name ?? r.authority_name,
      bidder: r.bidder_name,
    },
  };
}
