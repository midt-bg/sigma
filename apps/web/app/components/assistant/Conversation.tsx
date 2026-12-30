import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';

import {
  answerText,
  conversation,
  MAX_QUESTION_CHARS,
  type Turn,
} from '../../lib/assistant/conversation';
import stylesheet from '../../styles/assistant.css?url&no-inline';
import { Prose } from './Prose';
import { ReportView } from './ReportView';

const subscribe = () => () => {};

/** False in the HTML of the server and until React takes it over: the controls that need a script wait for it. */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
}

/** The styles of the assistant load with its code, so a site without it does not carry them. */
export function AssistantStyles() {
  return <link rel="stylesheet" href={stylesheet} precedence="default" />;
}

/** Always in view beside the answers, in the text version of the site as well (AccessibilityWidget.tsx). */
export function AssistantLabel() {
  return (
    <p className="assistant-label">AI асистент (BgGPT) · числата са от публичната база на СИГМА</p>
  );
}

const QUESTIONS = [
  'Кои възложители имат договори за най-голяма стойност?',
  'Кои компании са спечелили най-много от обществени поръчки?',
  'Как се променя стойността на договорите по години?',
  'В кои сектори се сключват договори за най-голяма стойност?',
  'Какъв дял от договорите са с една оферта?',
];

const NO_TURNS: readonly Turn[] = [];
const MAX_ANNOUNCED_CHARS = 300;

/** What a screen reader hears: that a question is on its way, what is being done, and the end. The answer itself is
 *  not read out word by word as it comes. */
function announcement(turns: readonly Turn[]): string {
  const turn = turns.at(-1);
  if (!turn) return '';
  if (turn.state === 'running') return `Въпросът е изпратен. ${turn.answer.activity}`;
  const text = answerText(turn.answer);
  const heard =
    text.length > MAX_ANNOUNCED_CHARS ? `${text.slice(0, MAX_ANNOUNCED_CHARS).trimEnd()}…` : text;
  // The number makes the same answer, given twice, a new text that is read out again.
  return [`Отговор ${turns.length}.`, heard, turn.note].filter(Boolean).join(' ');
}

/** It goes away with the running turn. Whoever stands on it then goes on from the field, not from the top. */
function StopButton({ field }: { field: RefObject<HTMLInputElement | null> }) {
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const own = button.current;
    return () => {
      if (own && document.activeElement === own) field.current?.focus();
    };
  }, [field]);
  return (
    <button ref={button} type="button" onClick={conversation.stop}>
      Спри
    </button>
  );
}

const TurnView = memo(function TurnView({
  turn,
  isLast,
  field,
}: {
  turn: Turn;
  isLast: boolean;
  field: RefObject<HTMLInputElement | null>;
}) {
  const running = turn.state === 'running';
  return (
    <>
      <p className="assistant-asked">
        <span className="sr-only">Въпрос: </span>
        {turn.question}
      </p>
      <div aria-busy={running}>
        {turn.answer.parts.map((part, i) =>
          part.kind === 'text' ? (
            <Prose key={i} text={part.text} />
          ) : (
            <ReportView key={i} report={part.report} />
          ),
        )}
      </div>
      {running && (
        <div className="assistant-status">
          <p>{turn.answer.activity}</p>
          <StopButton field={field} />
        </div>
      )}
      {turn.note && (
        <div className="assistant-status">
          <p>{turn.note}</p>
          {isLast && turn.state !== 'done' && (
            <button
              type="button"
              onClick={() => {
                // The button goes away with the failed turn.
                if (conversation.retry()) field.current?.focus();
              }}
            >
              Опитай отново
            </button>
          )}
        </div>
      )}
    </>
  );
});

/** The questions and answers. The panel and the page show the same ones; they live in the memory of the open page
 *  alone. The field has no name and the button waits for the script, so the browser cannot send it by itself. */
export function Conversation() {
  const hydrated = useHydrated();
  const turns = useSyncExternalStore(conversation.subscribe, conversation.getTurns, () => NO_TURNS);
  const [draft, setDraft] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const last = useRef<HTMLLIElement>(null);
  const fieldId = useId();
  const lastTurn = turns.at(-1);
  const running = lastTurn?.state === 'running';
  const shown = useRef(lastTurn?.id);

  // What was typed before the script came is in the field and not yet here.
  useEffect(() => setDraft(field.current!.value), []);

  useEffect(() => {
    // To a new question only: whoever opens the page with a conversation in it starts from its top.
    if (lastTurn && lastTurn.id !== shown.current) last.current?.scrollIntoView({ block: 'start' });
    shown.current = lastTurn?.id;
  }, [lastTurn?.id]);

  return (
    <div className="assistant">
      <p className="assistant-hint" id={`${fieldId}-ready`}>
        Готови въпроси
      </p>
      <ul className="assistant-questions" aria-labelledby={`${fieldId}-ready`}>
        {QUESTIONS.map((question) => (
          <li key={question}>
            <button
              type="button"
              disabled={!hydrated}
              aria-disabled={running || undefined}
              onClick={() => conversation.ask(question)}
            >
              {question}
            </button>
          </li>
        ))}
      </ul>
      {turns.length > 0 && (
        <ol className="assistant-turns" aria-label="Въпроси и отговори">
          {turns.map((turn) => (
            <li key={turn.id} ref={turn === lastTurn ? last : undefined}>
              <TurnView turn={turn} isLast={turn === lastTurn} field={field} />
            </li>
          ))}
        </ol>
      )}
      <form
        className="assistant-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (conversation.ask(draft)) setDraft('');
        }}
      >
        <label htmlFor={fieldId}>Твоят въпрос</label>
        <div>
          <input
            ref={field}
            id={fieldId}
            type="text"
            autoComplete="off"
            maxLength={MAX_QUESTION_CHARS}
            aria-describedby={`${fieldId}-note`}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <button type="submit" disabled={!hydrated} aria-disabled={running || undefined}>
            Попитай
          </button>
        </div>
        <p className="assistant-hint" id={`${fieldId}-note`}>
          Въпросът се изпраща до BgGPT на INSAIT. Не въвеждай лични данни.
        </p>
      </form>
      <p className="sr-only" aria-live="polite">
        {announcement(turns)}
      </p>
    </div>
  );
}
