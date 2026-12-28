import { Link, useNavigation, useSearchParams } from 'react-router';
import { count, hasSearchableTerms, money, moneyBare, plural } from '@sigma/shared';
import { AUTHORITY_TYPES } from '@sigma/config';
import { countedLive, getAuthorityFacets, listAuthorities, getDb } from '@sigma/db';
import type { AuthorityListItem } from '@sigma/api-contract';
import type { Route } from './+types/authorities';
import { Breadcrumbs } from '../components/Breadcrumbs';
import { PageHeader } from '../components/PageHeader';
import { DataStateNotice } from '../components/DataStateNotice';
import { ActiveFilterNotes } from '../components/ActiveFilterNotes';
import { FilterRail, type FilterGroup } from '../components/FilterRail';
import { ListControls } from '../components/ListControls';
import { Pagination } from '../components/Pagination';
import { DataTable, type Column } from '../components/DataTable';
import { Callout, Chip } from '../components/ui';
import {
  authorityListFilters,
  ALL_SECTORS,
  buildSectorGroup,
  filledParams,
  leaderboardRankOffset,
  pageNav,
  searchHref,
  withParams,
  PAGE_SIZE,
} from '../lib/filters';
import { activeFilters } from '../lib/active-filters';
import { dataState, isTotalUnknown } from '../lib/data-state';
import { cached } from '../lib/cache';
import { coverageRange, getCoverageMeta, yearOptions } from '../lib/coverage';
import { seoMeta } from '../lib/meta';

export function meta({ matches }: Route.MetaArgs) {
  return seoMeta({
    matches,
    path: '/authorities',
    title: 'Институции — СИГМА',
    description: 'Всяка институция, възложила поне един договор по обществена поръчка.',
  });
}

export const headers = cached(1800);

export async function loader({ request, context }: Route.LoaderArgs) {
  const sp = filledParams(new URL(request.url).searchParams);
  // Shared parser so the HTML list and CSV export apply an identical filter set (#138).
  const params = {
    ...authorityListFilters(sp),
    cursor: sp.get('cursor'),
    pageSize: PAGE_SIZE.authorities,
  };
  const db = getDb(context.cloudflare.env);
  const [page, facets, coverage] = await Promise.all([
    listAuthorities(db, params),
    getAuthorityFacets(db),
    getCoverageMeta(db),
  ]);
  const noTotals = facets.types.length === 0;
  // A list read from the totals finds nothing while they are missing, whether its search works or not.
  const noMatch =
    page.total === 0 && hasSearchableTerms(params.q ?? '') && (!noTotals || countedLive(params));
  const { state, missing } = await dataState(db, context, {
    empty: noTotals ? ['authorities'] : [],
    noMatch,
  });
  return { page, facets, coverage, state, missing };
}

export default function Authorities({ loaderData }: Route.ComponentProps) {
  const { page, facets, coverage, state, missing } = loaderData;
  const noCounts = missing.length > 0;
  const noResults =
    !noCounts && facets.types.length === 0
      ? 'В класацията няма институции. '
      : 'Няма резултати за избраните филтри. ';
  const range = coverageRange(coverage.coverageEndYear);
  const sp = filledParams(useSearchParams()[0]);
  const filters = authorityListFilters(sp);
  const { sort } = filters;
  const noTotal = isTotalUnknown(state, {
    total: page.total,
    live: countedLive(filters),
    searched: hasSearchableTerms(filters.q ?? ''),
  });
  const nav = pageNav({
    base: sp,
    total: page.total,
    pageSize: PAGE_SIZE.authorities,
    nextCursor: page.nextCursor,
    prevCursor: page.prevCursor,
  });
  const startRank = leaderboardRankOffset(nav.page, PAGE_SIZE.authorities);
  const csvHref = `/authorities.csv${withParams(sp, { cursor: null, page: null })}`;
  const busy = useNavigation().state !== 'idle';

  const rail: FilterGroup[] = [
    {
      key: 'type',
      label: 'Вид институция',
      type: 'checkbox',
      selected: filters.types,
      options: noCounts
        ? Object.entries(AUTHORITY_TYPES).map(([value, label]) => ({ value, label, count: null }))
        : facets.types.map((t) => ({ value: t.value, label: t.label, count: t.count })),
    },
    buildSectorGroup(
      (noCounts && !facets.sectors.length ? ALL_SECTORS : facets.sectors).map((s) => ({
        value: s.value,
        label: s.label,
      })),
      filters.sectors,
    ),
    {
      key: 'year',
      label: 'Година',
      type: 'checkbox',
      selected: filters.years,
      options: yearOptions(coverage.coverageEndYear).map((y) => ({
        value: y,
        label: y,
      })),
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
  ]);

  const columns: Column<AuthorityListItem>[] = [
    { key: 'rank', header: '#', isRank: true, cell: (_r, i) => startRank + i + 1 },
    {
      key: 'name',
      header: 'Институция',
      isTitle: true,
      cell: (a) => (
        <>
          <Link to={`/authorities/${a.slug}`}>{a.name}</Link>
          {a.settlement && (
            <>
              <br />
              <span className="small muted">{a.settlement}</span>
            </>
          )}
        </>
      ),
    },
    {
      key: 'type',
      header: 'Вид',
      secondary: true,
      cell: (a) => (a.typeLabel ? <Chip>{a.typeLabel}</Chip> : null),
    },
    {
      key: 'spent',
      header: 'Стойност на договорите (€)',
      align: 'money',
      cell: (a) => moneyBare(a.spentEur),
    },
    { key: 'contracts', header: 'Договори', align: 'money', cell: (a) => count(a.contracts) },
    { key: 'avg', header: 'Средна стойност (€)', align: 'money', cell: (a) => moneyBare(a.avgEur) },
  ];

  return (
    <>
      <Breadcrumbs items={[{ label: 'Начало', to: '/' }, { label: 'Институции' }]} />
      <main id="main">
        <PageHeader
          kicker={`${noTotal ? '—' : count(page.total)} ${plural(page.total, 'възложител', 'възложители')}`}
          title="Институции"
          lede="Всяка институция, възложила поне един договор. Подреди ги по обща стойност на договорите, по брой договори или по средна стойност. Филтрите остават в адреса."
        />
        <div className="split">
          <FilterRail
            groups={groups}
            sort={sort}
            clearHref="/authorities"
            csvHref={csvHref}
            countScope="Общо в базата"
          />
          <section id="results" tabIndex={-1}>
            <ListControls
              base={sp}
              activeSort={sort}
              searchLabel="Търсене сред институциите"
              sorts={[
                { value: 'spent', label: 'обща стойност' },
                { value: 'count', label: 'договори' },
                { value: 'avg', label: 'средна' },
                { value: 'name', label: 'име' },
              ]}
              count={
                <>
                  Показани са <strong>{noTotal ? '—' : page.items.length}</strong> от{' '}
                  <strong>{noTotal ? '—' : count(page.total)}</strong>{' '}
                  {plural(page.total, 'намерена институция', 'намерени институции')}
                </>
              }
            />
            <DataStateNotice
              state={state}
              page="authorities"
              withoutSearch={`/authorities${searchHref(sp, '')}`}
            />
            <ActiveFilterNotes applied={applied} ignored={ignored} />
            {page.items.length === 0 ? (
              <p className="muted">
                {!noTotal && state !== 'empty' && noResults}
                <Link to="/authorities">Изчисти филтрите</Link>
              </p>
            ) : (
              <div aria-busy={busy || undefined}>
                <DataTable
                  columns={columns}
                  rows={page.items}
                  getKey={(a) => a.slug}
                  caption="Институции по стойност на договорите"
                />
              </div>
            )}
            {page.items.length > 0 && <Pagination nav={nav} pageSize={PAGE_SIZE.authorities} />}
            <Callout>
              <h2>Какво означава „стойност на договорите“?</h2>
              <p className="m-0">
                Сумата от стойностите (в евро) на всички договори на дадена институция за периода{' '}
                {range} — стойностите на сключените договори, а не извършени плащания. Видът на
                институцията (министерство, община, болница…) се определя по официални регистри, а
                където те не я посочват — по името ѝ и по вида в обявленията, затова е
                приблизителен. Виж <Link to="/methodology">методология</Link>.
              </p>
            </Callout>
          </section>
        </div>
      </main>
    </>
  );
}
