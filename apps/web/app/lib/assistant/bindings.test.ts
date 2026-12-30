import { describe, expect, it, vi } from 'vitest';
import { embeddingRunnerFor } from './bindings';
import { describeError } from './log-safety';
import { EMBED_DIM, EMBED_MODEL } from './rag';

const vector = (first: unknown = 0.1, length = EMBED_DIM) => [
  first,
  ...Array.from({ length: length - 1 }, () => 0.2),
];

function fakeBinding(out: unknown) {
  const run = vi.fn(async () => out);
  return { ai: { run } as unknown as Ai, run };
}

const counted = async () => {};

describe('embeddingRunnerFor (issue #316)', () => {
  it('counts the call before it is made, and does not make one that is refused', async () => {
    const { ai, run } = fakeBinding({ data: [vector()] });
    const count = vi.fn(async () => expect(run).not.toHaveBeenCalled());
    await embeddingRunnerFor(ai, count).run(EMBED_MODEL, { text: ['а'] });
    expect(count).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    const refusal = new Error('spent');
    const refused = embeddingRunnerFor(ai, () => Promise.reject(refusal));
    await expect(refused.run(EMBED_MODEL, { text: ['а'] })).rejects.toBe(refusal);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('passes the model and the texts to the binding and returns its vectors', async () => {
    const data = [vector(), vector(-0.3)];
    const { ai, run } = fakeBinding({ data, shape: [2, EMBED_DIM] });
    const out = await embeddingRunnerFor(ai, counted).run(EMBED_MODEL, { text: ['а', 'б'] });
    expect(out).toEqual({ data });
    expect(run).toHaveBeenCalledWith(EMBED_MODEL, { text: ['а', 'б'] });
  });

  it('rejects any other answer with an error that does not quote it', async () => {
    const echo = 'колко плати Община Тест';
    for (const answer of [
      echo,
      null,
      undefined,
      42,
      [],
      {},
      { response: [echo] },
      { data: echo },
      { data: [null] },
      { data: [echo] },
      { data: [{ 0: 0.1 }] },
      { data: [[]] },
      { data: [vector(0.1, EMBED_DIM - 1)] },
      { data: [vector(0.1, EMBED_DIM + 1)] },
      { data: [vector(null)] },
      { data: [vector('0.1')] },
      { data: [vector(NaN)] },
      { data: [vector(Infinity)] },
      { data: [vector(), null] }, // one bad vector among good ones
    ]) {
      const { ai } = fakeBinding(answer);
      const error: unknown = await embeddingRunnerFor(ai, counted)
        .run(EMBED_MODEL, { text: [echo] })
        .catch((e: unknown) => e);
      expect(error).toEqual(new Error('embed: unexpected response'));
      expect(describeError(error)).toEqual([
        { type: 'Error', code: 'embedding_unexpected_response' },
      ]);
    }
  });
});
