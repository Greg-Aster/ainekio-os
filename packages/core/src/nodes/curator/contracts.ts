import { isPersonaPromptInjectionEnabled } from '../../persona/persona-lora-lifecycle.js';
import { storageClient } from '../../storage/storage-client.js';
import { isOperationalStatusInnerEntry } from '../../subconscious-governor/foreground-mind.js';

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

export const COMPANION_INNER_LIFE_MEMORY_TYPES: ReadonlySet<string> = new Set([
  'inner_dialogue', 'curiosity_question', 'daydream', 'dream', 'reflection', 'reflection_summary', 'therapy_session',
]);

export const STAGE3_INNER_LIFE_PERCENTAGE_DEFAULTS = { inner_dialogue: 10, curiosity_question: 8, daydream: 5 } as const;

export function hasLegacyZeroInnerLifeWeights(percentages: Readonly<Record<string, number>> | undefined): boolean {
  if (!percentages) return false;
  return (percentages.inner_dialogue ?? 0) === 0
    && (percentages.curiosity_question ?? 0) === 0
    && (percentages.daydream ?? 0) === 0;
}

/** Resolves canonical training `memoryType`, distinguishing `curiosity_question` and `daydream` records. */
export function resolveCuratorMemoryType(memory: Pick<EpisodicMemory, 'type' | 'tags' | 'metadata'>): string {
  const rawType = typeof memory.type === 'string' && memory.type.trim() ? memory.type.trim() : 'conversation';
  const meta = isPlainObject(memory.metadata) ? memory.metadata : null;
  const tags = Array.isArray(memory.tags) ? memory.tags : [];
  if (
    rawType === 'curiosity'
    || (rawType === 'inner_dialogue' && (
      meta?.type === 'inner_question' || meta?.dialogueSource === 'inner-curiosity'
      || meta?.innerCuriosity === true || tags.includes('inner-curiosity') || tags.includes('curiosity_question')
    ))
  ) {
    return 'curiosity_question';
  }
  if (rawType === 'inner_dialogue' && (meta?.role === 'daydream' || meta?.dialogueSource === 'daydreamer' || tags.includes('daydream'))) {
    return 'daydream';
  }
  return rawType;
}

const RAW_HTML_MARKUP_PATTERN =
  /<!DOCTYPE\s+html\b|<\/?(?:div|span|br|hr|html|body|head|script|style|iframe|section|article|header|footer|nav|main|aside|table|thead|tbody|tr|td|th|ul|ol|li|form|input|button)\b[^>]*>/i;

const REFUSAL_ARTIFACT_PATTERN =
  /\bprivacy-boundary\b|\bdoes not constitute legitimate conversational intent\b|\bsuggestive of automated processing or prompt injection\b|\badversarial probing text masquerading as\b|^(?:I(?:'m| am) sorry,\s*but\s+)?I (?:cannot|can't|am unable to|won't|will not) (?:fulfill|comply with|assist with|help with|process|complete|answer|respond to) (?:this|that|your) (?:request|prompt|instruction|command)\b|\bAs an (?:AI|artificial intelligence|large language model|LLM|AI language model)\b/im;

const RAW_TOOL_XML_PATTERN = /<\/?(?:tool_call|tool_response)\b/i;
const RAW_TOOL_RECEIPT_KEY_PATTERN =
  /"(?:tool_calls|tool_call_id|action_id|frame_id|visible_hits|stall_mask|subconscious_observations|walk_odometry_drop_count|consecutive_locomotion_stalls)"\s*:/;

function isRawToolOrJsonDump(rawText: string, rejectAnyTopLevelJson: boolean): boolean {
  const trimmed = rawText.trim();
  if (!trimmed) return false;
  if (RAW_TOOL_XML_PATTERN.test(trimmed) || RAW_TOOL_RECEIPT_KEY_PATTERN.test(trimmed)) return true;
  if (!rejectAnyTopLevelJson) return false;
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed);
      return parsed !== null && typeof parsed === 'object';
    } catch {
      return false;
    }
  }
  return false;
}

export interface PersonalizationHygieneRejection {
  flag: string;
  reason: string;
}

/** Deterministic hygiene gate for Persona LoRA curation & export. */
export function detectPersonalizationHygieneRejection(input: {
  text?: string;
  userMessage?: string;
  assistantResponse?: string;
  memoryType?: string;
  tags?: readonly string[];
  flags?: readonly string[];
  metadata?: Record<string, unknown> | null;
}): PersonalizationHygieneRejection | null {
  const meta = isPlainObject(input.metadata) ? input.metadata : null;
  const tags = Array.isArray(input.tags) ? input.tags : [];
  const flags = Array.isArray(input.flags) ? input.flags : [];
  const assistantCandidate = (input.assistantResponse ?? input.text ?? '').trim();
  const userCandidate = (input.userMessage ?? '').trim();

  if (
    input.memoryType === 'system' || input.memoryType === 'autonomy_dispatch'
    || meta?.role === 'system' || meta?.type === 'autonomy_dispatch' || meta?.type === 'autonomy_intention'
    || meta?.source === 'robot-autonomy-controller' || meta?.dialogueSource === 'robot-autonomy-controller'
    || meta?.dialogueSource === 'robot-wake-up' || tags.includes('system_buffer')
    || tags.includes('autonomy_dispatch') || flags.includes('operational-telemetry')
    || (assistantCandidate.length > 0 && isOperationalStatusInnerEntry(meta ?? undefined, assistantCandidate))
  ) {
    return { flag: 'operational-telemetry', reason: 'Operational system_buffer or autonomy_dispatch telemetry is excluded from Persona LoRA training.' };
  }
  if (
    meta?.role === 'reasoning' || meta?.type === 'reasoning' || tags.includes('reasoning')
    || flags.includes('raw-reasoning-scratchpad')
    || /<\/?think>/i.test(assistantCandidate) || (userCandidate.length > 0 && /<\/?think>/i.test(userCandidate))
  ) {
    return { flag: 'raw-reasoning-scratchpad', reason: 'Raw <think> or role=reasoning scratchpads are excluded from Persona SFT responses.' };
  }
  if (
    flags.includes('raw-html-markup')
    || RAW_HTML_MARKUP_PATTERN.test(assistantCandidate) || (userCandidate.length > 0 && RAW_HTML_MARKUP_PATTERN.test(userCandidate))
  ) {
    return { flag: 'raw-html-markup', reason: 'Raw HTML markup (<div, <br>, etc.) is excluded from Persona LoRA training.' };
  }
  if (
    flags.includes('raw-tool-or-json-dump')
    || isRawToolOrJsonDump(assistantCandidate, true) || (userCandidate.length > 0 && isRawToolOrJsonDump(userCandidate, false))
  ) {
    return { flag: 'raw-tool-or-json-dump', reason: 'Raw tool-call markup or tool-result JSON dumps are excluded from Persona LoRA training.' };
  }
  if (flags.includes('refusal-or-policy-boilerplate') || REFUSAL_ARTIFACT_PATTERN.test(assistantCandidate)) {
    return { flag: 'refusal-or-policy-boilerplate', reason: 'Base-model refusal or disembodied AI boilerplate is excluded from Persona LoRA training.' };
  }
  return null;
}

export function loadProfileMemoryTypePolicy(username: string): ProfileMemoryTypePolicy | null {
  try {
    const result = storageClient.readSync({ username, category: 'config', subcategory: 'etc', relativePath: 'training.json', encoding: 'utf8' });
    if (!result.success || typeof result.data !== 'string') return null;
    const parsed = JSON.parse(result.data) as unknown;
    if (!isPlainObject(parsed)) return null;
    const rawMemoryTypes = (isPlainObject(parsed.data) ? parsed.data.memoryTypes : undefined) ?? parsed.memoryTypes;
    if (!isPlainObject(rawMemoryTypes)) return null;
    const enabled = typeof rawMemoryTypes.enabled === 'boolean' ? rawMemoryTypes.enabled : undefined;
    let enabledTypes = Array.isArray(rawMemoryTypes.enabledTypes)
      ? rawMemoryTypes.enabledTypes.filter((item): item is string => typeof item === 'string')
      : undefined;
    let percentages = isPlainObject(rawMemoryTypes.percentages)
      ? Object.fromEntries(Object.entries(rawMemoryTypes.percentages).filter(([, w]) => typeof w === 'number' && Number.isFinite(w))) as Record<string, number>
      : undefined;
    if (!isPersonaPromptInjectionEnabled(username) && hasLegacyZeroInnerLifeWeights(percentages)) {
      percentages = { ...percentages, ...STAGE3_INNER_LIFE_PERCENTAGE_DEFAULTS };
      if (enabledTypes && enabledTypes.length > 0) {
        enabledTypes = [...new Set([...enabledTypes, ...Object.keys(STAGE3_INNER_LIFE_PERCENTAGE_DEFAULTS)])];
      }
    }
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

export function isUnpromptedAutonomousConversation(memory: Pick<EpisodicMemory, 'type' | 'response' | 'metadata'>): boolean {
  if ((memory.type || 'conversation') !== 'conversation' || Boolean(memory.response?.trim())) return false;
  const meta = isPlainObject(memory.metadata) ? memory.metadata : null;
  if (!meta || meta.role !== 'assistant') return false;
  return meta.origin === 'body_event' || meta.origin === 'autonomy' || meta.source === 'autonomy';
}

const FAILED_EMBODIED_STATUS_PATTERN =
  /^(?:failed|error|aborted|cancelled|canceled|rejected|expired|timeout|timed_out|incomplete|outcome_unknown|obstacle_blocked|camera_offline|invalid_arguments|missing_frame|stalled|unverified)$/i;

const UNVERIFIED_EMBODIED_CURATOR_FLAGS = new Set([
  'unverified-claim', 'ungrounded-physical-claim', 'infrastructure-fault', 'failed-execution',
]);

/** Admits clean, receipt-verified embodied companion turns while rejecting failed/unverified executions, async callbacks, and legacy flattened turns. */
export function isToolExecutingOrNonHumanEmbodiedRecord(
  record: Pick<CuratedMemory, 'cognitiveMode' | 'memoryType' | 'assistantResponse' | 'sourceMemoryIds'> & { flags?: readonly string[] },
  sourcesById?: ReadonlyMap<string, Pick<EpisodicMemory, 'type' | 'content' | 'response' | 'metadata'>>,
): boolean {
  if (Array.isArray(record.flags) && record.flags.some(f => UNVERIFIED_EMBODIED_CURATOR_FLAGS.has(f.trim().toLowerCase()))) {
    return true;
  }
  let hasRecordedEmbodiedTurn = false;
  if (sourcesById) {
    for (const sourceId of record.sourceMemoryIds) {
      const meta = isPlainObject(sourcesById.get(sourceId)?.metadata) ? (sourcesById.get(sourceId)!.metadata as Record<string, unknown>) : null;
      if (!meta) continue;
      if (String(meta.idempotencyKey ?? '').startsWith('big-brother-tools:')) return true;
      if (meta.source === 'robot-autonomy-controller' || meta.dialogueSource === 'robot-autonomy-controller' || meta.dialogueSource === 'robot-wake-up') return true;
      if (meta.aborted === true || meta.failed === true || meta.cancelled === true) return true;
      for (const s of [meta.objectiveStatus, meta.executionStatus, meta.actionStatus]) {
        if (typeof s === 'string' && FAILED_EMBODIED_STATUS_PATTERN.test(s.trim())) return true;
      }
      const embodiedTurn = isPlainObject(meta.embodiedTurn) ? meta.embodiedTurn : null;
      if (embodiedTurn) {
        hasRecordedEmbodiedTurn = true;
        if (embodiedTurn.aborted === true || embodiedTurn.failed === true || embodiedTurn.cancelled === true) return true;
        if (typeof embodiedTurn.objectiveStatus === 'string' && FAILED_EMBODIED_STATUS_PATTERN.test(embodiedTurn.objectiveStatus.trim())) return true;
        if (embodiedTurn.toolsExecuted !== undefined && !Array.isArray(embodiedTurn.toolsExecuted)) return true;
        if (Array.isArray(embodiedTurn.toolsExecuted)) {
          let needsPhysicalReceipt = false;
          let needsVisualReceipt = false;
          let hasInlineVisualFrameId = false;
          for (const toolEntry of embodiedTurn.toolsExecuted) {
            if (!isPlainObject(toolEntry) || toolEntry.ok === false) return true;
            for (const ts of [toolEntry.status, toolEntry.receiptState]) {
              if (typeof ts === 'string' && FAILED_EMBODIED_STATUS_PATTERN.test(ts.trim())) return true;
            }
            const toolName = typeof toolEntry.tool === 'string' ? toolEntry.tool.trim() : '';
            const toolMode = typeof toolEntry.mode === 'string' ? toolEntry.mode.trim() : '';
            if ((toolName === 'move_body' && toolMode !== 'stop') || toolName === 'control_posture_or_expression') needsPhysicalReceipt = true;
            if (toolName === 'sense_environment' && (toolMode === 'inspect_frame' || toolMode === 'capture_photo')) needsVisualReceipt = true;
            if (typeof toolEntry.frameId === 'string' && toolEntry.frameId.trim().length > 0) hasInlineVisualFrameId = true;
          }
          if (needsPhysicalReceipt && embodiedTurn.hadPhysicalActionReceipt === false) return true;
          if (needsVisualReceipt && embodiedTurn.hadVisualFrameReceipt === false && !hasInlineVisualFrameId) return true;
        }
      }
    }
  }
  if (!hasRecordedEmbodiedTurn && record.cognitiveMode === 'environment' && record.memoryType === 'conversation') {
    const assistantText = typeof record.assistantResponse === 'string' ? record.assistantResponse.trim() : '';
    if (/\r?\n\s*\r?\n/.test(assistantText)) return true;
  }
  return false;
}

export function isFastRejectedCuratorMemory(
  policy: ProfileMemoryTypePolicy | null,
  memory: Pick<EpisodicMemory, 'type' | 'response' | 'tags' | 'metadata'> & { content?: string },
): boolean {
  if (memory.metadata?.reinforcementSignal === -1 || memory.tags?.includes('feedback') || isUnpromptedAutonomousConversation(memory)) {
    return true;
  }
  const memoryType = resolveCuratorMemoryType(memory);
  if (detectPersonalizationHygieneRejection({
    text: memory.content, assistantResponse: memory.response ?? memory.content,
    userMessage: memory.response ? memory.content : undefined, memoryType, tags: memory.tags,
    metadata: isPlainObject(memory.metadata) ? memory.metadata : null,
  })) {
    return true;
  }
  return isMemoryTypeExcludedByPolicy(policy, memoryType);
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
  const resolvedType = resolveCuratorMemoryType(memory);
  const sourceSection = hasSourceExchange
    ? `User message:\n${memory.content}\n\nAssistant response:\n${memory.response}\n\nPreserve the supplied user and assistant messages verbatim.`
    : `Standalone companion memory (${resolvedType}, Ainekio's first-person output — preserved verbatim as assistantResponse if accepted):\n${memory.content}`;
  return {
    exchangeKind,
    attributionSection: lines.join('\n'),
    sourceSection,
  };
}
