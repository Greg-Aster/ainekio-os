/**
 * Uncurated Memory Loader Node
 * Loads episodic memories that haven't been curated yet
 */

import path from 'node:path';
import { defineNode, type NodeDefinition, type NodeExecutor } from '../types.js';
import { scanEpisodicMemoryRecords } from '../../memory/memory.js';
import { resolvePath, getStorageStatus } from '../../storage/storage-client.js';
import { isFastRejectedCuratorMemory, loadProfileMemoryTypePolicy, type EpisodicMemory } from './contracts.js';
import { curatedRecordFilename, sourceCurationStatus } from './curated-store.js';
import { assembleCuratorSources } from './source-assembler.js';

const execute: NodeExecutor = async (_inputs, context, properties) => {
  const rawLimit = context.curatorLimit ?? properties?.limit ?? 50;
  const requestedLimit = Number(rawLimit);
  if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 500) {
    throw new Error(`Curator memory limit must be an integer between 1 and 500, received: ${rawLimit}`);
  }
  const limit = requestedLimit;
  const rawCutoff = context.curatorCutoff ?? properties?.cutoff;
  const cutoff = rawCutoff ? Date.parse(String(rawCutoff)) : Date.now();
  if (!Number.isFinite(cutoff)) throw new Error('Curator cutoff must be a valid timestamp');

  const username = context.username || context.userId;
  if (!username) {
    throw new Error('Curator requires a username or userId to load episodic memories');
  }
  const storage = getStorageStatus(username);
  if (!storage.available) throw new Error(storage.error || 'Profile storage is unavailable');

  const resolved = resolvePath({ username, category: 'memory', subcategory: 'episodic' });
  if (!resolved.success || !resolved.path) throw new Error(resolved.error || 'Cannot resolve episodic storage');
  const candidates: (EpisodicMemory & { path: string })[] = [];
  const errors: string[] = [];
  const sourceByPath = new Map<string, EpisodicMemory>();
  for (const outcome of scanEpisodicMemoryRecords(username)) {
    if (outcome.status === 'failed') {
      errors.push(`${outcome.relativePath}: ${outcome.error}`);
      continue;
    }
    const memory = outcome.record.event;
    if (Date.parse(memory.timestamp) > cutoff) continue;
    const fullPath = path.join(resolved.path, outcome.record.relativePath);
    sourceByPath.set(fullPath, memory);
    candidates.push({ ...memory, path: fullPath });
  }

  const assembled = assembleCuratorSources(candidates);
  errors.push(...assembled.errors);
  // Assemble first: a changed side must bring its previously reviewed partner
  // back into the same review unit rather than becoming an orphan.
  const pending = assembled.memories.filter(memory =>
    !(memory.sourcePaths ?? [memory.path]).every(sourcePath => {
      const source = sourceByPath.get(sourcePath);
      return source && sourceCurationStatus(username, source, {
        recordId: memory.id,
        recordFile: curatedRecordFilename({ id: memory.id, originalTimestamp: memory.timestamp }),
      }).current;
    }));
  const policy = loadProfileMemoryTypePolicy(username);
  const FAST_REJECT_BATCH_CAP = 500;
  const memories: (EpisodicMemory & { path: string })[] = [];
  let llmSelected = 0;
  let fastRejectSelected = 0;
  for (const memory of pending) {
    if (isFastRejectedCuratorMemory(policy, memory)) {
      if (fastRejectSelected < FAST_REJECT_BATCH_CAP) {
        memories.push(memory);
        fastRejectSelected++;
      }
    } else if (llmSelected < limit) {
      memories.push(memory);
      llmSelected++;
    }
    if (llmSelected >= limit && fastRejectSelected >= FAST_REJECT_BATCH_CAP) {
      break;
    }
  }
  return {
    memories,
    count: memories.length,
    sourceCount: memories.reduce(
      (count, memory) => count + (memory.sourcePaths?.length || 1),
      0,
    ),
    deferredCount: assembled.deferredPaths.length,
    excludedCount: errors.length,
    errors,
    hasMore: memories.length < pending.length,
  };
};

export const UncuratedMemoryLoaderNode: NodeDefinition = defineNode({
  id: 'uncurated_memory_loader',
  name: 'Uncurated Memory Loader',
  category: 'curator',
  inputs: [],
  outputs: [
    { name: 'memories', type: 'array', description: 'Uncurated memories' },
    { name: 'count', type: 'number' },
    { name: 'sourceCount', type: 'number' },
    { name: 'deferredCount', type: 'number' },
    { name: 'excludedCount', type: 'number' },
    { name: 'errors', type: 'array' },
    { name: 'hasMore', type: 'boolean' },
  ],
  properties: {
    limit: 50,
    cutoff: '',
  },
  propertySchemas: {
    cutoff: {
      type: 'string', default: '', label: 'Source cutoff',
      description: 'Review only memories captured at or before this timestamp. Empty uses the start of this batch.',
    },
    limit: {
      type: 'number',
      default: 50,
      label: 'Limit',
    },
  },
  description: 'Loads episodic memories that haven\'t been curated yet',
  execute,
});
