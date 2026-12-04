export type CuratorDisposition = 'accepted' | 'rejected';

// Increment when the review or source interpretation contract changes. Old
// decisions remain readable but must be reviewed again before new training.
export const CURATOR_POLICY_VERSION = 2;

export interface CuratorProvenance {
  policyVersion: number;
  sourceHashes: Record<string, string>;
  kind: 'recorded-exchange' | 'synthetic-exchange';
  sessionId?: string;
  reinforcementSignal?: number;
  model?: string;
  promptHash?: string;
}

export interface EpisodicMemory {
  id: string;
  timestamp: string;
  content: string;
  type?: string;
  response?: string;
  path?: string;
  sourcePaths?: string[];
  sourceMemoryIds?: string[];
  sourceHashes?: Record<string, string>;
  tags?: string[];
  metadata?: {
    cognitiveMode?: string;
    reinforcementSignal?: number;
    curated?: boolean;
    [key: string]: unknown;
  };
}

export interface CuratedMemory {
  id: string;
  originalTimestamp: string;
  conversationalEssence: string;
  context: string;
  userMessage?: string;
  assistantResponse?: string;
  curatedAt: string;
  flags: string[];
  suitableForTraining: boolean;
  rejectionReason?: string;
  cognitiveMode: 'dual' | 'agent' | 'emulation' | 'environment';
  cognitiveModeSource: 'metadata' | 'legacy-default';
  memoryType: string;
  sourceMemoryIds: string[];
  provenance?: CuratorProvenance;
}

export interface CuratorItemResult {
  success: boolean;
  disposition?: CuratorDisposition;
  curated?: CuratedMemory;
  originalMemoryPath: string;
  originalMemoryPaths?: string[];
  memoryId: string;
  error?: string;
}

export type TrainingCuratedMemory = CuratedMemory & {
  suitableForTraining: true;
  userMessage: string;
  assistantResponse: string;
};

function storedString(record: Record<string, unknown>, key: string, source: string, allowEmpty = false): string {
  const value = record[key];
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) {
    throw new Error(`${source} has invalid ${key}`);
  }
  return allowEmpty || key === 'userMessage' || key === 'assistantResponse' ? value : value.trim();
}

/** Parse and normalize one durable Curator record at its public store boundary. */
export function parseStoredCuratedMemory(value: unknown, source = 'Curator record'): CuratedMemory {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${source} must be a JSON object`);
  }
  const record = value as Record<string, unknown>;
  if (typeof record.suitableForTraining !== 'boolean') {
    throw new Error(`${source} has invalid suitableForTraining`);
  }
  if (!Array.isArray(record.flags) || record.flags.some(flag => typeof flag !== 'string')) {
    throw new Error(`${source} has invalid flags`);
  }

  const originalTimestamp = storedString(record, 'originalTimestamp', source);
  const curatedAt = storedString(record, 'curatedAt', source);
  if (Number.isNaN(Date.parse(originalTimestamp))) throw new Error(`${source} has invalid originalTimestamp`);
  if (Number.isNaN(Date.parse(curatedAt))) throw new Error(`${source} has invalid curatedAt`);

  const mode = record.cognitiveMode;
  if (mode !== undefined && mode !== 'dual' && mode !== 'agent' && mode !== 'emulation' && mode !== 'environment') {
    throw new Error(`${source} has invalid cognitiveMode`);
  }
  const modeSource = record.cognitiveModeSource;
  if (modeSource !== undefined && modeSource !== 'metadata' && modeSource !== 'legacy-default') {
    throw new Error(`${source} has invalid cognitiveModeSource`);
  }
  if (mode === undefined && modeSource === 'metadata') {
    throw new Error(`${source} cannot claim metadata mode provenance without cognitiveMode`);
  }

  const suitableForTraining = record.suitableForTraining;
  const rejectionReason = typeof record.rejectionReason === 'string' && record.rejectionReason.trim()
    ? record.rejectionReason.trim()
    : undefined;
  if (!suitableForTraining && !rejectionReason) throw new Error(`${source} has invalid rejectionReason`);

  const sourceMemoryIds = Array.isArray(record.sourceMemoryIds)
    && record.sourceMemoryIds.length > 0
    && record.sourceMemoryIds.every(id => typeof id === 'string' && id.trim())
    ? (record.sourceMemoryIds as string[]).map(id => id.trim())
    : [storedString(record, 'id', source)];
  let provenance: CuratorProvenance | undefined;
  if (record.provenance !== undefined) {
    const p = record.provenance as Record<string, unknown>;
    const rawHashes = p && typeof p === 'object' && !Array.isArray(p) ? p.sourceHashes : undefined;
    if (!p || typeof p !== 'object' || Array.isArray(p)
        || !Number.isSafeInteger(p.policyVersion) || (p.policyVersion as number) < 1
        || !['recorded-exchange', 'synthetic-exchange'].includes(String(p.kind))
        || !rawHashes || typeof rawHashes !== 'object' || Array.isArray(rawHashes)
        || Object.keys(rawHashes).length !== sourceMemoryIds.length
        || (p.sessionId !== undefined && (typeof p.sessionId !== 'string' || !p.sessionId.trim()))
        || (p.reinforcementSignal !== undefined && (typeof p.reinforcementSignal !== 'number' || ![-1, 0, 1].includes(p.reinforcementSignal)))
        || (p.model !== undefined && (typeof p.model !== 'string' || !p.model.trim()))
        || (p.promptHash !== undefined && (typeof p.promptHash !== 'string' || !/^[a-f0-9]{64}$/.test(p.promptHash)))) {
      throw new Error(`${source} has invalid provenance`);
    }
    const hashesRecord = rawHashes as Record<string, unknown>;
    const sourceHashes: Record<string, string> = {};
    for (const id of sourceMemoryIds) {
      if (!Object.hasOwn(hashesRecord, id) || typeof hashesRecord[id] !== 'string' || !/^[a-f0-9]{64}$/.test(hashesRecord[id] as string)) {
        throw new Error(`${source} has invalid provenance`);
      }
      sourceHashes[id] = hashesRecord[id] as string;
    }
    provenance = {
      policyVersion: p.policyVersion as number,
      sourceHashes,
      kind: p.kind as CuratorProvenance['kind'],
      ...(typeof p.sessionId === 'string' ? { sessionId: p.sessionId.trim() } : {}),
      ...(typeof p.reinforcementSignal === 'number' ? { reinforcementSignal: p.reinforcementSignal } : {}),
      ...(typeof p.model === 'string' ? { model: p.model.trim() } : {}),
      ...(typeof p.promptHash === 'string' ? { promptHash: p.promptHash } : {}),
    };
  }

  return {
    id: storedString(record, 'id', source),
    originalTimestamp,
    conversationalEssence: storedString(record, 'conversationalEssence', source),
    context: storedString(record, 'context', source, true),
    userMessage: suitableForTraining ? storedString(record, 'userMessage', source) : undefined,
    assistantResponse: suitableForTraining ? storedString(record, 'assistantResponse', source) : undefined,
    curatedAt,
    flags: (record.flags as string[]).map(flag => flag.trim()).filter(Boolean),
    suitableForTraining,
    rejectionReason,
    cognitiveMode: mode ?? 'dual',
    cognitiveModeSource: modeSource ?? 'legacy-default',
    memoryType: storedString(record, 'memoryType', source),
    sourceMemoryIds,
    provenance,
  };
}

export function sourcePathsForResult(result: CuratorItemResult): string[] {
  const candidates = result.originalMemoryPaths?.length
    ? result.originalMemoryPaths
    : [result.originalMemoryPath];
  return [...new Set(candidates.filter(path => typeof path === 'string' && path.trim()))];
}

export function isTrainingCuratedMemory(memory: CuratedMemory): memory is TrainingCuratedMemory {
  return memory.suitableForTraining === true
    && typeof memory.userMessage === 'string'
    && Boolean(memory.userMessage.trim())
    && typeof memory.assistantResponse === 'string'
    && Boolean(memory.assistantResponse.trim());
}

export function isSuccessfulCuration(
  result: CuratorItemResult,
): result is CuratorItemResult & { success: true; disposition: CuratorDisposition; curated: CuratedMemory } {
  return result.success === true
    && Boolean(result.curated && result.disposition)
    && result.disposition === (result.curated?.suitableForTraining ? 'accepted' : 'rejected');
}
