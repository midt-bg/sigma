// @vitest-environment jsdom
/// <reference types="node" />
// What a row of the contracts and of the home page says when a record is not the usual one: a value that is missing,
// doubtful or only a ceiling, a consortium, a company without a confirmed number.
import { act, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRoutesStub, Outlet } from 'react-router';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { d1FromSqlite } from '@sigma/test-support';
import Contracts, { loader as contracts, meta as contractsMeta } from './contracts';
import Home, { loader as home, meta as homeMeta } from './home';
import { listDatabase } from './fixtures/lists';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sqlite = listDatabase({
  changes: `
    UPDATE contracts SET framework = 2 WHERE id = 'c:09';
    UPDATE contracts SET amount_eur = NULL, value_flag = 'value_suspect' WHERE id = 'c:03';
    UPDATE contracts SET value_flag = 'value_low' WHERE id = 'c:05';
    UPDATE bidders SET ownership_kind = 'state' WHERE id = 'eik:200000003';
    UPDATE bidders SET eik_valid = 0, eik_normalized = NULL WHERE id = 'eik:200000004';`,
});
// A refresh works the ceiling out of the published value.
sqlite.exec("UPDATE contracts SET signing_value_eur = 40000 WHERE id = 'c:09'");
const DB = d1FromSqlite(sqlite);
afterAll(() => sqlite.close());

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const text = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

async function render(url: string, page: { Component: unknown; loader: unknown }, site = {}) {
  const Component = page.Component as ComponentType<{ loaderData: unknown }>;
  const loaderData = await (page.loader as (args: unknown) => Promise<unknown>)({
    request: new Request(`https://example.test${url}`),
    context: { cloudflare: { env: { DB } } },
  });
  const Stub = createRoutesStub([
    {
      id: 'root',
      path: '/',
      Component: Outlet,
      HydrateFallback: () => null,
      loader: () => site,
      children: [
        { path: url.split('?')[0], Component: () => <Component loaderData={loaderData} /> },
      ],
    },
  ]);
  await act(async () => root.render(<Stub initialEntries={[url]} />));
}

describe('the contracts', () => {
  const show = (query: string) =>
    render(`/contracts${query}`, { Component: Contracts, loader: contracts });
  /** The row of the one contract with this procurement number and company. */
  const row = (unp: string, company: string) =>
    [...container.querySelectorAll('.contract-row')].find(
      (tr) => text(tr).includes(unp) && text(tr).includes(company),
    );
  const value = (unp: string, company: string) =>
    text(row(unp, company)?.querySelector('[data-label="Стойност (€)"]'));

  it('tell a missing value, a doubtful one and a ceiling from a usual one', async () => {
    await show('');
    expect(value('UNP-1', 'АЛФА')).toMatch(/^500?\sхил\.$/);
    expect(value('UNP-2', 'БЕТА')).toBe('данните се проверяват');
    expect(value('UNP-4', 'ГАМА')).toMatch(/^80\sхил\.⚠ — стойността в източника изглежда грешна$/);
    expect(value('UNP-1', 'СТРАНИ')).toMatch(/^таван 40\sхил\. — /);
    expect(text(container.querySelector('.list-controls .suspect'))).toMatch(
      /^\d с вероятно грешна или липсваща стойност$/,
    );
  });

  it('name a consortium, the parties to a framework agreement and money from the EU', async () => {
    await show('');
    expect(text(row('UNP-5', 'ДЕЛТА'))).toContain('обединение');
    expect(text(row('UNP-1', 'СТРАНИ'))).toContain('страни по рамково споразумение');
    expect(text(row('UNP-6', 'ВЕГА')?.querySelector('.eu'))).toBe('ЕС');
    expect(row('UNP-4', 'ГАМА')?.querySelector('.eu')).toBeNull();
  });

  it.each([
    ['?authority=100000001', 'Филтрирано по институция Община Тест', 3],
    ['?bidder=200000003', 'Филтрирано по компания ВЕГА ТЕСТ АД', 2],
    [
      '?authority=100000001&bidder=200000001',
      'Филтрирано по институция Община Тест и компания АЛФА ТЕСТ ЕООД',
      2,
    ],
    ['?authority=100000001&bidder=200000003', 'Филтрирано по институция и компания ·', 0],
    ['?bids=1', 'Показани са само договорите с една оферта', 3],
    ['?q=поръчка&q=друго', '„Търсене“ в адреса не се прилага', 9],
    ['?authority=100000001&authority=100000002', '„Институция“ в адреса не се прилага', 3],
    ['?bidder=200000003&bidder=200000001', '„Компания“ в адреса не се прилага', 2],
    ['?sort=value-asc', 'Договорите с вероятно грешна стойност (⚠) са в края на тази подредба', 9],
    ['?sort=date-desc', 'Договорите с дата на сключване в бъдещето — грешка в източника', 9],
  ])('say what narrows the list: %s', async (query, words, rows) => {
    await show(query);
    expect(text(container.querySelector('#results'))).toContain(words);
    if (rows !== null) expect(container.querySelectorAll('.contract-row')).toHaveLength(rows);
  });
});

describe('the home page', () => {
  const show = (site = {}) => render('/', { Component: Home, loader: home }, site);

  it('says of a company what it is and whether its number is confirmed', async () => {
    await show();
    const companies = [
      ...container.querySelectorAll('section[aria-labelledby="top-bene"] tbody tr'),
    ].map(text);
    const of = (name: string) => companies.find((company) => company.includes(name));
    expect(of('АЛФА')).toContain('ЕИК 200000001');
    expect(of('ВЕГА')).toContain('държавно');
    expect(of('ГАМА')).toContain('непотвърден ЕИК');
    expect(of('ДЕЛТА')).toContain('обединение');
  });

  it('leads to the budget site only when it has an address', async () => {
    await show();
    expect(container.querySelector('#budget')).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await show({ budgetUrl: 'https://budget.example.test' });
    expect(container.querySelector('a[href="https://budget.example.test"]')?.textContent).toContain(
      'Отвори СИГМА Бюджет',
    );
  });
});

it('gives each page its own title', () => {
  expect(contractsMeta({ matches: [] } as never)).toContainEqual({ title: 'Договори — СИГМА' });
  expect(JSON.stringify(homeMeta({ matches: [] } as never))).toContain('Платформа за прозрачност');
});
