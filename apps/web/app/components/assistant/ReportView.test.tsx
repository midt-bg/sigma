// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { money } from '@sigma/shared';

import { bindReport, type ResolvedBlock } from '../../lib/assistant/report-schema';
import { ReportView } from './ReportView';

function draw(...blocks: ResolvedBlock[]) {
  const host = document.createElement('div');
  host.innerHTML = renderToStaticMarkup(
    <MemoryRouter>
      <ReportView
        report={{ title: 'Справка Тест', question: 'q', watermark: 'ai-generated', blocks }}
      />
    </MemoryRouter>,
  );
  return host;
}
const texts = (host: Element, selector: string) =>
  [...host.querySelectorAll(selector)].map((el) => el.textContent);
const PART = 'Показана е само част от редовете';

afterEach(() => vi.useRealTimers());

describe('every block of a report', () => {
  it('text and callout, without HTML', () => {
    const host = draw(
      { type: 'text', md: 'Ред с **ударение** <b>x</b>' },
      { type: 'callout', title: 'Внимание', md: '- точка' },
    );
    expect(host.querySelector('h3')!.textContent).toBe('Справка Тест');
    expect(host.querySelector('strong')!.textContent).toBe('ударение');
    expect(host.querySelector('b')).toBeNull();
    expect(host.querySelector('aside.callout')!.textContent).toBe('Вниманиеточка');
  });

  it('totals, each by its format', () => {
    const host = draw({
      type: 'totals',
      items: [
        { label: 'Стойност', value: 1_500_000, format: 'money' },
        { label: 'Дял', value: 0.25, format: 'percent' },
        { label: 'Дял', value: null, format: 'number' },
      ],
    });
    expect(texts(host, '.totals .cell')).toHaveLength(3);
    expect(host.textContent).toContain(money(1_500_000));
    expect(host.textContent).toContain('25');
    expect(host.textContent).toContain('—');
  });

  it('facts: euro only for euro, a year as a year', () => {
    const host = draw({
      type: 'facts',
      items: [
        { term: 'Стойност', value: 2_000_000, unit: 'eur' },
        { term: 'Година', value: 2024 },
        { term: 'Договори', value: 12_345 },
        { term: 'Средно', value: 2.5 },
        { term: 'Подписан', value: '2024-03-01', sub: 'дата' },
        { term: 'Подписан', value: null },
      ],
    });
    const rows = texts(host, '.row');
    expect(rows[0]).toContain(money(2_000_000));
    expect(rows[1]).toBe('Година2024');
    expect(rows[2]).toMatch(/^Договори12\s345$/);
    expect(rows[3]).toBe('Средно2,50');
    expect(rows[4]).toContain('2024');
    expect(rows[4]).not.toContain('2024-03-01');
    expect(rows[5]).toContain('—');
  });

  it('table, with links to the pages of the site', () => {
    const host = draw({
      type: 'table',
      truncated: true,
      columns: [
        {
          key: 'name',
          header: 'Възложител',
          format: 'text',
          link: { kind: 'authority', idCol: 'id' },
        },
        { key: 'won_eur', header: 'Стойност', format: 'money' },
        { key: 'n', header: 'Договори', format: 'number' },
      ],
      rows: [
        { cells: ['Община Тест', 5_000_000, 3], links: ['auth:000000001', null, null] },
        { cells: ['Община Проба', null, 1], links: ['3', null, null] },
      ],
    });
    expect(texts(host, 'th')).toEqual(
      expect.arrayContaining(['Възложител', 'Стойност', 'Договори']),
    );
    expect(
      [...host.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')]),
    ).toEqual([['Община Тест', '/authorities/000000001']]);
    expect(host.textContent).toContain(money(5_000_000));
    expect(host.textContent).toContain('Община Проба');
    expect(host.textContent).toContain(PART);
  });

  it('bars, in euro only when they are', () => {
    const points = [
      { label: 'Строителство', value: 4000 },
      { label: null, value: 1000 },
      { label: 'Отрицателно', value: -5 },
    ];
    const plain = draw({ type: 'bar', points, truncated: false });
    expect(texts(plain, '.rb-val')).toEqual(['4000', '1000', '-5']);
    expect(texts(plain, '.rb-name')).toEqual(['Строителство', '—', 'Отрицателно']);
    expect(
      [...plain.querySelectorAll<HTMLElement>('.rb-fill')].map((el) => el.style.width),
    ).toEqual(['100%', '25%', '0px']);
    expect(plain.querySelector('a')).toBeNull();
    expect(plain.textContent).not.toContain('€');
    expect(plain.textContent).not.toContain(PART);
    const euro = draw({ type: 'bar', points, unit: 'eur' });
    expect(texts(euro, '.rb-val')[0]).toBe(money(4000));
  });

  it('flows, one ribbon for a pair and every row in the table', () => {
    const host = draw({
      type: 'flows',
      edges: [
        { from: 'Община Тест', to: 'ТЕСТ ГРУП ЕООД', valueEur: 1000 },
        { from: 'Община Тест', to: 'ТЕСТ ГРУП ЕООД', valueEur: 500 },
        { from: 'Община Проба', to: 'ПРОБА ООД', valueEur: -10 },
      ],
    });
    expect(texts(host, 'path title')).toEqual([`Община Тест → ТЕСТ ГРУП ЕООД: ${money(1500)}`]);
    expect(host.querySelectorAll('tbody tr')).toHaveLength(3);
    expect(host.querySelector('a')).toBeNull();
    // Without links inside, the drawing itself takes the keyboard, to be scrolled.
    expect(host.querySelector('.flow-scroll')!.getAttribute('tabindex')).toBe('0');
    const nothing = draw({ type: 'flows', edges: [{ from: 'а', to: 'б', valueEur: 0 }] });
    expect(nothing.querySelector('svg')).toBeNull();
    expect(nothing.querySelectorAll('tbody tr')).toHaveLength(1);
  });

  it('a series is drawn when it is euro over whole periods in a row, and is always a table', () => {
    vi.useFakeTimers({ now: new Date('2026-06-15T00:00:00Z') });
    const series = (periods: (string | number)[], unit?: 'eur', value = 1000) =>
      draw({ type: 'timeseries', unit, points: periods.map((period) => ({ period, value })) });
    const years = series([2026, 2024, 2025], 'eur');
    expect(years.querySelector('svg')!.getAttribute('aria-label')).toContain('Справка Тест');
    expect(texts(years, 'tbody tr').map((row) => row!.slice(0, 4))).toEqual([
      '2024',
      '2025',
      '2026',
    ]);
    expect(years.querySelector('.line-partial'), 'the year still runs').not.toBeNull();
    expect(series(['2024-12', '2025-01'], 'eur').querySelector('svg')).not.toBeNull();
    for (const host of [
      series([2024, 2025]),
      series([2023, 2025], 'eur'),
      series([2024, 2024], 'eur'),
      series(['2024-12', '2025-02'], 'eur'),
      series(['2024-Q1', '2024-Q2'], 'eur'),
      series([2024, 2025], 'eur', -1),
      series([2024], 'eur'),
    ]) {
      expect(host.querySelector('svg')).toBeNull();
      expect(host.querySelector('table')).not.toBeNull();
    }
    expect(series([2024, 2025]).textContent).not.toContain('€');
  });

  it('says so when a block is empty', () => {
    const host = draw(
      { type: 'table', columns: [], rows: [] },
      { type: 'bar', points: [] },
      { type: 'flows', edges: [] },
      { type: 'timeseries', points: [] },
    );
    expect(texts(host, 'p.muted')).toHaveLength(4);
    expect(host.querySelector('table, svg, ul')).toBeNull();
  });
});

it('takes the unit from the name of the column', () => {
  const result = {
    handle: 'R1',
    columns: ['y', 'won_eur', 'contracts'],
    rows: [
      [2024, 10, 2],
      [2025, 20, 3],
    ],
  };
  const series = (valueCol: string) => {
    const bound = bindReport(
      {
        title: 'т',
        question: 'q',
        blocks: [
          { type: 'timeseries', resultId: 'R1', periodCol: 'y', valueCol },
          { type: 'bar', resultId: 'R1', labelCol: 'y', valueCol },
        ],
      },
      [result],
    );
    if (!bound.ok) throw new Error(bound.errors.join());
    return bound.report.blocks.map((block) => 'unit' in block && block.unit);
  };
  expect(series('won_eur')).toEqual(['eur', 'eur']);
  expect(series('contracts')).toEqual([false, false]);
});
