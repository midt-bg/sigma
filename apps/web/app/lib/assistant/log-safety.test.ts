import * as sdk from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeError, logAssistantError, requestIdOf, withSafeBody } from './log-safety';

const QUESTION = 'Колко плати Община Тест на „ТЕСТ ГРУП“ ЕООД?';

afterEach(() => vi.restoreAllMocks());

function logged(error: unknown): string {
  const write = vi.spyOn(console, 'error').mockImplementation(() => {});
  logAssistantError({ step: 'stream' }, error);
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0]).toHaveLength(1);
  const line: unknown = write.mock.calls[0]![0];
  write.mockRestore();
  expect(typeof line).toBe('string');
  return String(line);
}

describe('logAssistantError', () => {
  it('names the step, the request, the kind of error and its cause, on one line', () => {
    const write = vi.spyOn(console, 'error').mockImplementation(() => {});
    const cause = Object.assign(new Error(`400 ${QUESTION}`), {
      name: 'AI_APICallError',
      statusCode: 429,
      isRetryable: true,
      data: { error: { code: 'rate_limit_exceeded', message: QUESTION } },
    });
    const error = Object.assign(new Error(QUESTION), {
      name: 'AI_RetryError',
      reason: 'maxRetriesExceeded',
      lastError: cause,
    });
    logAssistantError({ step: 'stream', requestId: '0123456789abcdef-SOF' }, error);
    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(write.mock.calls[0]![0]))).toEqual({
      evt: 'assistant.error',
      step: 'stream',
      requestId: '0123456789abcdef-SOF',
      type: 'AI_RetryError',
      code: 'maxRetriesExceeded',
      causes: [
        { type: 'AI_APICallError', code: 'rate_limit_exceeded', status: 429, retryable: true },
      ],
    });
  });

  it('writes a failure that will be retried as a warning', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    logAssistantError({ step: 'run_sql', attempt: 1 }, new Error('D1_ERROR: x'));
    expect(error).not.toHaveBeenCalled();
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toMatchObject({ attempt: 1 });
  });

  // Each of these gets past a search for the question in the text.
  it.each([
    ['the whole question', QUESTION],
    ['a part of it', QUESTION.slice(6, 14)],
    ['another letter case', QUESTION.toUpperCase()],
    ['a JSON escape', JSON.stringify({ q: QUESTION })],
    [
      'a unicode escape',
      QUESTION.replace(/[^\x20-\x7e]/g, (c) => `\\u0${c.charCodeAt(0).toString(16)}`),
    ],
    ['a two-letter question', 'zq'],
    ['a fake stack frame', `x\n    at ${QUESTION} (zq.js:1:1)`],
  ])('copies nothing from an error that carries %s', (_, text) => {
    const everywhere = Object.assign(new Error(text), {
      name: text,
      code: text,
      type: text,
      reason: text,
      status: text,
      statusCode: text,
      isRetryable: text,
      requestBodyValues: { messages: [{ role: 'user', content: text }] },
      responseBody: text,
      responseHeaders: { 'x-request-id': text },
      data: { error: { message: text, code: text, type: text } },
      [text]: text,
    });
    everywhere.cause = Object.assign(new Error(text), { name: text, cause: text });

    expect(logged(everywhere)).toBe(
      '{"evt":"assistant.error","step":"stream","type":"unrecognised",' +
        '"causes":[{"type":"unrecognised"},{"type":"string"}]}',
    );
    expect(logged(text)).toBe('{"evt":"assistant.error","step":"stream","type":"string"}');
    expect(logged({ message: text, code: text })).toBe(
      '{"evt":"assistant.error","step":"stream","type":"object"}',
    );
  });

  it('survives values that cannot be read', () => {
    const hostile = new Proxy(new Error('zq'), {
      get() {
        throw new Error('zq');
      },
      getPrototypeOf() {
        throw new Error('zq');
      },
    });
    const circular = new Error('zq');
    circular.cause = circular;
    for (const value of [hostile, circular, Object.create(null), null, undefined, 7n, () => 1]) {
      expect(logged(value)).not.toContain('zq');
    }
  });
});

describe('describeError', () => {
  it.each([
    [`D1_ERROR: no such column: "${QUESTION}" at offset 7: SQLITE_ERROR`, 'd1_no_such_column'],
    [`D1_ERROR: near "${QUESTION}": syntax error at offset 9: SQLITE_ERROR`, 'd1_syntax_error'],
    ['D1_ERROR: D1 DB is overloaded. Requests queued for too long.', 'd1_overloaded'],
    ['D1_ERROR: something new: SQLITE_CONSTRAINT', 'd1_error'],
    ['embed: expected 1 vectors, got none', 'embedding_count_mismatch'],
  ])('tells the kind of a failure known only from its message (%#)', (message, code) => {
    expect(describeError(new Error(message))).toEqual([{ type: 'Error', code }]);
  });

  it('reads the status of a thrown Response and of a provider error sent mid-stream', () => {
    expect(describeError(new Response(QUESTION, { status: 503 }))).toEqual([
      { type: 'Response', status: 503 },
    ]);
    expect(describeError({ message: QUESTION, type: 'server_error', code: 500 })).toEqual([
      { type: 'object', code: 'server_error', status: 500 },
    ]);
  });

  it('knows every error the installed AI SDK exports', () => {
    // AISDKError is the base class; the others are named after their export.
    const names = Object.keys(sdk).filter((key) => /Error$/.test(key) && key !== 'AISDKError');
    expect(names).toContain('APICallError');
    const unknown = names.filter(
      (name) => describeError({ name: `AI_${name}` })[0]!.type !== `AI_${name}`,
    );
    expect(unknown).toEqual([]);
  });

  it('stops after a few causes', () => {
    let error = new Error('innermost');
    for (let i = 0; i < 10; i += 1) error = new Error('outer', { cause: error });
    expect(describeError(error)).toHaveLength(5);
  });
});

describe('requestIdOf', () => {
  const request = (ray?: string) =>
    new Request('https://sigma.test/', { headers: ray ? { 'CF-Ray': ray } : {} });

  it('takes only the shape Cloudflare sends', () => {
    expect(requestIdOf(request('0123456789abcdef-SOF'))).toBe('0123456789abcdef-SOF');
    expect(requestIdOf(request('0123456789abcdef'))).toBe('0123456789abcdef');
    expect(requestIdOf(request('kolko plati obshtina'))).toBeUndefined();
    expect(requestIdOf(request())).toBeUndefined();
  });
});

describe('withSafeBody', () => {
  const bytes = new TextEncoder().encode('data: 1\n\n');
  const wrap = (source: UnderlyingDefaultSource<Uint8Array>) => {
    const onFailure = vi.fn();
    const init = { status: 207, statusText: 'Partial', headers: { 'X-Test': 'kept' } };
    const stream = new ReadableStream<Uint8Array>(source, { highWaterMark: 0 });
    return { onFailure, response: withSafeBody(new Response(stream, init), onFailure) };
  };

  it('keeps the status, the headers and the bytes', async () => {
    let sent = 0;
    const { onFailure, response } = wrap({
      pull: (controller) => (sent++ < 2 ? controller.enqueue(bytes) : controller.close()),
    });
    expect([response.status, response.statusText]).toEqual([207, 'Partial']);
    expect(response.headers.get('X-Test')).toBe('kept');
    expect(await response.text()).toBe('data: 1\n\ndata: 1\n\n');
    expect(onFailure).not.toHaveBeenCalled();
    const empty = new Response(null, { status: 204 });
    expect(withSafeBody(empty, onFailure)).toBe(empty);
  });

  it('asks the source only for what the client reads', async () => {
    const pull = vi.fn((controller: ReadableStreamDefaultController) => controller.enqueue(bytes));
    const reader = wrap({ pull }).response.body!.getReader();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(pull).not.toHaveBeenCalled();
    await reader.read();
    await reader.read();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(pull).toHaveBeenCalledTimes(2);
  });

  it('hands the raw error to the caller and a constant one to the reader', async () => {
    const raw = new Error(QUESTION, { cause: QUESTION });
    const { onFailure, response } = wrap({
      pull: () => {
        throw raw;
      },
    });
    const error: unknown = await response.text().catch((thrown: unknown) => thrown);
    expect(error).toEqual(new Error('assistant stream failed'));
    expect(error).not.toHaveProperty('cause');
    expect(onFailure.mock.calls).toEqual([[raw]]);
  });

  it('passes a cancellation on, in the middle of a read too, and reports no failure', async () => {
    const cancel = vi.fn();
    const { onFailure, response } = wrap({ pull: () => new Promise(() => {}), cancel });
    const reader = response.body!.getReader();
    const pending = reader.read();
    await reader.cancel('gone');
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(cancel).toHaveBeenCalledWith('gone');
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('does not answer a cancellation with the raw error of a source that has failed', async () => {
    const { onFailure, response } = wrap({ start: (body) => body.error(new Error(QUESTION)) });
    await expect(response.body!.cancel()).resolves.toBeUndefined();
    expect(onFailure).not.toHaveBeenCalled();
  });
});
