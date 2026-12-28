// The authorities a visitor finds through the search box and then on /search. The box sends the text as typed, the
// page only its terms (no punctuation, no one-letter words), and both must put the same authority first. Both
// loaders run over a real FTS5 index. All names are invented.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { d1FromSqlite } from '@sigma/test-support';
import type { SearchResults } from '@sigma/api-contract';
import { loader as page } from './search';
import { loader as suggest } from './search.suggest';

const migrations = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../packages/db/migrations',
);

let sqlite: DatabaseSync | undefined;
afterEach(() => {
  sqlite?.close();
  sqlite = undefined;
});

/** An index of these authorities, among others the queries do not match. */
function index(titles: string[]) {
  sqlite = new DatabaseSync(':memory:');
  for (const f of readdirSync(migrations)
    .filter((name) => name.endsWith('.sql'))
    .sort())
    sqlite.exec(readFileSync(resolve(migrations, f), 'utf8'));
  const insert = sqlite.prepare(
    "INSERT INTO search_index (kind, ref, title, ident, subtitle, amount) VALUES ('authority', ?, ?, '', '', 1)",
  );
  for (let i = 0; i < 200; i++) insert.run(`auth:x${i}`, `Болница Пример ${i}`);
  titles.forEach((title, i) => insert.run(`auth:${i}`, title));
}

/** The authorities each of the two shows for what the visitor typed. */
async function found(typed: string) {
  const args = (path: string) =>
    ({
      request: new Request(`https://example.test${path}?q=${encodeURIComponent(typed)}`),
      context: { cloudflare: { env: { DB: d1FromSqlite(sqlite!) } } },
    }) as never;
  const titles = (results: SearchResults) =>
    results.groups.find((g) => g.kind === 'authority')!.hits.map((h) => h.title);
  const answer = (await suggest(args('/search/suggest'))) as { data: SearchResults };
  return {
    box: titles(answer.data),
    page: titles((await page(args('/search'))).results),
  };
}

const VILLAGES = ['Перце', 'Листец', 'Камъче', 'Капка', 'Звънче', 'Щурче'];

// Seven rows for each query, the one meant last, and six are shown.
describe('the authority named exactly as typed is first in the box and on the page', () => {
  const long = (village: string) => `Общински център за подкрепа на деца от район ${village}`;
  it.each([
    ['a number', VILLAGES.map((_, i) => `Детска градина № ${i + 1}`), 'Детска градина № 7'],
    ['the ninth word', VILLAGES.map(long), long('Тестово')],
    [
      'an initial',
      VILLAGES.map((v) => `Училище „Перце“ Тестово, ${v} Тестово`),
      'Училище „Перце“, с. Тестово',
    ],
  ])('%s', async (_, others, name) => {
    index([...others, name]);
    for (const typed of [name, name.toUpperCase(), name.replace(/[„“,.]/g, ' ')]) {
      const { box, page } = await found(typed);
      expect(box[0], typed).toBe(name);
      expect(page[0], typed).toBe(name);
    }
  });
});

// The school of a village called like the school.
describe('an authority whose own name repeats a word stays first', () => {
  const NAME = 'Средно училище, с. Средно Село';
  const SHORT = 'СУ „Средно“ – с. Средно Село';
  it.each([
    ['one word', NAME, 'средно'],
    ['the full name', NAME, NAME],
    ['a dash', NAME, 'СРЕДНО УЧИЛИЩЕ – СРЕДНО СЕЛО'],
    ['quotes', SHORT, SHORT],
    ['other quotes', SHORT, 'СУ "СРЕДНО" - СРЕДНО СЕЛО'],
    ['an abbreviation', SHORT, 'су средно'],
  ])('%s', async (_, name, typed) => {
    const type = name === NAME ? 'Средно училище' : 'СУ „Средно“';
    index([...VILLAGES.map((village) => `${type}, село ${village} на Община Тестово`), name]);
    const { box, page } = await found(typed);
    expect(box[0]).toBe(name);
    expect(page[0]).toBe(name);
  });
});

it('does not take „Детска градина № 8“ for the name „детска градина“', async () => {
  const names = [...VILLAGES.map((v) => `Детска градина ${v}`), 'Детска градина № 8'];
  index(names);
  const { box, page } = await found('детска градина');
  // All rank the same: the order of the index.
  expect(box).toEqual(names.slice(0, 4));
  expect(page).toEqual(names.slice(0, 6));
});
