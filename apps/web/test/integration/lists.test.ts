import { describe, expect, it } from 'vitest';
import { links, useSite } from './site';

const { get } = useSite();

// The page, the data a click in the browser asks for, and the export: one address, one set of records. Through the
// built Worker, which puts the address in its canonical order before the page reads it and not before the export.
describe('one address in the three formats of a list', () => {
  const ALL = ['999000113', '999000120', '999000138'];
  const slugs = (values: (string | undefined)[]) => [...new Set(values.filter(Boolean))].sort();

  it.each([
    ['?kind=company,bogus', ALL],
    ['?kind=bogus&kind=company', ALL],
    ['?kind=bogus,other', []],
    ['?kind=framework_parties,consortium', []],
    ['?count=&count=1', ['999000113', '999000138']],
    ['?count=bogus&year=2022', ALL],
    ['?year=2022,abcd&kind=', ALL],
  ])('/companies%s', async (query, expected) => {
    const page = await get(`/companies${query}`);
    const shown = links(page.body).map(({ href }) => href?.match(/^\/companies\/(\d+)$/)?.[1]);
    expect(slugs(shown)).toEqual(expected);

    const data = await get(`/companies.data${query}`);
    expect(data.status).toBe(200);
    expect(slugs([...data.body.matchAll(/"(999000\d{3})"/g)].map((m) => m[1]))).toEqual(expected);

    const csv = await get(`/companies.csv${query}`);
    const rows = csv.body.trimEnd().split(/\r?\n/).slice(1);
    expect(slugs(rows.map((row) => row.split(',')[0]))).toEqual(expected);
  });
});
