import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeD1 } from '@sigma/test-support';

import { runAssistant, type AgentEnv } from './agent';
import { memoryBucket } from './fixtures/memory-bucket';
import { WITHHELD } from './ui-stream';

// The request as it leaves for the provider, through the real SDK and its real adapter: only `fetch` is a double.
const sse = (...choices: object[]) =>
  new Response(
    [...choices.map((choice) => JSON.stringify({ id: 'c', choices: [choice] })), '[DONE]']
      .map((data) => `data: ${data}\n\n`)
      .join(''),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
const answer = () => sse({ index: 0, delta: { content: 'Край.' }, finish_reason: 'stop' });

let fetchMock: ReturnType<typeof vi.fn>;
let quota: ReturnType<typeof memoryBucket>;
beforeEach(() => {
  quota = memoryBucket();
  fetchMock = vi.fn(async () => answer());
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

async function turn(env: Partial<AgentEnv> = {}, abortSignal?: AbortSignal) {
  const response = await runAssistant({
    env: { BGGPT_API_KEY: 'k-test', BGGPT_DAILY_CALLS: '10', REPORTS: quota.bucket, ...env },
    ctx: { db: fakeD1([]).db, results: [] },
    messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Здравей' }] }],
    abortSignal,
  });
  return response.text();
}
const sent = (call = 0) => {
  const [url, init] = fetchMock.mock.calls[call] as [string, RequestInit];
  return { url: String(url), init, headers: new Headers(init.headers), body: String(init.body) };
};

describe('the request to BgGPT', () => {
  it('goes to its address and model, with what the provider needs and with the key', async () => {
    expect(await turn()).toContain('Край.');
    const { url, init, headers, body } = sent();
    expect(url).toBe('https://api.mamay.ai/v1/chat/completions');
    expect(init.method).toBe('POST');
    // Exactly: the SDK adds its own name to whatever User-Agent it is given, and the provider answers 403.
    expect(headers.get('User-Agent')).toBe('Mozilla/5.0');
    expect(headers.get('Authorization')).toBe('Bearer k-test');
    expect(headers.get('Content-Type')).toBe('application/json');
    const request = JSON.parse(body);
    expect(request).toMatchObject({
      model: 'bggpt-gemma4-31b-it-bg-gptq-w4a16',
      stream: true,
      tool_choice: 'auto',
      skip_special_tokens: false,
      chat_template_kwargs: { enable_thinking: false },
    });
    // What the SDK has put into the body stays.
    expect(request.messages.at(-1)).toEqual({ role: 'user', content: 'Здравей' });
    expect(request.tools.map((tool: { function: { name: string } }) => tool.function.name)).toEqual(
      expect.arrayContaining(['run_sql', 'emit_report']),
    );
  });

  it('takes the address and the model from the environment', async () => {
    await turn({ AI_GATEWAY_BASE_URL: 'https://gateway.example.org/v1', BGGPT_MODEL: 'other' });
    expect(sent().url).toBe('https://gateway.example.org/v1/chat/completions');
    expect(JSON.parse(sent().body).model).toBe('other');
  });

  it('is the same in every step and retry, each counted before it is sent', async () => {
    const counted: number[] = [];
    const answers = [
      () => new Response('{}', { status: 429, headers: { 'retry-after-ms': '1' } }),
      () =>
        sse(
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 't1',
                  type: 'function',
                  function: { name: 'describe_schema', arguments: '{}' },
                },
              ],
            },
          },
          { index: 0, delta: {}, finish_reason: 'tool_calls' },
        ),
      answer,
    ];
    fetchMock.mockImplementation(async () => {
      counted.push(JSON.parse([...quota.objects.values()][0]!).calls);
      return answers.shift()!();
    });
    await turn();
    expect(counted).toEqual([1, 2, 3]);
    for (const call of [0, 1, 2]) {
      expect(sent(call).headers.get('User-Agent')).toBe('Mozilla/5.0');
      expect(JSON.parse(sent(call).body)).toMatchObject({
        skip_special_tokens: false,
        chat_template_kwargs: { enable_thinking: false },
      });
    }
  });

  it('is not sent at all over the budget', async () => {
    await turn({ BGGPT_DAILY_CALLS: undefined });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ends with the visitor', async () => {
    const client = new AbortController();
    fetchMock.mockImplementation(async () => {
      client.abort();
      return answer();
    });
    await turn({}, client.signal);
    expect(sent().init.signal!.aborted).toBe(true);
  });
});

describe('a figure in the model’s own words', () => {
  const shown = async (...words: string[]) => {
    const deltas = words.map((content) => ({ index: 0, delta: { content } }));
    fetchMock.mockImplementation(async () =>
      sse(...deltas, { index: 0, delta: {}, finish_reason: 'stop' }),
    );
    return [...(await turn()).matchAll(/"type":"text-delta"[^\n]*?"delta":("(?:[^"\\]|\\.)*")/g)]
      .map(([, delta]) => JSON.parse(delta!) as string)
      .join('');
  };

  it('does not reach the visitor, however it is split', async () => {
    expect(await shown('Общо 123', '456 евро.')).toBe(WITHHELD);
    expect(
      await shown(
        'Проверих. Сключени са 1',
        '38 дого',
        'вора. Общо 12 ',
        'млн. евро. ',
        'Виж справ',
        'ката.',
      ),
    ).toBe(`Проверих. ${WITHHELD} Виж справката.`);
    expect(await shown('Брой договори: **1', '38**')).toBe(WITHHELD);
    expect(await shown('Колко? 12. ', 'Виж.')).toBe(`Колко? ${WITHHELD}`);
    expect(await shown('Най-много са\n12', ' договора\n\nКрай')).toBe(`${WITHHELD}\n\nКрай`);
  });

  it('leaves neither tags nor the figures of a hidden address', async () => {
    expect(
      await shown('Ето <b>всичко', '</b>. Виж [това](javascript:alert(1)). <img src=x1>'),
    ).toBe('Ето всичко. Виж [това](javascript:alert(1)). ');
    expect(await shown('Брой: <b>1', '38</b>')).toBe(WITHHELD);
  });

  it('is found in code, which is shown as it is written, however the sentences are cut', async () => {
    for (const text of [
      '`Пример. [Договори](138)`',
      '``Пример. [Договори](138)`',
      '`а` и `Пример. Втори. [Договори](138)` край',
    ])
      for (const words of [[text], text.split(/(?<= )/), [...text]])
        expect(await shown(...words), text).toBe(WITHHELD);
    expect(await shown('Виж `код` тук. Край ` е. Още.\n\n', 'Общо 5. Ново.')).toBe(
      `Виж \`код\` тук. Край \` е. Още.\n\n${WITHHELD} Ново.`,
    );
  });

  it('leaves the number of an article with it', async () => {
    const text = 'По чл. 20, ал. 1, т. 3 от закона. Чл. 5 от договора. Срокът е 6 месеца. Край.';
    expect(await shown(...text)).toBe(text);
  });

  it('leaves the rest as it was', async () => {
    const text =
      'Данните са от 2024 г. Виж:\n\n1. [договора](/contracts/aop:1234567)\n2. топ 10 възложители';
    expect(await shown(...text.split(/(?<= )/))).toBe(text);
  });
});
