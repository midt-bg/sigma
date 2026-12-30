import { memo, type ReactNode } from 'react';
import { Link } from 'react-router';
import { buildSankey } from '@sigma/db';
import { date, money, monthYear } from '@sigma/shared';

import { entityHref, figure, formatCell } from '../../lib/assistant/render-format';
import type {
  EntityKind,
  ResolvedBlock,
  ResolvedReport,
  ResolvedRow,
  Unit,
} from '../../lib/assistant/report-schema';
import { DataTable } from '../DataTable';
import { FactsList } from '../FactsList';
import { RankedBars } from '../RankedBars';
import { SankeyDiagram } from '../SankeyDiagram';
import { TotalsStrip } from '../TotalsStrip';
import { TrendChart } from '../TrendChart';
import { Prose } from './Prose';

type Block<T extends ResolvedBlock['type']> = Extract<ResolvedBlock, { type: T }>;

const MAX_FLOWS = 50; // as many as the site's own drawing takes (/flows)

/** The ids of the site's own pages. A report can name the wrong column as the id, and that is no link. */
const IDS: Record<EntityKind, RegExp> = {
  authority: /^auth:/,
  company: /^(eik|name):/,
  contract: /^c:/,
};

/** A figure without a format: an amount when its column says so, else the number itself. A year is not grouped. */
function plain(value: string | number | null, unit?: Unit): string {
  if (typeof value !== 'number') return date(value);
  if (unit === 'eur') return money(value);
  return Number.isInteger(value) && Math.abs(value) < 10_000 ? String(value) : figure(value);
}

function TableBlock({ block, title }: { block: Block<'table'>; title: string }) {
  if (block.rows.length === 0) return <p className="muted">Няма редове по този въпрос.</p>;
  const words = block.columns.findIndex((column) => column.format === 'text');
  return (
    <DataTable
      caption={title}
      scrollable
      columns={block.columns.map(({ header, format, align, link }, i) => ({
        key: String(i),
        header,
        align:
          format === 'money'
            ? 'money'
            : format === 'number' || format === 'percent' || align === 'right'
              ? 'num'
              : undefined,
        isTitle: i === words,
        cell: (row: ResolvedRow) => {
          const text = formatCell(row.cells[i] ?? null, format);
          const id = row.links?.[i];
          return link && id && IDS[link.kind]?.test(id) ? (
            <Link to={entityHref(link.kind, id)}>{text}</Link>
          ) : (
            text
          );
        },
      }))}
      rows={block.rows}
      getKey={(_, i) => i}
    />
  );
}

function FlowsBlock({ block, title }: { block: Block<'flows'>; title: string }) {
  if (block.edges.length === 0) return <p className="muted">Няма потоци по този въпрос.</p>;
  // One ribbon for a pair, however many rows it has; nothing can be drawn for a negative sum.
  const pairs = new Map<string, { from: string; to: string; valueEur: number }>();
  for (const edge of block.edges) {
    const key = JSON.stringify([edge.from, edge.to]);
    pairs.set(key, { ...edge, valueEur: edge.valueEur + (pairs.get(key)?.valueEur ?? 0) });
  }
  const drawn = [...pairs.values()]
    .filter((pair) => pair.valueEur > 0)
    .sort((a, b) => b.valueEur - a.valueEur)
    .slice(0, MAX_FLOWS);
  const layout = buildSankey(
    drawn.map(({ from, to, valueEur }) => ({
      authority_id: from,
      authority_name: from,
      bidder_id: to,
      bidder_name: to,
      bidder_kind: 'company',
      won_eur: valueEur,
      contracts: 0,
    })),
  );
  return (
    <>
      {drawn.length > 0 && (
        <SankeyDiagram
          label={`Потоци: ${title}`}
          from="От"
          to="Към"
          layout={{
            ...layout,
            // A report has names and no ids here, so nothing in the drawing is a link or a count.
            nodes: layout.nodes.map((node) => ({ ...node, href: undefined })),
            ribbons: layout.ribbons.map((ribbon) => ({
              ...ribbon,
              title: `${ribbon.fromName} → ${ribbon.toName}: ${money(ribbon.valueEur)}`,
            })),
          }}
        />
      )}
      <DataTable
        caption={title}
        scrollable
        columns={[
          { key: 'from', header: 'От', isTitle: true, cell: (edge) => edge.from },
          { key: 'to', header: 'Към', cell: (edge) => edge.to },
          {
            key: 'value',
            header: 'Стойност',
            align: 'money',
            cell: (edge) => money(edge.valueEur),
          },
        ]}
        rows={block.edges}
        getKey={(_, i) => i}
      />
    </>
  );
}

/** The month or the year after this one. */
function following(period: string): string {
  if (period.length === 4) return String(Number(period) + 1).padStart(4, '0');
  const [year, month] = period.split('-').map(Number) as [number, number];
  return month === 12
    ? `${year + 1}-01`
    : `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}`;
}

function TimeseriesBlock({ block, title }: { block: Block<'timeseries'>; title: string }) {
  if (block.points.length === 0) return <p className="muted">Няма данни по периоди.</p>;
  const points = block.points
    .map(({ period, value }) => ({ period: String(period ?? '—'), value }))
    .sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : 0));
  // The site's chart is of sums in euro over whole periods in a row; anything else is only a table.
  const drawable =
    block.unit === 'eur' &&
    points.every(
      ({ period, value }, i) =>
        value >= 0 &&
        /^\d{4}(-(0[1-9]|1[0-2]))?$/.test(period) &&
        (i === 0 || period === following(points[i - 1]!.period)),
    );
  const now = new Date().toISOString();
  return (
    <>
      {drawable && (
        <TrendChart
          compact
          label={title}
          granularity={points[0]!.period.length === 4 ? 'year' : 'month'}
          points={points.map(({ period, value }) => ({
            period,
            valueEur: value,
            contracts: 0,
            partial: now.startsWith(period),
          }))}
        />
      )}
      <DataTable
        caption={title}
        scrollable
        columns={[
          {
            key: 'period',
            header: 'Период',
            isTitle: true,
            cell: ({ period }) => (/^\d{4}-\d{2}$/.test(period) ? monthYear(period) : date(period)),
          },
          {
            key: 'value',
            header: 'Стойност',
            align: block.unit === 'eur' ? 'money' : 'num',
            cell: ({ value }) => plain(value, block.unit),
          },
        ]}
        rows={points}
        getKey={(_, i) => i}
      />
    </>
  );
}

function BlockView({ block, title }: { block: ResolvedBlock; title: string }): ReactNode {
  switch (block.type) {
    case 'text':
      return <Prose text={block.md} />;
    case 'callout':
      return (
        <aside className="callout" aria-label={block.title}>
          <p>
            <strong>{block.title}</strong>
          </p>
          <Prose text={block.md} />
        </aside>
      );
    case 'totals':
      return (
        <TotalsStrip
          label={`Основни числа: ${title}`}
          totals={block.items.map((item) => ({
            label: item.label,
            num: formatCell(item.value, item.format),
          }))}
        />
      );
    case 'facts':
      return (
        <FactsList
          label={`Факти: ${title}`}
          rows={block.items.map((item) => ({ ...item, value: plain(item.value, item.unit) }))}
        />
      );
    case 'table':
      return <TableBlock block={block} title={title} />;
    case 'bar':
      return block.points.length === 0 ? (
        <p className="muted">Няма данни за сравнение.</p>
      ) : (
        <RankedBars
          items={block.points.map(({ label, value }) => ({
            name: label === null || label === '' ? '—' : String(label),
            spentEur: value,
            text: plain(value, block.unit),
          }))}
        />
      );
    case 'flows':
      return <FlowsBlock block={block} title={title} />;
    case 'timeseries':
      return <TimeseriesBlock block={block} title={title} />;
  }
}

/** A finished report, drawn with the components of the site's own pages. Every figure in it is from the server. */
export const ReportView = memo(function ReportView({ report }: { report: ResolvedReport }) {
  return (
    <section className="assistant-report" aria-label={`Справка: ${report.title}`}>
      <h3>{report.title}</h3>
      {report.blocks.map((block, i) => (
        <div key={i} className="assistant-block">
          <BlockView block={block} title={report.title} />
          {'truncated' in block && block.truncated && (
            <p className="small muted">
              Показана е само част от редовете: резултатът е по-голям от това, което асистентът може
              да вземе наведнъж.
            </p>
          )}
        </div>
      ))}
    </section>
  );
});
