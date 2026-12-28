import { describe, expect, it, vi } from 'vitest';
import { AUTHORITY_FILTER_KEYS, COMPANY_FILTER_KEYS, CONTRACT_FILTER_KEYS } from '@sigma/db';
import { fakeD1 } from '@sigma/test-support';
import { DATA_SOURCE } from './dataSource';
import { isUnfilteredCsvExport, servedCsvExport } from './csv-export';

const REFRESHED_AT = '2026-06-13T10:00:00Z';
const VERSION = '20260613T100000Z';
// The contracts key carries the format of the file; see FORMATS in csv-export.ts.
const CONTRACTS_KEY = `csv/contracts/f3/${VERSION}`;
const CSV_BODY = '0123456789abcdef\n';
const CSV_CONTENT_TYPE = 'text/csv; charset=utf-8';
const MULTIPART_PART_SIZE = 8 * 1024 * 1024;

type R2PutValue = ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob;
type R2MultipartPartValue = ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob;
type ServedCsvEnv = Parameters<typeof servedCsvExport>[0]['env'];

interface StoredObject {
  bytes: Uint8Array;
  etag: string;
  contentType?: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function streamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice());
      controller.close();
    },
  });
}

async function bytesFromValue(value: R2PutValue): Promise<Uint8Array> {
  if (value === null) return new Uint8Array();
  if (typeof value === 'string') return encoder.encode(value);
  if (value instanceof ReadableStream) {
    return new Uint8Array(await new Response(value).arrayBuffer());
  }
  if (value instanceof Blob) return new Uint8Array(await value.arrayBuffer());
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return new Uint8Array(view);
  }
  return new Uint8Array();
}

function arrayBufferFrom(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer as ArrayBuffer;
}

function contentTypeFrom(metadata: R2PutOptions['httpMetadata'] | undefined): string | undefined {
  return metadata instanceof Headers
    ? (metadata.get('Content-Type') ?? undefined)
    : metadata?.contentType;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

const REFRESHED_AT_SQL = 'SELECT refreshed_at FROM home_totals WHERE id = 1';
const REFRESH_QUERIES = [
  REFRESHED_AT_SQL,
  `${REFRESHED_AT_SQL} AND EXISTS (SELECT 1 FROM company_totals)`,
  `${REFRESHED_AT_SQL} AND EXISTS (SELECT 1 FROM authority_totals)`,
];

function fakeDb(refreshedAt: string | null | undefined = REFRESHED_AT): D1Database {
  return fakeD1([
    {
      when: REFRESHED_AT_SQL,
      // Markers match by substring, so `when` alone would also accept a statement that merely
      // contains this one. The equality the hand-rolled double asserted belongs inside the route.
      first: (call) => {
        expect(REFRESH_QUERIES).toContain(call.sql);
        return refreshedAt === undefined ? null : { refreshed_at: refreshedAt };
      },
    },
  ]).db;
}

class InMemoryR2 {
  private objects = new Map<string, StoredObject>();
  private uploadPartCallCounts: number[] = [];
  private nextEtag = 1;

  get = vi.fn(async (key: string, options?: R2GetOptions) => {
    const stored = this.objects.get(key);
    if (!stored) return null;

    const onlyIf = options?.onlyIf;
    if (onlyIf instanceof Headers && onlyIf.get('if-none-match') === stored.etag) {
      return this.objectWithoutBody(key, stored);
    }

    const range = this.rangeFrom(options?.range, stored.bytes.length);
    let bytes = stored.bytes.slice();
    if (range) {
      // Resolve the R2-native range shape to a concrete slice (mirrors csv-export's rangeInfo).
      let start = 0;
      let length = stored.bytes.length;
      if ('offset' in range && range.offset !== undefined) {
        start = range.offset;
        length = range.length ?? stored.bytes.length - start;
      } else if ('suffix' in range) {
        length = Math.min(range.suffix, stored.bytes.length);
        start = stored.bytes.length - length;
      } else if ('length' in range && range.length !== undefined) {
        start = 0;
        length = range.length;
      }
      bytes = stored.bytes.slice(start, start + length);
    }
    return this.objectWithBody(key, stored, bytes, range);
  });

  head = vi.fn(async (key: string) => {
    const stored = this.objects.get(key);
    return stored ? this.objectWithoutBody(key, stored) : null;
  });

  put = vi.fn(async (key: string, value: R2PutValue, options?: R2PutOptions) => {
    if (value instanceof ReadableStream) {
      throw new TypeError(
        'Provided readable stream must have a known length (request/response body or readable half of FixedLengthStream)',
      );
    }
    const bytes = await bytesFromValue(value);
    const etag = `"etag-${this.nextEtag++}"`;
    this.objects.set(key, {
      bytes,
      etag,
      contentType: contentTypeFrom(options?.httpMetadata),
    });
    return this.objectWithoutBody(key, this.objects.get(key)!);
  });

  createMultipartUpload = vi.fn(async (key: string, options?: R2MultipartOptions) => {
    const recorded = new Map<number, Uint8Array>();
    const uploadIndex = this.uploadPartCallCounts.push(0) - 1;
    const uploadId = `upload-${uploadIndex + 1}`;

    return {
      key,
      uploadId,
      uploadPart: async (partNumber: number, value: R2MultipartPartValue) => {
        this.uploadPartCallCounts[uploadIndex] += 1;
        recorded.set(partNumber, await bytesFromValue(value));
        return { partNumber, etag: `"part-${uploadId}-${partNumber}"` };
      },
      complete: async (parts: R2UploadedPart[]) => {
        const ordered = [...parts]
          .sort((a, b) => a.partNumber - b.partNumber)
          .map((part) => recorded.get(part.partNumber) ?? new Uint8Array());
        const etag = `"etag-${this.nextEtag++}"`;
        this.objects.set(key, {
          bytes: concatBytes(ordered),
          etag,
          contentType: contentTypeFrom(options?.httpMetadata),
        });
        return this.objectWithoutBody(key, this.objects.get(key)!);
      },
      abort: async () => {
        recorded.clear();
      },
    } as R2MultipartUpload;
  });

  keyCount(): number {
    return this.objects.size;
  }

  uploadPartCallCount(): number {
    return this.uploadPartCallCounts.reduce((sum, count) => sum + count, 0);
  }

  lastUploadPartCallCount(): number {
    return this.uploadPartCallCounts.at(-1) ?? 0;
  }

  private objectWithoutBody(key: string, stored: StoredObject): R2Object {
    return {
      key,
      version: '1',
      size: stored.bytes.length,
      etag: stored.etag.replaceAll('"', ''),
      httpEtag: stored.etag,
      checksums: {},
      uploaded: new Date('2026-06-13T10:00:00Z'),
      httpMetadata: stored.contentType ? { contentType: stored.contentType } : undefined,
      storageClass: 'Standard',
      writeHttpMetadata(headers: Headers) {
        if (stored.contentType) headers.set('Content-Type', stored.contentType);
      },
    } as unknown as R2Object;
  }

  private objectWithBody(
    key: string,
    stored: StoredObject,
    bytes: Uint8Array,
    range?: R2Range,
  ): R2ObjectBody {
    return {
      ...this.objectWithoutBody(key, stored),
      ...(range ? { range } : {}),
      body: streamFromBytes(bytes),
      bodyUsed: false,
      arrayBuffer: async () => arrayBufferFrom(bytes),
      bytes: async () => bytes.slice(),
      text: async () => decoder.decode(bytes),
      json: async <T>() => JSON.parse(decoder.decode(bytes)) as T,
      blob: async () => new Blob([arrayBufferFrom(bytes)], { type: stored.contentType }),
    } as unknown as R2ObjectBody;
  }

  private rangeFrom(range: R2GetOptions['range'] | undefined, size: number): R2Range | undefined {
    if (range === undefined) return undefined;

    if (range instanceof Headers) {
      const header = range.get('range');
      if (header === null) return { offset: 0, length: size };

      // `bytes=-N` → an R2 suffix range; `bytes=A-` → an offset-only (open-ended) range; `bytes=A-B`
      // → offset+length. Real R2 surfaces each shape on obj.range, so echo the native shape here.
      const suffix = /^bytes=-(\d+)$/.exec(header);
      if (suffix) return { suffix: Number(suffix[1]) };
      const open = /^bytes=(\d+)-$/.exec(header);
      if (open) {
        const start = Number(open[1]);
        return start >= size ? undefined : { offset: start };
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(header);
      if (!match) return undefined;

      const start = Number(match[1]);
      const end = Math.min(Number(match[2]), size - 1);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
        return undefined;
      }
      return { offset: start, length: end - start + 1 };
    }

    if ('suffix' in range) {
      const length = Math.min(range.suffix, size);
      return { offset: size - length, length };
    }

    const offset = range.offset ?? 0;
    const length = Math.min(range.length ?? size - offset, size - offset);
    return { offset, length };
  }
}

function envWith(
  r2: InMemoryR2,
  refreshedAt: string | null | undefined = REFRESHED_AT,
): ServedCsvEnv {
  return { DB: fakeDb(refreshedAt), CSV_CACHE: r2 as unknown as R2Bucket };
}

function csvResponse(body = CSV_BODY): Response {
  return new Response(body, {
    headers: {
      'Content-Type': CSV_CONTENT_TYPE,
      'Content-Disposition': 'attachment; filename="sigma-contracts.csv"',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}

function csvBytesResponse(body: Uint8Array): Response {
  return new Response(streamFromBytes(body), {
    headers: {
      'Content-Type': CSV_CONTENT_TYPE,
      'Content-Disposition': 'attachment; filename="sigma-contracts.csv"',
      'Cache-Control': 'public, max-age=3600',
    },
  });
}

function serve(
  r2: InMemoryR2,
  stream: () => Response,
  opts: {
    request?: Request;
    params?: object;
    sort?: string;
    refreshedAt?: string | null | undefined;
  } = {},
): Promise<Response> {
  return servedCsvExport({
    env: envWith(r2, opts.refreshedAt),
    request: opts.request ?? new Request('http://local/contracts.csv'),
    route: 'contracts',
    params: opts.params ?? { sort: opts.sort ?? 'value-desc' },
    stream,
  });
}

describe('isUnfilteredCsvExport', () => {
  it('treats empty and fictive filters as unfiltered', () => {
    expect(isUnfilteredCsvExport({})).toBe(true);
    expect(
      isUnfilteredCsvExport({
        sort: 'value-desc',
        years: [],
        sectors: [],
        procedureGroups: [],
        kinds: [],
        types: [],
        valueBucket: null,
        eu: undefined,
        authority: '',
        bidder: '',
        countBucket: '',
        q: '   ',
      }),
    ).toBe(true);
  });

  it('ignores sort-only params', () => {
    expect(isUnfilteredCsvExport({ sort: 'date-asc' })).toBe(true);
  });

  it.each([
    ['years', { years: ['2025'] }],
    ['sectors', { sectors: ['45'] }],
    ['procedureGroups', { procedureGroups: ['open'] }],
    ['valueBucket', { valueBucket: 'gt100m' }],
    ['eu', { eu: 'eu' }],
    ['authority', { authority: '123456789' }],
    ['bidder', { bidder: 'acme' }],
    ['q', { q: 'rail' }],
    ['bids', { bids: 'one' }],
    ['companies.kinds', { kinds: ['company'] }],
    ['companies.countBucket', { countBucket: '2-5' }],
    ['authorities.types', { types: ['municipality'] }],
  ])('treats %s as narrowing', (_name, params) => {
    expect(isUnfilteredCsvExport({ sort: 'value-desc', ...params })).toBe(false);
  });

  // Completeness guard (issue #138): every filter ANY list query consumes must also be seen by the
  // cache classifier, or a filtered export gets served from / written to the unfiltered cache object.
  // Iterating all three *_FILTER_KEYS means adding a key to any of them without teaching
  // isUnfilteredCsvExport about it fails CI — closing the whole bug class across contracts/authorities/
  // companies, not just `bids`.
  const ALL_FILTER_KEYS = [
    ...CONTRACT_FILTER_KEYS,
    ...AUTHORITY_FILTER_KEYS,
    ...COMPANY_FILTER_KEYS,
  ] as const;
  // A representative "active" value per filter key (arrays non-empty, scalars truthy non-empty).
  const ACTIVE: Record<(typeof ALL_FILTER_KEYS)[number], unknown> = {
    years: ['2025'],
    sectors: ['45'],
    procedureGroups: ['open'],
    valueBucket: 'gt100m',
    eu: 'eu',
    authority: '123456789',
    bidder: 'acme',
    q: 'rail',
    bids: 'one',
    types: ['municipality'],
    kinds: ['company'],
    countBucket: '2-5',
  };
  it.each([...new Set(ALL_FILTER_KEYS)])('classifier recognises the %s list filter', (key) => {
    expect(ACTIVE[key]).toBeDefined(); // a new filter key without a representative value here is a bug
    expect(isUnfilteredCsvExport({ sort: 'value-desc', [key]: ACTIVE[key] })).toBe(false);
  });
});

describe('servedCsvExport', () => {
  it('generates and stores an unfiltered CSV on first request', async () => {
    const r2 = new InMemoryR2();
    const stream = vi.fn(() => csvResponse());

    const response = await serve(r2, stream);

    expect(response.status).toBe(200);
    expect(response.status).not.toBe(206);
    expect(response.headers.get('X-Csv-Cache')).toBe('MISS');
    expect(response.headers.get('X-Data-Source')).toBe(DATA_SOURCE);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*'); // open data, any origin
    expect(response.headers.get('Content-Type')).toBe(CSV_CONTENT_TYPE);
    expect(response.headers.get('Content-Range')).toBeNull();
    expect(await response.text()).toBe(CSV_BODY);
    expect(stream).toHaveBeenCalledTimes(1);
    expect(r2.put).not.toHaveBeenCalled();
    expect(r2.createMultipartUpload).toHaveBeenCalledTimes(1);
    expect(r2.createMultipartUpload).toHaveBeenCalledWith(CONTRACTS_KEY, {
      httpMetadata: { contentType: CSV_CONTENT_TYPE },
    });
    expect(r2.lastUploadPartCallCount()).toBe(1);
    expect(r2.get).toHaveBeenLastCalledWith(CONTRACTS_KEY, {
      onlyIf: expect.any(Headers),
    });
  });

  it('serves a repeat unfiltered request from R2 without calling the stream function', async () => {
    const r2 = new InMemoryR2();
    const missStream = vi.fn(() => csvResponse());
    await (await serve(r2, missStream)).text();
    r2.createMultipartUpload.mockClear();

    const hitStream = vi.fn(() => csvResponse('from db\n'));
    const response = await serve(r2, hitStream);

    expect(response.status).toBe(200);
    expect(response.status).not.toBe(206);
    expect(response.headers.get('Content-Range')).toBeNull();
    expect(response.headers.get('X-Csv-Cache')).toBe('HIT');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await response.text()).toBe(CSV_BODY);
    expect(hitStream).not.toHaveBeenCalled();
    expect(r2.createMultipartUpload).not.toHaveBeenCalled();
  });

  it('does not vary the cache key by sort: a different sort hits the same object', async () => {
    const r2 = new InMemoryR2();
    const missStream = vi.fn(() => csvResponse());
    await (await serve(r2, missStream, { params: { sort: 'value-desc' } })).text();
    r2.createMultipartUpload.mockClear();

    const hitStream = vi.fn(() => csvResponse('from db\n'));
    const response = await serve(r2, hitStream, { params: { sort: 'date-asc' } });

    expect(response.headers.get('X-Csv-Cache')).toBe('HIT');
    expect(await response.text()).toBe(CSV_BODY);
    expect(hitStream).not.toHaveBeenCalled();
    expect(r2.createMultipartUpload).not.toHaveBeenCalled();
    expect(r2.keyCount()).toBe(1);
  });

  it('returns 304 for a matching If-None-Match on an unfiltered request', async () => {
    const r2 = new InMemoryR2();
    const stream = vi.fn(() => csvResponse());
    const primed = await serve(r2, stream);
    const etag = primed.headers.get('ETag');
    await primed.text();

    const response = await serve(
      r2,
      vi.fn(() => csvResponse('from db\n')),
      {
        request: new Request('http://local/contracts.csv', {
          headers: { 'If-None-Match': etag ?? '' },
        }),
      },
    );

    expect(response.status).toBe(304);
    expect(response.headers.get('ETag')).toBe(etag);
    expect(response.headers.get('X-Csv-Cache')).toBe('HIT');
    expect(response.headers.get('X-Data-Source')).toBe(DATA_SOURCE);
    expect(await response.text()).toBe('');
  });

  it('serves byte ranges from R2', async () => {
    const r2 = new InMemoryR2();
    await (
      await serve(
        r2,
        vi.fn(() => csvResponse()),
      )
    ).text();

    const response = await serve(
      r2,
      vi.fn(() => csvResponse('from db\n')),
      {
        request: new Request('http://local/contracts.csv', {
          headers: { Range: 'bytes=0-9' },
        }),
      },
    );

    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe(
      `bytes 0-9/${encoder.encode(CSV_BODY).length}`,
    );
    expect(response.headers.get('Content-Length')).toBe('10');
    expect(response.headers.get('X-Csv-Cache')).toBe('HIT');
    expect(await response.text()).toBe('0123456789');
  });

  it('keeps filtered requests dynamic without touching R2', async () => {
    const r2 = new InMemoryR2();
    const stream = vi.fn(() => csvResponse('filtered\n'));

    const response = await serve(r2, stream, { params: { sort: 'value-desc', q: 'foo' } });

    expect(response.headers.get('X-Csv-Cache')).toBe('dynamic');
    expect(response.headers.get('X-Data-Source')).toBe(DATA_SOURCE);
    expect(await response.text()).toBe('filtered\n');
    expect(stream).toHaveBeenCalledTimes(1);
    expect(r2.get).not.toHaveBeenCalled();
    expect(r2.put).not.toHaveBeenCalled();
    expect(r2.createMultipartUpload).not.toHaveBeenCalled();
  });

  it('uses freshnessVersion in the key and regenerates after a refresh changes', async () => {
    const r2 = new InMemoryR2();
    const stream = vi
      .fn<() => Response>()
      .mockImplementationOnce(() => csvResponse('first\n'))
      .mockImplementationOnce(() => csvResponse('second\n'));

    await (await serve(r2, stream, { refreshedAt: '2026-06-13T10:00:00Z' })).text();
    const response = await serve(r2, stream, { refreshedAt: '2026-06-14T10:00:00Z' });

    expect(response.headers.get('X-Csv-Cache')).toBe('MISS');
    expect(await response.text()).toBe('second\n');
    expect(stream).toHaveBeenCalledTimes(2);
    expect(r2.createMultipartUpload).toHaveBeenCalledTimes(2);
    expect(r2.put).not.toHaveBeenCalled();
    expect(r2.keyCount()).toBe(2);
  });

  it('does not serve or confirm a file stored in an earlier format for the same data date', async () => {
    const r2 = new InMemoryR2();
    await r2.put(`csv/contracts/${VERSION}`, 'old format\n');
    const old = (await r2.get(`csv/contracts/${VERSION}`))!.httpEtag;
    const conditional = () =>
      new Request('http://local/contracts.csv', { headers: { 'If-None-Match': old } });

    for (const cache of ['MISS', 'HIT']) {
      const response = await serve(r2, () => csvResponse(), { request: conditional() });
      expect(response.status, cache).toBe(200);
      expect(response.headers.get('X-Csv-Cache')).toBe(cache);
      expect(response.headers.get('ETag'), cache).not.toBe(old);
      expect(await response.text(), cache).toBe(CSV_BODY);
    }
  });

  it.each(['companies', 'authorities'] as const)(
    'keeps the key of %s, whose format has not changed',
    async (route) => {
      const r2 = new InMemoryR2();
      const response = await servedCsvExport({
        env: envWith(r2),
        request: new Request(`http://local/${route}.csv`),
        route,
        params: {},
        stream: () => csvResponse(),
      });
      await response.text();
      expect(r2.createMultipartUpload).toHaveBeenCalledWith(
        `csv/${route}/${VERSION}`,
        expect.anything(),
      );
    },
  );

  it('uploads bodies larger than the multipart threshold as multiple parts', async () => {
    const r2 = new InMemoryR2();
    const largeBody = new Uint8Array(MULTIPART_PART_SIZE + 1024 * 1024);
    largeBody.fill(65);
    const stream = vi.fn(() => csvBytesResponse(largeBody));

    const response = await serve(r2, stream);

    expect(response.headers.get('X-Csv-Cache')).toBe('MISS');
    expect(r2.createMultipartUpload).toHaveBeenCalledTimes(1);
    expect(r2.lastUploadPartCallCount()).toBeGreaterThanOrEqual(2);
    expect((await response.arrayBuffer()).byteLength).toBe(largeBody.byteLength);
  });
});

describe('csv-export — remaining branches', () => {
  it('treats a non-string q as a filter and a null q as unfiltered', () => {
    expect(isUnfilteredCsvExport({ q: 123 })).toBe(false); // non-string, present → filtered
    expect(isUnfilteredCsvExport({ q: null })).toBe(true); // explicit null → unfiltered
    expect(isUnfilteredCsvExport({ q: '   ' })).toBe(true); // whitespace-only → unfiltered
  });

  it.each([null, '', '—'])(
    'neither stores nor reads a file while no refresh names the data: refreshed_at %j',
    async (refreshedAt) => {
      const r2 = new InMemoryR2();
      await r2.put('csv/contracts/f3/v0', 'stored between two refreshes\n');
      r2.put.mockClear();
      const response = await serve(r2, () => csvResponse(), { refreshedAt });
      expect(await response.text()).toBe(CSV_BODY);
      expect(response.headers.get('X-Csv-Cache')).toBe('dynamic');
      expect(response.headers.get('X-Data-Source')).toBe(DATA_SOURCE);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(r2.get).not.toHaveBeenCalled();
      expect(r2.put).not.toHaveBeenCalled();
      expect(r2.createMultipartUpload).not.toHaveBeenCalled();
    },
  );

  it('stores an empty unfiltered export without uploading a zero-length part', async () => {
    const r2 = new InMemoryR2();
    const stream = vi.fn(() => csvResponse('')); // empty body → uploadBufferedPart sees buffered 0
    const response = await serve(r2, stream);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
  });

  it('skips an empty stream chunk while buffering multipart parts', async () => {
    const r2 = new InMemoryR2();
    const stream = vi.fn(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new Uint8Array(0)); // empty chunk → the `!value?.byteLength` continue
              c.enqueue(encoder.encode('data\n'));
              c.close();
            },
          }),
          { headers: { 'Content-Type': CSV_CONTENT_TYPE } },
        ),
    );
    const response = await serve(r2, stream);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('data\n');
  });
});

describe('putStreamMultipart — abort on failure', () => {
  it('aborts the multipart upload and rethrows when a part upload fails', async () => {
    const abort = vi.fn(async () => {});
    const bucket = {
      get: vi.fn(async () => null),
      createMultipartUpload: vi.fn(async () => ({
        uploadPart: async () => {
          throw new Error('part failed');
        },
        complete: async () => {},
        abort,
      })),
    } as unknown as R2Bucket;
    await expect(
      servedCsvExport({
        env: { DB: fakeDb(REFRESHED_AT), CSV_CACHE: bucket },
        request: new Request('http://local/contracts.csv'),
        route: 'contracts',
        params: { sort: 'value-desc' },
        stream: () => csvResponse(),
      }),
    ).rejects.toThrow('part failed');
    expect(abort).toHaveBeenCalled(); // best-effort cleanup ran before the rethrow
  });
});

describe('servedCsvExport — R2 range shapes', () => {
  async function prime(r2: InMemoryR2): Promise<void> {
    await (
      await serve(
        r2,
        vi.fn(() => csvResponse()),
      )
    ).text();
  }

  it('serves a suffix range (bytes=-N) as the trailing bytes', async () => {
    const r2 = new InMemoryR2();
    await prime(r2);
    const size = encoder.encode(CSV_BODY).length;
    const response = await serve(
      r2,
      vi.fn(() => csvResponse('x')),
      { request: new Request('http://local/contracts.csv', { headers: { Range: 'bytes=-4' } }) },
    );
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe(`bytes ${size - 4}-${size - 1}/${size}`);
    expect(response.headers.get('Content-Length')).toBe('4');
    expect(await response.text()).toBe(CSV_BODY.slice(-4));
  });

  it('serves an open-ended range (bytes=A-) to the end of the object', async () => {
    const r2 = new InMemoryR2();
    await prime(r2);
    const size = encoder.encode(CSV_BODY).length;
    const response = await serve(
      r2,
      vi.fn(() => csvResponse('x')),
      { request: new Request('http://local/contracts.csv', { headers: { Range: 'bytes=10-' } }) },
    );
    expect(response.status).toBe(206);
    expect(response.headers.get('Content-Range')).toBe(`bytes 10-${size - 1}/${size}`);
    expect(await response.text()).toBe(CSV_BODY.slice(10));
  });

  it('resumes a download only from the file it began with (If-Range)', async () => {
    const r2 = new InMemoryR2();
    const resume = (ifRange: string) =>
      serve(r2, () => csvResponse(), {
        request: new Request('http://local/contracts.csv', {
          headers: { Range: 'bytes=10-', 'If-Range': ifRange },
        }),
      });

    const first = await resume('"another-file"'); // nothing is stored yet
    expect([first.status, await first.text()]).toEqual([200, CSV_BODY]);

    const same = await resume(first.headers.get('ETag')!);
    expect([same.status, await same.text()]).toEqual([206, CSV_BODY.slice(10)]);

    for (const other of ['"another-file"', 'Sat, 13 Jun 2026 10:00:00 GMT']) {
      const whole = await resume(other);
      expect([whole.status, await whole.text()], other).toEqual([200, CSV_BODY]);
      expect(whole.headers.get('Content-Range'), other).toBeNull();
    }
  });
});
