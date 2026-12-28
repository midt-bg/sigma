// @vitest-environment jsdom
// The live-search combobox: a WAI-ARIA combobox + listbox that also has to work with JS off. Everything
// here is behaviour a keyboard or a screen reader depends on — which row is announced, what Enter does,
// whether Escape reaches the drawer behind it — none of which the type checker can see. Rendered through
// a real React Router data router so `useNavigate` resolves; the suggestions come from a stubbed fetch.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider } from 'react-router';
import type { SearchHit, SearchResults } from '@sigma/api-contract';
import { SmartSearch } from './SmartSearch';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const hit = (over: Partial<SearchHit> = {}): SearchHit => ({
  kind: 'company',
  slug: 'c1',
  href: '/companies/111',
  title: 'ТЕСТ ГРУП ЕООД',
  ident: '111',
  subtitle: null,
  amountEur: null,
  amountLabel: '',
  ...over,
});

const results = (groups: SearchResults['groups']): SearchResults => ({
  query: 'тест',
  groups,
  empty: groups.length === 0,
});

const TWO_GROUPS = results([
  {
    kind: 'official',
    label: 'Лица',
    total: 1,
    moreHref: null,
    hits: [
      hit({
        kind: 'official',
        slug: 'p1',
        href: '/persons/p1',
        title: 'ИВАН ПЕТРОВ ТЕСТОВ',
        ident: null,
        subtitle: 'Кмет · Община Тест',
      }),
    ],
  },
  {
    kind: 'company',
    label: 'Компании',
    total: 2,
    moreHref: null,
    hits: [
      hit({ slug: 'c1', href: '/companies/111', title: 'ТЕСТ ГРУП ЕООД', ident: '111' }),
      hit({
        slug: 'c2',
        href: '/companies/222',
        title: 'ПРИМЕР АД',
        ident: '222',
        hasConflict: true,
      }),
    ],
  },
]);

let container: HTMLDivElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Mount the combobox over a real data router; `fetch('/search/suggest?…')` answers with `payload`. */
async function mount(payload: SearchResults | null = TWO_GROUPS, defaultValue?: string) {
  const suggest = vi.fn(async (_url: string) => Response.json(payload ?? results([])));
  vi.stubGlobal('fetch', suggest);
  router = createMemoryRouter(
    [
      { path: '/', Component: () => <SmartSearch variant="hero" defaultValue={defaultValue} /> },
      { path: '/search', Component: () => <p>страницата с резултати</p> },
      { path: '/persons/:id', Component: () => <p>профил</p> },
      { path: '/companies/:eik', Component: () => <p>компания</p> },
    ],
    { initialEntries: ['/'] },
  );
  await act(async () => {
    root = createRoot(container);
    root.render(<RouterProvider router={router} />);
  });
  return { suggest };
}

const input = () => container.querySelector<HTMLInputElement>('input[name="q"]')!;
const options = () => [...container.querySelectorAll('[role="option"]')];
const pop = () => container.querySelector('.smart-search-pop')!;
/** What a screen reader is told. Fails when there is more than one announcement, or none. */
function announced() {
  const live = container.querySelectorAll('[role="status"], [role="alert"], [aria-live]');
  expect(live).toHaveLength(1);
  return live[0]!.textContent;
}

/** Type into the field and let the debounce settle, so the fetch actually fires. */
async function type(text: string) {
  await act(async () => {
    input().focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), text);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    vi.advanceTimersByTime(200);
  });
  await act(async () => {}); // let the stubbed fetch settle
}

async function press(key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }));
  });
}

// A single letter matches almost everything, so the component deliberately asks nothing until two.
it('asks for nothing below two characters and keeps the listbox shut', async () => {
  const { suggest } = await mount();
  await type('и');
  expect(suggest).not.toHaveBeenCalled();
  expect(input().getAttribute('aria-expanded')).toBe('false');
  expect(pop().hasAttribute('hidden')).toBe(true);

  await type('ив');
  expect(suggest).toHaveBeenCalled();
  expect(input().getAttribute('aria-expanded')).toBe('true');
});

// The JSON route carries the edge-cache header; a fetcher's `.data` twin of it would not.
it('asks the edge-cached JSON route, not the single-fetch twin', async () => {
  const { suggest } = await mount();
  await type('тест');
  expect(suggest).toHaveBeenCalledTimes(1);
  expect(suggest.mock.calls[0]![0]).toBe('/search/suggest?q=%D1%82%D0%B5%D1%81%D1%82');
});

// A results page passes its `?q=` in as the default: loading that page is not a question to answer.
it('asks nothing for a prefilled value until the field is used', async () => {
  const { suggest } = await mount(TWO_GROUPS, 'тест');
  await act(async () => {
    vi.advanceTimersByTime(200);
  });
  expect(suggest).not.toHaveBeenCalled();

  await act(async () => input().focus());
  await act(async () => {
    vi.advanceTimersByTime(200);
  });
  await act(async () => {});
  expect(suggest).toHaveBeenCalledTimes(1);
  expect(options()).toHaveLength(4);
});

it('announces each suggestion as an option, grouped and labelled by kind', async () => {
  await mount();
  await type('тест');

  expect(container.querySelector('[role="listbox"]')?.getAttribute('aria-label')).toBe(
    'Предложения',
  );
  expect(
    [...container.querySelectorAll('[role="group"]')].map((g) => g.getAttribute('aria-label')),
  ).toEqual(['Лица', 'Компании']);
  // Three hits plus the trailing „all results" row, every one of them an option.
  expect(options()).toHaveLength(4);
  expect(options()[0]!.textContent).toContain('Иван Петров Тестов');
  // The gutter says what the row IS — a declarant is an office holder in either group.
  expect(options()[0]!.textContent).toContain('длъжностно лице');
  // A company the свързани-лица surface flags carries the marker on its meta line.
  expect(options()[2]!.textContent).toContain('длъжностни лица');
  expect(options()[3]!.textContent).toContain('Всички резултати');
});

// Beside a company the figure is the company's own total. Beside a person a bare figure would read as money
// of theirs, so the person's row says what it counts — the contracts in the period of the office.
it('shows a bare sum beside a company and a labelled one beside a person', async () => {
  const groups = TWO_GROUPS.groups.map((g) => ({
    ...g,
    hits: g.hits.map((h) => ({ ...h, amountEur: 1_500_000 })),
  }));
  await mount(results(groups));
  await type('тест');
  const person = options()[0]!.querySelector('.smart-search-option-amt')!;
  expect(person.textContent).toContain('1,5');
  expect(person.querySelector('.smart-search-option-amt-note')!.textContent).toBe(
    'в периода на длъжността',
  );
  const company = options()[1]!.querySelector('.smart-search-option-amt')!;
  expect(company.textContent).toContain('1,5');
  expect(company.querySelector('.smart-search-option-amt-note')).toBeNull();
});

// aria-activedescendant is the only thing a screen reader follows here: focus never leaves the input.
it('walks the options with the arrows and announces the active one', async () => {
  await mount();
  await type('тест');
  expect(input().getAttribute('aria-activedescendant')).toBe(null);

  await press('ArrowDown');
  const first = options()[0]!;
  expect(input().getAttribute('aria-activedescendant')).toBe(first.id);
  expect(first.getAttribute('aria-selected')).toBe('true');
  expect(document.activeElement).toBe(input());

  await press('End');
  expect(input().getAttribute('aria-activedescendant')).toBe(options()[3]!.id);
  // Past the last row it wraps to the first, rather than sticking.
  await press('ArrowDown');
  expect(input().getAttribute('aria-activedescendant')).toBe(options()[0]!.id);
  // And upward from the first it wraps to the last.
  await press('ArrowUp');
  expect(input().getAttribute('aria-activedescendant')).toBe(options()[3]!.id);
  await press('Home');
  expect(input().getAttribute('aria-activedescendant')).toBe(options()[0]!.id);
});

it('opens the highlighted row on Enter and the whole search when none is highlighted', async () => {
  await mount();
  await type('тест');
  await press('ArrowDown');
  await press('Enter');
  expect(router.state.location.pathname).toBe('/persons/p1');
});

it('sends the trailing row to the results page for the typed query', async () => {
  await mount();
  await type('тест');
  await act(async () => {
    options()[3]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(router.state.location.pathname).toBe('/search');
  expect(router.state.location.search).toBe('?q=%D1%82%D0%B5%D1%81%D1%82');
});

it('opens a suggestion on click', async () => {
  await mount();
  await type('тест');
  await act(async () => {
    options()[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  expect(router.state.location.pathname).toBe('/companies/111');
});

// First Escape closes the suggestions; it must not also reach a drawer's own Escape handler, or one
// press would close both and the user would lose the field they were typing in.
it('closes on Escape and swallows it so a surrounding drawer stays open', async () => {
  await mount();
  await type('тест');
  const outer = vi.fn();
  document.addEventListener('keydown', outer);
  await press('Escape');
  document.removeEventListener('keydown', outer);

  expect(input().getAttribute('aria-expanded')).toBe('false');
  expect(pop().hasAttribute('hidden')).toBe(true);
  expect(outer).not.toHaveBeenCalled();
});

// A highlight that outlived the list would make Enter on the reopened field open that row, not search.
it('forgets the highlighted row when the list closes', async () => {
  await mount();
  await type('тест');
  await press('ArrowDown');
  await press('Escape');
  await act(async () => {
    input().blur();
    input().focus();
  });
  expect(input().getAttribute('aria-expanded')).toBe('true');
  expect(input().getAttribute('aria-activedescendant')).toBe(null);
  await press('Enter');
  expect(router.state.location.pathname).toBe('/');
});

// The list scrolls inside a capped box; the row the arrows reach must be brought into it, the row the
// pointer is over must not be scrolled under it.
it('scrolls the row the arrows move to into view, not the one under the pointer', async () => {
  const scroll = vi.fn();
  Element.prototype.scrollIntoView = scroll;
  await mount();
  await type('тест');
  await press('End');
  expect(scroll).toHaveBeenCalledTimes(1);
  expect(scroll.mock.contexts[0]).toBe(options()[3]);
  expect(scroll).toHaveBeenCalledWith({ block: 'nearest' });
  await act(async () => {
    options()[1]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  expect(options()[1]!.getAttribute('aria-selected')).toBe('true');
  expect(scroll).toHaveBeenCalledTimes(1);
});

it('tells a screen reader how many suggestions there are, or that there are none', async () => {
  await mount();
  const status = () => container.querySelector('[role="status"]')!.textContent;
  expect(status()).toBe('');
  await type('тест');
  expect(status()).toBe('3 предложения');
  await press('Escape');
  expect(status()).toBe('');
});

it('closes when the pointer goes somewhere else on the page', async () => {
  await mount();
  await type('тест');
  expect(input().getAttribute('aria-expanded')).toBe('true');
  await act(async () => {
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  expect(input().getAttribute('aria-expanded')).toBe('false');
});

it('says so when nothing matches, without offering a row to select', async () => {
  await mount(results([]));
  await type('няма такова');
  expect(options()).toHaveLength(0);
  expect(container.querySelector('.smart-search-empty')?.textContent).toContain('Няма съвпадения');
  expect(container.querySelector('[role="status"]')!.textContent).toBe('Няма съвпадения');
  // With nothing to walk, the arrows must not invent an active descendant.
  await press('ArrowDown');
  expect(input().getAttribute('aria-activedescendant')).toBe(null);
});

// The previous text's rows must not stay on screen, or be opened with Enter, while the next text is asked.
it('replaces the previous answer with „Търсене…“ as soon as the text changes', async () => {
  await mount();
  await type('тест');
  expect(options()).toHaveLength(4);

  let answer!: (r: Response) => void;
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))),
  );
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      input(),
      'тестxyz',
    );
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(options()).toHaveLength(0);
  expect(container.querySelector('.smart-search-empty')?.textContent).toBe('Търсене…');
  await press('ArrowDown');
  expect(input().getAttribute('aria-activedescendant')).toBe(null);

  await act(async () => {
    vi.advanceTimersByTime(200);
  });
  expect(options()).toHaveLength(0);
  await act(async () => answer(Response.json(results([]))));
  expect(container.querySelector('.smart-search-empty')?.textContent).toContain('Няма съвпадения');
});

// Over its own budget the suggest route answers 429. The page stays; the box shows no list for that text —
// not the previous text's suggestions and not „no matches" — and the form still goes to /search.
it('shows no list, stale or empty, when the suggestions are refused', async () => {
  await mount();
  await type('тест');
  expect(options()).toHaveLength(4);

  const refused = vi.fn(async (_url: string) => new Response('Твърде много', { status: 429 }));
  vi.stubGlobal('fetch', refused);
  await type('тестове');
  expect(refused).toHaveBeenCalledTimes(1);
  expect(options()).toHaveLength(0);
  expect(input().getAttribute('aria-expanded')).toBe('false');
  expect(pop().hasAttribute('hidden')).toBe(true);
  // Nor does the status line claim a count or „no matches" for a refused text.
  expect(announced()).toBe('Предложенията не са достъпни в момента');
  expect(container.textContent).not.toContain('Няма съвпадения');
  expect(container.querySelector('form')!.getAttribute('action')).toBe('/search');
});

// While D1 is overloaded the route answers 200 with an empty list and names it degraded. Read as a refusal,
// it shows no list — not „no matches" for text that may well match — and the next use asks again.
it('reads the degraded empty answer as a refusal, not as „no matches"', async () => {
  await mount();
  const degraded = vi.fn(async (_url: string) =>
    Response.json(results([]), { headers: { 'X-Sigma-Degraded': 'suggest' } }),
  );
  vi.stubGlobal('fetch', degraded);
  await type('тест');
  expect(degraded).toHaveBeenCalledTimes(1);
  expect(options()).toHaveLength(0);
  expect(pop().hasAttribute('hidden')).toBe(true);
  expect(announced()).toBe('Предложенията не са достъпни в момента');
});

// One announcement per state, and a list that holds nothing but options: the visible „Търсене…" and „Няма
// съвпадения" are plain text beside it, or a screen reader would hear them twice.
it('announces loading, suggestions, no matches and a refusal once each, outside the list', async () => {
  await mount();
  const list = () => container.querySelector('[role="listbox"]')!;
  const onlyOptions = () =>
    [...list().querySelectorAll('li')].every((li) =>
      ['option', 'group'].includes(li.getAttribute('role')!),
    );
  let answer!: (r: Response) => void;
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))),
  );

  await type('тест');
  expect(announced()).toBe('Търсене…');
  expect(list().childElementCount).toBe(0);
  expect(container.querySelector('.smart-search-empty')!.closest('[role]')).toBeNull();
  await act(async () => answer(Response.json(TWO_GROUPS)));
  expect(announced()).toBe('3 предложения');
  expect(container.querySelector('.smart-search-empty')).toBeNull();
  expect(options()).toHaveLength(4);
  expect(onlyOptions()).toBe(true);

  await type('няма такова');
  expect(announced()).toBe('Търсене…');
  await act(async () => answer(Response.json(results([]))));
  expect(announced()).toBe('Няма съвпадения');
  expect(list().childElementCount).toBe(0);
  expect(container.querySelector('.smart-search-empty')!.closest('[role]')).toBeNull();

  await type('отказ');
  await act(async () => answer(new Response(null, { status: 429 })));
  expect(announced()).toBe('Предложенията не са достъпни в момента');
  expect(pop().hasAttribute('hidden')).toBe(true);
  // The arrows invent no row, and Enter is left to the form.
  await press('ArrowDown');
  expect(input().getAttribute('aria-activedescendant')).toBe(null);
  await press('Enter');
  expect(router.state.location.pathname).toBe('/');

  // Too short to ask: nothing to announce.
  await type('о');
  expect(announced()).toBe('');
});

// With JS off the listbox never renders, so the plain form is the whole feature.
it('is a real GET form to /search even before any of this runs', async () => {
  await mount();
  const form = container.querySelector('form')!;
  expect(form.getAttribute('action')).toBe('/search');
  expect(form.getAttribute('method')).toBe('get');
  expect(input().getAttribute('name')).toBe('q');
  expect(input().getAttribute('aria-label')).toBe('Търсене');
  expect(input().getAttribute('role')).toBe('combobox');
  expect(input().getAttribute('aria-autocomplete')).toBe('list');
  expect(input().getAttribute('aria-controls')).toBe(
    container.querySelector('[role="listbox"]')!.id,
  );
});
