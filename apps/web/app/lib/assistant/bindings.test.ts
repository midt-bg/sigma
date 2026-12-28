import { describe, expect, it, vi } from 'vitest';
import { embeddingRunnerFor } from './bindings';
import { describeError } from './log-safety';
import { EMBED_MODEL } from './rag';

function fakeBinding(out: unknown) {
  const run = vi.fn(async () => out);
  return { ai: { run } as unknown as Ai, run };
}

describe('embeddingRunnerFor (issue #316)', () => {
  it('passes the model and the texts to the binding and returns its vectors', async () => {
    const { ai, run } = fakeBinding({ data: [[0.1], [0.2]], shape: [2, 1] });
    const out = await embeddingRunnerFor(ai).run(EMBED_MODEL, { text: ['а', 'б'] });
    expect(out).toEqual({ data: [[0.1], [0.2]] });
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
    ]) {
      const { ai } = fakeBinding(answer);
      const error: unknown = await embeddingRunnerFor(ai)
        .run(EMBED_MODEL, { text: [echo] })
        .catch((e: unknown) => e);
      expect(error).toEqual(new Error('embed: unexpected response'));
      expect(describeError(error)).toEqual([
        { type: 'Error', code: 'embedding_unexpected_response' },
      ]);
    }
  });
});
