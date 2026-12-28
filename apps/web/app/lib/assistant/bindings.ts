// Where the Worker's generated binding types meet the assistant's own (rag.ts), without a cast (issue #316).
//
// VECTORIZE needs nothing: it is assignable to VectorIndex, and the plain assignment in the route is the
// proof. Workers AI types `run` per model and answers with a union of shapes, so AI needs this adapter.

import type { EmbeddingRunner } from './rag';

export function embeddingRunnerFor(ai: Ai): EmbeddingRunner {
  return {
    run: async (model, { text }) => {
      // At runtime the answer may be anything, a text body included. The error says nothing of it: an error
      // envelope can quote the question. log-safety.ts knows this message.
      const out: unknown = await ai.run(model, { text });
      if (typeof out === 'object' && out !== null && 'data' in out && Array.isArray(out.data)) {
        return { data: out.data };
      }
      throw new Error('embed: unexpected response');
    },
  };
}
