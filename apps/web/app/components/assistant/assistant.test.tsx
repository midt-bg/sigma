// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { conversation } from '../../lib/assistant/conversation';
import AssistantDock from './AssistantDock';
import AssistantPage from './AssistantPage';

// Vitest leaves a style sheet's address empty, and React complains about an empty href.
vi.mock('../../styles/assistant.css?url&no-inline', () => ({ default: '/assistant.css' }));

const LABEL = 'AI асистент (BgGPT) · числата са от публичната база на СИГМА';

let container: HTMLDivElement;
let root: Root;
/** The requests to the server, each with the way to answer it. */
let sent: { body: string; signal: AbortSignal; reply: (response: Response) => void }[];
let phone: { matches: boolean; change: () => void };

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (_: string, { body, signal }: { body: string; signal: AbortSignal }) =>
        new Promise((reply, refuse) => {
          sent.push({ body, signal, reply });
          signal.addEventListener('abort', () => refuse(signal.reason));
        }),
    ),
  );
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
afterEach(async () => {
  // The conversation belongs to the page and not to the component, so the next check would find it running.
  await act(async () => {
    conversation.stop();
    await vi.waitFor(() => expect(conversation.getTurns().at(-1)?.state).not.toBe('running'));
  });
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
// The conversation goes on from the earlier checks, as it does from page to page; each looks at its own turns.
const turns = () => [...container.querySelectorAll('.assistant-turns > li')];
const turn = () => turns().at(-1)!;
const live = () => container.querySelector('[aria-live="polite"]')!.textContent;
const words = (delta: string) => ({ type: 'text-delta', id: '0', delta });
const FINISH = { type: 'finish', finishReason: 'stop' };
const REPORT = {
  title: 'Възложители по стойност',
  question: 'q',
  watermark: 'ai-generated',
  blocks: [{ type: 'totals', items: [{ label: 'Договори', value: 125, format: 'number' }] }],
};
const emitted = (output: object) => [
  { type: 'tool-input-available', toolCallId: '1', toolName: 'emit_report', input: {} },
  { type: 'tool-output-available', toolCallId: '1', output },
];
/** Answers the last request; the returned functions go on with the stream and end it. */
async function respond(...parts: object[]) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  const send = (...more: object[]) =>
    act(async () => {
      for (const part of more)
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(part)}\n\n`));
      await new Promise((resolve) => setTimeout(resolve));
    });
  const { signal, reply } = sent.at(-1)!;
  // As the browser breaks the body of an aborted request.
  signal.addEventListener('abort', () => controller.error(signal.reason));
  reply(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
  await send(...parts);
  return {
    send,
    end: async (...more: object[]) => {
      await send(...more);
      await act(async () => {
        controller.close();
        await new Promise((resolve) => setTimeout(resolve));
      });
    },
  };
}
const answer = async (...parts: object[]) => (await respond(...parts)).end(FINISH);
const refuse = (status: number) =>
  act(async () => {
    sent.at(-1)!.reply(new Response(null, { status }));
    await new Promise((resolve) => setTimeout(resolve));
  });

describe('the conversation', () => {
  const READY = 'Кои възложители имат договори за най-голяма стойност?';

  it('shows the label and sends every ready question to the server', async () => {
    mount(<AssistantPage />);
    expect(container.querySelector('.assistant-label')!.textContent).toBe(LABEL);
    expect(container.textContent).toContain('Въпросът се изпраща до BgGPT на INSAIT.');
    expect(container.textContent).toContain('Не въвеждай лични данни.');
    const ready = [...container.querySelectorAll<HTMLElement>('.assistant-questions button')];
    expect(ready).toHaveLength(5);
    for (const [i, own] of ready.entries()) {
      click(own);
      expect(sent).toHaveLength(i + 1);
      expect(JSON.parse(sent[i]!.body).messages.at(-1).parts[0].text).toBe(own.textContent);
      await answer(words(`Отговор ${i}`));
      expect(turn().textContent).toContain(`Отговор ${i}`);
    }
  });

  it('shows the text as it comes, what is being done, and the report', async () => {
    mount(<AssistantPage />);
    ask('  Кой възложител е първи?  ');
    expect(container.querySelector('input')!.value).toBe('');
    expect(turn().querySelector('.assistant-asked')!.textContent).toBe(
      'Въпрос: Кой възложител е първи?',
    );
    const busy = () => turn().querySelector('[aria-busy]')!.getAttribute('aria-busy');
    expect(busy()).toBe('true');
    expect(live()).toContain('Въпросът е изпратен.');
    const sql = 'SELECT name FROM authorities';
    const { send, end } = await respond(words('Ще **проверя**.'), {
      type: 'tool-input-available',
      toolCallId: '0',
      toolName: 'run_sql',
      input: { sql },
    });
    expect(turn().querySelector('strong')!.textContent).toBe('проверя');
    expect(turn().querySelector('.assistant-status')!.textContent).toContain('Търси в базата…');
    expect(live()).toBe('Въпросът е изпратен. Търси в базата…');
    await send(...emitted({ ok: false, errors: ['block 0: unknown result'], report: REPORT }));
    expect(turn().querySelector('h3')).toBeNull();
    await end(...emitted({ ok: true, report: REPORT }), FINISH);
    expect(turn().querySelector('h3')!.textContent).toBe(REPORT.title);
    expect(turn().querySelector('.totals')!.textContent).toContain('125');
    expect(busy()).toBe('false');
    expect(turn().querySelector('.assistant-status')).toBeNull();
    expect(live()).toMatch(
      /^Отговор \d+\. Ще \*\*проверя\*\*\.\s+Справка: Възложители по стойност$/,
    );
    for (const inner of [sql, 'run_sql', 'emit_report', 'unknown result'])
      expect(container.innerHTML).not.toContain(inner);
  });

  it('takes no second question while the first one runs, and keeps the draft', async () => {
    mount(<AssistantPage />);
    const before = turns().length;
    ask('първи');
    ask('втори');
    click(button(READY));
    expect(sent).toHaveLength(1);
    expect(turns()).toHaveLength(before + 1);
    expect(container.querySelector('input')!.value).toBe('втори');
    expect(button('Попитай').getAttribute('aria-disabled')).toBe('true');
    await answer(words('Готово.'));
    expect(button('Попитай').hasAttribute('aria-disabled')).toBe(false);
    act(() => container.querySelector('form')!.requestSubmit());
    expect(sent).toHaveLength(2);
    expect(container.querySelector('input')!.value).toBe('');
    ask('   ');
    expect(sent).toHaveLength(2);
  });

  it('stops, keeps the focus near, and tries again', async () => {
    mount(<AssistantPage />);
    ask('въпрос');
    await respond(words('Начало'));
    act(() => button('Спри').focus());
    await act(async () => button('Спри').click());
    expect(sent[0]!.signal.aborted).toBe(true);
    expect(turn().textContent).toContain('Ти спря отговора.');
    expect(turn().textContent).toContain('Начало');
    expect(document.activeElement).toBe(container.querySelector('input'));
    expect(button('Спри')).toBeUndefined();
    const count = turns().length;
    click(button('Опитай отново'));
    expect(sent).toHaveLength(2);
    expect(turns()).toHaveLength(count);
    expect(turn().textContent).not.toContain('Ти спря отговора.');
    expect(document.activeElement).toBe(container.querySelector('input'));
  });

  it.each([400, 413, 429, 503])(
    'says what went wrong at %i and offers another try',
    async (status) => {
      mount(<AssistantPage />);
      ask('въпрос');
      await refuse(status);
      const note = turn().querySelector('.assistant-status p')!.textContent!;
      expect(note).toMatch(/^[А-Я].+\.$/);
      expect(note).not.toContain(String(status));
      expect(live()).toContain(note);
      expect(turn().querySelector('button')!.textContent).toBe('Опитай отново');
      // Only the last question can be asked again.
      ask('друг');
      await answer(words('Готово.'));
      expect(container.querySelectorAll('.assistant-turns button')).toHaveLength(0);
    },
  );

  it('is the same in the panel and on the page', async () => {
    mount(<AssistantDock />);
    click(container.querySelector<HTMLElement>('.assistant-dock-button')!);
    ask('въпрос от панела');
    await answer(words('Готово.'));
    act(() => root.unmount());
    root = createRoot(container);
    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    mount(<AssistantPage />);
    expect(turn().textContent).toContain('въпрос от панела');
    // The page opens from its top, and goes only to what is asked there.
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
    ask('друг');
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it('sends what was typed before the script came', async () => {
    const page = (
      <MemoryRouter>
        <AssistantPage />
      </MemoryRouter>
    );
    act(() => root.unmount());
    container.innerHTML = renderToString(page);
    container.querySelector('input')!.value = 'ранен въпрос';
    root = await act(async () => hydrateRoot(container, page));
    act(() => container.querySelector('form')!.requestSubmit());
    expect(JSON.parse(sent[0]!.body).messages.at(-1).parts[0].text).toBe('ранен въпрос');
  });

  it('cannot send a question before, or without, a script, and says so', () => {
    const html = renderToString(
      <MemoryRouter>
        <AssistantPage />
      </MemoryRouter>,
    );
    const page = new DOMParser().parseFromString(html, 'text/html');
    const form = page.querySelector('form')!;
    expect(form.querySelector('[name]')).toBeNull();
    for (const control of page.querySelectorAll('button')) expect(control.disabled).toBe(true);
    expect(page.querySelector('.assistant-label')!.textContent).toBe(LABEL);
    const noscript = html.slice(html.indexOf('<noscript>'), html.indexOf('</noscript>'));
    expect(noscript).toContain('Асистентът работи само с JavaScript');
    // Nothing of a conversation is ever in the HTML of the server.
    expect(page.querySelector('.assistant-turns')).toBeNull();
  });
});

describe('the dock', () => {
  const opener = () => container.querySelector<HTMLElement>('.assistant-dock-button')!;
  const dialog = () => container.querySelector('dialog')!;

  it('is a link to the page in the HTML of the server', () => {
    const html = renderToString(
      <MemoryRouter>
        <AssistantDock />
      </MemoryRouter>,
    );
    expect(html).toContain('<a class="assistant-dock-button" href="/assistant">');
    expect(html).not.toContain('<dialog');
  });

  it('opens with the focus inside, closes with Escape and gives the focus back', () => {
    mount(<AssistantDock />);
    expect(opener().getAttribute('aria-expanded')).toBe('false');
    expect(opener().getAttribute('aria-controls')).toBe(dialog().id);
    click(opener());
    expect(dialog().show).toHaveBeenCalledTimes(1);
    expect(opener().getAttribute('aria-expanded')).toBe('true');
    const heading = document.getElementById(dialog().getAttribute('aria-labelledby')!)!;
    expect(heading.textContent).toBe('Асистент');
    expect(document.activeElement).toBe(heading);
    expect(dialog().querySelector('.assistant-label')!.textContent).toBe(LABEL);

    const press = (key: string) =>
      act(() => void heading.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
    press('a');
    expect(dialog().open).toBe(true);
    press('Escape');
    expect(dialog().open).toBe(false);
    expect(document.activeElement).toBe(opener());
  });

  it('keeps the conversation while closed', () => {
    mount(<AssistantDock />);
    click(opener());
    ask('Кой сектор е най-голям?');
    click(button('Затвори асистента'));
    expect(dialog().open).toBe(false);
    expect(sent[0]!.signal.aborted).toBe(false);
    click(opener());
    expect(turn().textContent).toContain('Кой сектор е най-голям?');
  });

  it('covers the screen of a phone and follows its turning', () => {
    phone.matches = true;
    mount(<AssistantDock />);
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
      mount(<AssistantDock />);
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
    mount(<AssistantDock />);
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
    const router = mount(<AssistantDock />);
    click(opener());
    click(dialog().querySelector('a')!);
    expect(router.state.location.pathname).toBe('/assistant');
    expect(dialog().open).toBe(false);
  });

  it.each([true, false])(
    'stays out of the way of a page opened from an answer (phone: %s)',
    async (isPhone) => {
      phone.matches = isPhone;
      const router = mount(<AssistantDock />);
      click(opener());
      ask('въпрос');
      await answer(words('Виж [договора](/contracts/1) или [сайта](https://example.org/).'));
      const [inside, outside] = turn().querySelectorAll('a');
      outside!.addEventListener('click', (event) => event.stopPropagation());
      click(turn().querySelector('p')!);
      expect(dialog().open).toBe(true);
      click(inside!);
      expect(router.state.location.pathname).toBe('/contracts/1');
      expect(dialog().open).toBe(!isPhone);
      expect(turn().textContent).toContain('въпрос');
    },
  );
});
