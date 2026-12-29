import type { ReactNode } from 'react';
import { Link } from 'react-router';
import {
  WEEK_CLOSE_DAYS,
  WEEK_MIN_OFFER_SAMPLE,
  weekFinalFrom,
  type ValueVerdict,
  type WeekStatus,
  type WeekSum,
  type WeeklyReport as Report,
  type WeekSummary,
  type WeekTopAuthority,
  type WeekTopContract,
} from '@sigma/db';
import {
  count,
  date,
  longDate,
  money,
  pct,
  plural,
  signedMoney,
  signedPct,
  type IsoWeek,
} from '@sigma/shared';
import { DataTable, type Column } from './DataTable';
import { PageHeader } from './PageHeader';
import { TotalsStrip } from './TotalsStrip';
import { Callout, Section, ShareBar } from './ui';
import { REPLACED_BADGE, UNVERIFIED_HINT } from '../lib/contractValue';

// Everything a weekly report shows, for the page /weeks/:iso and for the file of scripts/weekly-report.mjs alike.

export const WEEK_STATUS: Record<WeekStatus, string> = {
  running: 'тече',
  filling: 'още се допълва',
  final: 'приключила',
  unknown: 'не може да се каже',
};

export const weekName = (week: IsoWeek) => `Седмица ${week.week}, ${week.year}`;
export const weekDates = (week: IsoWeek) => `${date(week.monday)} – ${date(week.sunday)}`;

/** A sum over contracts none of which has a value is not zero, it is not there. */
export const weekMoney = (sum: WeekSum) =>
  sum.contracts > 0 && sum.priced === 0 ? '—' : money(sum.valueEur);

const contractsWord = (n: number) => plural(n, 'договор', 'договора');
const WEEKDAYS = ['Понеделник', 'Вторник', 'Сряда', 'Четвъртък', 'Петък', 'Събота', 'Неделя'];
const NO_DIVISION = 'Без CPV раздел';

// The verdicts of the methodology (§2) but for the first and the last two: a value is there and is summed, with a
// remark. The words are those of the methodology and of the contract's own page.
const REMARKS: [ValueVerdict, string, string][] = [
  ['value_low', 'Вероятно грешна стойност', 'в сумата — както е подадена'],
  ['value_suspect', 'Заменена с прогнозната', 'в сумата — с прогнозната стойност на процедурата'],
  ['annex_suspect', 'Съмнителен анекс', 'в сумата — стойността при сключване'],
  ['annex_total_suspect', 'Двойно отчетена текуща стойност', 'в сумата — стойността при сключване'],
  ['review', 'За проверка', 'в сумата — както е подадена'],
];

const ROW_REMARK: Record<string, string> = {
  value_low: UNVERIFIED_HINT,
  value_suspect: REPLACED_BADGE,
  annex_suspect: 'съмнителен анекс',
  annex_total_suspect: 'двойно отчетена текуща стойност',
  review: 'за проверка',
};

export function DataDates({
  asOf,
  refreshedAt,
}: {
  asOf: string | null;
  refreshedAt: string | null;
}) {
  return (
    <p className="small muted">
      Последен договор в базата: {date(asOf)} · данни обновени на: {date(refreshedAt)}
    </p>
  );
}

function StatusNote({ report }: { report: Report }) {
  const { week, counted, status, totals, asOf, refreshedAt } = report;
  const quiet = totals.contracts === 0;
  // longDate ends with the full stop of „г.“, so a sentence that ends with a date adds none.
  const text: Record<WeekStatus, ReactNode> = {
    running: (
      <>
        Седмицата свършва на {longDate(week.sunday)}
        {quiet ? ' и в данните още няма договори от нея.' : ''} Участват договорите с дата до{' '}
        {longDate(counted.through)} включително. Числата ще се променят.
      </>
    ),
    filling: (
      <>
        {quiet
          ? 'В данните още няма договори от тази седмица, но това не значи, че не са сключвани. '
          : 'Числата още могат да се увеличат. '}
        Обявлението за сключен договор се публикува до {WEEK_CLOSE_DAYS} дни след подписването,
        затова смятаме седмицата за приключила чак при обновяване на данните на или след{' '}
        {longDate(weekFinalFrom(week))} Последното е от {longDate(refreshedAt)}
        {asOf && asOf >= week.nextMonday ? '' : ', а данните още не стигат след края ѝ.'}
      </>
    ),
    final: (
      <>
        {quiet
          ? 'В данните няма нито един договор, подписан през тази седмица. '
          : 'Списъкът с договори е пълен, доколкото обявленията са публикувани в срок. '}
        Данните са обновени повече от {WEEK_CLOSE_DAYS} дни след края ѝ, когато срокът за
        публикуване е изтекъл.{!quiet && ' Стойността на договор може да се промени с анекс.'}
      </>
    ),
    unknown: (
      <>
        Липсва датата, на която данните са обновени, затова не може да се каже дали договорите от
        седмицата са пълни.{quiet && ' В базата в момента няма договори от нея.'}
      </>
    ),
  };
  const title: Record<WeekStatus, string> = {
    running: 'Седмицата още тече',
    filling: quiet ? 'Данните още идват' : 'Седмицата още се допълва',
    final: quiet ? 'Няма договори през тази седмица' : 'Седмицата е приключила',
    unknown: 'Не може да се каже дали седмицата е приключила',
  };
  return (
    <Callout
      title={title[status]}
      titleAs="h2"
      variant={status === 'final' ? undefined : 'warning'}
    >
      <p className="m-0">{text[status]}</p>
    </Callout>
  );
}

function Values({ totals }: { totals: Report['totals'] }) {
  const { verdicts } = totals;
  const rows = [
    { name: 'Без забележка', n: verdicts.ok, sum: 'в сумата' },
    ...REMARKS.map(([key, name, sum]) => ({ name, n: verdicts[key], sum })),
    { name: 'Без стойност', n: verdicts.missing, sum: 'не влиза в сумата' },
    {
      name: 'Рамкови споразумения',
      n: verdicts.framework,
      sum: 'стойността е таван и не влиза в сумата',
    },
  ].filter((row) => row.n > 0);
  return (
    <DataTable
      caption="Договорите по това как е отчетена стойността им"
      columns={[
        { key: 'name', header: 'Стойност', isTitle: true, cell: (r) => r.name },
        { key: 'n', header: 'Договори', align: 'num', cell: (r) => count(r.n) },
        { key: 'sum', header: 'Как влиза', cell: (r) => r.sum },
      ]}
      rows={rows}
      getKey={(r) => r.name}
    />
  );
}

function Offers({ offers }: { offers: Report['totals']['offers'] }) {
  const { single, known, unknown } = offers;
  const sample = `${count(single)} от ${count(known)} ${contractsWord(known)} с известен брой оферти`;
  return (
    <>
      {known >= WEEK_MIN_OFFER_SAMPLE ? (
        <p>
          <strong>{pct(single / known)}</strong> — {sample}.
        </p>
      ) : (
        <p>
          <strong>{known === 0 ? 'Няма договори с известен брой оферти.' : `${sample}.`}</strong> Не
          показваме процент, защото договорите с известен брой оферти са под {WEEK_MIN_OFFER_SAMPLE}{' '}
          и един договор би го променил твърде много.
        </p>
      )}
      <p>
        С неизвестен брой оферти: {count(unknown)} {contractsWord(unknown)}. Те не влизат в дела.
      </p>
    </>
  );
}

function Comparison({ report, previous }: { report: Report; previous: WeekSummary }) {
  const { week, counted, status, totals } = report;
  const comparable = totals.priced > 0 && previous.priced > 0;
  const rows: WeekSummary[] = [{ week, counted, status, ...totals }, previous];
  return (
    <>
      <DataTable
        caption="Договорена стойност през седмицата и през предходната"
        columns={[
          { key: 'week', header: 'Седмица', isTitle: true, cell: (r) => weekName(r.week) },
          { key: 'value', header: 'Договорена стойност', align: 'money', cell: weekMoney },
          {
            key: 'priced',
            header: 'Договори със стойност',
            align: 'num',
            cell: (r) => count(r.priced),
          },
          { key: 'status', header: 'Състояние', cell: (r) => WEEK_STATUS[r.status] },
        ]}
        rows={rows}
        getKey={(r) => r.week.iso}
      />
      {comparable && (
        <p className="week-note">
          Разлика: {signedMoney(totals.valueEur - previous.valueEur)}
          {'\u00a0'}€
          {previous.valueEur > 0 &&
            ` (${signedPct((totals.valueEur - previous.valueEur) / previous.valueEur)})`}
          . Един голям договор може да обясни цялата разлика.
        </p>
      )}
      {previous.counted.from > previous.week.monday && (
        <p className="week-note">
          В {weekName(previous.week).toLowerCase()} участват само дните от{' '}
          {longDate(previous.counted.from)} нататък, с които започват отчетите.
        </p>
      )}
      {status !== 'final' && (
        <p className="week-note">
          <strong>Внимание:</strong> {weekName(week).toLowerCase()} още може да се допълни със
          закъснели договори, затова сравнението не е окончателно.
        </p>
      )}
    </>
  );
}

/** The rows and their sum as a last row, so a reader can see that the parts make the whole. */
type Part = WeekSum & {
  name: string;
  note?: string;
  total?: true;
  /** A day that is not counted: it has no numbers, not even zeros. */
  uncounted?: boolean;
};

function partColumns(header: string, whole: WeekSum): Column<Part>[] {
  const strong = (row: Part, text: string) => (row.total ? <strong>{text}</strong> : text);
  return [
    {
      key: 'name',
      header,
      isTitle: true,
      cell: (r) => (
        <>
          {strong(r, r.name)}
          {r.note && <span className="small muted"> {r.note}</span>}
        </>
      ),
    },
    {
      key: 'contracts',
      header: 'Договори',
      align: 'num',
      cell: (r) => (r.uncounted ? '—' : strong(r, count(r.contracts))),
    },
    {
      key: 'value',
      header: 'Договорена стойност',
      align: 'money',
      cell: (r) => (r.uncounted ? '—' : strong(r, weekMoney(r))),
    },
    {
      key: 'share',
      header: 'Дял от стойността',
      align: 'num',
      secondary: true,
      cell: (r) => (
        <ShareBar ratio={whole.valueEur > 0 && !r.uncounted ? r.valueEur / whole.valueEur : null} />
      ),
    },
  ];
}

const contractColumns: Column<WeekTopContract>[] = [
  { key: 'rank', header: '#', isRank: true, cell: (_r, i) => i + 1 },
  {
    key: 'subject',
    header: 'Договор',
    isTitle: true,
    cell: (r) => <Link to={`/contracts/${r.slug}`}>{r.subject}</Link>,
  },
  {
    key: 'authority',
    header: 'Възложител',
    cell: (r) => <Link to={`/authorities/${r.authoritySlug}`}>{r.authorityName}</Link>,
  },
  {
    key: 'bidder',
    header: 'Изпълнител',
    cell: (r) => <Link to={`/companies/${r.bidderSlug}`}>{r.bidderName}</Link>,
  },
  {
    key: 'offers',
    header: 'Оферти',
    align: 'num',
    cell: (r) => (r.offers === null ? 'неизвестен брой' : count(r.offers)),
  },
  {
    key: 'value',
    header: 'Договорена стойност',
    align: 'money',
    cell: (r) => (
      <>
        {money(r.valueEur)}
        {ROW_REMARK[r.verdict] && <span className="week-remark">{ROW_REMARK[r.verdict]}</span>}
      </>
    ),
  },
];

const authorityColumns: Column<WeekTopAuthority>[] = [
  { key: 'rank', header: '#', isRank: true, cell: (_r, i) => i + 1 },
  {
    key: 'name',
    header: 'Възложител',
    isTitle: true,
    cell: (r) => <Link to={`/authorities/${r.slug}`}>{r.name}</Link>,
  },
  { key: 'contracts', header: 'Договори', align: 'num', cell: (r) => count(r.contracts) },
  {
    key: 'value',
    header: 'Договорена стойност',
    align: 'money',
    cell: (r) => money(r.valueEur),
  },
];

export function WeeklyReport({ report }: { report: Report }) {
  const { week, counted, totals, previous } = report;
  const { verdicts } = totals;
  const remarked = REMARKS.reduce((n, [key]) => n + verdicts[key], 0);
  const whole: Part = { ...totals, name: 'Общо', total: true };
  return (
    <>
      <PageHeader
        kicker="Седмичен отчет"
        title={weekName(week)}
        lede={`Договорите по обществени поръчки, подписани от ${longDate(counted.from)} до ${longDate(counted.through)} включително.`}
      />
      <StatusNote report={report} />
      <DataDates {...report} />

      {totals.contracts > 0 && (
        <>
          <TotalsStrip
            label="Седмицата накратко"
            totals={[
              { num: weekMoney(totals), label: 'договорена стойност' },
              { num: count(totals.priced), label: `${contractsWord(totals.priced)} със стойност` },
              {
                num: count(verdicts.missing),
                label: `${contractsWord(verdicts.missing)} без стойност`,
              },
              { num: count(remarked), label: `${contractsWord(remarked)} със съмнителна стойност` },
            ]}
          />

          <Section
            id="values"
            title="Как е сметната стойността"
            hint={`Договорената стойност е сборът на ${count(totals.priced)} ${contractsWord(totals.priced)} със стойност в евро, от общо ${count(totals.contracts)}. За всеки влиза последната му известна стойност, с анексите. Договорите със съмнителна стойност също са в сбора, с числото, посочено за групата им.`}
          >
            <Values totals={totals} />
            <p className="small muted week-note">
              Правилата са същите като в целия сайт:{' '}
              <Link to="/methodology#value-flags">отбелязани стойности</Link>.
            </p>
          </Section>

          <Section
            id="contracts"
            title="Най-големи договори"
            hint="До 10 договора по стойността, с която влизат в сбора. Участват всички договори със стойност, и отбелязаните като съмнителни; договорите без стойност и рамковите споразумения не участват."
          >
            {report.topContracts.length > 0 ? (
              <DataTable
                caption="Най-големи договори през седмицата"
                columns={contractColumns}
                rows={report.topContracts}
                getKey={(r) => r.slug}
              />
            ) : (
              <p>Нито един договор от седмицата няма стойност.</p>
            )}
          </Section>

          <Section
            id="authorities"
            title="Най-големи възложители"
            hint="До 10 възложители по сбора на договорите им със стойност през седмицата. Съвместна поръчка се брои само при водещия възложител."
          >
            {report.topAuthorities.length > 0 ? (
              <DataTable
                caption="Най-големи възложители през седмицата"
                columns={authorityColumns}
                rows={report.topAuthorities}
                getKey={(r) => r.slug}
              />
            ) : (
              <p>Нито един договор от седмицата няма стойност.</p>
            )}
          </Section>

          <Section
            id="offers"
            title="Договори с една оферта"
            hint="Договорите с точно една оферта като дял от договорите, за които е публикуван броят на офертите."
          >
            <Offers offers={totals.offers} />
          </Section>

          <Section
            id="days"
            title="По дни"
            hint="По датата на подписване. Броят е на всички договори, стойността — на тези със стойност."
          >
            <DataTable
              caption="Договорена стойност по дни"
              columns={partColumns('Ден', totals)}
              rows={[
                ...report.days.map((day, i) => {
                  const early = day.date < counted.from;
                  const late = day.date > counted.through;
                  const why = early
                    ? ', преди началото на отчетите — не участва'
                    : late
                      ? ', предстои — не участва'
                      : '';
                  return {
                    ...day,
                    name: WEEKDAYS[i]!,
                    note: `${date(day.date)}${why}`,
                    uncounted: early || late,
                  };
                }),
                whole,
              ]}
              getKey={(r) => r.name}
            />
          </Section>

          <Section
            id="sectors"
            title="По сектори"
            hint="Секторът е разделът на CPV кода на поръчката. Договорите без раздел са на отделен ред, за да се връзва сборът."
          >
            <DataTable
              caption="Договорена стойност по сектори"
              columns={partColumns('Сектор', totals)}
              rows={[
                ...report.sectors.map((s) => ({
                  ...s,
                  name: s.sector?.label ?? (s.division ? `CPV раздел ${s.division}` : NO_DIVISION),
                })),
                whole,
              ]}
              getKey={(r) => r.name}
            />
          </Section>
        </>
      )}

      {previous && (
        <Section id="previous" title="Спрямо предходната седмица">
          <Comparison report={report} previous={previous} />
        </Section>
      )}
    </>
  );
}
