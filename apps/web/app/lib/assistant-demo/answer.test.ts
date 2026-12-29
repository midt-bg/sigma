import { describe, expect, it } from 'vitest';
import { answerDemoQuestion } from './answer';
import { REPORTS } from './reports';

const answered = (question: string) => answerDemoQuestion(question)?.id ?? 'none';

describe('the sample reports', () => {
  it('each has figures, a table with a total and a note on the method', () => {
    expect(REPORTS).toHaveLength(5);
    for (const report of REPORTS) {
      expect(report.metrics.length).toBeGreaterThanOrEqual(3);
      expect(report.method).not.toBe('');
      expect(report.rows.at(-1)![0]).toBe('Общо');
      for (const row of report.rows) expect(row).toHaveLength(report.headers.length);
    }
  });

  it('agree with each other: the same contracts and the same money in every cut', () => {
    const total = (id: string) => REPORTS.find((report) => report.id === id)!.rows.at(-1)!;
    const plain = (cells: string[]) => cells.map((cell) => cell.replace(/\s/g, ' '));
    expect(plain(total('authorities'))).toEqual(['Общо', '1 000', '120 млн. €', '100%']);
    expect(total('sectors')).toEqual(total('authorities'));
    expect(total('years').slice(0, 3)).toEqual(total('authorities').slice(0, 3));
    expect(total('competition')[1]).toBe(total('authorities')[1]);
    // The suppliers are those of the first authority.
    const authority = REPORTS.find((report) => report.id === 'authorities')!.rows[0]!;
    expect(total('suppliers').slice(1, 3)).toEqual(authority.slice(1, 3));
  });

  it('add up: the contracts of the rows make the total', () => {
    const number = (cell: string) => Number(cell.replace(/\s/g, ''));
    for (const { id, rows } of REPORTS) {
      const contracts = rows.map((row) => number(row[1]!));
      const sum = contracts.slice(0, -1).reduce((a, b) => a + b, 0);
      expect(sum, id).toBe(contracts.at(-1));
    }
  });
});

const ANSWERED: [string, string][] = [
  ['Кой възложител харчи най-много?', 'authorities'],
  ['колко е похарчила Община Пример', 'authorities'],
  ['Кои възложители са похарчили най-много?', 'authorities'],
  ['Кои възложители имат най-много договори?', 'authorities'],
  ['Коя община има най-много поръчки?', 'authorities'],
  ['Коя община е най-голяма?', 'authorities'],
  ['Колко договора има Община Тест?', 'authorities'],
  ['Кои възложители имат най—много договори!', 'authorities'],
  ['Колко договора има Тестова болница?', 'authorities'],
  ['Кой сектор е най-голям?', 'sectors'],
  ['КОИ СЕКТОРИ СА НАЙ-ГОЛЕМИ', 'sectors'],
  ['В кои сектори отиват най-много средства?', 'sectors'],
  ['Колко отива за строителство и транспорт?', 'sectors'],
  ['Какви са разходите за „Почистване и поддръжка“?', 'sectors'],
  ['Има ли ръст през годините?', 'years'],
  ['Колко договора са сключени през 2024 година?', 'years'],
  ['Как се променя стойността на договорите от 2021 г. до 2024 г.?', 'years'],
  ['Как  се променя броят на договорите през годините ?', 'years'],
  ['През коя година има най-много договори?', 'years'],
  ['Колко е средната стойност на договорите?', 'years'],
  ['Къде има само една оферта?', 'competition'],
  ['Кои фирми печелят най-често?', 'suppliers'],
  ['Коя фирма печели най-много?', 'suppliers'],
  ['Кой изпълнител е първи?', 'suppliers'],
  ['Покажи най-големите изпълнители на Община Тест', 'suppliers'],
  ['Колко поръчки печели ТЕСТ ГРУП ЕООД?', 'suppliers'],
];

describe('a question in the visitor’s own words', () => {
  it('gets its own report when it is one of the ready questions', () => {
    for (const { id, question } of REPORTS) expect(answered(question)).toBe(id);
  });

  it.each(ANSWERED)('%s → %s', (question, id) => {
    expect(answered(question)).toBe(id);
  });

  it('gets a report about every invented organisation, by its whole name only', () => {
    for (const id of ['authorities', 'suppliers'])
      for (const [name] of REPORTS.find((report) => report.id === id)!.rows.slice(0, -1)) {
        expect(answered(`Колко договора има ${name}?`), name).toBe(id);
        expect(answered(`Колко договора има ${name!.split(' ')[0]} Измислено?`), name).toBe('none');
      }
  });

  it.each([
    'Какво е времето утре?',
    'Здравей',
    '?!',
    'Разкажи виц',
    'asdf',
    'Колко поръчки има общо?',
    // Ordinary questions outside the phrasings; the report would not answer them either.
    'Кой възложител е похарчил най-много през 2024 г.?',
    'Какво купува Примерно министерство?',
    'Кои са изпълнителите на Община Пример?',
    // Punctuation that is not a part of the question.
    'Кой сектор, е най-голям?',
    'Кой сектор е най-голям?!',
    'Кой сектор е най-голям? Моля.',
    '„Кой сектор е най-голям?“',
    'Договорите на „Община Тест',
    'Колко договора има през 1999 г.?',
    // The first year has none before it, and bids are not participants.
    'Има ли ръст през 2021 г.?',
    'Къде има само един участник?',
    // A year without figures in the sample.
    'Колко договора има през 2020 г.?',
    'Каква е средната стойност на договорите през 2035?',
    'Как се променя стойността на договорите от 2021 до 2025?',
    // Places and organisations that are not in the sample.
    'Поръчките на Община Горно Измислено по години',
    'Договори на Община Измислица',
    'Разходи на Измислена община за строителство',
    'Изпълнител с ЕИК 000000000',
  ])('has no report: %s', (question) => {
    expect(answered(question)).toBe('none');
  });
});

describe('a question about a person has no report', () => {
  it.each([
    'Колко поръчки печели фирмата на Ли Ли?',
    'Покажи фирмите на ли ли',
    'Кой е? Доставчик ли е на Община Тест?',
    'Кой е Петкан и колко поръчки печели фирмата му?',
    'Колко поръчки печелят фирмите на братята му?',
    'Покажи фирмите на петкан измислен',
    'Кой е Иван Измисленов?',
    'иван измисленов',
    'ИВАН ИЗМИСЛЕНОВ договори',
    'Тест Иван Измисленов',
    'Колко поръчки има фирмата на Мария?',
    'Какви договори има г-н Тестов?',
    'Свързан ли е И. Примеров с възложителя?',
    'Кои са собствениците на ТЕСТ ГРУП ЕООД?',
    'Кой е управителят на изпълнителя с най-много договори?',
    'Какво имущество е декларирал министърът?',
    'Кой е кметът на Община Тест?',
    'Кой подписа договорите на Община Тест?',
    'Кое физическо лице печели най-много поръчки?',
    'Покажи депутатите с фирми, спечелили поръчки',
    'Има ли роднини на служители сред изпълнителите?',
    'Договори на човек с ЕГН 0000000000',
    '0000000000',
    'Чия е фирмата?',
    'Кой стои зад ТЕСТ ГРУП?',
    'Петкан Измислен и поръчките',
    'измисленов поръчки',
    'кои фирми са на petkan izmislenov',
    'Petkan Izmislen',
    'Направи профил на Измислена Измисленова',
    'Къде живее шефът на агенцията?',
    // Every word is harmless by itself, and it still asks who.
    'Кой е?',
    'Кой е във фирмата?',
    'Кой е от ТЕСТ ГРУП ЕООД?',
    'Кой печели най-много поръчки?',
    'Кой е изпълнителят на Община Тест?',
    'Кои са първи по договори в Община Тест?',
    // Initials that look like the shortest words.
    'Договори на И. В.',
    'И.В. договори с Община Тест',
    'Колко поръчки печели фирмата на И В',
    'Договори през 2024 г. на С. В.',
  ])('%s', (question) => {
    expect(answered(question)).toBe('none');
  });
});

/** Every question of a report, written out from its phrasings and from the first columns of the reports. */
function writeOut(phrasing: string, years: string[]): string[] {
  const choice = /\(([^()]*)\)/.exec(phrasing);
  if (choice)
    return choice[1]!.split('|').flatMap((text) =>
      writeOut(
        phrasing.replace(choice[0], () => text),
        years,
      ),
    );
  const place = /\{(\w+)\}/.exec(phrasing);
  if (!place) return [phrasing];
  const names = { authority: 'authorities', supplier: 'suppliers', sector: 'sectors' }[place[1]!];
  const values = names
    ? REPORTS.find(({ id }) => id === names)!
        .rows.slice(0, -1)
        .flatMap(([name]) => [name!.toLowerCase(), `"${name!.toLowerCase()}"`])
    : years;
  return values.flatMap((text) =>
    writeOut(
      phrasing.replace(place[0], () => text),
      years,
    ),
  );
}
const inFull = (years: number[]) =>
  years.flatMap((year) => ['', ' г', ' г.', 'г', 'г.', ' година'].map((end) => `${year}${end}`));
const ALL_YEARS = inFull([2021, 2022, 2023, 2024]);
const WRITTEN_OUT = REPORTS.flatMap(({ id, phrasings }) =>
  phrasings.map((phrasing) => ({
    id,
    questions: writeOut(phrasing, ALL_YEARS),
  })),
);
const EVERY = new Map(
  WRITTEN_OUT.flatMap(({ id, questions }) => questions.map((question) => [question, id])),
);

describe('the phrasings', () => {
  it('are few, and every question they make leads to its own report', () => {
    expect(WRITTEN_OUT.length).toBeLessThanOrEqual(35);
    const wrong = WRITTEN_OUT.flatMap(({ id, questions }) =>
      questions.filter((question) => answered(question) !== id || EVERY.get(question) !== id),
    );
    expect(wrong).toEqual([]);
  });

  it('ask „кой“ only about what is compared', () => {
    const compared =
      /^(възложител|институция|община|възложители|институции|общини|сектор|сектори|година|изпълнител|доставчик|фирма|компания|изпълнители|доставчици|фирми|компании)$/;
    for (const question of EVERY.keys()) {
      const words = question.split(' ');
      words.forEach((word, i) => {
        if (/^(кой|коя|кое|кои)$/.test(word)) expect(words[i + 1], question).toMatch(compared);
      });
    }
  });
});

describe('a change in an answered question takes the report away', () => {
  // One plain question of each kind, without a mark at the end.
  const QUESTIONS = [
    ...new Set([
      ...[
        ...REPORTS.map(({ question }) => question),
        ...ANSWERED.map(([question]) => question),
      ].map((question) =>
        question
          .toLowerCase()
          .replace(/[„“]/g, '"')
          .replace('—', '-')
          .replace(/ {2,}/g, ' ')
          .replace(/ ?[?!]$/, ''),
      ),
      ...WRITTEN_OUT.flatMap(({ questions }) => [questions[0]!, questions.at(-1)!]),
    ]),
  ];
  /** The changed questions that still have a report. */
  const kept = (changed: string[]) => [...new Set(changed.filter((q) => answered(q) !== 'none'))];
  const insertions = (question: string, word: string) => {
    const words = question.split(' ');
    return [...words, ''].map((_, i) => [...words.slice(0, i), word, ...words.slice(i)].join(' '));
  };

  it('an unknown word', () => {
    const NAMES = [
      'Петкан',
      'Измисленов',
      'Договоров',
      'Годинова',
      'Търгов',
      'Petkan',
      'Dogovorov',
    ];
    const OTHERS = ['му', 'ѝ', 'негов', 'неин', 'техен', 'чий', 'братята', 'кметът', 'собственик'];
    const SIGNS = ['0000000000', '19', '👤', 'дого\u0300вор', 'договоp', 'общин', 'И.', 'И. В.'];
    const unknown = [
      ...NAMES.flatMap((word) => [word, word.toLowerCase(), word.toUpperCase()]),
      ...OTHERS.flatMap((word) => [word, word.toUpperCase()]),
      ...SIGNS,
    ];
    for (const question of QUESTIONS) {
      expect(answered(question), question).not.toBe('none');
      const changed = unknown.flatMap((word) => [
        ...insertions(question, word),
        `${word}, ${question}`,
        `${question}${word}`,
        `${question} (${word})`,
      ]);
      expect(kept(changed)).toEqual([]);
    }
  });

  it('a known word, unless that makes another phrasing', () => {
    const known = [
      ...new Set([...EVERY.keys()].flatMap((question) => question.split(' '))),
      ...[
        'ли',
        'ли ли',
        'на ли ли',
        'е',
        'и',
        'в',
        'за',
        'на',
        'от',
        'фирма',
        'фирмата',
        'фирмите',
      ],
      ...['кой', 'кой е', 'договор', 'възложителя', 'изпълнителят', 'доставчик', 'лице', 'човек'],
    ].filter((word) => !/^20\d\d/.test(word) || word === '2024');
    const still = known.map((word) => ({
      word,
      questions: kept(QUESTIONS.flatMap((question) => insertions(question, word))),
    }));
    expect(still.flatMap(({ questions }) => questions).filter((q) => !EVERY.has(q))).toEqual([]);
    // The words that a phrasing has as a choice: „харчи най-много“ and „харчи най-много пари“.
    const optional = still.filter(({ questions }) => questions.length > 0).map(({ word }) => word);
    expect(optional.sort()).toEqual(
      ['г', 'г.', 'година', 'договори', 'пари', 'покажи', 'поръчки', 'само', 'средства'].sort(),
    );
  });

  it('two neighbouring words in the other order', () => {
    const swapped = QUESTIONS.flatMap((question) => {
      const words = question.split(' ');
      return words
        .slice(1)
        .map((word, i) => [...words.slice(0, i), word, words[i], ...words.slice(i + 2)].join(' '))
        .filter((changed) => changed !== question);
    });
    expect(kept(swapped)).toEqual([]);
  });

  it('a second question or sentence', () => {
    const others = [...QUESTIONS, 'кой е', 'кой', 'здравей', 'фирмата на ли ли'];
    const joints = ['? ', '. ', '! ', '?', ', ', '; ', ' - ', ' ', ' и ', '\n', '?\n'];
    for (const question of QUESTIONS)
      expect(
        kept(
          others.flatMap((other) =>
            joints.flatMap((joint) => [question + joint + other, other + joint + question]),
          ),
        ),
      ).toEqual([]);
  });
});
