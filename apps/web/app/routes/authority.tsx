import { Link } from 'react-router';
import { EU_SCOREBOARD, type IndicatorRating, PROCEDURE_GROUPS } from '@sigma/config';
import { euRating, SMALL_SAMPLE_LABEL } from '../lib/eu-rating';
import {
  count,
  date,
  formatContractType,
  formatTenderStatus,
  money,
  moneyBare,
  pct,
  periodRange,
  plural,
  tradeRegisterLegalForm,
} from '@sigma/shared';
import {
  authorityIdFromSlug,
  getAuthority,
  getAuthorityConflictSummary,
  getAuthorityPlansAndActive,
  getAuthoritySupplierTies,
  getSpendingTrend,
  getDb,
  competitionTotals,
  procedureCompetition,
} from '@sigma/db';
import type { AuthorityDetail, CompetitionTotals } from '@sigma/api-contract';
import type { Route } from './+types/authority';
import { Breadcrumbs } from '../components/Breadcrumbs';
import { PageHeader } from '../components/PageHeader';
import { FactsList } from '../components/FactsList';
import { StackedBar } from '../components/StackedBar';
import { DataTable } from '../components/DataTable';
import { TrendBlock } from '../components/TrendBlock';
import { hasMoneyTies, withCenterValue } from '../lib/tie-layout';
import { layoutTies } from '../lib/tie-layout.server';
import { TieGraph } from '../components/TieGraph';
import { ContractMiniTable } from '../components/ContractMiniTable';
import { EuBenchmarkStat } from '../components/EuBenchmarkStat';
import { TotalsStrip } from '../components/TotalsStrip';
import { Abbr, ShareBar, Chip, Section, RegistryCta } from '../components/ui';
import { cached } from '../lib/cache';
import {
  contractCountNote,
  euShareNote,
  frameworkFact,
  listedContractsText,
  outdatedNote,
  REFRESHING,
} from '../lib/contract-counts';
import { coverageRange, getCoverageMeta } from '../lib/coverage';
import { tieColumns, tieRows } from '../lib/entity-tables';
import { formatTenderDeadline, tenderStatusPillClass } from '../lib/plans-filters';
import { withDbRetry } from '../lib/retry';
import { seoMeta } from '../lib/meta';

export function meta({ data, params, matches }: Route.MetaArgs) {
  const name = data?.authority.name ?? 'Институция';
  const range = coverageRange(data?.coverage.coverageEndYear);
  return seoMeta({
    matches,
    path: `/authorities/${params.eik}`,
    title: `${name} — СИГМА`,
    description: `Обществени поръчки на ${name}, ${range}.`,
  });
}

export const headers = cached(3600);

export async function loader({ params, context }: Route.LoaderArgs) {
  const slug = params.eik;
  if (!slug?.trim()) throw new Response('Not Found', { status: 404 });
  const db = getDb(context.cloudflare.env);
  const authorityId = authorityIdFromSlug(slug);
  const trimmedSlug = slug.trim();
  const numericEik = /^\d{9}(?:\d{4})?$/.test(trimmedSlug) ? trimmedSlug : null;
  return withDbRetry(async () => {
    const [authority, coverage, trend, ties, competition, procedure, conflicts, plansAndActive] =
      await Promise.all([
        getAuthority(db, authorityId),
        getCoverageMeta(db),
        getSpendingTrend(db, { authorityId, granularity: 'year' }, { includeSectors: false }),
        getAuthoritySupplierTies(db, authorityId),
        competitionTotals(db, { authorityId }),
        procedureCompetition(db, { authorityId }),
        getAuthorityConflictSummary(db, authorityId),
        numericEik ? getAuthorityPlansAndActive(db, numericEik) : Promise.resolve(null),
      ]);
    if (!authority) throw new Response('Not Found', { status: 404 });
    return {
      authority,
      coverage,
      trend,
      ties,
      tieLayout: layoutTies(withCenterValue(ties, authority.spentEur)),
      competition,
      procedure,
      conflicts,
      plansAndActive,
    };
  });
}

// The procedure groups the direct-award share leaves out of its base — neither competitive nor direct
// (procedureCompetition) — named next to the number, so its base is not only the word „класифицирани“.
const UNCLASSIFIED = PROCEDURE_GROUPS.filter((g) => g.competitive === null).map(
  (g) => `„${g.label}“`,
);
const UNCLASSIFIED_LIST =
  UNCLASSIFIED.length > 1
    ? `${UNCLASSIFIED.slice(0, -1).join(', ')} и ${UNCLASSIFIED[UNCLASSIFIED.length - 1]}`
    : (UNCLASSIFIED[0] ?? '');

// Same wording as the /competition page so the two surfaces never disagree on the verdict.
const RATING_LABEL: Record<IndicatorRating, string> = {
  good: 'в нормата на ЕС',
  mid: 'над целевата стойност на ЕС',
  bad: 'над референтната стойност на ЕС',
};
/** The value half of the single-offer indicator. A sum with nothing in it is no „0 €“ and no „0%“: the contracts
 *  can all be without a value. What is counted is named then, because the counts beside it do include them. */
function singleOfferDetail(ct: CompetitionTotals, a: AuthorityDetail): string {
  const counted = `${count(ct.singleOffer)} от ${count(ct.contracts)} ${plural(ct.contracts, 'договор', 'договора')}`;
  if (ct.valueEur > 0 && (ct.singleOffer === 0 || ct.singleOfferValueEur > 0))
    return `${counted} · ${money(ct.singleOfferValueEur)} от ${money(ct.valueEur)} по стойност (${pct(ct.singleOfferValueShare)})`;
  const without = [
    a.missingValue > 0 && 'договорите без стойност',
    a.frameworkAgreements > 0 && 'рамковите споразумения',
  ].filter(Boolean);
  return [
    `${counted} · делът по стойност е неизвестен: няма стойност над 0\u00a0€${ct.valueEur > 0 ? ' по договорите с една оферта' : ''}.`,
    without.length > 0 && `Броят се и ${without.join(' и ')}.`,
  ]
    .filter(Boolean)
    .join(' ');
}

export default function Authority({ loaderData }: Route.ComponentProps) {
  const a = loaderData.authority;
  const { trend, ties, tieLayout, competition, procedure, conflicts, plansAndActive } = loaderData;
  const ct = competition;
  // Both verdicts use the COUNT share - the basis the EU Scoreboard thresholds are defined on.
  const singleOfferRating = euRating(ct.singleOfferShare, ct.contracts, EU_SCOREBOARD.singleBidder);
  const directAwardRating = euRating(
    procedure.nonCompetitiveShare,
    procedure.classifiedContracts,
    EU_SCOREBOARD.directAward,
  );
  const range = coverageRange(loaderData.coverage.coverageEndYear);
  const mixContracts = a.procedureMix.reduce((n, s) => n + s.contracts, 0);
  const mixText =
    a.frameworkAgreements > 0
      ? `Брой записи по вид процедура — всички ${count(mixContracts)} на институцията: договорите със и без стойност и рамковите споразумения.`
      : `Брой договори по вид процедура — всички ${count(mixContracts)} ${plural(mixContracts, 'договор', 'договора')} на институцията, със и без стойност.`;
  // No contract with a value: every sum, share and ranking on the page has nothing to count.
  const unpriced = a.contracts === 0;
  // The totals are precomputed and the rest is read live: while the data is being refreshed there can be no live
  // contract with a value for the sections made of them.
  const emptied = !unpriced && a.listedContracts - a.missingValue - a.frameworkAgreements <= 0;
  const topSectors = a.sectors
    .slice(0, 3)
    .map((s) => s.short.toLowerCase() + (s.sharePct == null ? '' : ` (${pct(s.sharePct)})`))
    .join(', ');
  return (
    <>
      <Breadcrumbs
        items={[
          { label: 'Начало', to: '/' },
          { label: 'Институции', to: '/authorities' },
          { label: a.name },
        ]}
      />
      <main id="main">
        <PageHeader
          kicker={
            <>
              Институция
              {a.typeLabel && (
                <>
                  {' '}
                  · <Chip>{a.typeLabel}</Chip>
                </>
              )}
              {a.eik && (
                <>
                  {' · '}
                  <Abbr>ЕИК</Abbr>&nbsp;{a.eik}
                </>
              )}
            </>
          }
          title={a.name}
          lede={`Стойността на договорите, които институцията е възложила през ${range}\u00a0г. Това са стойности на договорите, а не извършени плащания. Зад всяко число по-долу стоят конкретните договори, които го формират.`}
        >
          {/* Only a trader has a partida in the Търговски регистър; a municipality or a school is registered
              in БУЛСТАТ alone, and the register would open an empty report for it. */}
          {a.eik && tradeRegisterLegalForm(a.name) && <RegistryCta eik={a.eik} />}
        </PageHeader>

        <FactsList
          label="Ключови показатели"
          rows={[
            {
              term: 'Обща стойност',
              // „0 €“ is a sum of contracts with a value, or of none at all; of contracts without one it is unknown.
              value:
                unpriced && a.listedContracts > 0 ? (
                  <span className="muted">—</span>
                ) : (
                  money(a.spentEur)
                ),
              sub: unpriced ? 'няма договори със стойност' : outdatedNote(a),
            },
            {
              term: 'Брой договори',
              value: count(a.contracts),
              sub:
                contractCountNote(a) ??
                (a.listedContracts === 0 ? 'като водещ възложител' : undefined),
            },
            {
              term: 'Период',
              value: periodRange(a.periodFirst, a.periodLast),
              sub: outdatedNote(a),
            },
            // Counted over the contracts with a value: with none it is unknown, not zero.
            unpriced
              ? {
                  term: 'Изпълнители',
                  value: <span className="muted">—</span>,
                  sub: 'броят се по договорите със стойност',
                }
              : { term: 'Изпълнители', value: count(a.suppliers), sub: outdatedNote(a) },
            conflicts.companies > 0 && {
              // The count includes management-only links (ADR-0047 private_ownership) — not a stake.
              term: 'С деклариран дял или управление на длъжностно лице',
              value: (
                <Link to={`/conflicts?authority=${a.slug}`}>
                  {count(conflicts.companies)}{' '}
                  {plural(conflicts.companies, 'изпълнител', 'изпълнители')}
                </Link>
              ),
              sub:
                conflicts.ownCompanies > 0
                  ? `в т.ч. ${count(conflicts.ownCompanies)} — на лице от самата институция`
                  : undefined,
            },
            topSectors ? { term: 'Основни сектори', value: topSectors } : null,
            !unpriced && {
              term: 'Дял с финансиране от ЕС',
              value: pct(a.euSharePct),
              sub: euShareNote(a.euSharePct, a.spentEur) ?? outdatedNote(a) ?? 'от общия обем',
            },
            a.avgBids != null && {
              term: 'Средно оферти на търг',
              value: a.avgBids.toString().replace('.', ','),
            },
            a.settlement
              ? { term: 'Седалище', value: a.settlement, sub: a.region ?? undefined }
              : { term: 'Седалище', value: <span className="muted">—</span>, sub: 'няма данни' },
            a.suspect > 0 && {
              term: 'Вероятно грешна или липсваща стойност',
              value: `${count(a.suspect)} ${plural(a.suspect, 'договор', 'договора')}`,
              sub: 'грешните са в сумите, както са подадени; липсващите не са',
            },
            a.frameworkAgreements > 0 && {
              term: 'Рамкови споразумения',
              ...frameworkFact(a),
            },
          ]}
        />

        <div className="two-col">
          <Section
            id="trend"
            title="Тренд"
            hint={`Стойността на договорите на ${a.name} във времето. Договорите без валидна дата не влизат в графиката.`}
          >
            {unpriced ? (
              <p className="muted">Няма договори със стойност за времева графика.</p>
            ) : emptied ? (
              <p className="muted">{REFRESHING}</p>
            ) : (
              <TrendBlock
                points={trend.points}
                years={trend.years}
                granularity={trend.granularity}
                caption="Стойност на договорите по години"
                omitted={{ contracts: trend.coverage.omitted, valueEur: trend.coverage.omittedEur }}
              />
            )}
          </Section>

          <Section
            id="single-offer"
            title="Конкуренция"
            hint="Дял на договорите само с една оферта и дял пряко възлагане (без обявление), спрямо референтните стойности на ЕС."
          >
            {ct.contracts > 0 ? (
              <EuBenchmarkStat
                title="Една оферта"
                qualifier="от договорите с известен брой оферти са с една оферта"
                share={ct.singleOfferShare}
                good={EU_SCOREBOARD.singleBidder.good}
                bad={EU_SCOREBOARD.singleBidder.bad}
                rating={singleOfferRating}
                ratingLabel={
                  singleOfferRating ? RATING_LABEL[singleOfferRating] : SMALL_SAMPLE_LABEL
                }
                detail={singleOfferDetail(ct, a)}
              />
            ) : (
              <p className="muted">Няма договори с известен брой оферти.</p>
            )}
            {procedure.classifiedContracts > 0 ? (
              <EuBenchmarkStat
                title="Пряко възлагане"
                qualifier="от класифицираните договори са възложени без обявление"
                share={procedure.nonCompetitiveShare}
                good={EU_SCOREBOARD.directAward.good}
                bad={EU_SCOREBOARD.directAward.bad}
                rating={directAwardRating}
                ratingLabel={
                  directAwardRating ? RATING_LABEL[directAwardRating] : SMALL_SAMPLE_LABEL
                }
                detail={`${count(procedure.nonCompetitiveContracts)} от ${count(procedure.classifiedContracts)} класифицирани ${plural(procedure.classifiedContracts, 'договор', 'договора')} (без ${UNCLASSIFIED_LIST})`}
              />
            ) : (
              <div className="ebs">
                <h3 className="ebs-title">Пряко възлагане</h3>
                <p className="muted">Няма класифицирани договори по тип процедура.</p>
              </div>
            )}
            <p className="small muted mt-8">
              Референтните стойности са външен ориентир на Европейската комисия (Single Market
              Scoreboard), не оценка на конкретна процедура.{' '}
              <Link to={`/competition?top=50`}>Виж сравнението с други възложители →</Link>
            </p>
          </Section>
        </div>

        <div className="two-col">
          <Section id="what" title="Какво купува" hint="CPV категориите, подредени по обем.">
            {unpriced ? (
              <p className="muted">
                Няма договори със стойност, които да се подредят по категория.
              </p>
            ) : a.sectors.length === 0 ? (
              <p className="muted">
                {emptied ? REFRESHING : 'Договорите със стойност нямат посочена CPV категория.'}
              </p>
            ) : (
              <table>
                <caption className="sr-only">Какво купува {a.name} — по CPV категория</caption>
                <thead className="sr-only">
                  <tr>
                    <th scope="col">Сектор (CPV)</th>
                    <th scope="col">Стойност и дял</th>
                  </tr>
                </thead>
                <tbody>
                  {a.sectors.map((s) => (
                    <tr key={s.code}>
                      <td>
                        <Link to={`/contracts?authority=${a.slug}&sector=${s.code}`}>
                          {s.label} (CPV {s.code})
                        </Link>
                      </td>
                      <td className="money">
                        {money(s.valueEur)}
                        <span className="sub">{pct(s.sharePct)}</span>
                      </td>
                    </tr>
                  ))}
                  {a.sectorsOther && (
                    <tr>
                      <td className="muted">{a.sectorsOther.label}</td>
                      <td className="money">
                        {money(a.sectorsOther.valueEur)}
                        <span className="sub">{pct(a.sectorsOther.sharePct)}</span>
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            )}
          </Section>

          <Section
            id="how"
            title="Как купува"
            hint={`${mixText} Делът „пряко възлагане“ в „Конкуренция“ е от класифицираните сред тях.`}
          >
            <StackedBar slices={a.procedureMix} basis="contracts" />
          </Section>
        </div>

        <Section
          id="network"
          title="Най-големи изпълнители и връзките между тях"
          hint={
            <span>
              Изпълнителите с най-голяма стойност на договорите с институцията, и кои от тях са
              свързани помежду си: съвместно участие в обединение, подизпълнителство, деклариран
              интерес на едно и също длъжностно лице, или общо лице или собственик по Търговския
              регистър.{' '}
              {/* The flows are of contracts with a value: without one the network has no such centre (404). The
                  count can be of an older state than the flows drawn below, so both have to say so. */}
              {(!unpriced || hasMoneyTies(ties)) && (
                <Link to={`/network?center=a:${a.slug}`}>Виж паричната мрежа →</Link>
              )}
            </span>
          }
        >
          {tieLayout ? (
            <>
              <TieGraph layout={tieLayout} />
              <div className="tie-table">
                <DataTable
                  columns={tieColumns}
                  rows={tieRows(ties)}
                  getKey={(r) => `${r.from}-${r.to}-${r.kind}`}
                  caption="Изпълнители и връзките между тях"
                />
              </div>
            </>
          ) : (
            <p className="muted">Няма достатъчно данни за схема.</p>
          )}
        </Section>

        <Section
          id="top-contractors"
          title="Топ изпълнители"
          hint={`Подредени по общата сума, спечелена от ${a.name}. Колоната „Дял“ показва каква част от парите отива при всеки изпълнител.`}
        >
          {unpriced ? (
            <p className="muted">
              Няма договори със стойност, по които да се подредят изпълнителите.
            </p>
          ) : a.topContractors.length === 0 ? (
            <p className="muted">
              {emptied ? REFRESHING : 'Договорите със стойност нямат установен изпълнител.'}
            </p>
          ) : (
            <div className="table-wrap tbl-cards">
              <table>
                <caption className="sr-only">Топ изпълнители</caption>
                <thead>
                  <tr>
                    <th scope="col">#</th>
                    <th scope="col">Компания</th>
                    <th scope="col" className="num">
                      Спечелено (€)
                    </th>
                    <th scope="col" className="num">
                      Договори
                    </th>
                    <th scope="col">Дял от общата сума</th>
                  </tr>
                </thead>
                <tbody>
                  {a.topContractors.map((co, i) => (
                    <tr key={co.slug}>
                      <td className="rank cell-rank" data-label="#">
                        {i + 1}
                      </td>
                      <td className="cell-title" data-label="Компания">
                        <Link to={`/companies/${co.slug}`}>{co.displayName}</Link>
                        {co.kind === 'consortium' && (
                          <>
                            {' '}
                            <Chip>обединение</Chip>
                          </>
                        )}
                      </td>
                      <td className="money" data-label="Спечелено (€)">
                        {moneyBare(co.wonEur)}
                      </td>
                      <td className="money" data-label="Договори">
                        {count(co.contracts)}
                      </td>
                      <td data-label="Дял">
                        <ShareBar ratio={co.sharePct} warn={(co.sharePct ?? 0) >= 0.8} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {a.moreContractors > 0 && (
            <p className="small muted mt-s3">
              <Link to={`/contracts?authority=${a.slug}`}>
                … още {count(a.moreContractors)}{' '}
                {plural(a.moreContractors, 'изпълнител', 'изпълнители')} — виж всички договори →
              </Link>
            </p>
          )}
        </Section>

        <Section
          id="all"
          title="Договори"
          hint={
            <span>
              {listedContractsText(a)}, {range}
              {a.listedContracts > 0 && ' — превключи между най-новите и най-големите по стойност'}.
            </span>
          }
        >
          {a.listedContracts === 0 ? (
            <p className="muted">
              {emptied
                ? REFRESHING
                : 'Няма договори, по които институцията е водещ възложител. Договор от съвместна поръчка е в списъка на водещия ѝ възложител.'}
            </p>
          ) : (
            <div className="tabset" role="radiogroup" aria-label="Подреждане на договорите">
              <input
                type="radio"
                name="authority-contracts"
                id="authority-recent"
                className="tab-input"
                defaultChecked
              />
              <input
                type="radio"
                name="authority-contracts"
                id="authority-top"
                className="tab-input"
              />
              <div className="tab-labels">
                <label id="tab-authority-recent" htmlFor="authority-recent">
                  Най-нови
                </label>
                <label id="tab-authority-top" htmlFor="authority-top">
                  Най-големи по стойност
                </label>
              </div>
              <div
                className="tab-panel"
                data-tab="recent"
                role="group"
                aria-labelledby="tab-authority-recent"
              >
                <ContractMiniTable items={a.recentContracts} counterparty="bidder" />
              </div>
              <div
                className="tab-panel"
                data-tab="top"
                role="group"
                aria-labelledby="tab-authority-top"
              >
                <ContractMiniTable items={a.topContracts} counterparty="bidder" />
              </div>
            </div>
          )}
          <p className="small muted mt-8">
            <Link to={`/contracts?authority=${a.slug}`}>
              Виж всички / филтрирай / свали като CSV →
            </Link>
          </p>
        </Section>

        {plansAndActive && (plansAndActive.activeCount > 0 || plansAndActive.planCount > 0) && (
          <Section
            id="plans-and-active"
            title={`Текущи процедури и план-график ${plansAndActive.year}`}
            hint="Активни публикувани процедури и индикативен годишен план-график по чл. 230а ЗОП от ЦАИС ЕОП."
          >
            <TotalsStrip
              label="Текущи процедури и план-график"
              totals={[
                {
                  num: count(plansAndActive.activeCount),
                  label:
                    plansAndActive.activeOpenCount > 0
                      ? `Текущи (${count(plansAndActive.activeOpenCount)} ${plural(plansAndActive.activeOpenCount, 'отворена', 'отворени')})`
                      : 'Текущи процедури',
                },
                {
                  num: money(plansAndActive.activeValueEur),
                  label: 'Прогноза (текущи)',
                },
                {
                  num: count(plansAndActive.planCount),
                  label: `Позиции в план ${plansAndActive.year}`,
                },
                {
                  num: money(plansAndActive.planValueEur),
                  label: `Планирана стойност ${plansAndActive.year}`,
                },
              ]}
            />

            {plansAndActive.upcomingActive.length > 0 && (
              <>
                <h3 className="subhead">Текущи процедури</h3>
                <div className="table-wrap tbl-cards plans-table">
                  <table>
                    <caption className="sr-only">Текущи процедури на {a.name}</caption>
                    <thead>
                      <tr>
                        <th scope="col">Процедура</th>
                        <th scope="col">Статус</th>
                        <th scope="col">Краен срок</th>
                        <th scope="col" className="num">
                          Прогноза (€)
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {plansAndActive.upcomingActive.map((item) => (
                        <tr className="contract-row" key={item.tenderId}>
                          <td className="subj cell-title" data-label="Процедура">
                            <Link className="title card-link" to={`/plans/tender/${item.tenderId}`}>
                              {item.name}
                            </Link>
                            <span className="unp">
                              {item.specialNumber ? (
                                <>
                                  <Abbr>УНП</Abbr> {item.specialNumber}
                                </>
                              ) : (
                                `ID ${item.tenderId}`
                              )}
                            </span>
                          </td>
                          <td data-label="Статус">
                            <span className={tenderStatusPillClass(item.statusCode)}>
                              {formatTenderStatus(item.statusCode)}
                            </span>
                          </td>
                          <td className="meta" data-label="Краен срок">
                            {formatTenderDeadline(item.offersDeadline)}
                          </td>
                          <td className="money" data-label="Прогноза (€)">
                            {item.estimatedValueEur != null
                              ? moneyBare(item.estimatedValueEur)
                              : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="small muted plans-more-link">
                  <Link to={`/plans?tab=active&status=all&buyerEik=${plansAndActive.eik}`}>
                    Виж всички текущи →
                  </Link>
                </p>
              </>
            )}

            {plansAndActive.topPlans.length > 0 && (
              <>
                <h3 className="subhead">План-график {plansAndActive.year}</h3>
                <div className="table-wrap tbl-cards plans-table">
                  <table>
                    <caption className="sr-only">
                      План-график {plansAndActive.year} на {a.name}
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Планирана поръчка</th>
                        <th scope="col">Вид</th>
                        <th scope="col">Планирана дата</th>
                        <th scope="col" className="num">
                          Прогноза без ДДС (€)
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {plansAndActive.topPlans.map((item) => (
                        <tr className="contract-row" key={item.itemId}>
                          <td className="subj cell-title" data-label="Планирана поръчка">
                            <Link className="title card-link" to={`/plans/item/${item.itemId}`}>
                              {item.name}
                            </Link>
                          </td>
                          <td data-label="Вид">
                            {item.contractType != null ? (
                              <span className="plans-pill">
                                {formatContractType(item.contractType)}
                              </span>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td className="meta" data-label="Планирана дата">
                            {date(item.estimatedProcurementDate)}
                          </td>
                          <td className="money" data-label="Прогноза без ДДС (€)">
                            {item.estimatedValueEur != null
                              ? moneyBare(item.estimatedValueEur)
                              : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="small muted plans-more-link">
                  <Link to={`/plans?tab=plans&buyerEik=${plansAndActive.eik}`}>
                    Виж целия план-график {plansAndActive.year} →
                  </Link>
                </p>
              </>
            )}
          </Section>
        )}
      </main>
    </>
  );
}
