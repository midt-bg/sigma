// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { REPORTS } from '../../lib/assistant-demo/reports';
import AssistantDemoDock from './AssistantDemoDock';
import AssistantDemoPage from './AssistantDemoPage';

// Vitest leaves a style sheet's address empty, and React complains about an empty href.
vi.mock('../../styles/assistant-demo.css?url&no-inline', () => ({
  default: '/assistant-demo.css',
}));

const BANNER = 'Демо режим (примерни данни) — без реални AI заявки и без изпращане на данни навън';

let container: HTMLDivElement;
let root: Root;
let phone: { matches: boolean; change: () => void };

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  phone = { matches: false, change: () => {} };
  window.matchMedia = vi.fn().mockImplementation(() => ({
    get matches() {
      return phone.matches;
    },
    addEventListener: (_: string, listener: () => void) => (phone.change = listener),
    removeEventListener: () => (phone.change = () => {}),
  }));
  // jsdom draws nothing and has no dialogs of its own.
  Element.prototype.scrollIntoView = vi.fn();
  HTMLDialogElement.prototype.show = vi.fn(function (this: HTMLDialogElement) {
    this.open = true;
  });
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.open = true;
  });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
    this.open = false;
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.head.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const at = (path: string, element: React.ReactNode) =>
  createMemoryRouter([{ path: '*', element }], { initialEntries: [path] });
const mount = (element: React.ReactNode, router = at('/', element)) => {
  act(() => root.render(<RouterProvider router={router} />));
  return router;
};
const button = (name: string) =>
  [...container.querySelectorAll('button')].find(
    (el) => (el.getAttribute('aria-label') ?? el.textContent) === name,
  )!;
const click = (el: HTMLElement) => act(() => el.click());
function ask(question: string) {
  const field = container.querySelector('input')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      field,
      question,
    );
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  act(() => container.querySelector('form')!.requestSubmit());
}
const turns = () => [...container.querySelectorAll('.assistant-demo-turns > li')];
const live = () => container.querySelector('[aria-live="polite"]')!.textContent;

describe('the page', () => {
  it('shows the banner and answers every ready question with its report', () => {
    mount(<AssistantDemoPage />);
    expect(container.querySelector('.assistant-demo-banner')!.textContent).toBe(BANNER);
    REPORTS.forEach((report, i) => {
      click(button(report.question));
      const turn = turns()[i]!;
      expect(turn.querySelector('h3')!.textContent).toBe(report.title);
      expect(turn.querySelectorAll('.totals .cell')).toHaveLength(report.metrics.length);
      expect(turn.querySelectorAll('tbody tr')).toHaveLength(report.rows.length);
      expect(turn.querySelector('.callout')!.textContent).toContain(report.method);
      expect(turn.textContent).toContain('са примерни и не описват реални поръчки');
      expect(turn.textContent).not.toContain('Примерна справка по въпроса');
      expect(live()).toContain(`Отговор ${i + 1}. Примерна справка „${report.title}“`);
    });
    // Invented organisations lead nowhere.
    expect(container.querySelectorAll('.assistant-demo a')).toHaveLength(0);
  });

  it('answers a free question with a sample report and says so', () => {
    mount(<AssistantDemoPage />);
    ask('  кой сектор е най-голям  ');
    expect(turns()[0]!.querySelector('.assistant-demo-asked')!.textContent).toBe(
      'Въпрос: кой сектор е най-голям',
    );
    expect(turns()[0]!.textContent).toContain('Примерна справка по въпроса');
    expect(turns()[0]!.querySelector('h3')!.textContent).toBe('Стойност на договорите по сектори');
    expect(container.querySelector('input')!.value).toBe('');
    ask('   ');
    expect(turns()).toHaveLength(1);
  });

  it('says what it does not do when it has no report, and offers the ready questions', () => {
    mount(<AssistantDemoPage />);
    ask('Кой е Иван Измисленов?');
    ask('Какво е времето утре?');
    turns().forEach((turn, i) => {
      const text = turn.querySelectorAll('p')[1]!.textContent!;
      expect(text).toMatch(/^Асистентът не профилира физически лица\. /);
      expect(text).toContain('отговаря само на въпроси за обществени поръчки');
      expect(text).toContain('няма примерен отговор за това');
      expect(turn.querySelector('table')).toBeNull();
      expect(turn.querySelectorAll('button')).toHaveLength(REPORTS.length);
      if (i === 1) expect(live()).toBe(`Отговор 2. ${text}`);
    });
    click(turns()[1]!.querySelector('button')!);
    expect(turns()).toHaveLength(3);
  });

  it('sends nothing and keeps nothing', () => {
    const fetch = vi.fn();
    const beacon = vi.fn();
    const xhr = vi.spyOn(XMLHttpRequest.prototype, 'open');
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('navigator', { ...navigator, sendBeacon: beacon });
    const store = vi.spyOn(Storage.prototype, 'setItem');
    const push = vi.spyOn(history, 'pushState');
    const replace = vi.spyOn(history, 'replaceState');
    const router = mount(<AssistantDemoPage />);
    const before = router.state.location;
    ask('Кои възложители харчат най-много?');
    ask('Кой е Иван Измисленов?');
    ask('Какво е времето утре?');
    expect(turns()).toHaveLength(3);
    for (const spy of [fetch, beacon, xhr, store, push, replace])
      expect(spy).not.toHaveBeenCalled();
    expect(router.state.location).toBe(before);
    expect(document.cookie).toBe('');
  });

  it('cannot send a question before, or without, a script, and shows the reports instead', () => {
    const html = renderToString(
      <MemoryRouter>
        <AssistantDemoPage />
      </MemoryRouter>,
    );
    const page = new DOMParser().parseFromString(html, 'text/html');
    const form = page.querySelector('form')!;
    expect(form.querySelector('[name]')).toBeNull();
    for (const control of page.querySelectorAll('button')) expect(control.disabled).toBe(true);
    expect(page.querySelector('.assistant-demo-banner')!.textContent).toBe(BANNER);
    const noscript = html.slice(html.indexOf('<noscript>'), html.indexOf('</noscript>'));
    for (const { title } of REPORTS) expect(noscript).toContain(title);
  });
});

describe('the dock', () => {
  const opener = () => container.querySelector<HTMLElement>('.assistant-dock-button')!;
  const dialog = () => container.querySelector('dialog')!;

  it('is a link to the page in the HTML of the server', () => {
    const html = renderToString(
      <MemoryRouter>
        <AssistantDemoDock />
      </MemoryRouter>,
    );
    expect(html).toContain('<a class="assistant-dock-button" href="/assistant">');
    expect(html).not.toContain('<dialog');
  });

  it('opens with the focus inside, closes with Escape and gives the focus back', () => {
    mount(<AssistantDemoDock />);
    expect(opener().getAttribute('aria-expanded')).toBe('false');
    expect(opener().getAttribute('aria-controls')).toBe(dialog().id);
    click(opener());
    expect(dialog().show).toHaveBeenCalledTimes(1);
    expect(opener().getAttribute('aria-expanded')).toBe('true');
    const heading = document.getElementById(dialog().getAttribute('aria-labelledby')!)!;
    expect(heading.textContent).toBe('Асистент (демо)');
    expect(document.activeElement).toBe(heading);
    expect(dialog().querySelector('.assistant-demo-banner')!.textContent).toBe(BANNER);

    const press = (key: string) =>
      act(() => void heading.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
    press('a');
    expect(dialog().open).toBe(true);
    press('Escape');
    expect(dialog().open).toBe(false);
    expect(document.activeElement).toBe(opener());
  });

  it('keeps the conversation while closed', () => {
    mount(<AssistantDemoDock />);
    click(opener());
    ask('Кой сектор е най-голям?');
    click(button('Затвори асистента'));
    expect(dialog().open).toBe(false);
    click(opener());
    expect(turns()).toHaveLength(1);
  });

  it('covers the screen of a phone and follows its turning', () => {
    phone.matches = true;
    mount(<AssistantDemoDock />);
    click(opener());
    expect(dialog().showModal).toHaveBeenCalledTimes(1);
    phone.matches = false;
    act(() => phone.change());
    expect(dialog().show).toHaveBeenCalledTimes(1);
    // The event of the first closing comes after the panel is open again.
    act(() => void dialog().dispatchEvent(new Event('close')));
    expect(opener().getAttribute('aria-expanded')).toBe('true');
    // The browser closed it by itself.
    act(() => {
      dialog().open = false;
      dialog().dispatchEvent(new Event('close'));
    });
    expect(opener().getAttribute('aria-expanded')).toBe('false');
  });

  it.each(['nav-toggle', 'nav-search'])(
    'gives way to what .%s opens and leaves the focus',
    (name) => {
      mount(<AssistantDemoDock />);
      const other = document.body.appendChild(document.createElement('button'));
      other.appendChild(document.createElement('span'));
      click(opener());
      act(() => other.focus());
      click(other.querySelector('span')!);
      expect(dialog().open).toBe(true);
      other.className = name;
      click(other.querySelector('span')!);
      expect(dialog().open).toBe(false);
      expect(document.activeElement).toBe(other);
      other.remove();
    },
  );

  it('closes the open menu when it opens, and touches it at no other time', () => {
    mount(<AssistantDemoDock />);
    const menu = document.body.appendChild(document.createElement('button'));
    menu.className = 'nav-toggle';
    menu.setAttribute('aria-expanded', 'false');
    const clicked = vi.fn(() => menu.setAttribute('aria-expanded', 'false'));
    menu.addEventListener('click', clicked);
    click(opener());
    click(opener());
    expect(clicked).not.toHaveBeenCalled();
    menu.setAttribute('aria-expanded', 'true');
    click(opener());
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(dialog().open).toBe(true);
    menu.remove();
  });

  it('closes when its link leads to the page', () => {
    const router = mount(<AssistantDemoDock />);
    click(opener());
    click(dialog().querySelector('a')!);
    expect(router.state.location.pathname).toBe('/assistant');
    expect(dialog().open).toBe(false);
  });
});
