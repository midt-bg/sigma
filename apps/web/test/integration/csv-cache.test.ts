import { describe, expect, it } from 'vitest';
import { CONTRACTS_CSV_COLUMNS } from './records';
import { useSite } from './site';

const { get, env } = useSite();
const CSV = '/contracts.csv';
const HEADER = `${CONTRACTS_CSV_COLUMNS.join(',')}\n`;
/** The file opens with a byte order mark, which reading a body as text drops. */
const BOM = 3;
const OLD_FILE = 'a file in the format of an earlier release\n';

/** Stores a file where a release before the format number kept it, and gives its ETag. */
async function storeOldFile(): Promise<string> {
  const { DB, CSV_CACHE } = await env();
  const row = await DB.prepare('SELECT refreshed_at FROM home_totals WHERE id = 1').first();
  const date = String(row!.refreshed_at).replace(/[^a-z0-9]/gi, '');
  return (await CSV_CACHE.put(`csv/contracts/${date}`, OLD_FILE)).httpEtag;
}

describe('the stored /contracts.csv', () => {
  // One test: each step starts from the file the previous one left in the bucket.
  it('leaves the file of an earlier format behind, then answers conditions and parts', async () => {
    const old = await storeOldFile();

    // The date of the data is the same, and the client still holds the old file.
    const first = await get(CSV, { headers: { 'If-None-Match': old } });
    expect(first.status).toBe(200);
    expect(first.headers.get('X-Csv-Cache')).toBe('MISS');
    expect(first.body.startsWith(HEADER)).toBe(true);
    const etag = first.headers.get('ETag')!;
    expect(etag).not.toBe(old);
    // Browsers and shared caches may keep it for an hour; no request header changes the answer.
    expect(first.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(first.headers.get('X-Edge-Cache')).not.toBe('HIT');

    const again = await get(CSV, { headers: { 'If-None-Match': old } });
    expect([again.status, again.headers.get('X-Csv-Cache')]).toEqual([200, 'HIT']);
    expect(again.body).toBe(first.body);
    expect(again.headers.get('X-Edge-Cache')).not.toBe('HIT');

    const current = await get(CSV, { headers: { 'If-None-Match': etag } });
    expect([current.status, current.body]).toEqual([304, '']);

    const size = BOM + Buffer.byteLength(first.body);
    const rest = Buffer.from(first.body)
      .subarray(100 - BOM)
      .toString();
    const part = await get(CSV, { headers: { Range: 'bytes=100-' } });
    expect([part.status, part.body]).toEqual([206, rest]);
    expect(part.headers.get('Content-Range')).toBe(`bytes 100-${size - 1}/${size}`);

    const resumed = await get(CSV, { headers: { Range: 'bytes=100-', 'If-Range': etag } });
    expect([resumed.status, resumed.body]).toEqual([206, rest]);
    // A download begun with the old file starts over, even from a place the new file does not have.
    for (const from of [100, size + 1]) {
      const restarted = await get(CSV, { headers: { Range: `bytes=${from}-`, 'If-Range': old } });
      expect(restarted.status, `from ${from}`).toBe(200);
      expect(restarted.body, `from ${from}`).toBe(first.body);
    }
  });

  it('is not what a filtered export reads or writes', async () => {
    await storeOldFile();
    const { CSV_CACHE } = await env();
    const keys = async () =>
      (await CSV_CACHE.list()).objects.map((file: { key: string }) => file.key);
    const before = await keys();

    const filtered = await get(`${CSV}?year=2022`);
    expect(filtered.status).toBe(200);
    expect(filtered.headers.get('X-Csv-Cache')).toBe('dynamic');
    expect(filtered.headers.get('ETag')).toBeNull();
    expect(filtered.body.startsWith(HEADER)).toBe(true);
    expect(await keys()).toEqual(before);
  });
});

// The date of the totals can be there while the table an export reads is not filled yet.
it.each([
  ['companies', 'company_totals'],
  ['authorities', 'authority_totals'],
])('stores no /%s.csv while %s is empty', async (name, table) => {
  const { DB, CSV_CACHE } = await env();
  const stored = async () => (await CSV_CACHE.list({ prefix: `csv/${name}/` })).objects.length;
  await DB.batch([
    DB.prepare(`CREATE TABLE kept_${table} AS SELECT * FROM ${table}`),
    DB.prepare(`DELETE FROM ${table}`),
  ]);

  const empty = await get(`/${name}.csv`);
  expect([empty.status, empty.headers.get('X-Csv-Cache')]).toEqual([200, 'dynamic']);
  expect(empty.headers.get('Cache-Control')).toBe('no-store');
  expect(empty.body.trimEnd().split('\n')).toHaveLength(1);
  expect(await stored()).toBe(0);

  await DB.prepare(`INSERT INTO ${table} SELECT * FROM kept_${table}`).run();
  const filled = await get(`/${name}.csv`);
  expect(filled.headers.get('X-Csv-Cache')).toBe('MISS');
  expect(filled.body.trimEnd().split('\n').length).toBeGreaterThan(1);
  expect(await stored()).toBe(1);
});
