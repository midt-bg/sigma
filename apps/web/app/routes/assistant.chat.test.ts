import { inspect } from 'node:util';
import { APICallError } from 'ai';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { createRequestHandler, type AppLoadContext, type ServerBuild } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeD1, throwingD1 } from '@sigma/test-support';

// Every way a turn can fail, driven through React Router's own request handler, the real AI SDK loop
// and the real D1 wrapper: each of them writes to the console by itself, which a test of our modules
// alone would not see. Only the far end is a double: the model, or the provider's HTTP answer when a
// test sets no model and so gets the real adapter.
const provider = vi.hoisted(() => ({ model: undefined as unknown }));
vi.mock('@ai-sdk/openai', async (importActual) => {
  const actual = await importActual<typeof import('@ai-sdk/openai')>();
  return {
    createOpenAI: (settings: Parameters<typeof actual.createOpenAI>[0]) => ({
      chat: (id: string) => provider.model ?? actual.createOpenAI(settings).chat(id),
    }),
  };
});

import * as route from './assistant.chat';
import { EMBED_DIM } from '../lib/assistant/rag';
import * as tools from '../lib/assistant/tools';
import { memoryBucket } from '../lib/assistant/fixtures/memory-bucket';

type DoStream = NonNullable<ConstructorParameters<typeof MockLanguageModelV3>[0]>['doStream'];

const EARLIER = 'Колко плати Община Тест на „ТЕСТ ГРУП“ ЕООД през 2031?';
const LATEST = 'а през 2032?';
const TURNS = [
  { id: 'u1', role: 'user', parts: [{ type: 'text', text: EARLIER }] },
  { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Платила е 10 лева.' }] },
  { id: 'u2', role: 'user', parts: [{ type: 'text', text: LATEST }] },
];
const UNAVAILABLE = 'Асистентът временно не е достъпен. Опитай отново след малко.';
const RAY = '0123456789abcdef-SOF';

const build = {
  entry: { module: { default: () => new Response(null, { status: 500 }) } },
  routes: { chat: { id: 'chat', path: 'assistant/chat', module: route } },
  assets: { entry: { module: '', imports: [] }, routes: {}, url: '', version: '' },
  future: {},
  publicPath: '/',
  assetsBuildDirectory: '',
  ssr: true,
  isSpaMode: false,
  prerender: [],
  routeDiscovery: { mode: 'initial' },
} as unknown as ServerBuild;

/** Answers with the date of the data and fails on any other query. */
const datedD1 = () =>
  fakeD1([
    { when: 'FROM data_freshness', all: [{ source: 'eop', as_of: '2033-04-05' }], first: null },
  ]);

const METHODS = ['debug', 'info', 'log', 'warn', 'error', 'trace', 'dir'] as const;
let written: unknown[][];

beforeEach(() => {
  written = [];
  provider.model = undefined;
  for (const method of METHODS) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void written.push(args));
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function send(env: Record<string, unknown>, path: string, signal?: AbortSignal) {
  const request = new Request(`https://sigma.test${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Ray': RAY },
    body: JSON.stringify({ messages: TURNS }),
    signal,
  });
  // Descriptors, not a spread: a getter that throws must do so where the route reads it.
  const bindings = Object.defineProperties(
    {
      BGGPT_API_KEY: 'test',
      BGGPT_DAILY_CALLS: '100',
      REPORTS: memoryBucket().bucket,
      DB: datedD1().db,
    },
    Object.getOwnPropertyDescriptors(env),
  );
  return createRequestHandler(build, 'production')(request, {
    cloudflare: { env: bindings },
  } as unknown as AppLoadContext);
}

async function post(env: Record<string, unknown> = {}, path = '/assistant/chat') {
  const response = await send(env, path);
  return { status: response.status, text: await response.text() };
}

/** The assistant's log lines, once nothing written anywhere is shown to carry the conversation. */
function safeLines(): Record<string, unknown>[] {
  // Conversation, provider body and SQL literals here are all Cyrillic; the log vocabulary is ASCII.
  const everything = inspect(written, { depth: Infinity, showHidden: true });
  expect(everything).not.toMatch(/[а-я]|\\u04/i);
  expect(everything).not.toMatch(/requestBodyValues|responseBody|2031|2032/);
  return written
    .filter(([first]) => typeof first === 'string' && first.startsWith('{'))
    .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
}

function rejected(statusCode: number, isRetryable = false): APICallError {
  const echo = JSON.stringify({ error: { message: `invalid: ${EARLIER}`, code: 'server_error' } });
  return new APICallError({
    message: `invalid: ${EARLIER.toUpperCase()}`,
    url: 'https://model.test/v1/chat/completions',
    requestBodyValues: { messages: TURNS },
    statusCode,
    responseBody: echo,
    data: JSON.parse(echo),
    isRetryable,
    cause: new TypeError(`fetch: ${LATEST}`),
  });
}

const failing = (error: unknown) =>
  new MockLanguageModelV3({
    doStream: async () => {
      throw error;
    },
  });

type Chunk =
  Awaited<ReturnType<MockLanguageModelV3['doStream']>>['stream'] extends ReadableStream<infer Part>
    ? Part
    : never;
const answering = (...answers: Chunk[][]) => {
  const steps = [...answers];
  const doStream: DoStream = async () => ({
    stream: simulateReadableStream({ chunks: steps.shift() ?? [] }),
  });
  return new MockLanguageModelV3({ doStream });
};
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const finish = (unified: 'stop' | 'tool-calls'): Chunk => ({
  type: 'finish',
  finishReason: { unified, raw: unified },
  usage,
});
const callTool = (toolName: string, input: string): Chunk[] => [
  { type: 'tool-call', toolCallId: 't1', toolName, input },
  finish('tool-calls'),
];
const vectorize = { upsert: vi.fn(), query: vi.fn(async () => ({ matches: [] })) };

describe('a failing assistant turn keeps the conversation out of the log', () => {
  it('when the provider rejects the prompt and quotes an earlier question', async () => {
    provider.model = failing(rejected(400));
    const { status, text } = await post();
    expect(status).toBe(200);
    expect(text).toContain(UNAVAILABLE);
    expect(safeLines()).toEqual([
      {
        evt: 'assistant.error',
        step: 'stream',
        requestId: RAY,
        type: 'AI_APICallError',
        code: 'server_error',
        status: 400,
        retryable: false,
        causes: [{ type: 'TypeError' }],
      },
    ]);
  });

  it('when the retries run out', async () => {
    provider.model = failing(rejected(429, true));
    expect((await post()).text).toContain(UNAVAILABLE);
    expect(safeLines()).toEqual([
      expect.objectContaining({
        type: 'AI_RetryError',
        code: 'maxRetriesExceeded',
        causes: [expect.objectContaining({ status: 429 }), { type: 'TypeError' }],
      }),
    ]);
  }, 15_000);

  it('when the provider fails in the middle of the answer', async () => {
    provider.model = answering([
      { type: 'error', error: { message: EARLIER, type: 'server_error', code: LATEST } },
      finish('stop'),
    ]);
    expect((await post()).text).toContain(UNAVAILABLE);
    expect(safeLines()).toEqual([
      expect.objectContaining({ step: 'stream', type: 'object', code: 'server_error' }),
    ]);
  });

  it('when the model calls a tool that does not exist, or with input that is not JSON', async () => {
    provider.model = answering(
      callTool('търсене', JSON.stringify({ query: LATEST })),
      callTool('run_sql', `{"sql": "${EARLIER}`),
      [finish('stop')],
    );
    await post();
    // The SDK reports each of them twice: the error, then its bare message.
    expect(safeLines().map((line) => line.type)).toEqual([
      'AI_NoSuchToolError',
      'AI_InvalidToolInputError',
    ]);
  });

  it('when D1 rejects every query, on every attempt, and the turn goes on without the dates', async () => {
    const sql = "SELECT id FROM contracts WHERE contract_subject = 'Община Тест'";
    provider.model = answering(callTool('run_sql', JSON.stringify({ sql })), [finish('stop')]);
    const DB = throwingD1(new Error('D1_ERROR: near "Община Тест": syntax error: SQLITE_ERROR')).db;
    const { text } = await post({ DB });
    expect(text).toContain('Грешка при изпълнение на заявката.');
    const facts = { requestId: RAY, type: 'Error', code: 'd1_syntax_error' };
    expect(safeLines()).toEqual(
      ['freshness', 'run_sql'].flatMap((step) => [
        { evt: 'assistant.error', attempt: 1, step, ...facts },
        { evt: 'assistant.error', attempt: 2, step, ...facts },
        { evt: 'assistant.error', step, ...facts },
      ]),
    );
  });

  it('when the embedding fails, in the RAG step and in the search tool', async () => {
    provider.model = answering(callTool('semantic_search', JSON.stringify({ query: LATEST })), [
      finish('stop'),
    ]);
    const AI = {
      run: async (_model: string, { text }: { text: string[] }) => {
        throw Object.assign(new Error(`invalid input: ${text[0]}`), { name: 'AiError' });
      },
    };
    const { status, text } = await post({ AI, VECTORIZE: vectorize });
    expect(status).toBe(200);
    expect(text).toContain('Семантичното търсене не е налично в момента.');
    expect(safeLines().map(({ step, type }) => [step, type])).toEqual([
      ['schema_context', 'AiError'],
      ['semantic_search', 'AiError'],
    ]);
  });

  it('when the turn cannot start', async () => {
    const { status, text } = await post({
      // Read only by runAssistant, after the turn is prepared.
      get AI_GATEWAY_BASE_URL() {
        throw new RangeError(EARLIER, { cause: rejected(400) });
      },
    });
    expect(status).toBe(503);
    expect(JSON.parse(text)).toEqual({ error: UNAVAILABLE });
    expect(safeLines()).toEqual([
      expect.objectContaining({ step: 'start', requestId: RAY, type: 'RangeError' }),
    ]);
  });

  it.each(['/assistant/chat', '/assistant/chat.data'])(
    'when preparing the turn fails outside every handler of ours (%s)',
    async (path) => {
      const env = {
        get DB() {
          throw new Error(`binding: ${EARLIER}`, { cause: rejected(400) });
        },
      };
      const { status, text } = await post(env, path);
      expect(status).toBe(500);
      expect(text).not.toMatch(/[а-я]/i);
      expect(safeLines()).toEqual([
        expect.objectContaining({
          step: 'request',
          requestId: RAY,
          type: 'Error',
          causes: [expect.objectContaining({ status: 400 }), { type: 'TypeError' }],
        }),
      ]);
    },
  );
});

it.each(['/assistant/chat', '/assistant/chat.data'])(
  'a Response thrown while preparing the turn reaches the client as it is (%s)',
  async (path) => {
    const env = {
      get DB() {
        throw new Response('busy', { status: 429, headers: { 'Retry-After': '7' } });
      },
    };
    const response = await send(env, path);
    expect(response.status).toBe(429);
    // For `.data`, React Router encodes the answer and keeps only its status.
    expect(response.headers.get('Retry-After')).toBe(path.endsWith('.data') ? null : '7');
    expect(await response.text()).toContain('busy');
    expect(written).toEqual([]);
  },
);

// The SDK reports a failed model call as a part of the stream, through `onError`. A stream that breaks
// off instead goes around `onError`, to whoever reads the body.
describe('a stream that breaks off keeps the conversation from whoever reads it', () => {
  const event = (delta: object) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`;
  // A sentence leaves the server once the next one begins (prose-guard.ts).
  const TEXT = event({ content: 'Готово. С' });
  // No function name: the adapter throws an error that holds the whole fragment.
  const FRAGMENT = event({
    tool_calls: [
      {
        index: 0,
        type: 'function',
        function: { arguments: JSON.stringify({ sql: `SELECT 1 /* ${EARLIER} */` }) },
      },
    ],
  });

  /** The provider's answer: one chunk per read, then `ending`. */
  function provide(chunks: string[], ending: (body: ReadableStreamDefaultController) => unknown) {
    const rest = [...chunks];
    let signal: RequestInit['signal'];
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const next = rest.shift();
        if (next === undefined) await ending(controller);
        else controller.enqueue(new TextEncoder().encode(next));
      },
    });
    const headers = { 'Content-Type': 'text/event-stream' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        signal = init.signal;
        return new Response(body, { headers });
      }),
    );
    return { aborted: () => signal?.aborted };
  }
  const close = (body: ReadableStreamDefaultController) => body.close();
  const drop = (body: ReadableStreamDefaultController) =>
    body.error(new TypeError(`terminated: ${EARLIER}`, { cause: rejected(500) }));

  /** Reads the body as the server runtime does: what arrived, and the error it ended with. */
  async function drain(response: Response) {
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return { text, error: undefined };
        text += value;
      }
    } catch (error) {
      return { text, error };
    }
  }

  function expectSafe(error: unknown) {
    expect(error).toBeInstanceOf(Error);
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toMatch(/[а-я]|AI_|2031/i);
    expect((error as Error).message).toBe('assistant stream failed');
    expect(error).not.toHaveProperty('cause');
  }

  const cases = [
    ['before the first part', [FRAGMENT], close, 'AI_InvalidResponseDataError'],
    ['after a part was sent', [TEXT, FRAGMENT], close, 'AI_InvalidResponseDataError'],
    // The adapter wraps this one in an error that holds the whole prompt.
    ['when the connection drops', [TEXT], drop, 'AI_APICallError'],
  ] as const;

  it.each(cases)('%s (/assistant/chat)', async (_when, chunks, ending, type) => {
    provide([...chunks], ending);
    const response = await send({}, '/assistant/chat');
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/event-stream');
    expect(response.headers.get('x-vercel-ai-ui-message-stream')).toBe('v1');
    const { text, error } = await drain(response);
    expect(text.includes('Готово')).toBe(chunks[0] === TEXT);
    expectSafe(error);
    expect(safeLines()).toEqual([
      expect.objectContaining({ step: 'stream', requestId: RAY, type }),
    ]);
  });

  it.each(cases)('%s (/assistant/chat.data)', async (_when, chunks, ending, type) => {
    provide([...chunks], ending);
    const { status, text } = await post({}, '/assistant/chat.data');
    expect(status).toBe(500);
    expect(text).toContain('Unexpected Server Error');
    expect(text).not.toMatch(/[а-я]/i);
    expect(safeLines()).toEqual([
      expect.objectContaining({ step: 'stream', requestId: RAY, type }),
    ]);
    // React Router logs the error it was handed, which is ours.
    const errors = written.flat().filter((value) => typeof value === 'object');
    expect(errors).toHaveLength(1);
    expectSafe(errors[0]);
  });

  it('with one line when onError has already logged the same error', async () => {
    const error = rejected(500);
    let reads = 0;
    const stream = new ReadableStream<Chunk>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        reads += 1;
        if (reads === 1) controller.enqueue({ type: 'error', error });
        else controller.error(error);
      },
    });
    provider.model = new MockLanguageModelV3({ doStream: async () => ({ stream }) });
    const result = await drain(await send({}, '/assistant/chat'));
    expect(result.text).toContain(UNAVAILABLE);
    expectSafe(result.error);
    expect(safeLines()).toHaveLength(1);
  });

  it.each(['cancels the body', 'only aborts the request'])(
    'and nothing is logged when the client goes away and %s',
    async (how) => {
      const client = new AbortController();
      // As fetch does, the body fails with the reason of the abort.
      const { aborted } = provide([TEXT], async (body) => {
        await new Promise((resolve) => client.signal.addEventListener('abort', resolve));
        body.error(client.signal.reason);
      });
      const response = await send({}, '/assistant/chat', client.signal);
      const reader = response.body!.getReader();
      await reader.read();
      client.abort(new Error(EARLIER));
      if (how === 'cancels the body') await reader.cancel();
      else {
        reader.releaseLock();
        await drain(response);
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(aborted()).toBe(true);
      expect(written).toEqual([]);
    },
  );
});

describe('a failing AI or Vectorize binding (issue #316)', () => {
  const answer = (data: unknown) => ({ run: async () => ({ data }) });
  const vectors = answer([Array.from({ length: EMBED_DIM }, () => 0.1)]);
  const broken = { ...vectorize, query: vi.fn().mockRejectedValue(new Error(`bad: ${LATEST}`)) };

  it.each([
    ['answers in text', { run: async () => LATEST }, vectorize, 'embedding_unexpected_response'],
    ['answers with no vector', answer([null]), vectorize, 'embedding_unexpected_response'],
    ['answers with a short vector', answer([[0.1]]), vectorize, 'embedding_unexpected_response'],
    [
      'answers with nothing',
      { run: async () => ({ data: [] }) },
      vectorize,
      'embedding_count_mismatch',
    ],
    ['cannot search', vectors, broken, undefined],
  ])('that %s leaves one line, and the turn goes on', async (_case, AI, VECTORIZE, code) => {
    provider.model = answering([finish('stop')]);
    const { status, text } = await post({ AI, VECTORIZE });
    expect(status).toBe(200);
    expect(text).not.toContain(UNAVAILABLE);
    const line = { evt: 'assistant.error', step: 'schema_context', requestId: RAY, type: 'Error' };
    expect(safeLines()).toEqual([code ? { ...line, code } : line]);
  });
});

describe('the shared budget of model calls (issue #135)', () => {
  const DAY_SPENT = 'Дневният лимит на асистента е изчерпан.';
  const REPORT_STAYS = 'Готовите справки остават.';
  const sse = (...deltas: object[]) => {
    const chunks = deltas.map((choice) => ({ id: 'c', object: 'chunk', choices: [choice] }));
    const body = [...chunks.map((chunk) => JSON.stringify(chunk)), '[DONE]'];
    return new Response(body.map((data) => `data: ${data}\n\n`).join(''), {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  };
  const report = () => {
    const input = {
      title: 'Първа справка',
      question: 'q',
      blocks: [{ type: 'text', md: 'Готово.' }],
    };
    const call = { name: 'emit_report', arguments: JSON.stringify(input) };
    const tool_calls = [{ index: 0, id: 't1', type: 'function', function: call }];
    return sse(
      { index: 0, delta: { role: 'assistant', tool_calls } },
      { index: 0, delta: {}, finish_reason: 'tool_calls' },
    );
  };
  const text = () => sse({ index: 0, delta: { content: 'Край.' }, finish_reason: 'stop' });
  const busy = () => new Response('{}', { status: 429, headers: { 'retry-after-ms': '1' } });
  const answerWith = (...answers: (() => Response)[]) => {
    const fetchMock = vi.fn(async () => answers.shift()!());
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  const recorded = (objects: Map<string, string>) =>
    [...objects.values()].map((value) => JSON.parse(value).calls);

  it('never starts a turn without valid limits or without a place to count', async () => {
    const fetchMock = answerWith(text, text);
    const AI = { run: vi.fn() };
    for (const wrong of [
      { BGGPT_API_KEY: undefined },
      { BGGPT_DAILY_CALLS: undefined },
      { BGGPT_RATE_LIMIT_RPM: '1 ' },
      { REPORTS: undefined },
      { MAX_STEPS: '0' },
      { MAX_STEPS: 'bad' },
      { D1_ROWS_READ_BUDGET: '0' },
      { D1_ROWS_READ_BUDGET: 'bad' },
    ]) {
      const { status, text: body } = await post({ ...wrong, AI, VECTORIZE: vectorize });
      expect(status).toBe(503);
      expect(body).toContain('Асистентът все още не е конфигуриран.');
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(AI.run).not.toHaveBeenCalled();
    // The log says which setting it was, by name alone.
    const told = written.map(([line]) => String(line));
    expect(told.filter((line) => line.includes('not provisioned'))).toEqual([
      '[assistant] BGGPT_API_KEY is not set — endpoint not provisioned',
      ...Array(3).fill(
        '[assistant] BGGPT_DAILY_CALLS, BGGPT_RATE_LIMIT_RPM or REPORTS is missing or invalid — endpoint not provisioned',
      ),
      ...Array(4).fill(
        '[assistant] MAX_STEPS or D1_ROWS_READ_BUDGET is invalid — endpoint not provisioned',
      ),
    ]);
  });

  it('counts every step and every retry', async () => {
    const { bucket, objects } = memoryBucket();
    const fetchMock = answerWith(busy, report, busy, text);
    expect((await post({ REPORTS: bucket })).text).toContain('Край.');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(recorded(objects)).toEqual([4]);
  });

  it('counts the embeddings apart from the model, under the same cap', async () => {
    const { bucket, objects } = memoryBucket();
    const AI = {
      run: vi.fn(async () => ({ data: [Array.from({ length: EMBED_DIM }, () => 0.1)] })),
    };
    answerWith(text, text);
    for (const _ of [1, 2])
      await post({ REPORTS: bucket, BGGPT_DAILY_CALLS: '1', AI, VECTORIZE: vectorize });
    expect(AI.run).toHaveBeenCalledTimes(1);
    expect(recorded(objects)).toEqual([1, 1]);
    expect(safeLines()).toEqual([
      expect.objectContaining({ step: 'schema_context', code: 'quota_day_spent' }),
      expect.objectContaining({ step: 'stream', code: 'quota_day_spent' }),
    ]);
  });

  it('refuses the step over the cap and leaves the finished report', async () => {
    const { bucket, objects } = memoryBucket();
    const fetchMock = answerWith(report, text);
    const { status, text: body } = await post({ REPORTS: bucket, BGGPT_DAILY_CALLS: '1' });
    expect(status).toBe(200);
    expect(body).toContain('"ok":true,"report":{"title":"Първа справка"');
    expect(body).toContain(`${DAY_SPENT} ${REPORT_STAYS}`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(recorded(objects)).toEqual([1]);
    expect(safeLines()).toEqual([
      expect.objectContaining({ type: 'ModelQuotaError', code: 'quota_day_spent' }),
    ]);
  });

  it.each([
    ['late', () => new Promise<void>((resolve) => setTimeout(resolve, 2_500))],
    ['with an error', () => Promise.reject(new Error(`загуба: ${EARLIER}`))],
  ])(
    'refuses the step whose count is confirmed %s, once, and leaves the finished report',
    async (_, acknowledge) => {
      const { bucket, objects } = memoryBucket();
      let puts = 0;
      const put = async (...args: Parameters<typeof bucket.put>) => {
        const written = await bucket.put(...args);
        puts += 1;
        if (puts === 2) await acknowledge();
        return written;
      };
      const fetchMock = answerWith(report, text);
      const { status, text: body } = await post({ REPORTS: { ...bucket, put } });
      expect(status).toBe(200);
      expect(body).toContain('"ok":true,"report":{"title":"Първа справка"');
      expect(body).toContain(UNAVAILABLE);
      expect(body).not.toContain('загуба');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(puts).toBe(2);
      expect(recorded(objects)).toEqual([2]);
      expect(safeLines()).toEqual([
        expect.objectContaining({ type: 'ModelQuotaError', code: 'quota_unavailable' }),
      ]);
    },
    15_000,
  );

  it('spends nothing for a visitor who leaves while the call is being counted', async () => {
    const { bucket, objects } = memoryBucket();
    const client = new AbortController();
    const reading = vi.fn();
    const get = (key: string) =>
      new Promise((resolve) => {
        reading();
        setTimeout(() => resolve(bucket.get(key)), 100);
      });
    const fetchMock = answerWith(text);
    const response = await send({ REPORTS: { ...bucket, get } }, '/assistant/chat', client.signal);
    const body = response.text().catch(() => '');
    await vi.waitFor(() => expect(reading).toHaveBeenCalled());
    client.abort();
    await body;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(objects.size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(safeLines()).toEqual([]);
  });

  it('refuses the retry over the cap', async () => {
    const fetchMock = answerWith(busy, text);
    const { text: body } = await post({ BGGPT_DAILY_CALLS: '1' });
    expect(body).toContain(DAY_SPENT);
    expect(body).not.toContain(REPORT_STAYS); // there is none
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('what a turn is given', () => {
  const turn = async (env: Record<string, unknown>) => {
    const model = answering([finish('stop')]);
    provider.model = model;
    await post(env);
    return JSON.stringify(model.doStreamCalls[0]!.prompt[0]);
  };

  it('tells the model up to when the data goes, only when it could be read', async () => {
    const line = 'СВЕЖЕСТ НА ДАННИТЕ: ЦАИС ЕОП: договори до 2033-04-05';
    expect(await turn({})).toContain(line);
    for (const DB of [
      throwingD1().db,
      fakeD1([{ when: 'data_freshness', all: [], first: null }]).db,
    ])
      expect(await turn({ DB })).not.toContain('СВЕЖЕСТ НА ДАННИТЕ');
  });

  it('hands the tools a database that refuses to write', async () => {
    const run = vi.spyOn(tools.ASSISTANT_TOOLS[1]!, 'execute');
    const sql = 'SELECT id FROM contracts';
    provider.model = answering(callTool('run_sql', JSON.stringify({ sql })), [finish('stop')]);
    const { db, calls } = datedD1();
    await post({ DB: db });
    const handle = run.mock.calls[0]![1].db;
    const before = calls.length;
    for (const write of ['UPDATE contracts SET amount_eur = 0', 'DROP TABLE contracts'])
      await expect(async () => handle.prepare(write).run()).rejects.toThrow();
    await expect(async () => handle.exec('DELETE FROM contracts')).rejects.toThrow();
    expect(calls).toHaveLength(before);
  });
});
