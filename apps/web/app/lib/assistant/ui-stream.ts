// The browser's side of the answer of POST /assistant/chat: the UI message stream of the AI SDK (server-sent
// events, one JSON part each) turned into what the screen shows. The SDK has a reader of its own; bundled for a
// browser it is over 580 KB, because it validates with zod and carries the whole client, so this one reads the few
// parts the screen needs and passes over the rest.

import type { ResolvedBlock, ResolvedReport } from './report-schema';

export type StreamPart = { type: string; [field: string]: unknown };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';

function parsePart(data: string): StreamPart | undefined {
  try {
    const part: unknown = JSON.parse(data);
    return isRecord(part) && isText(part.type) ? (part as StreamPart) : undefined;
  } catch {
    return undefined; // one damaged event does not cost the rest of the answer
  }
}

/** The parts of the stream, however its bytes are split. An event that has not ended when the stream does is lost. */
export async function* readParts(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamPart> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rest = '';
  let data: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      const lines = (rest + decoder.decode(value, { stream: true })).split('\n');
      rest = lines.pop()!;
      for (const raw of lines) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5));
        if (line !== '' || data.length === 0) continue;
        const event = data.join('\n');
        data = [];
        if (event === '[DONE]') return;
        const part = parsePart(event);
        if (part) yield part;
      }
    }
  } finally {
    // Whoever stops reading also ends the turn on the server.
    void reader.cancel().catch(() => {});
  }
}

export type AnswerPart =
  { kind: 'text'; id: string; text: string } | { kind: 'report'; report: ResolvedReport };

export interface Answer {
  parts: readonly AnswerPart[];
  /** How many of the parts are from before the last step. */
  before: number;
  /** What the assistant is doing now, in words for the visitor. */
  activity: string;
  /** The tool of every call so far: the output of a call does not name it. */
  tools: Readonly<Record<string, string>>;
  /** The server's own words for a failure. */
  error?: string;
  /** Why the answer ended; absent while it goes on and when it broke off. */
  finish?: string;
}

/** Stands for what the server has held back of the model's own words (prose-guard.ts). */
export const WITHHELD = '(Изречение с число извън справка не се показва.)';

const THINKING = 'Обмисля отговора…';
const ACTIVITIES: Record<string, string> = {
  describe_schema: 'Преглежда какви данни има…',
  run_sql: 'Търси в базата…',
  semantic_search: 'Търси по смисъл…',
  eop_fetch: 'Проверява данните на ЦАИС ЕОП…',
  source_link: 'Събира връзки към източниците…',
  emit_report: 'Съставя справката…',
};

export const EMPTY_ANSWER: Answer = { parts: [], before: 0, activity: THINKING, tools: {} };

const SHAPES: Record<ResolvedBlock['type'], (block: Record<string, unknown>) => boolean> = {
  text: (b) => isText(b.md),
  callout: (b) => isText(b.title) && isText(b.md),
  totals: (b) => Array.isArray(b.items),
  facts: (b) => Array.isArray(b.items),
  table: (b) => Array.isArray(b.columns) && Array.isArray(b.rows),
  bar: (b) => Array.isArray(b.points),
  flows: (b) => Array.isArray(b.edges),
  timeseries: (b) => Array.isArray(b.points),
};

/** The report of a successful emit_report, with the blocks this version of the screen knows. */
function reportOf(output: unknown): ResolvedReport | undefined {
  if (!isRecord(output) || output.ok !== true || !isRecord(output.report)) return undefined;
  const { title, blocks } = output.report;
  if (!isText(title) || !Array.isArray(blocks)) return undefined;
  const known = blocks.filter(
    (block) =>
      isRecord(block) &&
      isText(block.type) &&
      Object.hasOwn(SHAPES, block.type) &&
      SHAPES[block.type as ResolvedBlock['type']](block),
  );
  return { ...(output.report as unknown as ResolvedReport), blocks: known };
}

function withText(answer: Answer, id: string, delta: string): Answer {
  const parts = [...answer.parts];
  // The ids start over in every step, so the text goes to the last one.
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    if (part.kind !== 'text' || part.id !== id) continue;
    parts[i] = { ...part, text: part.text + delta };
    return { ...answer, parts };
  }
  return { ...answer, parts: [...parts, { kind: 'text', id, text: delta }] };
}

function withReport(answer: Answer, report: ResolvedReport): Answer {
  // The model sometimes sends the same report again, corrected.
  const at = answer.parts.findIndex(
    (part) => part.kind === 'report' && part.report.title === report.title,
  );
  const part = { kind: 'report' as const, report };
  return {
    ...answer,
    parts:
      at < 0
        ? [...answer.parts, part]
        : answer.parts.map((earlier, i) => (i === at ? part : earlier)),
  };
}

/** The answer after one more part of the stream. A part it does not know changes nothing. */
export function addPart(answer: Answer, part: StreamPart): Answer {
  const id = isText(part.id) ? part.id : '';
  const call = isText(part.toolCallId) ? part.toolCallId : '';
  switch (part.type) {
    case 'start-step':
      return { ...answer, before: answer.parts.length };
    case 'text-start':
      return { ...answer, parts: [...answer.parts, { kind: 'text', id, text: '' }] };
    case 'text-delta':
      return isText(part.delta) ? withText(answer, id, part.delta) : answer;
    case 'tool-input-start':
    case 'tool-input-available': {
      const tool = isText(part.toolName) ? part.toolName : '';
      return {
        ...answer,
        activity: Object.hasOwn(ACTIVITIES, tool) ? ACTIVITIES[tool]! : THINKING,
        tools: { ...answer.tools, [call]: tool },
      };
    }
    case 'tool-output-available': {
      const next = { ...answer, activity: THINKING };
      // A refused emit_report is between the model and the server: the model corrects it and tries again.
      const report = answer.tools[call] === 'emit_report' && reportOf(part.output);
      return report ? withReport(next, report) : next;
    }
    case 'tool-input-error':
    case 'tool-output-error':
      return { ...answer, activity: THINKING };
    case 'error':
      return { ...answer, error: isText(part.errorText) ? part.errorText : '' };
    case 'finish':
      return { ...answer, finish: isText(part.finishReason) ? part.finishReason : 'stop' };
    default:
      return answer;
  }
}
