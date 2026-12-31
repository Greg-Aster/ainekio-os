/**
 * Semantic Search Node
 *
 * Searches episodic memory for relevant context using vector embeddings
 */

import { defineNode, type NodeDefinition } from '../types.js';
import { queryIndexWithReconciliation } from '../../memory/vector-index.js';

export const SemanticSearchNode: NodeDefinition = defineNode({
  id: 'semantic_search',
  name: 'Semantic Search',
  category: 'context',
  inputs: [
    { name: 'query', type: 'string', description: 'Search query' },
  ],
  outputs: [
    { name: 'memories', type: 'array', description: 'Relevant memory results' },
    { name: 'query', type: 'string', description: 'Passthrough query' },
  ],
  properties: {
    topK: 8,
    threshold: 0.6,
  },
  propertySchemas: {
    topK: {
      type: 'slider',
      default: 8,
      label: 'Top K Results',
      description: 'Maximum number of results to return',
      min: 1,
      max: 20,
      step: 1,
    },
    threshold: {
      type: 'slider',
      default: 0.6,
      label: 'Similarity Threshold',
      description: 'Minimum similarity score (0-1)',
      min: 0,
      max: 1,
      step: 0.05,
    },
  },
  description: 'Searches episodic memory for relevant context',

  execute: async (inputs, context, properties) => {
    const signal = (context.abortSignal ?? context.signal) as AbortSignal | undefined;
    signal?.throwIfAborted();
    if (typeof inputs.query !== 'string' || !inputs.query.trim()) {
      throw new Error('Semantic Search requires a non-empty query input');
    }
    const query = inputs.query.trim();
    const username = typeof context.username === 'string' ? context.username.trim() : '';
    if (!username || username === 'anonymous') {
      throw new Error('Semantic Search requires an authenticated profile username');
    }

    const rawTopK = properties?.topK ?? properties?.limit ?? 8;
    const topK = typeof rawTopK === 'number' && Number.isFinite(rawTopK) && rawTopK > 0
      ? Math.floor(rawTopK)
      : 8;
    const rawThreshold = properties?.threshold ?? 0.6;
    const threshold = typeof rawThreshold === 'number' && Number.isFinite(rawThreshold)
      ? Math.max(0, Math.min(1, rawThreshold))
      : 0.6;

    // Reuse cached context only when authenticated username and query scope match
    const cachedPackage = context.contextPackage;
    const cachedQuery = typeof cachedPackage?.query === 'string' ? cachedPackage.query.trim() : '';
    const cachedUsername = typeof cachedPackage?.username === 'string' ? cachedPackage.username.trim() : '';
    const cachedTopK = typeof cachedPackage?.topK === 'number' ? cachedPackage.topK : undefined;
    const cachedThreshold = typeof cachedPackage?.threshold === 'number' ? cachedPackage.threshold : undefined;
    const usernameMatches = Boolean(cachedUsername) && cachedUsername === username;
    const topKMatches = cachedTopK === undefined || cachedTopK >= topK;
    const thresholdMatches = cachedThreshold === undefined || cachedThreshold <= threshold;
    if (
      Array.isArray(cachedPackage?.memories)
      && cachedQuery === query
      && usernameMatches
      && topKMatches
      && thresholdMatches
    ) {
      return {
        memories: cachedPackage.memories
          .filter((memory: any) => typeof memory?.score !== 'number' || memory.score >= threshold)
          .slice(0, topK),
        query,
        fromCache: true,
      };
    }

    const results = await queryIndexWithReconciliation(query, {
      topK,
      username,
      reconciliationSource: 'semantic-search-node',
    });
    signal?.throwIfAborted();

    return {
      memories: results
        .filter(r => r.score >= threshold)
        .map(r => ({
          content: r.item.text || '',
          timestamp: r.item.timestamp,
          type: r.item.memoryType || r.item.type || 'observation',
          score: r.score,
        })),
      query,
    };
  },
});
