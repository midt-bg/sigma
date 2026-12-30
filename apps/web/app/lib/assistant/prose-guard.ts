// The model's own words on their way to the visitor. The screen says that the figures come from the database, and
// only those of a report do: the server binds them (report-schema.ts). A sentence with a figure of the model's own
// is therefore held back here, before it leaves the server, whatever the prompt has achieved.

import type { TextStreamPart, ToolSet } from 'ai';

import { markedAt } from './prose-text';
import { findProseNumbers, stripTags, type QueryResult } from './report-schema';
import { WITHHELD } from './ui-stream';

// Where the text may be cut without cutting a figure from its unit: after a paragraph, or after a full
// stop that no small letter follows („12 млн. евро“ goes on) and that is not of a list („1. Първо“) or „чл. 5“.
const BOUNDARY =
  /(?<!(?:^|\n)[ \t]*\d{1,2})(?<!(?<!\p{L})(?:[Чч]л|[Аа]л|[Тт])(?=\.\s+\d))[.!?…]["“)\]*_]*\s+(?=[^\s\p{Ll}])|\n[ \t]*\n/gu;

/** For `experimental_transform` of streamText: lets the text through sentence by sentence. `results` are those of the
 *  turn, for the names read from the database; the tools add to them while it runs. */
export function withholdFigures<TOOLS extends ToolSet>(
  results: readonly QueryResult[],
): TransformStream<TextStreamPart<TOOLS>, TextStreamPart<TOOLS>> {
  let id = '';
  let rest = '';
  let told = false; // once in a text is enough
  let lineStart = true; // where a number with a full stop is that of a list, and not an answer: „Колко? 12. Виж“

  const allowed = (written: string): string => {
    const sentence = stripTags(written); // the screen would show them as text
    const whole = lineStart ? sentence : `… ${sentence}`;
    if (sentence) lineStart = /\n\s*$/.test(sentence);
    if (findProseNumbers(whole, { results }).length === 0) return sentence;
    if (told) return '';
    told = true;
    return WITHHELD + (/\s+$/.exec(sentence)?.[0] ?? '');
  };

  return new TransformStream({
    transform(part, controller) {
      const release = (text: string) => {
        if (text) controller.enqueue({ type: 'text-delta', id, text });
      };
      if (part.type === 'text-delta') {
        id = part.id;
        rest += part.text;
        let from = 0;
        let ready = '';
        let marked: ReturnType<typeof markedAt> | undefined; // only when there is a place to cut
        for (const { index, 0: end } of rest.matchAll(BOUNDARY)) {
          if (!end.includes('\n') && (marked ??= markedAt(rest))(index)) continue; // no mark goes on over a line
          ready += allowed(rest.slice(from, index + end.length));
          from = index + end.length;
        }
        rest = rest.slice(from);
        release(ready);
        return;
      }
      if (part.type === 'text-start') {
        told = false;
        lineStart = true;
      }
      // Whatever ends the text also lets its last sentence go; a stream that breaks off loses it.
      if (['text-end', 'finish-step', 'error', 'abort'].includes(part.type)) {
        release(allowed(rest));
        rest = '';
      }
      controller.enqueue(part);
    },
  });
}
