import { describe, expect, it } from 'vitest';
import { AUTHORITY_TYPES } from '@sigma/config';
import type { FilterGroup } from '../components/FilterRail';
import { activeFilters } from './active-filters';
import { buildSectorGroup, companyListFilters, contractListFilters } from './filters';

const sectors = [{ value: '45', label: 'Строителство', count: 10 }];
const years = [
  { value: '2025', label: '2025', count: 5 },
  { value: '2024', label: '2024', count: 4 },
];

/** The rail of /contracts, as the route builds it. */
function contracts(query: string) {
  const sp = new URLSearchParams(query);
  const f = contractListFilters(sp);
  const groups: FilterGroup[] = [
    buildSectorGroup(sectors, f.sectors),
    { key: 'year', label: 'Година', type: 'checkbox', selected: f.years, options: years },
    {
      key: 'value',
      label: 'Стойност',
      type: 'radio',
      selected: f.valueBucket ? [f.valueBucket] : [],
      options: [{ value: 'lt100k', label: 'Под 100 хил. €' }],
    },
  ];
  return activeFilters(sp, groups, [
    { key: 'q', label: 'Търсене', selected: f.q },
    { key: 'bids', label: 'Брой оферти', selected: f.bids ? '1' : null },
  ]);
}

function kinds(query: string) {
  const sp = new URLSearchParams(query);
  const selected = companyListFilters(sp).kinds;
  return activeFilters(sp, [
    {
      key: 'kind',
      label: 'Вид субект',
      type: 'checkbox',
      selected,
      options: [{ value: 'company', label: 'Дружество', count: 3 }],
    },
  ]);
}

const params = (href: string) => [...new URLSearchParams(href)].map(([k, v]) => `${k}=${v}`);

describe('an applied filter the rail has no option for', () => {
  it('is named, ticked in the rail and taken off alone', () => {
    const state = contracts('q=мост&year=2025&year=1999&sector=45&sort=date-asc&cursor=x&page=3');
    expect(state.ignored).toEqual([]);
    expect(state.applied).toMatchObject([{ key: 'year', values: ['1999'], label: '1999' }]);
    expect(params(state.applied[0]!.removeHref)).toEqual([
      'q=мост',
      'sector=45',
      'year=2025',
      'sort=date-asc',
    ]);
    const year = state.groups[1]!;
    expect(year.selected).toEqual(['2025', '1999']);
    // No count: it is not known how many there are.
    expect(year.options!.at(-1)).toEqual({ value: '1999', label: '1999' });
  });

  it('gets a category of its own among the sectors', () => {
    const state = contracts('sector=45,03');
    expect(state.applied.flatMap((f) => f.values)).toEqual(['03']);
    expect(state.applied[0]!.label).toMatch(/[а-я]/);
    expect(state.groups[0]!.categories!.at(-1)).toMatchObject({
      label: 'Избрани извън списъка',
      options: [{ value: '03' }],
    });
  });

  it('is named also for the two kinds the lists count apart', () => {
    expect(contracts('year=unknown').applied[0]!.label).toBe('Неизвестна');
    expect(kinds('kind=framework_parties').applied[0]!.label).toBe(
      'Страни по рамково споразумение',
    );
  });

  it('has no name when it is unknown, and the raw value stays out of the text', () => {
    const state = kinds('kind=<b>');
    expect(state.applied).toEqual([
      { key: 'kind', group: 'Вид субект', values: ['<b>'], label: null, removeHref: '' },
    ]);
    expect(state.groups[0]!.options!.at(-1)!.label).toBe('непозната стойност');
  });

  it('is one line and one ticked option for all the values without a name', () => {
    const typed = Array.from({ length: 50 }, (_, i) => `k${i}`);
    const state = kinds(`kind=${typed.join(',')}&sort=name`);
    expect(state.applied).toHaveLength(1);
    expect(state.applied[0]).toMatchObject({ label: null, values: typed });
    expect(params(state.applied[0]!.removeHref)).toEqual(['sort=name']);
    // None of them is said to be left out as well: together they are why the list is empty.
    expect(state.ignored).toEqual([]);

    const { options, selected } = state.groups[0]!;
    expect(options).toHaveLength(2);
    expect(options!.at(-1)!.label).toBe('50 непознати стойности');
    // The form sends the option back as it is: the same filter, one value.
    expect(selected).toEqual([options!.at(-1)!.value]);
    expect(companyListFilters(new URLSearchParams({ kind: selected[0]! })).kinds).toEqual(
      companyListFilters(new URLSearchParams({ kind: typed.join(',') })).kinds,
    );
  });

  it('knows every kind of institution by name', () => {
    for (const [type, label] of Object.entries(AUTHORITY_TYPES)) {
      const group: FilterGroup = { key: 'type', label: 'Вид', type: 'checkbox', selected: [type] };
      const { applied } = activeFilters(new URLSearchParams({ type }), [group]);
      expect(applied[0]!.label).toBe(label);
    }
  });
});

describe('a value the list does not apply', () => {
  it.each([
    ['year=abcd&sector=45', 'year', 1, ['sector=45']],
    ['year=2025,abcd,12&sort=date-asc', 'year', 2, ['year=2025', 'sort=date-asc']],
    ['value=bogus', 'value', 1, []],
    ['value=lt100k&value=gt100m', 'value', 1, ['value=lt100k']],
    ['bids=2', 'bids', 1, []],
    ['bids=1&bids=2', 'bids', 1, ['bids=1']],
    ['q=мост&q=път', 'q', 1, ['q=мост']],
    [`year=${Array.from({ length: 18 }, (_, i) => 2025 - i).join(',')}`, 'year', 2, null],
  ])('%s: said to be left out', (query, key, count, left) => {
    const { ignored } = contracts(query);
    expect(ignored).toMatchObject([{ key, count }]);
    if (left) expect(params(ignored[0]!.removeHref)).toEqual(left);
  });

  it('is the unknown kind beside a known one', () => {
    const state = kinds('kind=bogus,company');
    expect(state.applied).toEqual([]);
    expect(state.groups[0]!.selected).toEqual(['company']);
    expect(state.ignored).toMatchObject([{ key: 'kind', count: 1, removeHref: '?kind=company' }]);
  });
});

it('says nothing for an address the rail shows in full', () => {
  const { groups, applied, ignored } = contracts(
    'year=2025,2024&sector=45&value=&value=lt100k&bids=1&utm_source=x&year=2025',
  );
  expect({ applied, ignored }).toEqual({ applied: [], ignored: [] });
  expect(groups[1]!.options).toHaveLength(2);
  expect(groups[2]!.selected).toEqual(['lt100k']);
});
