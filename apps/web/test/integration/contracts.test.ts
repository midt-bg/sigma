import { describe, expect, it } from 'vitest';
import { CONTRACTS, CONTRACTS_CSV_COLUMNS, SAMPLE, type ListedContract } from './records';
import { links, useSite } from './site';

const { get } = useSite();
const byId = new Map(CONTRACTS.map((contract) => [contract.id, contract]));
const ids = CONTRACTS.map((contract) => contract.id).sort();

describe('pages of /contracts', () => {
  const contractIds = (html: string) =>
    links(html)
      .filter((link) => link.href?.startsWith('/contracts/'))
      .map((link) => link.href!.slice('/contracts/'.length));

  /** Follows the page's own links in one direction until there is no further one. */
  async function walk(from: string, rel: 'next' | 'prev') {
    const pages: { path: string; ids: string[] }[] = [];
    for (let path: string | undefined = from; path;) {
      expect(pages.length, 'the links go round in a circle').toBeLessThan(CONTRACTS.length);
      const page = await get(path);
      expect(page.status, path).toBe(200);
      pages.push({ path, ids: contractIds(page.body) });
      path = links(page.body).find((link) => link.rel === rel)?.href;
    }
    return pages;
  }

  it.each<[string, (contract: ListedContract) => number | string]>([
    ['value-desc', (contract) => contract.valueEur ?? -1],
    ['date-desc', (contract) => contract.signedAt ?? ''],
  ])('%s shows every contract once, in order, and the way back', async (sort, key) => {
    const pages = await walk(`/contracts?sort=${sort}`, 'next');
    expect(pages.map((page) => page.ids.length)).toEqual([15, 15, 5]);
    const shown = pages.flatMap((page) => page.ids);
    expect([...shown].sort()).toEqual(ids);

    const keys = shown.map((id) => key(byId.get(id)!));
    const descending = [...keys].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    expect(keys).toEqual(descending);

    const back = await walk(pages.at(-1)!.path, 'prev');
    expect(back.map((page) => page.ids)).toEqual(pages.map((page) => page.ids).reverse());
  });
});

describe('/contracts.csv', () => {
  // No field of the test data holds a comma or a quote.
  const rows = (csv: string) =>
    csv
      .trimEnd()
      .split(/\r?\n/)
      .map((line) => line.split(','));

  it('exports every contract under the published columns', async () => {
    const csv = await get('/contracts.csv');
    expect(csv.status).toBe(200);
    expect(csv.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(csv.headers.get('Content-Disposition')).toBe(
      'attachment; filename="sigma-contracts.csv"',
    );
    const [header, ...records] = rows(csv.body);
    expect(header).toEqual(CONTRACTS_CSV_COLUMNS);
    const exported = records.map((row) => Object.fromEntries(header!.map((c, i) => [c, row[i]])));
    expect(exported.map((record) => record.id).sort()).toEqual(ids);
    expect(exported.find((record) => record.id === SAMPLE.id)).toMatchObject({
      unp: SAMPLE.unp,
      subject: SAMPLE.subject,
      authority: SAMPLE.authority.name,
      authority_eik: SAMPLE.authority.eik,
      contractor: SAMPLE.company.name,
      contractor_eik: SAMPLE.company.eik,
      signed_at: SAMPLE.signedAt,
      value_eur: String(SAMPLE.valueEur),
      value_flag: 'ok',
    });
  });

  it('answers the second download from the stored file, byte for byte', async () => {
    const first = await get('/contracts.csv');
    const second = await get('/contracts.csv');
    expect(second.status).toBe(200);
    expect(second.headers.get('X-Csv-Cache')).toBe('HIT');
    expect(second.body).toBe(first.body);
  });

  it('exports only what the filter selects', async () => {
    const csv = await get(`/contracts.csv?bidder=${SAMPLE.company.eik}`);
    expect(csv.status).toBe(200);
    expect(rows(csv.body).map((row) => row[0])).toEqual(['id', SAMPLE.id]);
  });
});
