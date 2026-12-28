import { Link, useNavigation, useSearchParams } from 'react-router';
import { count, date, money, moneyBare, plural } from '@sigma/shared';
import { contractsSummary, getContractFacets, listContracts, getDb } from '@sigma/db';
import type { Route } from './+types/contracts';
import { Breadcrumbs } from '../components/Breadcrumbs';
import { PageHeader } from '../components/PageHeader';
import { ActiveFilterNotes } from '../components/ActiveFilterNotes';
import { FilterRail, type FilterGroup } from '../components/FilterRail';
import { ListControls } from '../components/ListControls';
import { Pagination } from '../components/Pagination';
import { Abbr, Callout } from '../components/ui';
import {
  buildSectorGroup,
  CONTRACT_VALUE_BUCKETS,
  contractListFilters,
  filledParams,
  leaderboardRankOffset,
  pageNav,
  withParams,
  PAGE_SIZE,
} from '../lib/filters';
import { activeFilters } from '../lib/active-filters';
import { cached } from '../lib/cache';
import { withDbRetry } from '../lib/retry';
import { seoMeta } from '../lib/meta';
import { FRAMEWORK_HINT, UNVERIFIED_HINT } from '../lib/contractValue';

export function meta({ matches }: Route.MetaArgs) {
  return seoMeta({
    matches,
    path: '/contracts',
    title: 'Договори — СИГМА',
    description:
      'Всеки сключен договор по обществена поръчка. Филтрите са в адреса, има и сваляне в CSV.',
  });
}

export const headers = cached(1800);

export async function loader({ request, context }: Route.LoaderArgs) {
  const sp = filledParams(new URL(request.url).searchParams);
  // Filters come from the shared parser so the HTML list and the CSV export apply an identical set
  // (issue #138); only pagination is route-specific here.
  const params = {
    ...contractListFilters(sp),
    cursor: sp.get('cursor'),
    pageSize: PAGE_SIZE.contracts,
  };
  const { env } = context.cloudflare;
  const db = getDb(env);
  // Page `Cache-Control` (publicCache(1800)) memoises full responses at the edge — no per-query cache.
  return withDbRetry(async () => {
    const [summary, facets] = await Promise.all([
      contractsSummary(db, params),
      getContractFacets(db),
    ]);
    const result = await listContracts(db, params, summary);
    return { result, facets };
  });
}

export default function Contracts({ loaderData }: Route.ComponentProps) {
  const { result, facets } = loaderData;
  const sp = filledParams(useSearchParams()[0]);
  const filters = contractListFilters(sp);
  const { sort } = filters;
  const nav = pageNav({
    base: sp,
    total: result.total,
    pageSize: PAGE_SIZE.contracts,
    nextCursor: result.nextCursor,
    prevCursor: result.prevCursor,
  });
  const csvHref = `/contracts.csv${withParams(sp, { cursor: null, page: null })}`;
  const fAuthority = filters.authority;
  const fBidder = filters.bidder;
  const filtered = fAuthority || fBidder;
  // „Само една оферта" has no control in the rail (the home page links straight to it), so the list must
  // say it is narrowed and offer the way out.
  const fOneOffer = filters.bids === 'one';
  // A filtered view shares one authority/bidder across every row, so the name is taken from the
  // first result (null when the filter combined with others yields no rows — then show the label only).
  const filterAuthorityName = fAuthority ? (result.items[0]?.authorityName ?? null) : null;
  const filterBidderName = fBidder ? (result.items[0]?.bidderDisplayName ?? null) : null;
  const busy = useNavigation().state !== 'idle';

  const rail: FilterGroup[] = [
    buildSectorGroup(
      facets.sectors.map((s) => ({ value: s.value, label: s.label, count: s.count })),
      filters.sectors,
    ),
    {
      key: 'procedure',
      label: 'Процедура',
      type: 'checkbox',
      selected: filters.procedureGroups,
      options: facets.procedures.map((p) => ({ value: p.value, label: p.label, count: p.count })),
    },
    {
      key: 'year',
      label: 'Година',
      type: 'checkbox',
      selected: filters.years,
      options: facets.years.map((y) => ({ value: y.value, label: y.label, count: y.count })),
    },
    {
      key: 'value',
      label: 'Стойност (в евро)',
      type: 'radio',
      selected: filters.valueBucket ? [filters.valueBucket] : [],
      options: [...CONTRACT_VALUE_BUCKETS],
    },
    {
      key: 'eu',
      label: 'Финансиране от ЕС',
      type: 'radio',
      selected: filters.eu ? [filters.eu] : [],
      options: [
        { value: 'eu', label: 'Само с финансиране от ЕС' },
        { value: 'national', label: 'Само без финансиране от ЕС' },
      ],
    },
  ];
  // The rail as the list applies it, and what the address asks for that the rail would not show.
  const { groups, applied, ignored } = activeFilters(sp, rail, [
    { key: 'q', label: 'Търсене', selected: filters.q },
    { key: 'authority', label: 'Институция', selected: fAuthority },
    { key: 'bidder', label: 'Компания', selected: fBidder },
    { key: 'bids', label: 'Брой оферти', selected: fOneOffer ? '1' : null },
  ]);

  const startRank = leaderboardRankOffset(nav.page, PAGE_SIZE.contracts);

  return (
    <>
      <Breadcrumbs items={[{ label: 'Начало', to: '/' }, { label: 'Договори' }]} />
      <main id="main">
        <PageHeader
          kicker={`${count(result.total)} ${plural(result.total, 'договор', 'договора')}${fOneOffer ? ' с една оферта' : ''}`}
          title="Договори"
          lede="Всеки сключен договор по обществена поръчка. Всяко обобщение другаде в платформата — обща сума за институция, за компания или поток между двете — се свежда точно до този списък. Филтрите остават в адреса."
        />

        <div className="split">
          <FilterRail
            groups={groups}
            sort={sort}
            clearHref="/contracts"
            csvHref={csvHref}
            countScope="Общо в базата"
          />
          <section id="results" tabIndex={-1}>
            <ListControls
              base={sp}
              activeSort={sort}
              searchLabel="Търсене сред договорите"
              sorts={[
                { value: 'date-desc', label: 'нови' },
                { value: 'date-asc', label: 'стари' },
                { value: 'value-desc', label: 'стойност ↓' },
                { value: 'value-asc', label: 'стойност ↑' },
              ]}
              count={
                <>
                  {plural(result.total, 'Намерен', 'Намерени')}{' '}
                  <strong>{count(result.total)}</strong>{' '}
                  {plural(result.total, 'договор', 'договора')} ·{' '}
                  <strong>{money(result.valueEur)}</strong>
                  {result.suspect > 0 && (
                    <>
                      {' '}
                      ·{' '}
                      <span className="suspect">
                        {count(result.suspect)} с вероятно грешна или липсваща стойност
                      </span>
                    </>
                  )}
                </>
              }
            />

            {sort === 'value-asc' && (
              <p className="small muted">
                В тази подредба не са договорите с вероятно грешна стойност (⚠): с най-ниските суми
                напред те биха запълнили първите страници с 0 €. Виж ги в останалите подредби.
              </p>
            )}
            {sort === 'date-desc' && (
              <p className="small muted">
                В тази подредба не са договорите с дата на сключване в бъдещето — грешка в
                източника. Виж ги в подредба „стари“.
              </p>
            )}

            {fOneOffer && (
              <p className="active-filters">
                Показани са само договорите с <strong>една оферта</strong> ·{' '}
                <Link to={withParams(sp, { bids: null, cursor: null, page: null })}>
                  покажи всички договори
                </Link>
              </p>
            )}

            {filtered && (
              <p className="active-filters">
                Филтрирано по{' '}
                {fAuthority && (
                  <>
                    институция
                    {filterAuthorityName ? (
                      <>
                        {' '}
                        <strong>{filterAuthorityName}</strong>
                      </>
                    ) : null}
                  </>
                )}
                {fAuthority && fBidder ? ' и ' : ''}
                {fBidder && (
                  <>
                    компания
                    {filterBidderName ? (
                      <>
                        {' '}
                        <strong>{filterBidderName}</strong>
                      </>
                    ) : null}
                  </>
                )}{' '}
                ·{' '}
                <Link
                  to={withParams(sp, { authority: null, bidder: null, cursor: null, page: null })}
                >
                  изчисти
                </Link>
              </p>
            )}

            <ActiveFilterNotes applied={applied} ignored={ignored} />

            {result.items.length === 0 ? (
              <p className="muted">
                Няма резултати за избраните филтри. <Link to="/contracts">Изчисти филтрите</Link>
              </p>
            ) : (
              <div className="table-wrap tbl-cards" aria-busy={busy || undefined}>
                <table>
                  <caption className="sr-only">Договори по обществени поръчки</caption>
                  <thead>
                    <tr>
                      <th scope="col" className="col-w-32">
                        #
                      </th>
                      <th scope="col">Договор</th>
                      <th scope="col">Възложител · Изпълнител</th>
                      <th scope="col" className="col-secondary">
                        Процедура · Дата
                      </th>
                      <th scope="col" className="num">
                        Стойност (€)
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.items.map((c, i) => (
                      <tr className="contract-row" key={c.id}>
                        <td className="rank cell-rank" data-label="#">
                          {startRank + i + 1}
                        </td>
                        <td className="subj cell-title" data-label="Договор">
                          <Link className="title" to={`/contracts/${c.id}`}>
                            {c.subject}
                          </Link>
                          {c.euFunded && <span className="eu">ЕС</span>}
                          <span className="unp">
                            <Abbr>УНП</Abbr> {c.unp}
                            {c.isConsortium ? ' · обединение' : ''}
                            {c.bidderKind === 'framework_parties'
                              ? ' · страни по рамково споразумение'
                              : ''}
                          </span>
                        </td>
                        <td className="parties" data-label="Възложител · Изпълнител">
                          <span className="from">
                            <Link to={`/authorities/${c.authoritySlug}`}>{c.authorityName}</Link>{' '}
                            <span className="who">възложител</span>
                          </span>
                          <span className="to">
                            <Link to={`/companies/${c.bidderSlug}`}>{c.bidderDisplayName}</Link>{' '}
                            <span className="who">изпълнител</span>
                          </span>
                        </td>
                        <td className="meta col-secondary" data-label="Процедура · Дата">
                          <span className="pr">{c.procedureLabel}</span>
                          <br />
                          {date(c.signedAt)}
                        </td>
                        <td className="money" data-label="Стойност (€)">
                          {c.frameworkAgreement ? (
                            <span className="muted" title={FRAMEWORK_HINT}>
                              таван
                              {c.frameworkCeilingEur != null && (
                                <> {moneyBare(c.frameworkCeilingEur)}</>
                              )}
                              <span className="sr-only"> — {FRAMEWORK_HINT}</span>
                            </span>
                          ) : c.valueEur == null ? (
                            <span className="suspect">данните се проверяват</span>
                          ) : c.valueUnverified ? (
                            <span className="money-unverified" title={UNVERIFIED_HINT}>
                              {moneyBare(c.valueEur)}
                              <span className="money-unverified-mark" aria-hidden="true">
                                {'\u26A0'}
                              </span>
                              <span className="sr-only"> — {UNVERIFIED_HINT}</span>
                            </span>
                          ) : (
                            moneyBare(c.valueEur)
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {result.items.length > 0 && <Pagination nav={nav} pageSize={PAGE_SIZE.contracts} />}

            <Callout>
              <h2>Какво е „договор“ в СИГМА</h2>
              <p className="m-0">
                Един възложен договор по обществена поръчка, на ниво обособена позиция (лот).
                Стойностите са в евро — изчистена, съпоставима стойност на договора.
              </p>
            </Callout>
          </section>
        </div>
      </main>
    </>
  );
}
