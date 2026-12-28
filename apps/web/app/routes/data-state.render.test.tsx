// @vitest-environment jsdom
/// <reference types="node" />
// A page without its numbers says why: an empty database, contracts whose totals or search index are not there yet,
// a check that failed, or filters nothing matches. Whatever it says, the rest of the page stays where it is.
import type { DatabaseSync } from 'node:sqlite';
import { act, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRoutesStub } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { d1FromSqlite } from '@sigma/test-support';
import Authorities, { loader as authorities } from './authorities';
import Companies, { loader as companies } from './companies';
import Contracts, { loader as contracts } from './contracts';
import Home, { loader as home } from './home';
import Methodology, { loader as methodology } from './methodology';
import { emptyDatabase, listDatabase } from './fixtures/lists';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const pages: Record<string, { Component: unknown; loader: unknown }> = {
  '/': { Component: Home, loader: home },
  '/contracts': { Component: Contracts, loader: contracts },
  '/companies': { Component: Companies, loader: companies },
  '/authorities': { Component: Authorities, loader: authorities },
  '/methodology': { Component: Methodology, loader: methodology },
};
const CHECK = 'EXISTS (SELECT 1 FROM contracts)';
const UNPRICED = 'UPDATE contracts SET amount_eur = NULL';

let container: HTMLDivElement;
let root: Root;
let sqlite: DatabaseSync;
const markDegraded = vi.fn();
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  markDegraded.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  sqlite.close();
  vi.restoreAllMocks();
});

/** Renders the address over `database`; answers how many times the page asked what the database holds. */
async function render(url: string, database: DatabaseSync, { checkFails = false } = {}) {
  sqlite = database;
  const DB = d1FromSqlite(database);
  const prepare = DB.prepare.bind(DB);
  let checks = 0;
  DB.prepare = (sql) => {
    if (sql.includes(CHECK)) {
      checks += 1;
      if (checkFails) throw new Error('synthetic failure');
    }
    return prepare(sql);
  };
  const path = url.split('?')[0]!;
  const Component = pages[path]!.Component as ComponentType<{ loaderData: unknown }>;
  const loaderData = await (pages[path]!.loader as (args: unknown) => Promise<unknown>)({
    request: new Request(`https://example.test${url}`),
    context: { cloudflare: { env: { DB } }, markDegraded },
  });
  const Stub = createRoutesStub([{ path, Component: () => <Component loaderData={loaderData} /> }]);
  await act(async () => root.render(<Stub initialEntries={[url]} />));
  return checks;
}

const text = (selector: string) =>
  container.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim() ?? null;
const notice = () => text('main .callout[role="status"]');
const totals = () =>
  [...container.querySelectorAll('.totals dd')].map((dd) => dd.textContent!.replace(/\s/g, ' '));
const hrefs = () => [...container.querySelectorAll('main a')].map((a) => a.getAttribute('href'));
const rows = () => container.querySelectorAll('#results tbody tr').length;
const headings = () => [...container.querySelectorAll('h2')].map((h) => h.id);

const EMPTY = 'Базата е празна';
const UNKNOWN = 'Не успяхме да проверим';
const NO_MATCH = 'Няма резултати за избраните филтри.';

describe('the methodology', () => {
  const page = () => text('main') ?? container.textContent!.replace(/\s+/g, ' ');
  const MISSING_SECTORS = 'Броят на разделите липсва или се обновява в момента.';
  const MISSING_TOTALS = 'Обобщените числа липсват или се обновяват в момента.';

  it.each([
    ['no contract with a CPV code', "UPDATE tenders SET cpv_code = ''"],
    ['no contract with a value', UNPRICED],
  ])('writes the zero divisions of %s', async (_, changes) => {
    await render('/methodology', listDatabase({ changes }));
    expect(page()).toContain('налични са 0 раздела на CPV.');
    expect(page()).toContain('9 договора и обособени позиции');
    expect(markDegraded).not.toHaveBeenCalled();
  });

  it('says that the divisions are missing while a contract would make one', async () => {
    const database = listDatabase();
    database.exec('DELETE FROM sector_totals');
    await render('/methodology', database);
    expect(page()).toContain(MISSING_SECTORS);
    expect(page()).toContain('9 договора и обособени позиции');
    expect(markDegraded).toHaveBeenCalledWith('data');
  });

  it('says that the totals are missing when they have no row', async () => {
    const database = listDatabase();
    database.exec('DELETE FROM home_totals');
    await render('/methodology', database);
    expect(page()).toContain(MISSING_TOTALS);
    expect(page()).toMatch(/налични са всичките [1-9]\d* раздела на CPV\./);
    expect(markDegraded).toHaveBeenCalledWith('data');
  });

  it.each([
    ['contracts', ['—', '7', '5', '2,9 млн. €']],
    ['authorities', ['9', '—', '5', '2,9 млн. €']],
    ['bidders', ['9', '7', '—', '2,9 млн. €']],
    ['value_eur', ['9', '7', '5', '—']],
  ])('marks only the number that is missing: %s', async (column, [held, bodies, won, value]) => {
    const database = listDatabase();
    database.exec(`UPDATE home_totals SET ${column} = 0`);
    await render('/methodology', database);
    expect(page()).toContain(
      `${held} договора и обособени позиции, ${bodies} институции, ${won} компании, общо ${value}`,
    );
    expect(page()).toContain('Числата с „—“ липсват или се обновяват в момента.');
    expect(markDegraded).toHaveBeenCalledWith('data');
  });
});

describe('the home page', () => {
  const SECTIONS = ['find-yours', 'top-bene', 'single-offer', 'analytics', 'how'];
  const LINKS = [
    '/authorities',
    '/companies',
    '/contracts?bids=1&sort=date-desc',
    '/contracts?bids=1&sort=value-desc',
    '/analytics',
    '/methodology',
  ];

  it('keeps the search and every working block while the totals are missing', async () => {
    await render('/', listDatabase({ refreshed: false }));
    expect(notice()).toContain('Обобщените числа и класациите липсват или се обновяват');
    expect(notice()).not.toContain(EMPTY);
    expect(container.querySelector('.hero-panel [role="combobox"], .hero-panel input')).not.toBe(
      null,
    );
    expect(headings()).toEqual(SECTIONS);
    expect(hrefs()).toEqual(expect.arrayContaining(LINKS));
    // Read from the contracts themselves, so they are there.
    expect(hrefs().filter((href) => /^\/contracts\/[^?]/.test(href ?? ''))).toHaveLength(6);
    expect(text('.so-portion-cap')).toContain('3 от 9 договора');
    // Missing, not zero.
    expect(totals()).toEqual(['—', '—', '—', '—']);
    expect(markDegraded).toHaveBeenCalledWith('data');
  });

  it('keeps the rankings that are there when only the totals row is missing', async () => {
    const database = listDatabase();
    database.exec('DELETE FROM home_totals');
    await render('/', database);
    expect(notice()).toContain('липсват или се обновяват');
    expect(hrefs()).toEqual(
      expect.arrayContaining(['/companies/200000001', '/authorities/100000001']),
    );
  });

  it.each([
    ['contracts', ['—', '2,9 млн.', '7', '5']],
    ['value_eur', ['9', '—', '7', '5']],
    ['authorities', ['9', '2,9 млн.', '—', '5']],
    ['bidders', ['9', '2,9 млн.', '7', '—']],
  ])('marks only the number that is missing: %s', async (column, shown) => {
    const database = listDatabase();
    database.exec(`UPDATE home_totals SET ${column} = 0`);
    await render('/', database);
    expect(totals()).toEqual(shown);
    expect(notice()).toContain('липсват или се обновяват');
    expect(markDegraded).toHaveBeenCalledWith('data');
  });

  it.each([
    ['company_totals', 1],
    ['authority_totals', 2],
  ])('does not call a ranking empty while %s is missing', async (table, rankings) => {
    const database = listDatabase();
    database.exec(`DELETE FROM ${table}`);
    await render('/', database);
    expect(notice()).toContain('липсват или се обновяват');
    expect(totals()).toEqual(['9', '2,9 млн.', '7', '5']);
    const page = container.textContent!;
    expect(page.split('Класацията липсва или се обновява').length - 1).toBe(rankings);
    expect(page).not.toContain('Няма данни за този изглед');
    expect(markDegraded).toHaveBeenCalledWith('data');
  });

  it('shows the zeros of contracts without a value as they are', async () => {
    await render('/', listDatabase({ changes: UNPRICED }));
    expect(notice()).toBeNull();
    expect(totals()).toEqual(['9', '0', '0', '0']);
    expect(container.textContent).toContain('Няма данни за този изглед');
    expect(markDegraded).not.toHaveBeenCalled();
  });

  it('shows a total of zero that the values do add up to', async () => {
    const changes = `UPDATE contracts SET amount_eur = 0;
      UPDATE contracts SET amount_eur = 100 WHERE id = (SELECT MIN(id) FROM contracts);
      UPDATE contracts SET amount_eur = -100 WHERE id = (SELECT MAX(id) FROM contracts)`;
    await render('/', listDatabase({ changes }));
    expect(notice()).toBeNull();
    expect(totals().slice(0, 2)).toEqual(['9', '0']);
    expect(markDegraded).not.toHaveBeenCalled();
  });

  it('marks the missing total of values that are not above zero', async () => {
    const database = listDatabase({ refreshed: false });
    database.exec('UPDATE contracts SET amount_eur = -100');
    await render('/', database);
    expect(totals()).toEqual(['—', '—', '—', '—']);
  });

  it('shows the zeros of a database confirmed to be empty', async () => {
    await render('/', emptyDatabase());
    expect(notice()).toContain(EMPTY);
    expect(totals()).toEqual(['0', '0', '0', '0']);
    expect(headings()).toEqual(SECTIONS);
    expect(hrefs()).toEqual(expect.arrayContaining(['/authorities', '/companies', '/analytics']));
    expect(markDegraded).toHaveBeenCalledWith('data');
  });

  it('stands when the check fails, and does not call the database empty', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await render('/', listDatabase({ refreshed: false }), { checkFails: true });
    expect(notice()).toContain(UNKNOWN);
    expect(totals()).toEqual(['—', '—', '—', '—']);
    expect(headings()).toEqual(SECTIONS);
    expect(warn).toHaveBeenCalled();
    expect(markDegraded).toHaveBeenCalledWith('data');
  });

  it('asks nothing more when the totals are there', async () => {
    expect(await render('/', listDatabase())).toBe(0);
    expect(notice()).toBeNull();
    expect(totals()[0]).toBe('9');
    expect(markDegraded).not.toHaveBeenCalled();
  });
});

const q = encodeURIComponent('алфа');
const nothing = encodeURIComponent('несъществуващо');

describe.each([
  ['/companies', 'Обобщението по компании липсва', ['Дружество—', 'Обединение—']],
  ['/authorities', 'Обобщението по институции липсва', ['община—', 'болница—']],
])('%s', (path, missing, options) => {
  it('lists what it can still read from the contracts under the notice', async () => {
    await render(`${path}?sector=45`, listDatabase({ refreshed: false }));
    expect(notice()).toContain(missing);
    expect(rows()).toBe(3);
    expect(text('main .kicker')).toMatch(/^3 /);
    expect(text('.list-controls')).toContain('Показани са 3 от 3');
  });

  it.each(['', `?q=${q}`, '?kind=company&type=община'])(
    'says the totals are missing and claims no zero: %s',
    async (query) => {
      await render(`${path}${query}`, listDatabase({ refreshed: false }));
      expect(notice()).toContain(missing);
      expect(hrefs()).toContain('/contracts');
      expect(text('main .kicker')).toMatch(/^—/);
      expect(text('.list-controls')).toContain('Показани са — от —');
      expect(text('#results')).not.toContain(NO_MATCH);
      const labels = [...container.querySelectorAll('.filter-group label.check')].map((label) =>
        label.textContent!.replace(/\s+/g, ' ').trim(),
      );
      expect(labels).toEqual(expect.arrayContaining(options));
      expect(labels.length).toBeGreaterThan(20);
      expect(markDegraded).toHaveBeenCalledWith('data');
    },
  );
});

describe.each([
  ['/companies', 'Дружество'],
  ['/authorities', 'община'],
])('%s: a zero that is one', (path, option) => {
  const options = () =>
    [...container.querySelectorAll('.filter-group label.check')].map((label) =>
      label.textContent!.replace(/\s+/g, ' ').trim(),
    );

  it('is the list after a refresh of contracts without a value', async () => {
    await render(path, listDatabase({ changes: UNPRICED }));
    expect(notice()).toBeNull();
    expect(text('main .kicker')).toMatch(/^0 /);
    expect(text('.list-controls')).toContain('Показани са 0 от 0');
    expect(text('#results')).toContain('В класацията няма');
    expect(options()).not.toContain(`${option}—`);
    expect(markDegraded).not.toHaveBeenCalled();
  });

  it('is the count of the contracts themselves while the totals are missing', async () => {
    await render(`${path}?year=1999`, listDatabase({ refreshed: false }));
    expect(text('main .kicker')).toMatch(/^0 /);
    expect(text('.list-controls')).toContain('Показани са 0 от 0');
    expect(text('#results')).toContain(NO_MATCH);
    // What was not counted stays unknown.
    expect(options()).toContain(`${option}—`);
    expect(notice()).toContain('липсва или се обновява');
    expect(markDegraded).toHaveBeenCalledWith('data');
  });

  it('is that count also when the check fails, unless a search is in it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const database = () => listDatabase({ refreshed: false });
    await render(`${path}?year=1999`, database(), { checkFails: true });
    expect(text('main .kicker')).toMatch(/^0 /);
    sqlite.close();
    await render(`${path}?year=1999&q=${q}`, database(), { checkFails: true });
    expect(text('main .kicker')).toMatch(/^—/);
  });

  it('is not one when the index of its search is missing too', async () => {
    await render(`${path}?year=2024&q=${q}`, listDatabase({ refreshed: false }));
    expect(notice()).toContain('Търсенето в списъка не работи в момента');
    expect(text('main .kicker')).toMatch(/^—/);
    expect(text('#results')).not.toContain(NO_MATCH);
    expect(options()).toContain(`${option}—`);
  });
});

describe.each(['/contracts', '/companies', '/authorities'])('%s', (path) => {
  it.each(['', `?q=${q}`, '?year=2024', '?year=abcd'])(
    'says that an empty database is empty: %s',
    async (query) => {
      await render(`${path}${query}`, emptyDatabase());
      expect(notice()).toContain(EMPTY);
      expect(text('main .kicker')).toMatch(/^0 /);
      expect(text('#results')).not.toContain(NO_MATCH);
      expect(hrefs()).toContain(path);
      expect(markDegraded).toHaveBeenCalledWith('data');
    },
  );

  it('says that the search does not work while its index is missing, and leads out of it', async () => {
    const database = listDatabase();
    database.exec('DELETE FROM search_index');
    await render(`${path}?q=${q}&year=2024`, database);
    expect(notice()).toContain('Търсенето в списъка не работи в момента');
    expect(hrefs()).toContain(`${path}?year=2024`);
    expect(text('main .kicker')).toMatch(/^—/);
    expect(text('#results')).not.toContain(NO_MATCH);
    expect(markDegraded).toHaveBeenCalledWith('data');
  });

  it('stands when the check fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await render(`${path}?q=${nothing}`, listDatabase(), { checkFails: true });
    expect(notice()).toContain(UNKNOWN);
    expect(text('main .kicker')).toMatch(/^—/);
    expect(container.querySelectorAll('.filter-group').length).toBeGreaterThan(3);
    expect(markDegraded).toHaveBeenCalledWith('data');
  });

  it.each([
    [`?q=${nothing}`, 1],
    ['?year=1999', 0],
    // One letter is no search, so there is no index to ask about.
    [`?year=1999&q=${encodeURIComponent('а')}`, 0],
  ])('leaves the empty answer to the filters as it is: %s', async (query, checks) => {
    expect(await render(`${path}${query}`, listDatabase())).toBe(checks);
    expect(notice()).toBeNull();
    expect(text('main .kicker')).toMatch(/^0 /);
    expect(text('#results')).toContain(NO_MATCH);
    expect(markDegraded).not.toHaveBeenCalled();
  });

  // The invented names hold the one word, the invented subjects the other.
  const found = encodeURIComponent(path === '/contracts' ? 'поръчка' : 'тест');
  it.each(['', '?year=2024', `?q=${found}`])(
    'asks nothing more when there is a result: %s',
    async (query) => {
      expect(await render(`${path}${query}`, listDatabase())).toBe(0);
      expect(rows()).toBeGreaterThan(0);
      expect(notice()).toBeNull();
      expect(markDegraded).not.toHaveBeenCalled();
    },
  );
});

describe('/contracts before the first refresh', () => {
  it('lists and counts the contracts, and marks only the numbers it does not have', async () => {
    await render('/contracts', listDatabase({ refreshed: false }));
    expect(notice()).toContain('Броят на договорите по процедура липсва');
    expect(rows()).toBe(9);
    expect(text('main .kicker')).toMatch(/^9 договора/);
    expect(text('.filter-rail, form')).toContain('—');
  });

  it('counts a live zero as one, and knows a search without its index from it', async () => {
    await render('/contracts?year=1999', listDatabase({ refreshed: false }));
    expect(text('main .kicker')).toMatch(/^0 договора/);
    expect(text('#results')).toContain(NO_MATCH);
    sqlite.close();
    await render(`/contracts?q=${q}`, listDatabase({ refreshed: false }));
    expect(notice()).toContain('Търсенето в списъка не работи в момента');
    expect(text('main .kicker')).toMatch(/^—/);
  });

  it('lists them over a rollup that holds only a zero', async () => {
    const database = listDatabase();
    database.exec('UPDATE contract_rollup SET contracts = 0, value_eur = 0');
    await render('/contracts', database);
    expect(rows()).toBe(9);
    expect(text('main .kicker')).toMatch(/^9 договора/);
  });
});
