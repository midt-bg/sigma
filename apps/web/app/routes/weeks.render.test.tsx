// @vitest-environment jsdom
/// <reference types="node" />
// /weeks and /weeks/:iso over a real database: a full week, a quiet one, one whose data still comes and one that
// is not a week at all.
import type { DatabaseSync } from 'node:sqlite';
import type { ComponentType } from 'react';
import { renderToString } from 'react-dom/server';
import { createRoutesStub } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { d1FromSqlite } from '@sigma/test-support';
import Week, { headers as weekHeaders, loader as weekLoader, meta as weekMeta } from './week';
import Weeks, { headers as weeksHeaders, loader as weeksLoader, meta as weeksMeta } from './weeks';
import { loader as sitemap } from './sitemap-pages';
import { weeklyFile } from '../lib/weekly-file';
import { emptyDatabase, listDatabase } from './fixtures/lists';

const markDegraded = vi.fn();
let sqlite: DatabaseSync;
let page: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2024-12-29T12:00:00Z') });
  markDegraded.mockClear();
  page = document.createElement('div');
});
afterEach(() => {
  vi.useRealTimers();
  sqlite?.close();
});

/** Contracts of 2024-W40 (30 September to 6 October), `known` of them with a number of offers. */
const contracts = (known: number, unknown = 1) =>
  Array.from(
    { length: known + unknown },
    (
      _,
      i,
    ) => `INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, bids_received, value_flag, amount_eur)
      VALUES ('c:w${i}', 't:${1 + (i % 7)}', 'eik:200000001', 1, 'EUR', '2024-10-0${1 + (i % 3)}',
              ${i < known ? 1 + (i % 4 ? 1 : 0) : 'NULL'}, 'ok', ${1000 * (i + 1)});`,
  ).join('\n');
const dates = (asOf: string, refreshedAt: string) =>
  `INSERT INTO home_totals (id, contracts, value_eur, authorities, bidders, suspect, as_of, refreshed_at)
   VALUES (1, 1, 1, 1, 1, 0, '${asOf}', '2024-12-29 09:00:00');
   INSERT INTO data_freshness (source, as_of, rows, refreshed_at) VALUES ('eop', '${asOf}', 1, '${refreshedAt}');`;
const FRESH = dates('2024-12-28', '2024-12-29 04:00:00');
const database = (changes: string) => listDatabase({ refreshed: false, changes });

async function open(path: string, db: DatabaseSync) {
  sqlite = db;
  const iso = path.split('/')[2];
  const args = {
    params: { iso },
    request: new Request(`https://example.test${path}`),
    context: { cloudflare: { env: { DB: d1FromSqlite(db) } }, markDegraded },
  };
  const loaderData = iso
    ? await weekLoader(args as unknown as Parameters<typeof weekLoader>[0])
    : await weeksLoader(args as unknown as Parameters<typeof weeksLoader>[0]);
  const Component = (iso ? Week : Weeks) as ComponentType<{ loaderData: unknown }>;
  const Stub = createRoutesStub([
    { path: iso ? '/weeks/:iso' : path, Component: () => <Component loaderData={loaderData} /> },
  ]);
  page.innerHTML = renderToString(<Stub initialEntries={[path]} />);
  // „… г.“ at the end of a sentence already has its full stop.
  expect(clean(page.textContent)).not.toMatch(/\.\s?\./);
  return loaderData;
}
const clean = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
const text = (selector = 'main') => clean(page.querySelector(selector)?.textContent);
const section = (id: string) =>
  clean(page.querySelector(`#${id}`)?.closest('section')?.textContent);
const headings = () => [...page.querySelectorAll('h2')].map((h) => clean(h.textContent));
const cells = (id: string) =>
  [...page.querySelector(`#${id}`)!.closest('section')!.querySelectorAll('tbody tr')].map((row) =>
    [...row.querySelectorAll('td')].map((cell) => clean(cell.textContent)),
  );
const hrefs = (id: string) =>
  [...page.querySelector(`#${id}`)!.closest('section')!.querySelectorAll('a')].map((a) =>
    a.getAttribute('href'),
  );

describe('/weeks/:iso', () => {
  it('shows a finished week whole', async () => {
    await open(
      '/weeks/2024-W40',
      database(`${contracts(20)} ${FRESH}
        UPDATE contracts SET value_flag = 'value_suspect' WHERE id = 'c:w20';
        UPDATE contracts SET value_flag = 'value_low' WHERE id = 'c:w0';
        UPDATE contracts SET amount_eur = NULL WHERE id = 'c:w1';
        UPDATE contracts SET amount_eur = NULL, framework = 2 WHERE id = 'c:w2';`),
    );
    expect(text('h1')).toBe('Седмица 40, 2024');
    expect(headings()).toEqual([
      'Седмицата е приключила',
      'Как е сметната стойността',
      'Най-големи договори',
      'Най-големи възложители',
      'Договори с една оферта',
      'По дни',
      'По сектори',
      'Спрямо предходната седмица',
    ]);
    // 1 + … + 21 thousand without the two that have no value.
    expect([...page.querySelectorAll('.totals .cell')].map((c) => clean(c.textContent))).toEqual([
      'договорена стойност226 хил. €',
      'договора със стойност19',
      'договор без стойност1',
      'договора със съмнителна стойност2',
    ]);
    expect(cells('values')).toEqual([
      ['Без забележка', '17', 'в сумата'],
      ['Вероятно грешна стойност', '1', 'в сумата — както е подадена'],
      ['Заменена с прогнозната', '1', 'в сумата — с прогнозната стойност на процедурата'],
      ['Без стойност', '1', 'не влиза в сумата'],
      ['Рамкови споразумения', '1', 'стойността е таван и не влиза в сумата'],
    ]);
    expect(section('offers')).toContain('25% — 5 от 20 договора с известен брой оферти.');
    expect(section('offers')).toContain('С неизвестен брой оферти: 1 договор.');
    expect(cells('contracts')).toHaveLength(10);
    expect(cells('contracts')[0]).toEqual([
      '1',
      'Поръчка 7',
      'Служба Тест',
      'АЛФА ТЕСТ ЕООД',
      'неизвестен брой',
      '21 хил. €заменена с прогнозната',
    ]);
    expect(hrefs('contracts').slice(0, 3)).toEqual([
      '/contracts/w20',
      '/authorities/100000007',
      '/companies/200000001',
    ]);
    expect(cells('authorities')).toHaveLength(7);
    expect(cells('days')).toHaveLength(8);
    expect(cells('days')[0]!.slice(0, 3)).toEqual(['Понеделник 30.09.2024', '0', '0 €']);
    for (const id of ['days', 'sectors'])
      expect(cells(id).at(-1)!.slice(0, 3)).toEqual(['Общо', '21', '226 хил. €']);
    expect(cells('sectors').map((row) => row[0])).toContain('Без CPV раздел');
    expect(text()).toContain(
      'Последен договор в базата: 28.12.2024 · данни обновени на: 29.12.2024',
    );
    expect(text()).not.toMatch(/изкуствен интелект|Внимание/);
    for (const id of ['days', 'sectors', 'authorities', 'contracts'])
      expect(section(id)).toContain('Договорена стойност');
    expect([...page.querySelectorAll('.week-nav a')].map((a) => a.getAttribute('href'))).toEqual([
      '/weeks/2024-W39',
      '/weeks',
      '/weeks/2024-W41',
    ]);
    expect(markDegraded).not.toHaveBeenCalled();
  });

  it('gives no percentage below 20 contracts with a known number of offers', async () => {
    await open('/weeks/2024-W40', database(`${contracts(19, 2)} ${FRESH}`));
    expect(section('offers')).not.toContain('%');
    expect(section('offers')).toContain('5 от 19 договора с известен брой оферти.');
    expect(section('offers')).toContain('под 20');
    expect(section('offers')).toContain('С неизвестен брой оферти: 2 договора.');
  });

  it('says there were no contracts only when the week is final', async () => {
    await open('/weeks/2024-W45', database(FRESH));
    expect(headings()).toEqual(['Няма договори през тази седмица', 'Спрямо предходната седмица']);
    expect(text('.callout')).toContain('нито един договор');
    expect(page.querySelector('.callout.warning, .totals')).toBeNull();
    expect(section('previous')).not.toContain('%');
    expect(markDegraded).not.toHaveBeenCalled();
  });

  it('says the data is still coming for a week refreshed too early', async () => {
    await open('/weeks/2024-W50', database(FRESH));
    expect(headings()[0]).toBe('Данните още идват');
    expect(text('.callout')).toContain('на или след 15 януари 2025 г.');
    expect(text('.callout')).toContain('Последното е от 29 декември 2024 г.');
    expect(section('previous')).toContain('Внимание: седмица 50, 2024 още може да се допълни');
  });

  it('is not finished by a contract of its Sunday, and says so beside the comparison', async () => {
    const at = (id: string, day: string, eur: string) =>
      `INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, value_flag, amount_eur)
       VALUES ('c:${id}', 't:1', 'eik:200000001', 1, 'EUR', '${day}', 'ok', ${eur});`;
    await open(
      '/weeks/2024-W50',
      database(`${at('a', '2024-12-15', '3000')} ${at('b', '2024-12-08', '2000')}
        ${dates('2024-12-15', '2024-12-16 04:00:00')}`),
    );
    expect(headings()[0]).toBe('Седмицата още се допълва');
    expect(text('.callout')).toContain('данните още не стигат след края ѝ');
    expect(cells('previous')).toEqual([
      ['Седмица 50, 2024', '3 хил. €', '1', 'още се допълва'],
      ['Седмица 49, 2024', '2 хил. €', '1', 'още се допълва'],
    ]);
    expect(section('previous')).toContain('Разлика: +1 хил. € (+50%).');
    expect(section('previous')).toContain('Внимание');
  });

  it.each([
    ['0', 'Разлика: +3 хил. €.', '0 €'],
    ['NULL', null, '—'],
  ])('gives no percentage against a week worth %s', async (eur, difference, shown) => {
    await open(
      '/weeks/2024-W40',
      database(`${FRESH}
        INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, value_flag, amount_eur) VALUES
          ('c:a', 't:1', 'eik:200000001', 1, 'EUR', '2024-10-01', 'ok', 3000),
          ('c:b', 't:1', 'eik:200000001', 1, 'EUR', '2024-09-24', 'ok', ${eur});`),
    );
    expect(cells('previous')[1]![1]).toBe(shown);
    expect(section('previous')).not.toContain('%');
    if (difference) expect(section('previous')).toContain(difference);
    else expect(section('previous')).not.toContain('Разлика');
  });

  it('marks the days to come in the running week and has no later week to go to', async () => {
    vi.setSystemTime(Date.parse('2024-12-25T12:00:00Z'));
    await open(
      '/weeks/2024-W52',
      database(`${FRESH}
        INSERT INTO contracts (id, tender_id, bidder_id, amount, currency, signed_at, value_flag, amount_eur)
        VALUES ('c:a', 't:7', 'eik:200000001', 1, 'EUR', '2024-12-23', 'ok', NULL);`),
    );
    expect(headings()[0]).toBe('Седмицата още тече');
    expect(cells('days').map((row) => row[0]!.includes('предстои'))).toEqual([
      ...[false, false, false, true, true, true, true],
      false,
    ]);
    // One contract without a value is not a week worth nothing.
    expect(cells('days')[0]!.slice(1, 3)).toEqual(['1', '—']);
    // A day to come has no numbers, not a zero.
    expect(cells('days')[2]).toEqual(['Сряда 25.12.2024', '0', '0 €', '—']);
    expect(cells('days')[3]).toEqual([
      'Четвъртък 26.12.2024, предстои — не участва',
      ...['—', '—', '—'],
    ]);
    expect(text('.lede')).toContain('от 23 декември 2024 г. до 25 декември 2024 г. включително');
    expect(text('.callout')).toContain(
      'Седмицата свършва на 29 декември 2024 г. Участват договорите с дата до 25 декември 2024 г.',
    );
    expect(section('contracts')).toContain('Нито един договор от седмицата няма стойност.');
    expect(section('authorities')).toContain('Нито един договор от седмицата няма стойност.');
    expect(section('offers')).toContain('Няма договори с известен брой оферти.');
    expect(page.querySelectorAll('.week-nav a')).toHaveLength(2);
  });

  it('opens over an empty database and one without the date of a refresh', async () => {
    await open('/weeks/2024-W40', emptyDatabase());
    expect(text('[role="status"]')).toContain('Базата е празна');
    expect(headings()[0]).toBe('Не може да се каже дали седмицата е приключила');
    expect(markDegraded).toHaveBeenCalledWith('data');
    sqlite.close();

    await open('/weeks/2024-W40', database(contracts(3)));
    expect(text('[role="status"]')).toContain('Датата, на която данните са обновени, липсва');
    expect(text('.totals')).toContain('10 хил. €');
    expect(section('previous')).toContain('Внимание');
  });

  it.each(['2024-W00', '2024-W54', '2024-W53', '2019-W52', '2025-W02', 'абв'])(
    'answers 404 for %s',
    async (iso) => {
      const refused = await open(`/weeks/${iso}`, emptyDatabase()).catch((error) => error);
      expect(refused).toBeInstanceOf(Response);
      expect(refused.status).toBe(404);
    },
  );

  it('becomes a file whose links lead to the site', async () => {
    const { report } = (await open('/weeks/2024-W40', database(`${contracts(1)} ${FRESH}`))) as {
      report: Parameters<typeof weeklyFile>[0];
    };
    const html = weeklyFile(report, { css: 'a > b {}', site: 'https://example.test' });
    expect(html).toMatch(/^<!DOCTYPE html>\n<html lang="bg">/);
    expect(html).toContain('<style>a > b {}</style>');
    expect(html).toContain('href="https://example.test/contracts/w0"');
    expect(html).not.toContain('href="/');
  });

  it('begins the series at 2020-W01, with nothing before it', async () => {
    await open('/weeks/2020-W01', database(FRESH));
    expect(page.querySelector('#previous')).toBeNull();
    expect(page.querySelector('.week-nav a')!.getAttribute('href')).toBe('/weeks');
    sqlite.close();

    const at = (id: string, day: string) => `INSERT INTO contracts
      (id, tender_id, bidder_id, amount, currency, signed_at, value_flag, amount_eur)
      VALUES ('c:${id}', 't:1', 'eik:200000001', 1, 'EUR', '${day}', 'ok', 5000);`;
    await open(
      '/weeks/2020-W01',
      database(`${FRESH} ${at('a', '2019-12-31')} ${at('b', '2020-01-02')}`),
    );
    expect(cells('days').map((row) => row.slice(0, 3))).toEqual([
      ['Понеделник 30.12.2019, преди началото на отчетите — не участва', '—', '—'],
      ['Вторник 31.12.2019, преди началото на отчетите — не участва', '—', '—'],
      ['Сряда 01.01.2020', '0', '0 €'],
      ['Четвъртък 02.01.2020', '1', '5 хил. €'],
      ['Петък 03.01.2020', '0', '0 €'],
      ['Събота 04.01.2020', '0', '0 €'],
      ['Неделя 05.01.2020', '0', '0 €'],
      ['Общо', '1', '5 хил. €'],
    ]);
    expect(text('.lede')).toContain('от 1 януари 2020 г. до 5 януари 2020 г. включително');
    sqlite.close();

    await open('/weeks/2020-W02', database(FRESH));
    expect(section('previous')).toContain(
      'В седмица 1, 2020 участват само дните от 1 януари 2020 г. нататък',
    );
  });
});

describe.each(['/weeks', '/weeks/2024-W45'])('the notice about the data on %s', (path) => {
  const notice = () => text('[role="status"]');
  const MISSING = 'Датата, на която данните са обновени, липсва';
  const freshness = `INSERT INTO data_freshness (source, as_of, rows, refreshed_at)
    VALUES ('eop', '2024-12-28', 1, '2024-12-29 04:00:00');`;
  const totals = `INSERT INTO home_totals (id, contracts, value_eur, authorities, bidders, suspect, as_of, refreshed_at)
    VALUES (1, 1, 1, 1, 1, 0, '2024-12-28', '2024-12-29 09:00:00');`;
  // None of the weeks shown has a contract, so both pages have a reason to look further.
  const quiet = `UPDATE contracts SET signed_at = '2021-03-01';`;

  it.each([
    ['with contracts in the last weeks', contracts(1)],
    ['with none', quiet],
  ])('shows the date without home_totals and does not miss it, %s', async (_, changes) => {
    await open(path, database(`${freshness} ${changes}`));
    expect(page.querySelector('[role="status"]')).toBeNull();
    expect(text()).toContain('данни обновени на: 29.12.2024');
    expect(markDegraded).not.toHaveBeenCalled();
  });

  it.each([
    ['home_totals has one', totals],
    ['no contract has a value', 'UPDATE contracts SET amount_eur = NULL;'],
    ['nothing else is there', ''],
  ])('says the date is missing when data_freshness has none, also if %s', async (_, changes) => {
    await open(path, database(changes));
    expect(notice()).toContain(MISSING);
    expect(text()).toContain('данни обновени на: —');
    expect(markDegraded).toHaveBeenCalledWith('data');
  });

  it('still tells an empty database, with a date or without', async () => {
    for (const changes of ['', freshness]) {
      const db = emptyDatabase();
      if (changes) db.exec(changes);
      await open(path, db);
      expect(notice()).toContain('Базата е празна');
      if (!changes) db.close();
    }
  });

  it.each([
    ['without a date', ''],
    ['with one', `${freshness} ${quiet}`],
  ])('still tells that the check failed, %s', async (_, changes) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The check is the only one that reads the search index.
    await open(path, database(`${changes} DROP TABLE search_index;`));
    warn.mockRestore();
    expect(notice()).toContain('Не успяхме да проверим дали данните са налични');
    expect(markDegraded).toHaveBeenCalledWith('data');
  });
});

describe('/weeks', () => {
  it('lists the last weeks with their sums and links every week of the series', async () => {
    await open('/weeks', database(`${contracts(20)} ${FRESH}`));
    expect(cells('recent')).toHaveLength(26);
    expect(cells('recent')[0]).toEqual([
      'Седмица 52, 2024',
      '23.12.2024 – 29.12.2024',
      '0',
      '0',
      '0 €',
      'тече',
    ]);
    expect(cells('recent')[12]).toEqual([
      'Седмица 40, 2024',
      '30.09.2024 – 06.10.2024',
      '21',
      '21',
      '231 хил. €',
      'приключила',
    ]);
    expect(hrefs('recent')[12]).toBe('/weeks/2024-W40');
    expect([...page.querySelectorAll('h3')].map((h) => h.textContent)).toEqual([
      ...['2024', '2023', '2022', '2021', '2020'],
    ]);
    const all = hrefs('all');
    expect(all).toHaveLength(4 * 52 + 53);
    expect([all[0], all[51], all.at(-1)]).toEqual([
      '/weeks/2024-W01',
      '/weeks/2024-W52',
      '/weeks/2020-W53',
    ]);
    expect(markDegraded).not.toHaveBeenCalled();
  });

  it('says so when the database is empty', async () => {
    await open('/weeks', emptyDatabase());
    expect(text('[role="status"]')).toContain('Базата е празна');
    expect(cells('recent')).toHaveLength(26);
    expect(markDegraded).toHaveBeenCalledWith('data');
  });
});

describe('the addresses', () => {
  it('are kept from search engines and at the edge for a refresh interval', async () => {
    const loaderData = await open('/weeks/2024-W40', database(FRESH));
    const matches = [{ id: 'root', data: { origin: 'https://example.test' } }];
    const week = weekMeta({ matches, loaderData } as unknown as Parameters<typeof weekMeta>[0]);
    const weeks = weeksMeta({ matches } as unknown as Parameters<typeof weeksMeta>[0]);
    const missing = weekMeta({ matches } as unknown as Parameters<typeof weekMeta>[0]);
    for (const meta of [week, weeks, missing])
      expect(meta).toContainEqual({ name: 'robots', content: 'noindex' });
    expect(week).toContainEqual({ title: 'Седмица 40, 2024 — седмичен отчет — СИГМА' });
    for (const headers of [weekHeaders, weeksHeaders])
      expect(headers()['Cache-Control']).toContain('s-maxage=21600');
    const xml = await sitemap({
      request: new Request('https://example.test/sitemap-pages.xml'),
    } as Parameters<typeof sitemap>[0]).text();
    expect(xml).not.toContain('/weeks');
  });
});
