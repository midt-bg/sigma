// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { answerText, createConversation } from './conversation';
import { WITHHELD } from './ui-stream';

type Sent = { url: string; init: RequestInit; reply: (response: Response) => void };
let sent: Sent[];
let chat: ReturnType<typeof createConversation>;

beforeEach(() => {
  sent = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(
      (url: string, init: RequestInit) =>
        new Promise<Response>((reply, refuse) => {
          sent.push({ url, init, reply });
          init.signal!.addEventListener('abort', () => refuse(init.signal!.reason));
        }),
    ),
  );
  chat = createConversation();
});
afterEach(() => vi.unstubAllGlobals());

const last = () => chat.getTurns().at(-1)!;
const settled = () => vi.waitFor(() => expect(last().state).not.toBe('running'));
const messages = (request: Sent) => JSON.parse(request.init.body as string).messages;

/** The answer of the server, written part by part. */
function stream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c), cancel });
  return {
    cancel,
    response: new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
    send: (...parts: object[]) => {
      for (const part of parts)
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(part)}\n\n`));
    },
    close: () => controller.close(),
    fail: () => controller.error(new TypeError('network error')),
  };
}
const words = (delta: string) => ({ type: 'text-delta', id: '0', delta });
const FINISH = { type: 'finish', finishReason: 'stop' };
async function answered(question: string, ...parts: object[]) {
  expect(chat.ask(question)).toBe(true);
  const { response, send, close } = stream();
  sent.at(-1)!.reply(response);
  send(...parts);
  close();
  await settled();
  return last();
}

describe('a question', () => {
  it('goes to the server as JSON and its answer appears as it comes', async () => {
    const heard = vi.fn();
    const leave = chat.subscribe(heard);
    expect(chat.ask('  Кой е най-големият договор?  ')).toBe(true);
    expect(heard).toHaveBeenCalled();
    const { url, init, reply } = sent[0]!;
    expect([url, init.method, init.headers]).toEqual([
      '/assistant/chat',
      'POST',
      { 'Content-Type': 'application/json' },
    ]);
    expect(messages(sent[0]!)).toEqual([
      { id: 'u', role: 'user', parts: [{ type: 'text', text: 'Кой е най-големият договор?' }] },
    ]);
    const { response, send, close } = stream();
    reply(response);
    send(words('Дого'));
    await vi.waitFor(() => expect(answerText(last().answer)).toBe('Дого'));
    expect(last().state).toBe('running');
    send(words('ворът'), FINISH);
    close();
    await settled();
    expect(last()).toMatchObject({ state: 'done', note: undefined });
    expect(answerText(last().answer)).toBe('Договорът');
    leave();
    heard.mockClear();
    chat.ask('x');
    expect(heard).not.toHaveBeenCalled();
  });

  it('is not sent while it is empty or the previous answer is not over', async () => {
    expect(chat.ask('   ')).toBe(false);
    expect(chat.retry()).toBe(false);
    chat.ask('първи');
    expect(chat.ask('втори')).toBe(false);
    expect(chat.retry()).toBe(false);
    expect(sent).toHaveLength(1);
    expect(chat.getTurns()).toHaveLength(1);
    chat.stop();
    await settled();
    expect(chat.ask('втори')).toBe(true);
  });

  it('is cut to what the server takes', () => {
    chat.ask('я'.repeat(5000));
    expect(messages(sent[0]!)[0].parts[0].text).toHaveLength(1000);
  });

  it('takes along the earlier turns that have an answer, as many as the server keeps', async () => {
    await answered('без отговор', FINISH);
    for (let i = 1; i <= 13; i++)
      await answered(`въпрос ${i}`, words(`отговор ${i} ${'я'.repeat(5000)}`), FINISH);
    chat.ask('нов');
    const all = messages(sent.at(-1)!);
    expect(all).toHaveLength(23);
    expect(all.map((m: { role: string }) => m.role).slice(0, 2)).toEqual(['user', 'assistant']);
    expect(all[0].parts[0].text).toBe('въпрос 3');
    expect(all[1].parts[0].text).toMatch(/^отговор 3 я+$/);
    expect(all[1].parts[0].text).toHaveLength(4000);
    expect(all.at(-1).parts[0].text).toBe('нов');
  });

  it('names a report in the history without its figures', async () => {
    const report = {
      title: 'По сектори',
      blocks: [{ type: 'totals', items: [{ value: 987654 }] }],
    };
    await answered(
      'сектори',
      { type: 'tool-input-available', toolCallId: '1', toolName: 'emit_report' },
      { type: 'tool-output-available', toolCallId: '1', output: { ok: true, report } },
      { type: 'finish', finishReason: 'tool-calls' },
    );
    expect(last().state).toBe('done');
    chat.ask('още');
    expect(messages(sent.at(-1)!)[1].parts[0].text).toBe('Справка: По сектори');
    expect(sent.at(-1)!.init.body).not.toContain('987654');
  });
});

describe('a failure is said in plain words and can be tried again', () => {
  it.each([
    [400, 'не беше приет'],
    [413, 'твърде дълъг'],
    [429, 'Изчакай една минута'],
    [503, 'временно не е достъпен'],
    [500, 'не можа да отговори'],
    [200, 'не можа да отговори'], // a page and not a stream
  ])('status %i', async (status, note) => {
    chat.ask('въпрос');
    sent[0]!.reply(new Response('Internal: secret detail', { status }));
    await settled();
    expect(last().state).toBe('failed');
    expect(last().note).toContain(note);
    expect(last().note).not.toContain('secret');
    expect(chat.retry()).toBe(true);
    expect(chat.getTurns()).toHaveLength(1);
    expect(last()).toMatchObject({ question: 'въпрос', state: 'running' });
    expect(last().note).toBeUndefined();
    expect(sent).toHaveLength(2);
    expect(messages(sent[1]!)).toHaveLength(1);
  });

  it('no connection', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    chat.ask('въпрос');
    await settled();
    expect(last()).toMatchObject({ state: 'failed', note: expect.stringContaining('Няма връзка') });
  });

  it('a stream that breaks off keeps what has come', async () => {
    for (const end of ['close', 'fail'] as const) {
      chat.ask('въпрос');
      const server = stream();
      sent.at(-1)!.reply(server.response);
      server.send(words('Начало'));
      await vi.waitFor(() => expect(answerText(last().answer)).toBe('Начало'));
      server[end]();
      await settled();
      expect(last()).toMatchObject({ state: 'failed', note: expect.stringContaining('прекъсна') });
      expect(answerText(last().answer)).toBe('Начало');
    }
  });

  it('the spent limit in the words of the server, any other error in ours', async () => {
    const error = (errorText?: string) => ({ type: 'error', errorText });
    expect(await answered('а', error('Дневният лимит е изчерпан.'))).toMatchObject({
      state: 'failed',
      note: 'Дневният лимит е изчерпан.',
    });
    expect((await answered('б', error())).note).toContain('не можа да отговори');
  });

  it('a stream without an answer', async () => {
    const silent = [[FINISH], [words('  '), FINISH]];
    for (const nothing of ['![](/chart.svg)', '[ ](/contracts)', '** **', '1. \u200b'])
      silent.push([words(nothing), FINISH]);
    silent.push([words('Ще проверя.'), { type: 'finish', finishReason: 'tool-calls' }]);
    for (const parts of silent)
      expect(await answered('въпрос', ...parts)).toMatchObject({
        state: 'failed',
        note: expect.stringContaining('не стигна до отговор'),
      });
  });

  it('a promise to look, and nothing after the search', async () => {
    const step = { type: 'start-step' };
    const search = [step, words('Ще проверя в базата.'), step];
    expect(await answered('въпрос', ...search, FINISH)).toMatchObject({
      state: 'failed',
      note: expect.stringContaining('не стигна до отговор'),
    });
    const answer = [{ type: 'text-start', id: '0' }, words('Няма такива.')];
    expect(await answered('въпрос', ...search, ...answer, FINISH)).toMatchObject({ state: 'done' });
  });

  it.each([
    ['other', 'прекъсна'], // the provider went silent without an end
    ['error', 'прекъсна'],
    ['content-filter', 'не стигна до отговор'],
  ])('an answer that ended with „%s“ is not whole', async (finishReason, note) => {
    const turn = await answered('въпрос', words('Започвам да'), { type: 'finish', finishReason });
    expect(turn).toMatchObject({ state: 'failed', note: expect.stringContaining(note) });
    expect(answerText(turn.answer)).toBe('Започвам да');
    expect(chat.retry()).toBe(true);
  });

  it('an answer whose figure was held back, unless a report gives it', async () => {
    const report = { title: 'Справка', question: 'в', blocks: [], watermark: 'ai-generated' };
    const emitted = [
      { type: 'tool-input-available', toolCallId: 'c', toolName: 'emit_report', input: {} },
      { type: 'tool-output-available', toolCallId: 'c', output: { ok: true, report } },
    ];
    expect(await answered('въпрос', words(`Проверих. ${WITHHELD}`), FINISH)).toMatchObject({
      state: 'failed',
      note: expect.stringContaining('не стигна до отговор'),
    });
    expect(await answered('въпрос', ...emitted, words(WITHHELD), FINISH)).toMatchObject({
      state: 'done',
    });
  });

  it('an answer that was cut for its length stays, with a note', async () => {
    const turn = await answered('въпрос', words('Дълго'), {
      type: 'finish',
      finishReason: 'length',
    });
    expect(turn).toMatchObject({ state: 'done', note: expect.stringContaining('спира дотук') });
  });
});

describe('stopping', () => {
  it('ends the request before and during the answer', async () => {
    chat.ask('въпрос');
    chat.stop();
    await settled();
    expect(sent[0]!.init.signal!.aborted).toBe(true);
    expect(last()).toMatchObject({ state: 'stopped', note: 'Ти спря отговора.' });

    chat.retry();
    const server = stream();
    sent[1]!.reply(server.response);
    server.send(words('Начало'));
    await vi.waitFor(() => expect(answerText(last().answer)).toBe('Начало'));
    chat.stop();
    // The browser breaks the body of an aborted request; here the next part does.
    server.send(words(' и край'));
    await settled();
    expect(last().state).toBe('stopped');
    expect(answerText(last().answer)).toBe('Начало');
    expect(server.cancel).toHaveBeenCalled();
  });

  it('happens by itself when the page is closed', async () => {
    chat.ask('въпрос');
    window.dispatchEvent(new Event('pagehide'));
    expect(sent[0]!.init.signal!.aborted).toBe(true);
    await settled();
    chat.stop();
    expect(last().state).toBe('stopped');
  });
});

it('leaves no trace in the browser', async () => {
  const store = vi.spyOn(Storage.prototype, 'setItem');
  const push = vi.spyOn(history, 'pushState');
  const replace = vi.spyOn(history, 'replaceState');
  await answered('въпрос', words('отговор'), FINISH);
  for (const spy of [store, push, replace]) expect(spy).not.toHaveBeenCalled();
  expect(document.cookie).toBe('');
});
