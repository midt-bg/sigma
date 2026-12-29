// The whole content of the assistant demo. Every organisation and every number here is invented. The totals and
// the shares are computed from the rows, so the figures of one report always add up.
import { count, money, pct } from '@sigma/shared';
import type { Total } from '../../components/TotalsStrip';

export interface DemoReport {
  id: string;
  question: string;
  title: string;
  summary: string;
  metrics: Total[];
  /** The first column names the row; the rest are figures. */
  headers: string[];
  /** The last row is the total. */
  rows: string[][];
  method: string;
  /** Every free question that leads here, whole and word for word: `(a|b)` is a choice, and `{authority}`,
   *  `{supplier}`, `{sector}` and `{year}` stand for a name or a year in the reports. None asks about a person,
   *  and „кой“ comes only right before what is compared. */
  phrasings: string[];
}

interface Row {
  name: string;
  contracts: number;
  /** In euro. */
  value: number;
}

const sum = (figures: number[]) => figures.reduce((total, figure) => total + figure, 0);
const contractsOf = (rows: Row[]) => sum(rows.map((row) => row.contracts));
const valueOf = (rows: Row[]) => sum(rows.map((row) => row.value));

/** Contracts, value and share of the value by row, with the total at the end. */
function byValue(rows: Row[]): string[][] {
  const contracts = contractsOf(rows);
  const value = valueOf(rows);
  return [...rows, { name: 'Общо', contracts, value }].map((row) => [
    row.name,
    count(row.contracts),
    money(row.value),
    pct(row.value / value),
  ]);
}

const AUTHORITIES: Row[] = [
  { name: 'Община Тест', contracts: 320, value: 48_000_000 },
  { name: 'Примерно министерство', contracts: 150, value: 36_000_000 },
  { name: 'Тестова болница', contracts: 410, value: 18_000_000 },
  { name: 'Община Пример', contracts: 95, value: 12_000_000 },
  { name: 'Примерна агенция', contracts: 25, value: 6_000_000 },
];

const SECTORS: Array<Row & { single: number }> = [
  { name: 'Строителство', contracts: 180, value: 54_000_000, single: 45 },
  { name: 'Лекарства и медицински изделия', contracts: 420, value: 30_000_000, single: 168 },
  { name: 'Информационни технологии', contracts: 90, value: 18_000_000, single: 36 },
  { name: 'Транспорт', contracts: 110, value: 12_000_000, single: 33 },
  { name: 'Почистване и поддръжка', contracts: 200, value: 6_000_000, single: 30 },
];

const YEARS: Row[] = [
  { name: '2021', contracts: 220, value: 24_000_000 },
  { name: '2022', contracts: 240, value: 27_000_000 },
  { name: '2023', contracts: 260, value: 33_000_000 },
  { name: '2024', contracts: 280, value: 36_000_000 },
];

// The contracts of „Община Тест“ above, by supplier.
const SUPPLIERS: Row[] = [
  { name: 'ТЕСТ ГРУП ЕООД', contracts: 60, value: 19_200_000 },
  { name: 'ПРИМЕРНА ФИРМА 1 ООД', contracts: 80, value: 12_000_000 },
  { name: 'ПРИМЕРНА ФИРМА 2 АД', contracts: 50, value: 7_200_000 },
  { name: 'ПРИМЕРНА ФИРМА 3 ЕООД', contracts: 40, value: 4_800_000 },
  { name: 'Останалите 12 примерни фирми', contracts: 90, value: 4_800_000 },
];

const share = (row: Row, rows: Row[]) => pct(row.value / valueOf(rows));
const singles = sum(SECTORS.map((row) => row.single));
const average = (row: Row) => money(row.value / row.contracts);
const allYears: Row = { name: 'Общо', contracts: contractsOf(YEARS), value: valueOf(YEARS) };
const growth = pct(YEARS[3]!.value / YEARS[0]!.value - 1);

export const REPORTS: DemoReport[] = [
  {
    id: 'authorities',
    question: 'Кои възложители имат договори за най-голяма стойност?',
    title: 'Възложители по стойност на договорите',
    summary: `В примерния набор на първо място е Община Тест с ${money(AUTHORITIES[0]!.value)} — ${share(AUTHORITIES[0]!, AUTHORITIES)} от общата стойност.`,
    metrics: [
      { num: money(valueOf(AUTHORITIES)), label: 'Обща стойност' },
      { num: count(contractsOf(AUTHORITIES)), label: 'Договори' },
      { num: share(AUTHORITIES[0]!, AUTHORITIES), label: 'Дял на първия' },
    ],
    headers: ['Възложител', 'Договори', 'Стойност', 'Дял'],
    rows: byValue(AUTHORITIES),
    method:
      'Събрани са стойностите на договорите при сключването им, без ДДС. Делът е спрямо общата стойност на петимата възложители в таблицата. Голяма стойност не означава нередност.',
    phrasings: [
      'кои (възложители|институции|общини) имат (договори за най-голяма стойност|най-много договори|най-много поръчки)',
      '(кой възложител|коя институция|коя община) има най-много (договори|поръчки)',
      'кои (възложители|институции|общини) (харчат|са похарчили) най-много( пари| средства|)',
      '(кой възложител харчи|кой възложител е похарчил|коя институция харчи|коя институция е похарчила|коя община харчи|коя община е похарчила) най-много( пари| средства|)',
      '(кой възложител е най-голям|коя институция е най-голяма|коя община е най-голяма)',
      '(покажи |)(най-големите възложители|най-големите институции|най-големите общини|възложителите по стойност на договорите)',
      'колко (договора|поръчки) има {authority}',
      'колко (харчи|е похарчила|е похарчило) {authority}',
      '(покажи |)(договорите|поръчките|разходите) на {authority}',
    ],
  },
  {
    id: 'sectors',
    question: 'В кои сектори е най-голяма договорената стойност?',
    title: 'Стойност на договорите по сектори',
    summary: `В примерния набор най-голям е секторът „Строителство“ с ${money(SECTORS[0]!.value)} — ${share(SECTORS[0]!, SECTORS)} от общата стойност.`,
    metrics: [
      { num: money(valueOf(SECTORS)), label: 'Обща стойност' },
      { num: count(contractsOf(SECTORS)), label: 'Договори' },
      { num: share(SECTORS[0]!, SECTORS), label: 'Дял на първия' },
    ],
    headers: ['Сектор', 'Договори', 'Стойност', 'Дял'],
    rows: byValue(SECTORS),
    method:
      'Секторът се определя по основния CPV код на поръчката и всеки договор се брои само веднъж. Делът е спрямо общата стойност на петте сектора в таблицата.',
    phrasings: [
      'в (кой сектор|кои сектори) е най-голяма договорената стойност',
      'в (кой сектор|кои сектори) (отиват|се харчат) най-много (средства|пари)',
      '(кой сектор е най-голям|кои сектори са най-големи)',
      '(покажи |)(договорите|поръчките|разходите) по сектори',
      'колко (договора|поръчки) има за {sector}',
      '(колко отива|колко се харчи|какви са разходите) за {sector}( и {sector}|)',
    ],
  },
  {
    id: 'years',
    question: 'Как се променя стойността на договорите по години?',
    title: 'Договори по години',
    summary: `В примерния набор стойността расте от ${money(YEARS[0]!.value)} през 2021 до ${money(YEARS[3]!.value)} през 2024 — с ${growth}.`,
    metrics: [
      { num: money(allYears.value), label: 'Обща стойност' },
      { num: `+${growth}`, label: '2024 спрямо 2021' },
      { num: average(allYears), label: 'Средно на договор' },
    ],
    headers: ['Година', 'Договори', 'Стойност', 'Средно на договор'],
    rows: [...YEARS, allYears].map((row) => [
      row.name,
      count(row.contracts),
      money(row.value),
      average(row),
    ]),
    method:
      'Годината е тази на сключване на договора. Средната стойност е общата стойност, разделена на броя договори, и един голям договор може да я промени силно. Инфлацията не е отчетена.',
    phrasings: [
      'как се променя (стойността|средната стойност|броят) на договорите (по години|през годините)',
      'как се променя стойността на договорите от {year} до {year}',
      '(през|в) коя година има най-много (договори|поръчки)',
      'има ли (ръст|спад) (по години|през годините)',
      'колко (договора|поръчки) (има|са сключени) през {year}',
      '(каква|колко) е (средната|общата) стойност на договорите( през {year}|)',
      '(покажи |)(договорите|поръчките|разходите) по години',
    ],
  },
  {
    id: 'competition',
    question: 'Къде конкуренцията е най-слаба?',
    title: 'Договори с една оферта по сектори',
    summary: `В примерния набор ${count(singles)} от ${count(contractsOf(SECTORS))} договора (${pct(singles / contractsOf(SECTORS))}) са сключени след една-единствена оферта.`,
    metrics: [
      { num: count(contractsOf(SECTORS)), label: 'Договори' },
      { num: count(singles), label: 'С една оферта' },
      { num: pct(singles / contractsOf(SECTORS)), label: 'Дял с една оферта' },
    ],
    headers: ['Сектор', 'Договори', 'С една оферта', 'Дял с една оферта'],
    rows: [...SECTORS, { name: 'Общо', contracts: contractsOf(SECTORS), single: singles }].map(
      (row) => [row.name, count(row.contracts), count(row.single), pct(row.single / row.contracts)],
    ),
    method:
      'Броят се договорите с точно една получена оферта. Делът е спрямо договорите в същия сектор. Една оферта е повод за проверка, а не доказателство за нарушение: пазарът може да е малък.',
    phrasings: [
      '(къде|в кой сектор|в кои сектори) (конкуренцията е най-слаба|е най-слаба конкуренцията)',
      'къде има само една оферта',
      'колко (договора|поръчки)( за {sector}|) са с( само|) една оферта',
      '(покажи |)(договорите|поръчките) с( само|) една оферта( по сектори|)',
    ],
  },
  {
    id: 'suppliers',
    question: 'Как се разпределят поръчките на Община Тест по изпълнители?',
    title: 'Изпълнители на Община Тест',
    summary: `В примерния набор ТЕСТ ГРУП ЕООД има ${money(SUPPLIERS[0]!.value)} — ${share(SUPPLIERS[0]!, SUPPLIERS)} от стойността на договорите на Община Тест.`,
    metrics: [
      { num: money(valueOf(SUPPLIERS)), label: 'Обща стойност' },
      { num: count(contractsOf(SUPPLIERS)), label: 'Договори' },
      { num: share(SUPPLIERS[0]!, SUPPLIERS), label: 'Дял на първия' },
    ],
    headers: ['Изпълнител', 'Договори', 'Стойност', 'Дял'],
    rows: byValue(SUPPLIERS),
    method:
      'Договорите са групирани по изпълнител. Делът е спрямо стойността на всички договори на възложителя. Висок дял показва концентрация, а не нарушение.',
    phrasings: [
      'как се разпределят (поръчките|договорите) на община тест по (изпълнители|фирми|доставчици)',
      'кои (изпълнители|фирми|компании|доставчици) (печелят|са спечелили) най-(много|често|много поръчки|много договори)',
      '(кой изпълнител|кой доставчик|коя фирма|коя компания) печели най-(много|често|много поръчки|много договори)',
      '(кой изпълнител е първи|кой изпълнител е най-голям|коя фирма е първа|коя фирма е най-голяма)',
      '(покажи |)(изпълнителите|доставчиците|най-големите изпълнители|най-големите доставчици) на община тест',
      'колко (договора|поръчки) (има|печели) {supplier}',
    ],
  },
];
