import { Link } from 'react-router';
import { coveredWeek, getDb, getWeeklyReport } from '@sigma/db';
import { shiftIsoWeek } from '@sigma/shared';
import type { Route } from './+types/week';
import { Breadcrumbs } from '../components/Breadcrumbs';
import { DataStateNotice } from '../components/DataStateNotice';
import { WeeklyReport, weekDates, weekName } from '../components/WeeklyReport';
import { cached } from '../lib/cache';
import { dataState } from '../lib/data-state';
import { seoMeta } from '../lib/meta';

export function meta({ matches, loaderData }: Route.MetaArgs) {
  const robots = { name: 'robots', content: 'noindex' };
  if (!loaderData) return [robots];
  const { week } = loaderData.report;
  return [
    ...seoMeta({
      matches,
      path: `/weeks/${week.iso}`,
      title: `${weekName(week)} — седмичен отчет — СИГМА`,
      description: `Договорите по обществени поръчки, подписани ${weekDates(week)}.`,
    }),
    robots,
  ];
}

export const headers = cached(21600);

export async function loader({ params, context }: Route.LoaderArgs) {
  const week = coveredWeek(params.iso);
  if (!week) throw new Response('Not Found', { status: 404 });
  const db = getDb(context.cloudflare.env);
  const report = await getWeeklyReport(db, week);
  if (!report.refreshedAt) context.markDegraded?.('data');
  const { state } = await dataState(db, context, {
    empty: !report.refreshedAt ? ['refresh-date'] : report.totals.contracts === 0 ? ['weeks'] : [],
  });
  const next = shiftIsoWeek(week, 1);
  return { report, state, next: next.monday <= report.today ? next : null };
}

export default function Week({ loaderData }: Route.ComponentProps) {
  const { report, state, next } = loaderData;
  const { previous } = report;
  return (
    <>
      <Breadcrumbs
        items={[
          { label: 'Начало', to: '/' },
          { label: 'Седмични отчети', to: '/weeks' },
          { label: weekName(report.week) },
        ]}
      />
      <main id="main">
        <DataStateNotice state={state} page="weeks" />
        <WeeklyReport report={report} />
        <nav className="week-nav" aria-label="Други седмици">
          {previous && <Link to={`/weeks/${previous.week.iso}`}>← {weekName(previous.week)}</Link>}
          <Link to="/weeks">Всички седмици</Link>
          {next && <Link to={`/weeks/${next.iso}`}>{weekName(next)} →</Link>}
        </nav>
      </main>
    </>
  );
}
