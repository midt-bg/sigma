import { describe, expect, it } from 'vitest';
import { addDays, isoWeekOf, parseIsoWeek, shiftIsoWeek } from './iso-week';

describe('ISO weeks', () => {
  it.each([
    // 1 January can belong to the last week of the year before, 29 December to the first of the next.
    ['2021-01-01', '2020-W53'],
    ['2022-01-01', '2021-W52'],
    ['2020-01-01', '2020-W01'],
    ['2024-01-01', '2024-W01'],
    ['2025-12-29', '2026-W01'],
    ['2024-12-29', '2024-W52'],
    ['2020-12-29', '2020-W53'],
    ['2026-12-29', '2026-W53'],
    ['2026-12-13', '2026-W50'],
    ['2026-12-14', '2026-W51'],
  ])('%s is in %s', (day, iso) => {
    expect(isoWeekOf(day).iso).toBe(iso);
  });

  it('runs from Monday to Sunday and ends before the next Monday', () => {
    expect(parseIsoWeek('2026-W50')).toEqual({
      iso: '2026-W50',
      year: 2026,
      week: 50,
      monday: '2026-12-07',
      sunday: '2026-12-13',
      nextMonday: '2026-12-14',
    });
    expect(parseIsoWeek('2020-W01')).toMatchObject({ monday: '2019-12-30', sunday: '2020-01-05' });
    expect(parseIsoWeek('2020-W53')).toMatchObject({ monday: '2020-12-28', sunday: '2021-01-03' });
  });

  it.each([
    '2026-W00',
    '2026-W54',
    '2025-W53', // a year with 52 weeks
    '2026-W5',
    '2026-w50',
    '2026-50',
    '2026-W50 ',
    '26-W50',
    '0000-W01',
    'W50',
    '',
    'абв',
  ])('refuses „%s“', (value) => {
    expect(parseIsoWeek(value)).toBeNull();
  });

  it('is the same week read back from each of its days, over whole years', () => {
    for (let day = '2019-12-30'; day < '2030-01-01'; day = addDays(day, 1)) {
      const week = isoWeekOf(day);
      expect(parseIsoWeek(week.iso)).toEqual(week);
      expect(week.monday <= day && day < week.nextMonday).toBe(true);
    }
  });

  it('steps over the end of a year with 53 weeks', () => {
    const last = parseIsoWeek('2020-W53')!;
    expect(shiftIsoWeek(last, 1).iso).toBe('2021-W01');
    expect(shiftIsoWeek(last, -1).iso).toBe('2020-W52');
    expect(shiftIsoWeek(parseIsoWeek('2021-W01')!, -1).iso).toBe('2020-W53');
  });
});
