import { describe, expect, it, vi } from 'vitest';

import { addPart, EMPTY_ANSWER, readParts, type StreamPart } from './ui-stream';

const bytes = (text: string) => new TextEncoder().encode(text);
const streamOf = (chunks: Uint8Array[], cancel?: () => void) =>
  new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.shift();
      if (next) controller.enqueue(next);
      else if (!cancel) controller.close();
    },
    cancel,
  });
async function read(...chunks: (string | Uint8Array)[]) {
  const parts: StreamPart[] = [];
  const all = chunks.map((chunk) => (typeof chunk === 'string' ? bytes(chunk) : chunk));
  for await (const part of readParts(streamOf(all))) parts.push(part);
  return parts;
}
const text = (delta: string): StreamPart => ({ type: 'text-delta', id: '0', delta });
const line = (part: unknown) => `data: ${JSON.stringify(part)}\n\n`;

describe('the reader of the stream', () => {
  const stream = `${line(text('Община'))}: a comment\r\n\r\ndata: {"type":\r\ndata: "finish"}\r\n\r\ndata: [DONE]\n\n`;

  it('gives the same parts wherever the bytes are split, inside a letter too', async () => {
    const all = bytes(stream);
    const expected = [text('Община'), { type: 'finish' }];
    expect(await read(stream)).toEqual(expected);
    for (let at = 1; at < all.length; at++)
      expect(await read(all.slice(0, at), all.slice(at)), `split at ${at}`).toEqual(expected);
    expect(await read(...Array.from(all, (byte) => Uint8Array.of(byte)))).toEqual(expected);
  });

  it('passes over damaged events and goes on with the next', async () => {
    const damaged = [
      'data: {"type":"text-del\n\n',
      'data: 5\n\n',
      'data: null\n\n',
      'data: []\n\n',
    ];
    damaged.push('data: {"kind":"x"}\n\n', 'data: {"type":7}\n\n', 'garbage\n\n', 'data:\n\n');
    for (const event of damaged)
      expect(await read(line(text('а')), event, line(text('б'))), event).toEqual([
        text('а'),
        text('б'),
      ]);
  });

  it('drops an event that was cut, and reads nothing after [DONE]', async () => {
    expect(await read(line(text('а')), 'data: {"type":"finish"}\n')).toEqual([text('а')]);
    expect(await read('data: [DONE]\n\n', line(text('а')))).toEqual([]);
  });

  it('ends the turn on the server when nobody reads on', async () => {
    const cancel = vi.fn();
    for await (const part of readParts(streamOf([bytes(line(text('а')))], cancel))) {
      expect(part).toEqual(text('а'));
      break;
    }
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

const answer = (...parts: StreamPart[]) => parts.reduce(addPart, EMPTY_ANSWER);
const report = (title: string, blocks: unknown[] = [{ type: 'text', md: 'x' }]) => ({
  title,
  question: 'q',
  watermark: 'ai-generated',
  blocks,
});
const call = (id: string, toolName: string): StreamPart => ({
  type: 'tool-input-available',
  toolCallId: id,
  toolName,
  input: {},
});
const output = (id: string, value: unknown): StreamPart => ({
  type: 'tool-output-available',
  toolCallId: id,
  output: value,
});

describe('the answer from the parts', () => {
  it('collects the text as it comes, each step in a part of its own', () => {
    const start: StreamPart = { type: 'text-start', id: '0' };
    expect(answer(start, text('Ето '), text('го.'), start, text('И още.')).parts).toEqual([
      { kind: 'text', id: '0', text: 'Ето го.' },
      { kind: 'text', id: '0', text: 'И още.' },
    ]);
    expect(answer(text('без начало')).parts).toEqual([
      { kind: 'text', id: '0', text: 'без начало' },
    ]);
    expect(answer({ type: 'text-delta', id: '0', delta: 5 }).parts).toEqual([]);
  });

  it('says what is being done in words, never the name of a tool', () => {
    const thinking = EMPTY_ANSWER.activity;
    expect(answer(call('1', 'run_sql')).activity).toBe('Търси в базата…');
    expect(
      answer({ type: 'tool-input-start', toolCallId: '1', toolName: 'emit_report' }).activity,
    ).toBe('Съставя справката…');
    for (const name of ['describe_schema', 'semantic_search', 'eop_fetch', 'source_link']) {
      const { activity } = answer(call('1', name));
      expect(activity).toMatch(/^[А-Я][а-яА-Я ]+…$/);
      expect(activity).not.toBe(thinking);
    }
    for (const name of ['drop_tables', 'constructor'])
      expect(answer(call('1', name)).activity).toBe(thinking);
    for (const end of [
      output('1', { ok: false }),
      { type: 'tool-output-error', toolCallId: '1', errorText: 'SQL near SELECT' },
      { type: 'tool-input-error', toolCallId: '1', errorText: 'x' },
    ])
      expect(answer(call('1', 'run_sql'), end)).toMatchObject({ activity: thinking, parts: [] });
  });

  it('shows a report only when emit_report has succeeded', () => {
    const good = { ok: true, report: report('Справка') };
    expect(answer(call('1', 'emit_report'), output('1', good)).parts).toEqual([
      { kind: 'report', report: report('Справка') },
    ]);
    for (const refused of [
      { ok: false, errors: ['bad'], report: report('Справка') },
      { ok: 'true', report: report('Справка') },
      { ok: true },
      { ok: true, report: { title: 5, blocks: [] } },
      { ok: true, report: { title: 'Справка', blocks: {} } },
      null,
      'ok',
    ])
      expect(answer(call('1', 'emit_report'), output('1', refused)).parts).toEqual([]);
    // The same shape from another tool, or from a call nobody made, is not a report.
    expect(answer(call('1', 'run_sql'), output('1', good)).parts).toEqual([]);
    expect(answer(output('1', good)).parts).toEqual([]);
  });

  it('puts a corrected report in the place of the first one', () => {
    const { parts } = answer(
      call('1', 'emit_report'),
      output('1', { ok: true, report: report('А', []) }),
      call('2', 'emit_report'),
      output('2', { ok: true, report: report('Б') }),
      call('3', 'emit_report'),
      output('3', { ok: true, report: report('А') }),
    );
    expect(parts).toEqual([
      { kind: 'report', report: report('А') },
      { kind: 'report', report: report('Б') },
    ]);
  });

  it('leaves out a block it does not know, or whose shape is wrong, and keeps the rest', () => {
    const known = [
      { type: 'text', md: 'x' },
      { type: 'callout', title: 'т', md: 'x' },
      { type: 'totals', items: [] },
      { type: 'facts', items: [] },
      { type: 'table', columns: [], rows: [] },
      { type: 'bar', points: [] },
      { type: 'flows', edges: [] },
      { type: 'timeseries', points: [] },
    ];
    const unknown = [
      { type: 'video', src: 'x' },
      { type: 'constructor' },
      { type: 'text' },
      { type: 'callout', md: 'x' },
      { type: 'table', columns: [] },
      { type: 'bar', points: 'x' },
      { md: 'x' },
      null,
      'text',
    ];
    const { parts } = answer(
      call('1', 'emit_report'),
      output('1', {
        ok: true,
        report: report(
          'Справка',
          known.flatMap((b, i) => [unknown[i], b]),
        ),
      }),
    );
    expect(parts).toEqual([{ kind: 'report', report: report('Справка', known) }]);
  });

  it('keeps why it ended, and ignores parts it does not know', () => {
    expect(answer({ type: 'finish', finishReason: 'length' }).finish).toBe('length');
    expect(answer({ type: 'finish' }).finish).toBe('stop');
    expect(answer({ type: 'error', errorText: 'Лимитът свърши.' }).error).toBe('Лимитът свърши.');
    expect(answer({ type: 'error' }).error).toBe('');
    expect(addPart(EMPTY_ANSWER, { type: 'finish-step' })).toBe(EMPTY_ANSWER);
    expect(addPart(EMPTY_ANSWER, { type: 'reasoning-delta', delta: 'x' })).toBe(EMPTY_ANSWER);
  });
});
