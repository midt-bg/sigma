// The conversation with the assistant, as the panel and the page /assistant both show it. It lives in the memory of
// the open page alone: nothing goes into storage, a cookie or the address, and closing the page ends it. One for
// the whole page, so there is never a second request while the first one runs.

import { hasWords, shownText } from './prose-text';
import { addPart, EMPTY_ANSWER, readParts, WITHHELD, type Answer } from './ui-stream';

export type TurnState = 'running' | 'done' | 'stopped' | 'failed';

export interface Turn {
  id: number;
  question: string;
  state: TurnState;
  answer: Answer;
  /** Said under the answer: what went wrong, or that it was stopped or cut. */
  note?: string;
}

export const MAX_QUESTION_CHARS = 1000;
// The server keeps the last 24 messages (routes/assistant.chat.tsx). Two of each earlier turn and the new question
// stay below that, so it never begins with an answer.
const MAX_EARLIER_TURNS = 11;
const MAX_ANSWER_CHARS = 4000;

const TRY_LATER = 'Асистентът не можа да отговори. Опитай отново след малко.';
const STATUS_NOTES: Record<number, string> = {
  400: 'Въпросът не беше приет. Промени го и опитай отново.',
  413: 'Въпросът или разговорът е твърде дълъг. Презареди страницата и задай по-кратък въпрос.',
  429: 'Въпросите са твърде много за кратко време. Изчакай една минута и опитай отново.',
  503: 'Асистентът временно не е достъпен. Опитай отново след малко.',
};
const NO_CONNECTION = 'Няма връзка със сайта. Провери интернет връзката си и опитай отново.';
const BROKEN_OFF = 'Връзката прекъсна, преди отговорът да завърши. Опитай отново.';
const NO_ANSWER = 'Асистентът не стигна до отговор. Опитай отново или задай въпроса по друг начин.';
const CUT = 'Отговорът спира дотук, защото стана твърде дълъг.';
const STOPPED = 'Ти спря отговора.';

/** The answer in words, for the model and for a screen reader: a report is named, its figures are not repeated. */
export const answerText = (answer: Answer): string =>
  answer.parts
    .map((part) => (part.kind === 'text' ? part.text.trim() : `Справка: ${part.report.title}`))
    .filter(Boolean)
    .join('\n\n');

function messages(earlier: readonly Turn[], question: string) {
  const message = (id: string, role: 'user' | 'assistant', text: string) => ({
    id,
    role,
    parts: [{ type: 'text', text }],
  });
  return [
    ...earlier
      .map((turn) => ({ ...turn, text: answerText(turn.answer).slice(0, MAX_ANSWER_CHARS) }))
      .filter(({ text }) => text)
      .slice(-MAX_EARLIER_TURNS)
      .flatMap(({ id, question: asked, text }) => [
        message(`u${id}`, 'user', asked),
        message(`a${id}`, 'assistant', text),
      ]),
    message('u', 'user', question),
  ];
}

/** How a turn ends once its stream has. */
function ending(answer: Answer): Pick<Turn, 'state' | 'note'> {
  if (answer.error !== undefined) return { state: 'failed', note: answer.error || TRY_LATER };
  // The model ends with one of these; `other` is what a provider that went silent halfway leaves behind.
  if (!['stop', 'length', 'tool-calls', 'content-filter'].includes(answer.finish ?? ''))
    return { state: 'failed', note: BROKEN_OFF };
  const report = answer.parts.some((part) => part.kind === 'report');
  // Without a report only the words of the last step are an answer: „Ще проверя“ before a search is not. With
  // `tool-calls` the steps ran out while it was still looking. A text whose figure was held back is no answer either.
  const text = answerText(
    report ? answer : { ...answer, parts: answer.parts.slice(answer.before) },
  );
  if (
    !hasWords(shownText(text)) ||
    answer.finish === 'content-filter' ||
    (!report && (answer.finish === 'tool-calls' || answerText(answer).includes(WITHHELD)))
  )
    return { state: 'failed', note: NO_ANSWER };
  return { state: 'done', note: answer.finish === 'length' ? CUT : undefined };
}

export function createConversation() {
  let turns: readonly Turn[] = [];
  let running: AbortController | undefined;
  let lastId = 0;
  const listeners = new Set<() => void>();

  const set = (next: readonly Turn[]) => {
    turns = next;
    for (const listener of listeners) listener();
  };
  const update = (change: Partial<Turn>) =>
    set([...turns.slice(0, -1), { ...turns.at(-1)!, ...change }]);

  async function run(question: string, controller: AbortController) {
    const { signal } = controller;
    let answer = EMPTY_ANSWER;
    let connected = false;
    try {
      const response = await fetch('/assistant/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: messages(turns.slice(0, -1), question) }),
        signal,
      });
      connected = true;
      const isStream = response.headers.get('Content-Type')?.startsWith('text/event-stream');
      if (!response.ok || !isStream || !response.body) {
        void response.body?.cancel().catch(() => {});
        return { state: 'failed', note: STATUS_NOTES[response.status] ?? TRY_LATER } as const;
      }
      for await (const part of readParts(response.body)) {
        if (signal.aborted) break;
        const next = addPart(answer, part);
        if (next !== answer) update({ answer: next });
        answer = next;
      }
      if (!signal.aborted) return ending(answer);
    } catch {
      if (!signal.aborted)
        return { state: 'failed', note: connected ? BROKEN_OFF : NO_CONNECTION } as const;
    }
    return { state: 'stopped', note: STOPPED } as const;
  }

  function stop() {
    running?.abort();
  }

  /** Sends the question, unless it is empty or the previous answer is not over. Says whether it did. */
  function ask(text: string): boolean {
    const question = text.trim().slice(0, MAX_QUESTION_CHARS);
    if (!question || running) return false;
    const controller = (running = new AbortController());
    lastId += 1;
    set([...turns, { id: lastId, question, state: 'running', answer: EMPTY_ANSWER }]);
    window.addEventListener('pagehide', stop);
    void run(question, controller).then((end) => {
      window.removeEventListener('pagehide', stop);
      running = undefined;
      update(end);
    });
    return true;
  }

  /** Asks the last question again when it was left without a whole answer. */
  function retry(): boolean {
    const last = turns.at(-1);
    if (running || (last?.state !== 'failed' && last?.state !== 'stopped')) return false;
    turns = turns.slice(0, -1);
    return ask(last.question);
  }

  return {
    ask,
    retry,
    stop,
    getTurns: () => turns,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export type Conversation = ReturnType<typeof createConversation>;

/** The one of this page. On the server nobody asks, so it stays empty there. */
export const conversation = createConversation();
