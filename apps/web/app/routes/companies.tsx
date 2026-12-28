import { Link, useNavigation, useSearchParams } from 'react-router';
import {
  count,
  hasSearchableTerms,
  money,
  moneyBare,
  parseConsortiumMembers,
  plural,
} from '@sigma/shared';
import { countedLive, getCompanyFacets, listCompanies, getDb } from '@sigma/db';
import type { CompanyListItem } from '@sigma/api-contract';
import type { Route } from './+types/companies';
import { Breadcrumbs } from '../components/Breadcrumbs';
import { PageHeader } from '../components/PageHeader';
import { DataStateNotice } from '../components/DataStateNotice';
import { ActiveFilterNotes } from '../components/ActiveFilterNotes';
import { FilterRail, type FilterGroup } from '../components/FilterRail';
import { ListControls } from '../components/ListControls';
import { Pagination } from '../components/Pagination';
import { DataTable, type Column } from '../components/DataTable';
import { Callout, Chip, OwnershipChip } from '../components/ui';
import {
  ALL_SECTORS,
  buildSectorGroup,
  COMPANY_COUNT_BUCKETS,
  companyListFilters,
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
import { getCoverageMeta, yearOptions } from '../lib/coverage';
import { seoMeta } from '../lib/meta';

export function meta({ matches }: Route.MetaArgs) {
  return seoMeta({
    matches,
    path: '/companies',
    title: 'Компании — СИГМА',
    description: 'Всяка компания, спечелила поне един договор по обществена поръчка.',
  });
}

export const headers = cached(1800);

export async function loader({ request, context }: Route.LoaderArgs) {
  const sp = filledParams(new URL(request.url).searchParams);
  const params = {
    ...companyListFilters(sp),
    cursor: sp.get('cursor'),
    pageSize: PAGE_SIZE.companies,
  };
  const db = getDb(context.cloudflare.env);
  const [page, facets, coverage] = await Promise.all([
    listCompanies(db, params),
    getCompanyFacets(db),
    getCoverageMeta(db),
  ]);
  const noTotals = facets.kinds.every((kind) => kind.count === 0);
  // A list read from the totals finds nothing while they are missing, whether its search works or not.
  const noMatch =
    page.total === 0 && hasSearchableTerms(params.q ?? '') && (!noTotals || countedLive(params));
  const { state, missing } = await dataState(db, context, {
    empty: noTotals ? ['companies'] : [],
    noMatch,
  });
  return { page, facets, coverage, state, missing };
}

function subtitle(c: CompanyListItem) {
  const place = c.settlement ? ` · ${c.settlement}` : '';
  if (c.isConsortium) {
    const parsed = parseConsortiumMembers(c.name);
    const members = parsed?.kind === 'list' ? parsed.members.length : null;
    return members ? `${members} участника${place}` : `обединение${place}`;
  }
  return `${c.hasEik && c.eik ? `ЕИК ${c.eik}` : 'без ЕИК'}${place}`;
}

export default function Companies({ loaderData }: Route.ComponentProps) {
  const { page, facets, coverage, state, missing } = loaderData;
  const noCounts = missing.length > 0;
  const noResults =
    !noCounts && facets.kinds.every((kind) => kind.count === 0)
      ? 'Няма договор със сумирана стойност, затова списъкът е празен. '
      : 'Няма резултати за избраните филтри. ';
  const sp = filledParams(useSearchParams()[0]);
  const filters = companyListFilters(sp);
  const { sort } = filters;
  const noTotal = isTotalUnknown(state, {
    total: page.total,
    live: countedLive(filters),
    searched: hasSearchableTerms(filters.q ?? ''),
  });
  const nav = pageNav({
    base: sp,
    total: page.total,
    pageSize: PAGE_SIZE.companies,
    nextCursor: page.nextCursor,
    prevCursor: page.prevCursor,
  });
  const startRank = leaderboardRankOffset(nav.page, PAGE_SIZE.companies);
  const csvHref = `/companies.csv${withParams(sp, { cursor: null, page: null })}`;
  const busy = useNavigation().state !== 'idle';

  const rail: FilterGroup[] = [
    buildSectorGroup(
      (noCounts && !facets.sectors.length ? ALL_SECTORS : facets.sectors).map((s) => ({
        value: s.value,
        label: s.label,
      })),
      filters.sectors,
    ),
    {
      key: 'kind',
      label: 'Вид субект',
      type: 'checkbox',
      selected: filters.kinds,
      options: facets.kinds.map((k) => ({
        value: k.value,
        label: k.label,
        count: noCounts ? null : k.count,
      })),
    },
    {
      key: 'count',
      label: 'Брой договори',
      type: 'radio',
      selected: filters.countBucket ? [filters.countBucket] : [],
      options: [...COMPANY_COUNT_BUCKETS],
    },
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
        { value: 'eu', label: 'Само договори с финансиране от ЕС' },
        { value: 'national', label: 'Само без финансиране от ЕС' },
      ],
    },
  ];
  // The rail as the list applies it, and what the address asks for that the rail would not show.
  const { groups, applied, ignored } = activeFilters(sp, rail, [
    { key: 'q', label: 'Търсене', selected: filters.q },
  ]);

  const columns: Column<CompanyListItem>[] = [
    { key: 'rank', header: '#', isRank: true, cell: (_r, i) => startRank + i + 1 },
    {
      key: 'name',
      header: 'Компания',
      isTitle: true,
      cell: (c) => (
        <>
          <Link to={`/companies/${c.slug}`}>{c.displayName}</Link>
          <br />
          <span className="small muted">{subtitle(c)}</span>
        </>
      ),
    },
    {
      key: 'type',
      header: 'Вид',
      secondary: true,
      cell: (c) => (
        <>
          <Chip>
            {c.isConsortium ? 'съвместни изпълнители' : c.hasEik ? 'дружество' : 'участник'}
          </Chip>
          {!c.isConsortium && !c.hasEik && (
            <>
              {' '}
              <Chip>без ЕИК</Chip>
            </>
          )}
          {c.ownershipKind && (
            <>
              {' '}
              <OwnershipChip kind={c.ownershipKind} />
            </>
          )}
        </>
      ),
    },
    { key: 'won', header: 'Спечелено (€)', align: 'money', cell: (c) => moneyBare(c.wonEur) },
    { key: 'contracts', header: 'Договори', align: 'money', cell: (c) => count(c.contracts) },
    { key: 'authorities', header: 'Институции', align: 'money', cell: (c) => count(c.authorities) },
  ];

  return (
    <>
      <Breadcrumbs items={[{ label: 'Начало', to: '/' }, { label: 'Компании' }]} />
      <main id="main">
        <PageHeader
          kicker={`${noTotal ? '—' : count(page.total)} ${plural(page.total, 'изпълнител', 'изпълнители')}`}
          title="Компании"
          lede="Всяка компания, която е спечелила поне един договор по обществена поръчка. По подразбиране е подреден по общата стойност на спечелените договори."
        />
        <div className="split">
          <FilterRail
            groups={groups}
            sort={sort}
            clearHref="/companies"
            csvHref={csvHref}
            countScope="Общо в базата"
          />
          <section id="results" tabIndex={-1}>
            <ListControls
              base={sp}
              activeSort={sort}
              searchLabel="Търсене сред компаниите"
              sorts={[
                { value: 'won', label: 'спечелено' },
                { value: 'count', label: 'договори' },
                { value: 'authorities', label: 'институции' },
                { value: 'name', label: 'име' },
              ]}
              count={
                <>
                  Показани са <strong>{noTotal ? '—' : page.items.length}</strong> от{' '}
                  <strong>{noTotal ? '—' : count(page.total)}</strong>{' '}
                  {plural(page.total, 'намерена компания', 'намерени компании')}
                </>
              }
            />
            <DataStateNotice
              state={state}
              page="companies"
              withoutSearch={`/companies${searchHref(sp, '')}`}
            />
            <ActiveFilterNotes applied={applied} ignored={ignored} />
            {page.items.length === 0 ? (
              <p className="muted">
                {!noTotal && state !== 'empty' && noResults}
                <Link to="/companies">Изчисти филтрите</Link>
              </p>
            ) : (
              <div aria-busy={busy || undefined}>
                <DataTable
                  columns={columns}
                  rows={page.items}
                  getKey={(c) => c.slug}
                  caption="Компании по спечелено"
                />
              </div>
            )}
            {page.items.length > 0 && <Pagination nav={nav} pageSize={PAGE_SIZE.companies} />}
            <Callout>
              <h2>Какво означава „спечелено“?</h2>
              <p className="m-0">
                Сборът от стойностите (в евро) на договорите, по които компанията е изпълнител.
                Когато договорът е възложен на обединение (ДЗЗД/консорциум), цялата сума се води на
                обединението като един изпълнител; разбивка по членове ще добавим след свързване с
                Търговския регистър.
              </p>
            </Callout>
          </section>
        </div>
      </main>
    </>
  );
}
