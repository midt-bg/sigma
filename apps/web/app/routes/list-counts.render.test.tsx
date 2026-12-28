// @vitest-environment jsdom
/// <reference types="node" />
// The numbers beside the filters count the whole database, whatever is chosen or searched for. They stay where
// they are, the zeros too, and say what they count; how many rows were found is said apart from them.
import { act, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRoutesStub } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { d1FromSqlite } from '@sigma/test-support';
import Authorities, { loader as authorities } from './authorities';
import Companies, { loader as companies } from './companies';
import Contracts, { loader as contracts } from './contracts';
import { listDatabase } from './fixtures/lists';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const sqlite = listDatabase();
const DB = d1FromSqlite(sqlite);
const prepare = DB.prepare.bind(DB);
let statements = 0;
DB.prepare = (sql) => {
  statements += 1;
  return prepare(sql);
};
// No consortium is left in the leaderboard: its number is a zero.
beforeAll(() => sqlite.exec("DELETE FROM company_totals WHERE kind = 'consortium'"));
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

const lists: Record<string, { Component: unknown; loader: unknown }> = {
  '/contracts': { Component: Contracts, loader: contracts },
  '/companies': { Component: Companies, loader: companies },
  '/authorities': { Component: Authorities, loader: authorities },
};

async function render(url: string) {
  const path = url.split('?')[0]!;
  const { loader } = lists[path]!;
  const Component = lists[path]!.Component as ComponentType<{ loaderData: unknown }>;
  const loaderData = await (loader as (args: unknown) => Promise<unknown>)({
    request: new Request(`https://example.test${url}`),
    context: { cloudflare: { env: { DB } } },
  });
  const Stub = createRoutesStub([{ path, Component: () => <Component loaderData={loaderData} /> }]);
  act(() => root.unmount());
  root = createRoot(container);
  await act(async () => root.render(<Stub initialEntries={[url]} />));
}

/** Every number of the rail with the option or the category it stands beside. */
const numbers = () =>
  [...container.querySelectorAll('.filter-group label.check, .filter-subgroup > summary')]
    .filter((row) => row.querySelector('.muted.small'))
    .map((row) => row.textContent!.replace(/\s+/g, ' ').trim());

const q = encodeURIComponent('алфа');

describe.each([
  ['/contracts', [`?q=${q}`, '?year=2024&value=gt100m', '?bids=1&eu=eu'], 'Намерени 9 договора'],
  ['/companies', [`?q=${q}`, '?kind=company&year=2024', '?count=100%2B'], '4 намерени компании'],
  ['/authorities', [`?q=${q}`, '?type=община', '?eu=eu&sector=45'], '7 намерени институции'],
])('%s', (path, filters, found) => {
  it('keeps every number beside the filters under each filter and search', async () => {
    await render(path);
    const all = numbers();
    expect(all.length).toBeGreaterThan(1);
    expect(container.querySelector('.list-controls')!.textContent).toContain(found);

    for (const query of filters) {
      await render(`${path}${query}`);
      expect(numbers(), query).toEqual(all);
      expect(container.querySelector('.list-controls')!.textContent, query).not.toContain(found);
    }
  });

  it('says beside the numbers, and to a screen reader on each of them, that they are of the database', async () => {
    await render(`${path}${filters[1]}`);
    const described = [...container.querySelectorAll('.filter-group')].flatMap((group) => {
      const rows = [...group.querySelectorAll('label.check, .filter-subgroup > summary')];
      const label = group.querySelector('.filter-count-scope');
      const counted = rows.filter((row) => row.querySelector('.muted.small'));
      // One label over the numbers, and none where there are no numbers.
      expect(label?.textContent ?? null).toBe(counted.length > 0 ? 'Общо в базата' : null);
      return counted.map((row) => {
        const control = row.matches('summary') ? row : row.querySelector('input')!;
        return document.getElementById(control.getAttribute('aria-describedby') ?? '');
      });
    });
    expect(described.length).toBe(numbers().length);
    for (const label of described) expect(label?.textContent).toBe('Общо в базата');
  });
});

it('shows a zero as a number', async () => {
  await render('/companies?kind=consortium');
  expect(numbers()).toContain('Обединение0');
});

it('asks no more of the database than before', async () => {
  const asked: Record<string, number> = {};
  for (const path of Object.keys(lists)) {
    statements = 0;
    await render(`${path}?year=2024`);
    asked[path] = statements;
  }
  expect(asked).toEqual({ '/contracts': 4, '/companies': 5, '/authorities': 5 });
});
