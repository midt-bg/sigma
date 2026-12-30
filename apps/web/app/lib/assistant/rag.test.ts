import { describe, expect, it, vi } from 'vitest';
import {
  buildSchemaChunks,
  embed,
  EMBED_DIM,
  ENTITY_NS,
  indexSchemaCorpus,
  MAX_EMBED_CHARS,
  retrieveSchemaContext,
  SCHEMA_NS,
  semanticSearch,
  type EmbeddingRunner,
  type VectorIndex,
  type VectorRecord,
} from './rag';

const vec = () => Array.from({ length: EMBED_DIM }, () => 0.1);

function fakeAI(opts: { count?: (n: number) => number; capture?: (texts: string[]) => void } = {}) {
  return {
    run: vi.fn(async (_model: string, inputs: { text: string[] }) => {
      opts.capture?.(inputs.text);
      const n = opts.count ? opts.count(inputs.text.length) : inputs.text.length;
      return { data: Array.from({ length: n }, vec) };
    }),
  } satisfies EmbeddingRunner;
}

type Match = { id: string; score: number; metadata?: Record<string, unknown> };
function fakeIndex(matches: Match[] = []) {
  const upserted: unknown[] = [];
  return {
    upserted,
    upsert: vi.fn(async (vectors: unknown[]) => {
      upserted.push(...vectors);
    }),
    query: vi.fn(async () => ({ matches })),
  } satisfies VectorIndex & { upserted: unknown[] };
}

describe('buildSchemaChunks', () => {
  it('includes traps, queries and tables', () => {
    const chunks = buildSchemaChunks();
    expect(chunks.some((c) => c.kind === 'trap')).toBe(true);
    expect(chunks.some((c) => c.kind === 'query')).toBe(true);
    expect(chunks.some((c) => c.kind === 'table')).toBe(true);
  });
});

describe('embed', () => {
  it('returns [] for no input without calling the model', async () => {
    const ai = fakeAI();
    expect(await embed(ai, [])).toEqual([]);
    expect(ai.run).not.toHaveBeenCalled();
  });

  it('caps each text to MAX_EMBED_CHARS before embedding', async () => {
    let seen: string[] = [];
    const ai = fakeAI({ capture: (t) => (seen = t) });
    await embed(ai, ['x'.repeat(MAX_EMBED_CHARS + 500)]);
    expect(seen[0]!.length).toBe(MAX_EMBED_CHARS);
  });

  it('throws when the provider returns a mismatched vector count', async () => {
    const ai = fakeAI({ count: () => 0 });
    await expect(embed(ai, ['a', 'b'])).rejects.toThrow(/expected 2 vectors/);
  });
});

describe('indexSchemaCorpus', () => {
  it('upserts one vector per chunk in the schema namespace', async () => {
    const ai = fakeAI();
    const index = fakeIndex();
    const n = await indexSchemaCorpus(ai, index);
    expect(n).toBe(buildSchemaChunks().length);
    expect(index.upserted).toHaveLength(n);
    const namespaces = index.upserted.map((v) => (v as { namespace?: string }).namespace);
    expect(new Set(namespaces)).toEqual(new Set([SCHEMA_NS]));
  });
});

describe('retrieveSchemaContext', () => {
  it('returns the matched chunk texts and queries the schema namespace', async () => {
    const ai = fakeAI();
    const index = fakeIndex([
      { id: 'schema:trap:0', score: 0.9, metadata: { text: 'СУМИРАЙ САМО amount_eur' } },
    ]);
    expect(await retrieveSchemaContext(ai, index, 'обща сума')).toEqual([
      'СУМИРАЙ САМО amount_eur',
    ]);
    // Pin the namespace — a swapped one would poison the prompt yet still map.
    expect(index.query).toHaveBeenCalledWith(expect.anything(), {
      topK: 6,
      returnMetadata: 'all',
      namespace: SCHEMA_NS,
    });
  });
});

describe('semanticSearch', () => {
  it('maps matches into hits and queries the entity namespace', async () => {
    const ai = fakeAI();
    const index = fakeIndex([
      { id: 'e1', score: 0.8, metadata: { kind: 'company', ref: 'eik:1', title: 'Фирма' } },
    ]);
    const out = await semanticSearch(ai, index, 'детски градини');
    expect(out[0]).toMatchObject({ kind: 'company', ref: 'eik:1', title: 'Фирма', score: 0.8 });
    expect(index.query).toHaveBeenCalledWith(expect.anything(), {
      topK: 8,
      returnMetadata: 'all',
      namespace: ENTITY_NS,
    });
  });
});

describe('the namespaces of the index (issue #317)', () => {
  /** Vectorize: a query sees only the vectors of its namespace, whatever the metadata say. */
  function namespacedIndex(): VectorIndex {
    const stored: VectorRecord[] = [];
    return {
      upsert: async (vectors) => stored.push(...vectors),
      query: async (_vector, { namespace, topK }) => ({
        matches: stored
          .filter((v) => v.namespace === namespace)
          .slice(0, topK)
          .map(({ id, metadata }) => ({ id, metadata, score: 1 })),
      }),
    };
  }

  it('finds what was written under the same constant, and never the other kind', async () => {
    const ai = fakeAI();
    const index = namespacedIndex();
    await indexSchemaCorpus(ai, index);
    expect(await semanticSearch(ai, index, 'детски градини')).toEqual([]);

    const metadata = { kind: 'company', ref: 'eik:1', title: 'ТЕСТ ГРУП ЕООД' };
    await index.upsert([{ id: 'e1', values: vec(), namespace: ENTITY_NS, metadata }]);
    expect(await semanticSearch(ai, index, 'детски градини')).toEqual([{ ...metadata, score: 1 }]);

    const context = await retrieveSchemaContext(ai, index, 'обща сума', 1000);
    expect(context).toEqual(buildSchemaChunks().map((chunk) => chunk.text));
  });
});

describe('the types of the bindings (issue #316)', () => {
  it('are met by Vectorize as it is, and refuse a filter and another model', () => {
    const typed = (vectorize: VectorizeIndex, ai: EmbeddingRunner) => {
      const index: VectorIndex = vectorize;
      // @ts-expect-error -- a metadata filter matches nothing without a metadata index
      void index.query([], { topK: 1, filter: { ns: 'entity' } });
      // @ts-expect-error -- the vectors in the index come from EMBED_MODEL
      void ai.run('@cf/baai/bge-small-en-v1.5', { text: [] });
    };
    expect(typed).toBeTypeOf('function'); // checked by tsc, never run
  });
});

describe('rag — embed mismatch and metadata mapping', () => {
  const runner = (data: unknown): EmbeddingRunner =>
    ({ run: async () => ({ data }) }) as unknown as EmbeddingRunner;
  const index = (
    matches: { id: string; score: number; metadata?: Record<string, unknown> }[],
  ): VectorIndex =>
    ({ upsert: async () => ({}), query: async () => ({ matches }) }) as unknown as VectorIndex;

  it('throws when the provider returns the wrong number of vectors', async () => {
    // 1 vector back for 2 input texts → the index-alignment invariant is violated.
    await expect(embed(runner([vec()]), ['a', 'b'])).rejects.toThrow(/expected 2 vectors/);
  });

  it('retrieveSchemaContext returns only non-empty chunk texts from the matches', async () => {
    const out = await retrieveSchemaContext(
      runner([vec()]),
      index([
        { id: '1', score: 0.9, metadata: { text: 'chunk A' } },
        { id: '2', score: 0.8, metadata: {} }, // no text → filtered out
      ]),
      'въпрос',
    );
    expect(out).toEqual(['chunk A']);
  });

  it('semanticSearch maps hit metadata and leaves out what is not about procurement', async () => {
    const hits = await semanticSearch(
      runner([vec()]),
      index([
        { id: 'e1', score: 0.7, metadata: { kind: 'company', ref: 'eik:1', title: 'Тест' } },
        { id: 'e2', score: 0.6, metadata: { kind: 'contract' } }, // the rest defaults to empty
        { id: 'e3', score: 0.5 },
        { id: 'e4', score: 0.5, metadata: { kind: 'person', ref: 'p:1', title: 'Лице' } },
        { id: 'e5', score: 0.5, metadata: { kind: 'official', ref: 'p:2', title: 'Лице' } },
      ]),
      'заявка',
    );
    expect(hits).toEqual([
      { kind: 'company', ref: 'eik:1', title: 'Тест', score: 0.7 },
      { kind: 'contract', ref: '', title: '', score: 0.6 },
    ]);
  });
});

describe('rag — provider-anomaly and empty-vector guards', () => {
  const runner = (data: unknown): EmbeddingRunner =>
    ({ run: async () => ({ data }) }) as unknown as EmbeddingRunner;
  const emptyIndex = () =>
    ({ upsert: async () => ({}), query: async () => ({ matches: [] }) }) as unknown as VectorIndex;

  it('embed reports "none" when the provider returns a non-array', async () => {
    await expect(embed(runner('nope'), ['a'])).rejects.toThrow(/got none/);
  });

  it('retrieveSchemaContext returns [] when the embedding vector is missing', async () => {
    expect(await retrieveSchemaContext(runner([undefined]), emptyIndex(), 'q')).toEqual([]);
  });

  it('semanticSearch returns [] when the embedding vector is missing', async () => {
    expect(await semanticSearch(runner([undefined]), emptyIndex(), 'q')).toEqual([]);
  });
});
