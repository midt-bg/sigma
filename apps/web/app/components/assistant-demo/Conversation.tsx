import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';

import { answerDemoQuestion } from '../../lib/assistant-demo/answer';
import { REPORTS, type DemoReport } from '../../lib/assistant-demo/reports';
import stylesheet from '../../styles/assistant-demo.css?url&no-inline';
import { DataTable } from '../DataTable';
import { TotalsStrip } from '../TotalsStrip';

const subscribe = () => () => {};

/** False in the HTML of the server and until React takes it over: the controls that need a script wait for it. */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
}

/** The styles of the demo load with its code, so a site without the demo does not carry them. */
export function DemoStyles() {
  return <link rel="stylesheet" href={stylesheet} precedence="default" />;
}

export function DemoBanner() {
  return (
    <p className="assistant-demo-banner">
      Демо режим (примерни данни) — без реални AI заявки и без изпращане на данни навън
    </p>
  );
}

export function ReportView({ report }: { report: DemoReport }) {
  return (
    <>
      <h3>{report.title}</h3>
      <p>{report.summary}</p>
      <TotalsStrip totals={report.metrics} label={`Основни числа: ${report.title}`} />
      <DataTable
        caption={report.title}
        scrollable
        columns={report.headers.map((header, i) => ({
          key: header,
          header,
          ...(i === 0 ? { isTitle: true } : { align: 'num' as const }),
          cell: (row: string[]) => row[i],
        }))}
        rows={report.rows}
        getKey={(row) => row[0]!}
      />
      <aside className="callout" aria-label="Как е сметнато">
        <strong>Как е сметнато.</strong> {report.method}
      </aside>
      <p className="assistant-demo-sample">
        Всички числа и организации в тази справка са примерни и не описват реални поръчки.
      </p>
    </>
  );
}

interface Turn {
  question: string;
  /** Nothing when the demo has no sample for the question. */
  report: DemoReport | null;
  /** Typed by the visitor: the report was then found by its words, not chosen by its title. */
  typed: boolean;
}

const NO_ANSWER =
  'Асистентът не профилира физически лица. Демото отговаря само на въпроси за обществени поръчки и в него няма примерен отговор за това. Изберете готов въпрос:';

function announcement(turns: Turn[]): string {
  if (turns.length === 0) return '';
  const { report } = turns.at(-1)!;
  const text = report ? `Примерна справка „${report.title}“. ${report.summary}` : NO_ANSWER;
  // The number makes the same answer, given twice, a new text that is read out again.
  return `Отговор ${turns.length}. ${text}`;
}

/** The questions and answers of the demo. They live in the memory of the page alone: no request, no storage, no
 *  address. The field has no name and the button waits for the script, so the browser cannot send it either. */
export function Conversation() {
  const hydrated = useHydrated();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState('');
  const last = useRef<HTMLLIElement>(null);
  const fieldId = useId();

  useEffect(() => {
    if (turns.length > 0) last.current?.scrollIntoView({ block: 'start' });
  }, [turns.length]);

  const add = (turn: Turn) => setTurns((before) => [...before, turn]);
  const questions = (
    <ul className="assistant-demo-questions">
      {REPORTS.map((report) => (
        <li key={report.id}>
          <button
            type="button"
            disabled={!hydrated}
            onClick={() => add({ question: report.question, report, typed: false })}
          >
            {report.question}
          </button>
        </li>
      ))}
    </ul>
  );

  return (
    <div className="assistant-demo">
      <p className="assistant-demo-label">Готови въпроси</p>
      {questions}
      {turns.length > 0 && (
        <ol className="assistant-demo-turns" aria-label="Въпроси и отговори">
          {turns.map(({ question, report, typed }, i) => (
            <li key={i} ref={i === turns.length - 1 ? last : undefined}>
              <p className="assistant-demo-asked">
                <span className="sr-only">Въпрос: </span>
                {question}
              </p>
              {report ? (
                <>
                  {typed && <p className="assistant-demo-label">Примерна справка по въпроса</p>}
                  <ReportView report={report} />
                </>
              ) : (
                <>
                  <p>{NO_ANSWER}</p>
                  {questions}
                </>
              )}
            </li>
          ))}
        </ol>
      )}
      <form
        className="assistant-demo-form"
        onSubmit={(event) => {
          event.preventDefault();
          const question = draft.trim();
          if (!question) return;
          add({ question, report: answerDemoQuestion(question), typed: true });
          setDraft('');
        }}
      >
        <label htmlFor={fieldId}>Ваш въпрос</label>
        <div>
          <input
            id={fieldId}
            type="text"
            autoComplete="off"
            maxLength={300}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <button type="submit" disabled={!hydrated}>
            Попитай
          </button>
        </div>
      </form>
      <p className="sr-only" aria-live="polite">
        {announcement(turns)}
      </p>
    </div>
  );
}
