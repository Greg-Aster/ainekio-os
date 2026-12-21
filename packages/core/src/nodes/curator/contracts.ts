import { storageClient } from '../../storage-client.js';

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

export interface ProfileMemoryTypePolicy {
  enabled?: boolean;
  enabledTypes?: string[];
  percentages?: Record<string, number>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function loadProfileMemoryTypePolicy(username: string): ProfileMemoryTypePolicy | null {
  try {
    const result = storageClient.readSync({
      username,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'training.json',
      encoding: 'utf8',
    });
    if (!result.success || typeof result.data !== 'string') return null;
    const parsed = JSON.parse(result.data) as unknown;
    if (!isPlainObject(parsed)) return null;
    const rawMemoryTypes = (isPlainObject(parsed.data) ? parsed.data.memoryTypes : undefined) ?? parsed.memoryTypes;
    if (!isPlainObject(rawMemoryTypes)) return null;
    const enabled = typeof rawMemoryTypes.enabled === 'boolean' ? rawMemoryTypes.enabled : undefined;
    const enabledTypes = Array.isArray(rawMemoryTypes.enabledTypes)
      ? rawMemoryTypes.enabledTypes.filter((item): item is string => typeof item === 'string')
      : undefined;
    const percentages = isPlainObject(rawMemoryTypes.percentages)
      ? Object.fromEntries(
          Object.entries(rawMemoryTypes.percentages).filter(([, weight]) => typeof weight === 'number' && Number.isFinite(weight)),
        ) as Record<string, number>
      : undefined;
    return { enabled, enabledTypes, percentages };
  } catch {
    return null;
  }
}

export function isMemoryTypeExcludedByPolicy(policy: ProfileMemoryTypePolicy | null, memoryType: string): boolean {
  if (!policy || policy.enabled === false) return false;
  const percentages = policy.percentages;
  const weight = percentages && Object.hasOwn(percentages, memoryType) ? percentages[memoryType] : undefined;
  if (Array.isArray(policy.enabledTypes) && policy.enabledTypes.length > 0) {
    return !policy.enabledTypes.includes(memoryType) && (typeof weight !== 'number' || weight <= 0);
  }
  return typeof weight === 'number' && weight <= 0;
}

export function isUnpromptedAutonomousConversation(
  memory: Pick<EpisodicMemory, 'type' | 'response' | 'metadata'>,
): boolean {
  if ((memory.type || 'conversation') !== 'conversation' || Boolean(memory.response?.trim())) {
    return false;
  }
  const meta = isPlainObject(memory.metadata) ? memory.metadata : null;
  if (!meta || meta.role !== 'assistant') return false;
  return meta.origin === 'body_event' || meta.origin === 'autonomy' || meta.source === 'autonomy';
}

/**
 * Excludes tool-executing, non-human embodied, async callback, or legacy
 * multi-step `\n\n`-flattened Environment Mode turns from plain-text tool-free
 * `[system, user, assistant]` Persona SFT exports using factual turn provenance.
 * Multi-paragraph human dialogue that carries factual tool-free `embodiedTurn`
 * provenance is preserved; the `\n\n` fallback applies only to legacy
 * pre-attribution Environment Mode conversation records (`embodiedTurn === undefined`).
 */
export function isToolExecutingOrNonHumanEmbodiedRecord(
  record: Pick<CuratedMemory, 'cognitiveMode' | 'memoryType' | 'assistantResponse' | 'sourceMemoryIds'>,
  sourcesById?: ReadonlyMap<string, Pick<EpisodicMemory, 'type' | 'content' | 'response' | 'metadata'>>,
): boolean {
  const checkOrigin = record.cognitiveMode === 'environment' || record.memoryType === 'conversation';
  let hasRecordedEmbodiedTurn = false;

  if (sourcesById) {
    for (const sourceId of record.sourceMemoryIds) {
      const source = sourcesById.get(sourceId);
      const meta = isPlainObject(source?.metadata) ? source.metadata : null;
      if (!meta) continue;

      if (String(meta.idempotencyKey ?? '').startsWith('big-brother-tools:')) {
        return true;
      }

      const embodiedTurn = isPlainObject(meta.embodiedTurn) ? meta.embodiedTurn : null;
      if (embodiedTurn) {
        hasRecordedEmbodiedTurn = true;
        if (
          (Array.isArray(embodiedTurn.toolsExecuted) && embodiedTurn.toolsExecuted.length > 0)
          || embodiedTurn.hadPhysicalActionReceipt === true
          || embodiedTurn.hadVisualFrameReceipt === true
          || (typeof embodiedTurn.stepCount === 'number' && embodiedTurn.stepCount > 1)
        ) {
          return true;
        }
      }

      if (checkOrigin) {
        const origin = typeof meta.origin === 'string' ? meta.origin.trim() : '';
        const turnOrigin = embodiedTurn && typeof embodiedTurn.origin === 'string' ? embodiedTurn.origin.trim() : '';
        if (
          (origin.length > 0 && origin !== 'human')
          || (turnOrigin.length > 0 && turnOrigin !== 'human')
          || meta.source === 'autonomy'
          || meta.dialogueSource === 'robot-autonomy-controller'
          || meta.dialogueSource === 'robot-wake-up'
        ) {
          return true;
        }
      }
    }
  }

  if (
    !hasRecordedEmbodiedTurn
    && record.cognitiveMode === 'environment'
    && record.memoryType === 'conversation'
  ) {
    const assistantText = typeof record.assistantResponse === 'string' ? record.assistantResponse.trim() : '';
    if (/\r?\n\s*\r?\n/.test(assistantText)) {
      return true;
    }
  }

  return false;
}

export function isFastRejectedCuratorMemory(
  policy: ProfileMemoryTypePolicy | null,
  memory: Pick<EpisodicMemory, 'type' | 'response' | 'tags' | 'metadata'>,
): boolean {
  if (memory.metadata?.reinforcementSignal === -1 || memory.tags?.includes('feedback')) {
    return true;
  }
  if (isUnpromptedAutonomousConversation(memory)) {
    return true;
  }
  return isMemoryTypeExcludedByPolicy(policy, memory.type || 'conversation');
}

export interface FormattedCuratorPromptSections {
  exchangeKind: 'recorded-exchange' | 'standalone-companion-memory';
  attributionSection: string;
  sourceSection: string;
}

export function formatCuratorPromptSections(memory: EpisodicMemory): FormattedCuratorPromptSections {
  const hasSourceExchange = Boolean(memory.content.trim() && memory.response?.trim());
  const exchangeKind = hasSourceExchange ? 'recorded-exchange' : 'standalone-companion-memory';
  const meta = isPlainObject(memory.metadata) ? memory.metadata : {};
  const lines: string[] = [
    `- origin: ${typeof meta.origin === 'string' && meta.origin.trim() ? meta.origin.trim() : 'not recorded'}`,
    `- sessionId: ${typeof meta.sessionId === 'string' && meta.sessionId.trim() ? meta.sessionId.trim() : 'none'}`,
  ];
  if (isPlainObject(meta.body)) {
    lines.push(`- body: ${JSON.stringify(meta.body)}`);
  }
  if (typeof meta.objectiveStatus === 'string' && meta.objectiveStatus.trim()) {
    lines.push(`- objectiveStatus: ${meta.objectiveStatus.trim()}`);
  }
  if (meta.progressUpdate === true && meta.terminalReply !== true) {
    lines.push('- deliveryStage: intermediate progressUpdate=true (no separate final reply recorded)');
  }
  if (isPlainObject(meta.embodiedTurn)) {
    const turn = meta.embodiedTurn;
    const rawTools = Array.isArray(turn.toolsExecuted) ? turn.toolsExecuted : [];
    const formattedTools = rawTools
      .filter(isPlainObject)
      .map(tool => {
        const parts = [`ok=${Boolean(tool.ok)}`];
        if (typeof tool.actionKind === 'string' && tool.actionKind) parts.push(`actionKind=${tool.actionKind}`);
        if (typeof tool.receiptState === 'string' && tool.receiptState) parts.push(`receiptState=${tool.receiptState}`);
        if (typeof tool.frameId === 'string' && tool.frameId) parts.push(`frameId=${tool.frameId}`);
        if (typeof tool.speakMode === 'string' && tool.speakMode) parts.push(`mode=${tool.speakMode}`);
        return `step ${String(tool.step ?? '?')}: ${String(tool.tool ?? 'unknown')}(${parts.join(', ')})`;
      });
    lines.push(`- embodiedTurn.toolsExecuted: ${formattedTools.length > 0 ? formattedTools.join('; ') : 'none (0 tools executed)'}`);
    lines.push(`- embodiedTurn.hadPhysicalActionReceipt: ${Boolean(turn.hadPhysicalActionReceipt)}`);
    lines.push(`- embodiedTurn.hadVisualFrameReceipt: ${Boolean(turn.hadVisualFrameReceipt)}`);
  } else {
    lines.push('- embodiedTurn: not recorded (legacy pre-attribution memory or non-embodied mode)');
  }
  const sourceSection = hasSourceExchange
    ? `User message:\n${memory.content}\n\nAssistant response:\n${memory.response}\n\nPreserve the supplied user and assistant messages verbatim.`
    : `Standalone companion memory (${memory.type || 'conversation'}, Ainekio's first-person output — preserved verbatim as assistantResponse if accepted):\n${memory.content}`;
  return {
    exchangeKind,
    attributionSection: lines.join('\n'),
    sourceSection,
  };
}
