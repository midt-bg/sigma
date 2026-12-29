import { Link } from 'react-router';
import { WEEK_CLOSE_DAYS, coveredWeeks, getDb, getRecentWeeks, type WeekSummary } from '@sigma/db';
import { count, todayIso } from '@sigma/shared';
import type { Route } from './+types/weeks';
import { Breadcrumbs } from '../components/Breadcrumbs';
import { DataStateNotice } from '../components/DataStateNotice';
import { DataTable, type Column } from '../components/DataTable';
import { PageHeader } from '../components/PageHeader';
import { DataDates, WEEK_STATUS, weekDates, weekMoney, weekName } from '../components/WeeklyReport';
import { Section } from '../components/ui';
import { cached } from '../lib/cache';
import { dataState } from '../lib/data-state';
import { seoMeta } from '../lib/meta';

export function meta({ matches }: Route.MetaArgs) {
  return [
    ...seoMeta({
      matches,
      path: '/weeks',
      title: 'Седмични отчети — СИГМА',
      description: 'Договорите по обществени поръчки, седмица по седмица.',
    }),
    { name: 'robots', content: 'noindex' },
  ];
}

export const headers = cached(21600);

export async function loader({ context }: Route.LoaderArgs) {
  const db = getDb(context.cloudflare.env);
  const today = todayIso();
  const recent = await getRecentWeeks(db, today);
  if (!recent.refreshedAt) context.markDegraded?.('data');
  const { state } = await dataState(db, context, {
    empty: !recent.refreshedAt
      ? ['refresh-date']
      : recent.weeks.every((week) => week.contracts === 0)
        ? ['weeks']
        : [],
  });
  const years = new Map<number, { iso: string; week: number }[]>();
  for (const { iso, year, week } of coveredWeeks(today))
    years.set(year, [{ iso, week }, ...(years.get(year) ?? [])]);
  return { recent, state, years: [...years] };
}

const columns: Column<WeekSummary>[] = [
  {
    key: 'week',
    header: 'Седмица',
    isTitle: true,
    cell: (r) => <Link to={`/weeks/${r.week.iso}`}>{weekName(r.week)}</Link>,
  },
  { key: 'dates', header: 'Дати', cell: (r) => weekDates(r.week) },
  { key: 'contracts', header: 'Договори', align: 'num', cell: (r) => count(r.contracts) },
  {
    key: 'priced',
    header: 'От тях със стойност',
    align: 'num',
    cell: (r) => count(r.priced),
  },
  { key: 'value', header: 'Договорена стойност', align: 'money', cell: weekMoney },
  { key: 'status', header: 'Състояние', cell: (r) => WEEK_STATUS[r.status] },
];

export default function Weeks({ loaderData }: Route.ComponentProps) {
  const { recent, state, years } = loaderData;
  return (
    <>
      <Breadcrumbs items={[{ label: 'Начало', to: '/' }, { label: 'Седмични отчети' }]} />
      <main id="main">
        <PageHeader
          kicker="Седмични отчети"
          title="Обществените поръчки по седмици"
          lede="Колко договора са подписани всяка седмица и за каква стойност, кои са най-големите и кои възложители стоят зад тях."
        />
        <DataStateNotice state={state} page="weeks" />
        <DataDates {...recent} />

        <Section
          id="recent"
          title="Последните седмици"
          hint={`Седмицата е от понеделник до неделя, по датата на подписване. Участват договорите от 1 януари 2020\u00a0г. до днес; по-ранна или бъдеща дата не влиза. Договорената стойност е сборът на договорите със стойност. Обявлението за договор се публикува до ${WEEK_CLOSE_DAYS} дни след подписването, затова последните седмици още се допълват.`}
        >
          <DataTable
            caption="Договори и договорена стойност по седмици"
            columns={columns}
            rows={recent.weeks}
            getKey={(r) => r.week.iso}
          />
        </Section>

        <Section id="all" title="Всички седмици">
          {years.map(([year, weeks]) => (
            <div key={year}>
              <h3 id={`year-${year}`}>{year}</h3>
              <ol className="week-list" aria-labelledby={`year-${year}`}>
                {weeks.map(({ iso, week }) => (
                  <li key={iso}>
                    <Link to={`/weeks/${iso}`} aria-label={`Седмица ${week}, ${year}`}>
                      {week}
                    </Link>
                  </li>
                ))}
              </ol>
            </div>
          ))}
        </Section>
      </main>
    </>
  );
}
