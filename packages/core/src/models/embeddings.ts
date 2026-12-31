/**
 * Embeddings Math Utilities
 *
 * Embedding generation routes strictly through `callEmbeddings` in `model-router.ts`.
 * This module provides vector similarity math used by semantic memory indexing.
 */

/**
 * Calculate cosine similarity between two embedding vectors of equal length.
 * Throws on dimension mismatch and returns 0 for empty, zero-norm, or non-finite inputs.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) {
    throw new Error(`Embedding vector dimension mismatch: ${a.length} !== ${b.length}`);
  }
  if (a.length === 0) {
    return 0;
  }

  let dot = 0;
  let na = 0;
  let nb = 0;

  for (let i = 0; i < a.length; i++) {
    const av = a[i];
    const bv = b[i];
    if (!Number.isFinite(av) || !Number.isFinite(bv)) {
      return 0;
    }
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }

  const denom = Math.sqrt(na) * Math.sqrt(nb);
  if (!Number.isFinite(denom) || denom === 0) {
    return 0;
  }

  const similarity = dot / denom;
  return Number.isFinite(similarity) ? similarity : 0;
}
