import { REPORTS, type DemoReport } from './reports';

/** One way to write what people write in several. Any other punctuation stays, and then nothing matches. */
const plain = (text: string) =>
  text
    .normalize('NFC')
    .toLowerCase()
    .replace(/[‐‑–—−]/g, '-')
    .replace(/[„“”«»]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/ ?[?.!]$/, '');

/** The names in the first column of a report, without the total, each also in quotes. */
const names = (id: string) =>
  REPORTS.find((report) => report.id === id)!
    .rows.slice(0, -1)
    .flatMap((row) => [plain(row[0]!), `"${plain(row[0]!)}"`])
    .join('|');

const PLACES: Record<string, string> = {
  authority: names('authorities'),
  supplier: names('suppliers'),
  sector: names('sectors'),
  year: `(?:${names('years')})(?: ?г\\.?| година)?`,
};

const PATTERNS = REPORTS.map((report) => ({
  report,
  pattern: new RegExp(
    `^(?:${report.phrasings.join('|')})$`.replace(
      /\{(\w+)\}/g,
      (_, place) => `(?:${PLACES[place]})`,
    ),
  ),
}));

/** The sample report for a question, found in the browser: nothing is sent and nothing is kept. There is one
 *  only when the whole question is one of the phrasings of a report. A list of allowed words would not do:
 *  names and questions about people can be put together from harmless words. */
export function answerDemoQuestion(question: string): DemoReport | null {
  const text = plain(question);
  return PATTERNS.find(({ pattern }) => pattern.test(text))?.report ?? null;
}
