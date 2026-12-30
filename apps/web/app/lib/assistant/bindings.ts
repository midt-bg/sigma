// Where the Worker's generated binding types meet the assistant's own (rag.ts), without a cast (issue #316).
//
// VECTORIZE needs nothing: it is assignable to VectorIndex, and the plain assignment in the route is the
// proof. Workers AI types `run` per model and answers with a union of shapes, so AI needs this adapter.

import { EMBED_DIM, type EmbeddingRunner } from './rag';

// JSON turns NaN and Infinity into null, and Vectorize refuses another length.
const isVector = (value: unknown): value is number[] =>
  Array.isArray(value) &&
  value.length === EMBED_DIM &&
  value.every((component) => Number.isFinite(component));

/** `count` takes the call from the shared budget before it is made, or throws (model-quota.ts). */
export function embeddingRunnerFor(ai: Ai, count: () => Promise<void>): EmbeddingRunner {
  return {
    run: async (model, { text }) => {
      await count();
      // At runtime the answer may be anything, a text body included. The error says nothing of it: an error
      // envelope can quote the question. log-safety.ts knows this message.
      const out: unknown = await ai.run(model, { text });
      if (typeof out === 'object' && out !== null && 'data' in out) {
        const { data } = out;
        if (Array.isArray(data) && data.every(isVector)) return { data };
      }
      throw new Error('embed: unexpected response');
    },
  };
}
