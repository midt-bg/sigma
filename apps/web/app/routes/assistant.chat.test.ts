import { inspect } from 'node:util';
import { APICallError } from 'ai';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { createRequestHandler, type AppLoadContext, type ServerBuild } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { throwingD1 } from '@sigma/test-support';

// Every way a turn can fail, driven through React Router's own request handler, the real AI SDK loop
// and the real D1 wrapper: each of them writes to the console by itself, which a test of our modules
// alone would not see. Only the model at the far end is a double.
const provider = vi.hoisted(() => ({ model: undefined as unknown }));
vi.mock('@ai-sdk/openai', () => ({ createOpenAI: () => ({ chat: () => provider.model }) }));

import * as route from './assistant.chat';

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

const METHODS = ['debug', 'info', 'log', 'warn', 'error', 'trace', 'dir'] as const;
let written: unknown[][];

beforeEach(() => {
  written = [];
  for (const method of METHODS) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void written.push(args));
  }
});
afterEach(() => vi.restoreAllMocks());

async function post(env: Record<string, unknown> = {}, path = '/assistant/chat') {
  const request = new Request(`https://sigma.test${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Ray': RAY },
    body: JSON.stringify({ messages: TURNS }),
  });
  // Descriptors, not a spread: a getter that throws must do so where the route reads it.
  const bindings = Object.defineProperties(
    { BGGPT_API_KEY: 'test', DB: throwingD1().db },
    Object.getOwnPropertyDescriptors(env),
  );
  const response = await createRequestHandler(build, 'production')(request, {
    cloudflare: { env: bindings },
  } as unknown as AppLoadContext);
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
    const types = safeLines().map((line) => line.type);
    expect(types).toContain('AI_NoSuchToolError');
    expect(types).toContain('AI_InvalidToolInputError');
  });

  it('when D1 rejects the SQL, on every attempt', async () => {
    const sql = "SELECT id FROM contracts WHERE contract_subject = 'Община Тест'";
    provider.model = answering(callTool('run_sql', JSON.stringify({ sql })), [finish('stop')]);
    const DB = throwingD1(new Error('D1_ERROR: near "Община Тест": syntax error: SQLITE_ERROR')).db;
    const { text } = await post({ DB });
    expect(text).toContain('Грешка при изпълнение на заявката.');
    const facts = { step: 'run_sql', requestId: RAY, type: 'Error', code: 'd1_syntax_error' };
    expect(safeLines()).toEqual([
      { evt: 'assistant.error', attempt: 1, ...facts },
      { evt: 'assistant.error', attempt: 2, ...facts },
      { evt: 'assistant.error', ...facts },
    ]);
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
      get MAX_STEPS() {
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
