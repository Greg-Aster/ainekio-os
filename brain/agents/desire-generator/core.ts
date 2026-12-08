/**
 * Desire Generator Agent — Core Logic
 *
 * Synthesizes desires from multiple sources:
 * - Persona goals (highest priority)
 * - Urgent tasks
 * - Regular tasks
 * - Memory patterns
 * - Curiosity questions
 * - Reflections
 * - Dreams
 *
 * Uses LLM to identify genuine desires that the system wants to act on.
 *
 * This module provides:
 * - generateDesiresForUser() for single-user processing
 * - runCycle() for CLI usage
 * - run() for agent-runtime (mobile) usage
 *
 * MULTI-USER: Processes only logged-in users (active sessions) with isolated contexts.
 */

import { createHash } from 'node:crypto';

import type { AgentContext, AgentInput, AgentResult } from '@metahuman/agent-runtime';
import {
  audit,
  acquireLock,
  assertAgencyOwner,
  cognitiveGraphPath,
  getFirstFailedNode,
  getTargetUser,
  getUserByUsername,
  withUserContext,
  submitInnerReflection,
  loadPersonaCore,
  readDesireOperationalContext,
  getStandingPersonaGoals,
  listActiveTasks,
  scanEpisodicMemoryRecords,
  getActiveBackend,
  loadGraphFile,
  requireGraphNodeOutput,
  runGraph,
  loadTrustLevel,
  curiosityQuestionStore,
  getUserContext,
  loadBufferForUser,
  submitDesireAgent,
  type ConversationMessage,
  type CachedGraphEntry,
} from '@metahuman/core';

import {
  type Desire,
  type DesireSource,
  type DesireCandidate,
  type DesireGeneratorInputs,
  type PersonaGoal,
  type TaskSummary,
  type MemorySummary,
  type CuriosityQuestion,
  type ReflectionSummary,
  type DreamSummary,
  type DesireSummary,
  type DesireReinforcementDecision,
  DESIRE_SOURCE_WEIGHTS,
  createDesireFromCandidate,
  hasDesireActivationCapacity,
  isDesireActivationEligible,
  calculateElapsedDecay,
  calculateEffectiveStrength,
} from '@metahuman/core';

import {
  loadConfig,
  isAgencyEnabled,
  getEnabledSources,
} from '@metahuman/core';

import {
  saveDesire,
  moveDesire,
  listPendingDesires,
  listActiveDesires,
  listNascentDesires,
  listDesiresByStatus,
  incrementMetric,
  initializeAgencyStorage,
  applyDesireRelevance,
  listAllDesires,
  OPEN_DESIRE_STATUSES,
  depreciateDesire,
  pruneExpiredDesires,
  filterUnanalyzedGeneratorInputs,
  markGeneratorInputsAnalyzed,
} from '@metahuman/core';

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

const LOG_PREFIX = '[desire-agent]';
const GRAPH_FILE = 'desire-generator.json';
const graphCache: Record<string, CachedGraphEntry | null> = {};
const MAX_USER_REQUESTS = 20;
const USERNAME_RE = /^[a-zA-Z0-9_-]{1,50}$/;

function assertValidGeneratorUsername(username: string, label = 'username'): string {
  const trimmed = username.trim();
  if (!USERNAME_RE.test(trimmed)) {
    throw new Error(`Invalid ${label} format: ${username}`);
  }
  return trimmed;
}

function assertMatchesTriggerLock(username: string | undefined, environment: NodeJS.ProcessEnv = process.env): string | undefined {
  const lockedUsername = environment.MH_TRIGGER_USERNAME?.trim() || undefined;
  if (lockedUsername) assertValidGeneratorUsername(lockedUsername, 'MH_TRIGGER_USERNAME');
  if (username && lockedUsername && username !== lockedUsername) {
    throw new Error('--username cannot override the Work Coordinator user');
  }
  return lockedUsername;
}

/** Equivalent outcomes share one intention even when their titles differ. */
export function selectUniqueDesireCandidates(candidates: DesireCandidate[], existing: DesireSummary[]): DesireCandidate[] {
  const seen = new Set(existing.map(desire => desire.outcomeKey).filter(Boolean))
  return candidates.filter(candidate => {
    if (seen.has(candidate.outcomeKey)) return false
    seen.add(candidate.outcomeKey)
    return true
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export interface DesireGeneratorOptions {
  username?: string;
  taskBrief?: string;
  signal?: AbortSignal;
}


export interface DesireGeneratorResult {
  success: boolean;
  usersProcessed: number;
  totalGenerated: number;
  errors: string[];
  stats: Record<string, number>;
}

interface AgencyModelCallReport {
  operation: 'generate' | 'reinforce';
  cognitiveMode: string | null;
  role: string;
  provider: string;
  model: string;
  modelId: string;
  latencyMs?: number;
  tokens?: { prompt: number; completion: number; total: number };
}

interface AgencyStrengthChange {
  desireId: string;
  title: string;
  previousStrength: number;
  newStrength: number;
  change: number;
  reason: string;
  evidence?: DesireReinforcementDecision['evidence'];
}

interface AgencyActivation {
  desireId: string;
  title: string;
  strength: number;
  effectiveStrength: number;
  threshold: number;
}

interface AgencyCreatedDesire {
  desireId: string;
  title: string;
  source: DesireSource;
  sourceId?: string;
  strength: number;
  status: Desire['status'];
  reason: string;
}

interface NurtureResult {
  reinforced: AgencyStrengthChange[];
  decayed: AgencyStrengthChange[];
  archived: AgencyStrengthChange[];
}

export interface AgencyReviewReport {
  reviewedAt: string;
  freshEvidenceCount: number;
  evidenceBySource: Record<string, number>;
  modelCalls: AgencyModelCallReport[];
  assessments?: DesireReinforcementDecision[];
  reinforced: AgencyStrengthChange[];
  decayed: AgencyStrengthChange[];
  archived: AgencyStrengthChange[];
  activated: AgencyActivation[];
  created: AgencyCreatedDesire[];
  candidatesRejectedAsDuplicates: number;
  candidatesBlockedByCapacity: number;
  generationSkippedReason: string | null;
}

function auditCycleOutcome(result: DesireGeneratorResult, username?: string): void {
  const success = result.success
  audit({
    category: 'agent',
    level: success ? 'info' : 'error',
    event: success ? 'desire_agent_completed' : 'desire_agent_failed',
    message: success
      ? 'Desire Agent completed its review and admitted required lifecycle stages'
      : 'Desire Agent failed before completing its lifecycle review',
    actor: 'desire-agent',
    details: {
      username,
      totalGenerated: result.totalGenerated,
      usersProcessed: result.usersProcessed,
      errors: result.errors,
    },
  })
}

// ============================================================================
// Input Gathering
// ============================================================================

/**
 * Load persona goals from core.json
 */
function selectFreshPersonaGoals(persona: Awaited<ReturnType<typeof loadPersonaCore>>): PersonaGoal[] {
    if (!persona?.goals) return [];

    const goals: PersonaGoal[] = [];

    // Process each goal category
    const categories: Array<{ key: 'shortTerm' | 'midTerm' | 'longTerm'; priority: 'short' | 'mid' | 'long' }> = [
      { key: 'shortTerm', priority: 'short' },
      { key: 'midTerm', priority: 'mid' },
      { key: 'longTerm', priority: 'long' },
    ];

    for (const { key, priority } of categories) {
      const categoryGoals = persona.goals[key];
      if (Array.isArray(categoryGoals)) {
        for (const g of categoryGoals) {
          if (g.status === 'active' || g.status === 'planning') {
            goals.push({
              id: `goal-${priority}-${goals.length}`,
              goal: g.goal,
              status: g.status,
              priority,
            });
          }
        }
      }
    }

    return goals;
}

async function loadPersonaGoalContext(username: string): Promise<{ fresh: PersonaGoal[]; standing: PersonaGoal[] }> {
  const persona = await loadPersonaCore(username);
  const fresh = selectFreshPersonaGoals(persona);
  const priorities = { shortTerm: 'short', midTerm: 'mid', longTerm: 'long' } as const;
  const standing = getStandingPersonaGoals(persona).map((goal, index) => {
    const priority = priorities[goal.tier];
    const existing = fresh.find(item => item.goal === goal.goal && item.status === goal.status && item.priority === priority);
    return { id: goal.id ?? existing?.id ?? `standing-goal-${goal.tier}-${index}`, goal: goal.goal, status: goal.status, priority };
  });
  return { fresh, standing };
}

/**
 * Load active tasks, separating urgent from regular
 */
async function loadTasks(username: string): Promise<{ urgent: TaskSummary[]; regular: TaskSummary[] }> {
    const activeContext = getUserContext();
    const tasks = activeContext?.username === username
      ? await listActiveTasks()
      : await withUserContext(
          {
            userId: getUserByUsername(username)?.id ?? username,
            username,
            role: getUserByUsername(username)?.role ?? 'owner',
          },
          () => listActiveTasks(),
        );

    const urgent: TaskSummary[] = [];
    const regular: TaskSummary[] = [];

    for (const task of tasks) {
      const summary: TaskSummary = {
        id: task.id,
        title: task.title,
        description: task.description,
        priority: task.priority,
        status: task.status,
        tags: task.tags,
      };

      if (task.priority === 'P0' || task.priority === 'P1') {
        urgent.push(summary);
      } else {
        regular.push(summary);
      }
    }

    return { urgent, regular };
}

/**
 * Load episodic documents once via canonical encryption-aware scanner.
 * Fails closed when any record cannot be decrypted or read (e.g. locked profile).
 */
interface EpisodicDocument extends Record<string, unknown> {
  __file: string;
}

function loadEpisodicDocuments(username: string): EpisodicDocument[] {
  const documents: EpisodicDocument[] = [];
  for (const outcome of scanEpisodicMemoryRecords(username)) {
    if (outcome.status === 'failed') {
      throw new Error(`Failed to read episodic memory '${outcome.relativePath}': ${outcome.error}`);
    }
    const event = outcome.record.event;
    if (!isRecord(event)) {
      throw new Error(`Episodic memory must be an object: ${outcome.record.relativePath}`);
    }
    documents.push({ ...event, __file: outcome.record.relativePath });
  }
  return documents;
}

const AUTONOMOUS_MEMORY_SOURCES = new Set([
  'autonomy',
  'parallel-reflex',
  'robot-wake-up',
  'robot-autonomy-controller',
]);

const AUTONOMOUS_MEMORY_TAGS = new Set([
  'autonomy-trigger',
  'autonomy-intention',
  'parallel-reflex',
  'robot-wake-up',
  'robot-autonomy-controller',
]);

function isSelfGeneratedAutonomyOrAssistantMemory(document: EpisodicDocument): boolean {
  const docTags = Array.isArray(document.tags)
    ? document.tags.filter((tag): tag is string => typeof tag === 'string')
    : [];
  if (docTags.some(tag => AUTONOMOUS_MEMORY_TAGS.has(tag))) return true;

  if (!isRecord(document.metadata)) return false;
  const meta = document.metadata;
  if (meta.role === 'assistant') return true;
  if (meta.origin === 'autonomy' || meta.progressUpdate === true) return true;
  if (typeof meta.source === 'string' && AUTONOMOUS_MEMORY_SOURCES.has(meta.source)) return true;
  if (typeof meta.dialogueSource === 'string' && AUTONOMOUS_MEMORY_SOURCES.has(meta.dialogueSource)) return true;
  if (Array.isArray(meta.tags) && meta.tags.some(tag => typeof tag === 'string' && AUTONOMOUS_MEMORY_TAGS.has(tag))) {
    return true;
  }
  return false;
}

function extractRecentMemories(documents: EpisodicDocument[], days: number = 7): MemorySummary[] {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  return documents.flatMap(document => {
    if (['inner_dialogue', 'reflection', 'dream'].includes(String(document.type))) return [];
    if (isSelfGeneratedAutonomyOrAssistantMemory(document)) return [];
    const timestamp = typeof document.timestamp === 'string' ? Date.parse(document.timestamp) : NaN;
    if (!Number.isFinite(timestamp) || timestamp < cutoff) return [];
    const attribution: NonNullable<MemorySummary['attribution']> = {};
    if (isRecord(document.metadata)) {
      for (const field of ['role', 'source', 'dialogueSource', 'cognitiveMode', 'executionId', 'correlationId'] as const) {
        if (typeof document.metadata[field] === 'string') attribution[field] = document.metadata[field];
      }
    }
    return [{
      id: typeof document.id === 'string' ? document.id : document.__file.split('/').pop()!,
      content: typeof document.content === 'string' ? document.content : '',
      type: typeof document.type === 'string' ? document.type : 'unknown',
      timestamp: document.timestamp as string,
      tags: Array.isArray(document.tags) ? document.tags.filter(tag => typeof tag === 'string') : [],
      ...(Object.keys(attribution).length ? { attribution } : {}),
    }];
  }).sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, 50);
}

/**
 * Detect patterns in memories based on recurring tags and themes.
 * Analyzes tag frequency and co-occurrences to identify patterns.
 */
function detectMemoryPatterns(memories: MemorySummary[]): import('@metahuman/core').MemoryPattern[] {
  if (memories.length < 3) {
    // Not enough memories to detect meaningful patterns
    return [];
  }

  // Tags to exclude from pattern detection (too generic or system-level)
  const excludedTags = new Set([
    'processed', 'unprocessed', 'system', 'meta', 'test',
    'conversation', 'observation', 'episodic', 'memory',
  ]);

  // Count tag frequencies and track which memories contain each tag
  const tagFrequency = new Map<string, { count: number; memoryIds: string[] }>();

  for (const memory of memories) {
    const tags = memory.tags || [];
    for (const tag of tags) {
      const normalizedTag = tag.toLowerCase().trim();
      if (excludedTags.has(normalizedTag) || normalizedTag.length < 2) {
        continue;
      }

      const existing = tagFrequency.get(normalizedTag);
      if (existing) {
        existing.count++;
        existing.memoryIds.push(memory.id);
      } else {
        tagFrequency.set(normalizedTag, { count: 1, memoryIds: [memory.id] });
      }
    }
  }

  // Track tag co-occurrences (tags that appear together)
  const coOccurrences = new Map<string, { count: number; memoryIds: string[] }>();

  for (const memory of memories) {
    const tags = (memory.tags || [])
      .map(t => t.toLowerCase().trim())
      .filter(t => !excludedTags.has(t) && t.length >= 2);

    // Generate pairs of co-occurring tags
    for (let i = 0; i < tags.length; i++) {
      for (let j = i + 1; j < tags.length; j++) {
        // Sort alphabetically to ensure consistent key
        const pair = [tags[i], tags[j]].sort().join(' + ');
        const existing = coOccurrences.get(pair);
        if (existing) {
          existing.count++;
          if (!existing.memoryIds.includes(memory.id)) {
            existing.memoryIds.push(memory.id);
          }
        } else {
          coOccurrences.set(pair, { count: 1, memoryIds: [memory.id] });
        }
      }
    }
  }

  const patterns: import('@metahuman/core').MemoryPattern[] = [];
  let patternIndex = 0;

  // Pattern 1: High-frequency single tags (appears in 3+ memories)
  const frequentTags = [...tagFrequency.entries()]
    .filter(([_, data]) => data.count >= 3)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 5);

  for (const [tag, data] of frequentTags) {
    patterns.push({
      id: `pattern-tag-${patternIndex++}`,
      description: `Recurring theme: "${tag}" appears frequently (${data.count} times)`,
      frequency: data.count,
      relatedMemoryIds: data.memoryIds.slice(0, 10),
    });
  }

  // Pattern 2: Significant co-occurrences (pairs appearing 2+ times)
  const frequentPairs = [...coOccurrences.entries()]
    .filter(([_, data]) => data.count >= 2)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 5);

  for (const [pair, data] of frequentPairs) {
    patterns.push({
      id: `pattern-pair-${patternIndex++}`,
      description: `Connected themes: "${pair}" appear together (${data.count} times)`,
      frequency: data.count,
      relatedMemoryIds: data.memoryIds.slice(0, 10),
    });
  }

  // Pattern 3: Time-based patterns (morning/afternoon/evening clustering)
  const timePatterns = detectTimePatterns(memories, tagFrequency);
  patterns.push(...timePatterns.map((tp, idx) => ({
    id: `pattern-time-${idx}`,
    description: tp.description,
    frequency: tp.frequency,
    relatedMemoryIds: tp.memoryIds,
  })));

  console.log(`${LOG_PREFIX} Detected ${patterns.length} memory patterns`);
  return patterns.slice(0, 10); // Limit to 10 patterns
}

/**
 * Detect time-based patterns (tags that cluster at certain times of day)
 */
function detectTimePatterns(
  memories: MemorySummary[],
  tagFrequency: Map<string, { count: number; memoryIds: string[] }>
): Array<{ description: string; frequency: number; memoryIds: string[] }> {
  const timeSlots = {
    morning: { start: 5, end: 12, tags: new Map<string, string[]>() },
    afternoon: { start: 12, end: 17, tags: new Map<string, string[]>() },
    evening: { start: 17, end: 22, tags: new Map<string, string[]>() },
    night: { start: 22, end: 5, tags: new Map<string, string[]>() },
  };

  // Categorize memories by time slot
  for (const memory of memories) {
    const hour = new Date(memory.timestamp).getHours();
    let slot: keyof typeof timeSlots;

    if (hour >= 5 && hour < 12) slot = 'morning';
    else if (hour >= 12 && hour < 17) slot = 'afternoon';
    else if (hour >= 17 && hour < 22) slot = 'evening';
    else slot = 'night';

    const tags = memory.tags || [];
    for (const tag of tags) {
      const normalizedTag = tag.toLowerCase().trim();
      if (normalizedTag.length < 2) continue;

      const existing = timeSlots[slot].tags.get(normalizedTag);
      if (existing) {
        existing.push(memory.id);
      } else {
        timeSlots[slot].tags.set(normalizedTag, [memory.id]);
      }
    }
  }

  const patterns: Array<{ description: string; frequency: number; memoryIds: string[] }> = [];

  // Find tags that cluster significantly in one time slot
  for (const [slotName, slotData] of Object.entries(timeSlots)) {
    for (const [tag, memoryIds] of slotData.tags.entries()) {
      const totalCount = tagFrequency.get(tag)?.count || 0;
      const slotCount = memoryIds.length;

      // If 70%+ of a tag's occurrences are in one time slot (min 3 occurrences)
      if (totalCount >= 3 && slotCount / totalCount >= 0.7) {
        patterns.push({
          description: `"${tag}" tends to occur in the ${slotName} (${slotCount}/${totalCount} times)`,
          frequency: slotCount,
          memoryIds: memoryIds.slice(0, 10),
        });
      }
    }
  }

  return patterns.slice(0, 3); // Limit time patterns
}

/**
 * Load pending curiosity questions
 */
async function loadCuriosityQuestions(username: string): Promise<CuriosityQuestion[]> {
  return (await curiosityQuestionStore.listPending(username)).map(record => ({
    id: record.id,
    question: record.question,
    askedAt: record.askedAt,
  }));
}

/**
 * Extract recent reflections from the single episodic scan and inner buffer
 */
function extractReflections(documents: EpisodicDocument[], username: string, count: number = 8): ReflectionSummary[] {
  const allowedTags = new Set(['idle-thought', 'train-of-thought', 'inner-curiosity', 'daydream']);
  const episodicItems: ReflectionSummary[] = documents.flatMap(document => {
    const tags = Array.isArray(document.tags)
      ? document.tags.filter(tag => typeof tag === 'string') as string[]
      : [];
    const docType = String(document.type ?? '');
    if (!['inner_dialogue', 'daydream', 'reasoning'].includes(docType)
      || !tags.some(tag => allowedTags.has(tag))
      || tags.includes('autonomy-intention')) return [];
    if (typeof document.timestamp !== 'string' || !Number.isFinite(Date.parse(document.timestamp))) {
      throw new Error(`Reflection has no valid timestamp: ${document.__file}`);
    }
    return [{
      id: typeof document.id === 'string' ? document.id : document.__file.split('/').pop()!,
      content: typeof document.content === 'string' ? document.content : '',
      timestamp: document.timestamp,
      tags,
    }];
  });

  const bufferItems: ReflectionSummary[] = loadBufferForUser(username, 'inner').messages.flatMap((msg, idx) => {
    const content = typeof msg.content === 'string' ? msg.content.trim() : '';
    if (!content) return [];
    const tags = isRecord(msg.meta) && Array.isArray(msg.meta.tags)
      ? msg.meta.tags.filter((t: unknown): t is string => typeof t === 'string')
      : [];
    if (!tags.some(tag => allowedTags.has(tag)) || tags.includes('autonomy-intention')) return [];
    const tsIso = typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)
      ? new Date(msg.timestamp).toISOString()
      : typeof msg.timestamp === 'string' && Number.isFinite(Date.parse(msg.timestamp))
        ? new Date(msg.timestamp).toISOString()
        : null;
    if (!tsIso) return [];
    const rawKey = isRecord(msg.meta) && typeof msg.meta.idempotencyKey === 'string' && msg.meta.idempotencyKey.trim()
      ? msg.meta.idempotencyKey.trim()
      : `inner-buffer:${createHash('sha256').update(`${idx}\n${tsIso}\n${content}`).digest('hex').slice(0, 20)}`;
    return [{ id: rawKey, content, timestamp: tsIso, tags }];
  });

  const seenIds = new Set<string>();
  return [...bufferItems, ...episodicItems]
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
    .filter(item => {
      if (!item.id || seenIds.has(item.id)) return false;
      seenIds.add(item.id);
      return true;
    })
    .slice(0, count);
}

/**
 * Extract recent dreams from the single episodic scan
 */
function extractDreams(documents: EpisodicDocument[], count: number = 3): DreamSummary[] {
  return documents.flatMap(document => {
    if (document.type !== 'dream') return [];
    if (typeof document.timestamp !== 'string' || !Number.isFinite(Date.parse(document.timestamp))) {
      throw new Error(`Dream has no valid timestamp: ${document.__file}`);
    }
    const tags = Array.isArray(document.tags)
      ? document.tags.filter(tag => typeof tag === 'string') as string[]
      : [];
    return [{
      id: typeof document.id === 'string' ? document.id : document.__file.split('/').pop()!,
      content: typeof document.content === 'string' ? document.content : '',
      timestamp: document.timestamp,
      themes: tags.filter(tag => !['dream', 'sleep'].includes(tag)),
    }];
  }).sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, count);
}

/**
 * Convert the bounded canonical conversation buffer into stable Desire Agent
 * evidence. Reading happens only when the Desire Agent is intentionally run;
 * persisting a user message never invokes Desire work.
 */
export function selectRecentUserRequests(
  messages: ConversationMessage[],
  limit = MAX_USER_REQUESTS,
): DesireGeneratorInputs['userRequests'] {
  return messages
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => {
      if (message.role !== 'user' || message.content.trim().length === 0) return false;
      if (isRecord(message.meta)) {
        if (message.meta.origin === 'autonomy') return false;
        if (typeof message.meta.source === 'string' && AUTONOMOUS_MEMORY_SOURCES.has(message.meta.source)) return false;
      }
      return true;
    })
    .slice(-Math.max(1, limit))
    .map(({ message, index }) => {
      const content = message.content.trim();
      const persistedId = isRecord(message.meta) && typeof message.meta.idempotencyKey === 'string'
        ? message.meta.idempotencyKey.trim()
        : '';
      const fallbackId = createHash('sha256')
        .update(`${index}\n${message.timestamp ?? ''}\n${content}`)
        .digest('hex')
        .slice(0, 24);
      const timestamp = typeof message.timestamp === 'number' && Number.isFinite(message.timestamp)
        ? new Date(message.timestamp).toISOString()
        : '1970-01-01T00:00:00.000Z';
      return {
        id: persistedId || `conversation:${fallbackId}`,
        content,
        timestamp,
      };
    });
}

function loadRecentUserRequests(username: string): DesireGeneratorInputs['userRequests'] {
  return selectRecentUserRequests(loadBufferForUser(username, 'conversation').messages);
}

/**
 * Load existing desires for duplicate checking
 */
async function loadExistingDesires(username: string): Promise<{
  active: DesireSummary[];
  rejected: DesireSummary[];
}> {
    const [active, nascent, rejected] = await Promise.all([
      listActiveDesires(username),
      listNascentDesires(username),
      listDesiresByStatus('rejected', username),
    ]);

    const activeSummaries: DesireSummary[] = [...active, ...nascent].map(d => ({
      id: d.id,
      title: d.title,
      source: d.source,
      status: d.status,
      strength: d.strength,
      outcomeKey: d.outcomeKey,
      completionCriteria: d.completionCriteria,
    }));

    const rejectedSummaries: DesireSummary[] = rejected.slice(0, 20).map(d => ({
      id: d.id,
      title: d.title,
      source: d.source,
      status: d.status,
      strength: d.strength,
      outcomeKey: d.outcomeKey,
      completionCriteria: d.completionCriteria,
    }));

    return { active: activeSummaries, rejected: rejectedSummaries };
}

/**
 * Gather all inputs for desire generation for an explicit target username.
 */
export async function gatherInputs(
  username: string,
  enabledSources: DesireSource[],
): Promise<DesireGeneratorInputs> {
  const targetUsername = assertValidGeneratorUsername(username);
  assertMatchesTriggerLock(targetUsername);
  console.log(`${LOG_PREFIX} Gathering inputs for ${targetUsername} from enabled sources:`, enabledSources);

  const needsEpisodicScan = enabledSources.includes('memory_pattern')
    || enabledSources.includes('reflection')
    || enabledSources.includes('dream');
  const episodicDocuments = needsEpisodicScan ? loadEpisodicDocuments(targetUsername) : [];

  const [
    goalContext,
    tasks,
    curiosityQuestions,
    existingDesires,
  ] = await Promise.all([
    enabledSources.includes('persona_goal')
      ? loadPersonaGoalContext(targetUsername)
      : Promise.resolve({ fresh: [], standing: [] }),
    enabledSources.includes('urgent_task') || enabledSources.includes('task')
      ? loadTasks(targetUsername)
      : Promise.resolve({ urgent: [], regular: [] }),
    enabledSources.includes('curiosity')
      ? loadCuriosityQuestions(targetUsername)
      : Promise.resolve([]),
    loadExistingDesires(targetUsername),
  ]);

  const recentMemories = enabledSources.includes('memory_pattern')
    ? extractRecentMemories(episodicDocuments, 7)
    : [];
  const reflections = enabledSources.includes('reflection')
    ? extractReflections(episodicDocuments, targetUsername, 5)
    : [];
  const dreams = enabledSources.includes('dream')
    ? extractDreams(episodicDocuments, 3)
    : [];
  const userRequests = enabledSources.includes('user_request')
    ? loadRecentUserRequests(targetUsername)
    : [];

  const operationalContext = await readDesireOperationalContext(targetUsername, {
    executionIds: [...new Set(recentMemories.flatMap(memory => memory.attribution?.executionId ? [memory.attribution.executionId] : []))],
  });

  // Detect patterns from loaded memories
  const memoryPatterns = enabledSources.includes('memory_pattern')
    ? detectMemoryPatterns(recentMemories)
    : [];

  return {
    operationalContext,
    standingContext: { personaGoals: goalContext.standing },
    userRequests,
    personaGoals: goalContext.fresh,
    urgentTasks: tasks.urgent,
    activeTasks: tasks.regular,
    recentMemories,
    memoryPatterns,
    pendingCuriosityQuestions: curiosityQuestions,
    recentReflections: reflections,
    recentDreams: dreams,
    currentTrustLevel: loadTrustLevel({ username: targetUsername }),
    recentlyRejected: existingDesires.rejected,
    activeDesires: existingDesires.active,
  };
}

async function runDesireGenerationGraph(
  operation: 'generate' | 'reinforce' | 'cycle',
  inputs: DesireGeneratorInputs,
  existingDesires: Desire[] = [],
  target: { username: string; userId: string },
  signal?: AbortSignal,
  taskBrief?: string,
  extraInput: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const username = assertValidGeneratorUsername(target.username);
  assertMatchesTriggerLock(username);
  const loaded = await loadGraphFile(cognitiveGraphPath(GRAPH_FILE), {
    cache: graphCache,
    cacheKey: GRAPH_FILE,
    logPrefix: LOG_PREFIX,
  })
  if (!loaded) throw new Error(`Desire Generator graph ${GRAPH_FILE} could not be loaded`)
  const graphState = await runGraph({
    graph: loaded.graph,
    signal,
    context: {
      username,
      userId: target.userId,
      cognitiveMode: 'agent',
      desireGeneratorInput: { operation, inputs, existingDesires, ...extraInput },
      ...(taskBrief ? { taskBrief } : {}),
      abortSignal: signal,
    },
  })
  if (graphState.status !== 'completed') {
    const failed = getFirstFailedNode(graphState)
    throw new Error(failed
      ? `Desire Generator graph failed at ${failed.nodeId}: ${failed.error}`
      : `Desire Generator graph ended with status ${graphState.status}`)
  }
  return requireGraphNodeOutput(graphState, 'desire_generation')
}

function readModelCallReport(
  output: Record<string, unknown>,
  operation: 'generate' | 'reinforce',
  field: 'modelCall' | 'reinforcementModelCall' | 'generationModelCall' = 'modelCall',
): AgencyModelCallReport | null {
  const report = output[field]
  if (report === undefined || report === null) return null
  if (!isRecord(report)
    || report.operation !== operation
    || (report.cognitiveMode !== null && typeof report.cognitiveMode !== 'string')
    || typeof report.role !== 'string'
    || typeof report.provider !== 'string'
    || typeof report.model !== 'string'
    || typeof report.modelId !== 'string') {
    throw new Error(`Desire Generator graph did not report its ${operation} model call`)
  }
  if (report.latencyMs !== undefined && typeof report.latencyMs !== 'number') {
    throw new Error(`Desire Generator graph reported invalid ${operation} latency`)
  }
  const tokens = report.tokens
  if (tokens !== undefined && (!isRecord(tokens)
    || typeof tokens.prompt !== 'number'
    || typeof tokens.completion !== 'number'
    || typeof tokens.total !== 'number')) {
    throw new Error(`Desire Generator graph reported invalid ${operation} token usage`)
  }
  return {
    operation,
    cognitiveMode: report.cognitiveMode,
    role: report.role,
    provider: report.provider,
    model: report.model,
    modelId: report.modelId,
    latencyMs: report.latencyMs as number | undefined,
    tokens: tokens as AgencyModelCallReport['tokens'],
  }
}

// ============================================================================
// Desire Nurturing System (Run-Based)
// ============================================================================

/**
 * Use LLM to identify which existing desires are reinforced by current inputs.
 * Returns a map of desire ID -> reinforcement reasons.
 */
function validateReinforcementsOutput(
  rawReinforcements: unknown,
  existingDesires: Desire[],
): Map<string, DesireReinforcementDecision> {
  if (!Array.isArray(rawReinforcements)) {
    throw new Error('Desire Generator graph returned invalid reinforcements')
  }
  const validDesireIds = new Set(existingDesires.map(desire => desire.id))
  const result = new Map<string, DesireReinforcementDecision>()
  for (const item of rawReinforcements) {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || typeof item.id !== 'string' || !validDesireIds.has(item.id)
      || typeof item.targetStrength !== 'number' || !Number.isFinite(item.targetStrength) || item.targetStrength < 0 || item.targetStrength > 1
      || result.has(item.id) || typeof item.reason !== 'string' || !item.reason.trim()
      || !Array.isArray(item.evidenceIds)
      || item.evidenceIds.some((id: unknown) => typeof id !== 'string' || !id.trim())
      || !Array.isArray(item.evidence)
      || item.evidence.some((evidence: unknown) => (
        !isRecord(evidence)
        || typeof evidence.source !== 'string'
        || !Object.hasOwn(DESIRE_SOURCE_WEIGHTS, evidence.source)
        || typeof evidence.sourceId !== 'string' || !evidence.sourceId.trim()
        || typeof evidence.summary !== 'string' || !evidence.summary.trim()
      ))) {
      throw new Error('Desire Generator graph returned an invalid reinforcement')
    }
    if (item.targetStrength !== existingDesires.find(desire => desire.id === item.id)!.strength && item.evidence.length === 0) throw new Error('Changed desire strength requires evidence')
    result.set(item.id, item as DesireReinforcementDecision)
  }
  if (result.size !== existingDesires.length) throw new Error('Desire relevance review omitted an open desire')
  return result
}

async function runDesireGenerationCycle(
  existingDesires: Desire[],
  inputs: DesireGeneratorInputs,
  options: {
    target: { username: string; userId: string }
    shouldReinforce: boolean
    hasGenerationInputs: boolean
    cycleCapacity: {
      currentActiveDesires: Desire[]
      currentNascentDesires: Desire[]
      maxOpenDesires: number
      decayEnabled: boolean
      decayRatePerDay: number
      now: string
    }
    signal?: AbortSignal
    taskBrief?: string
  },
): Promise<{
  reinforcements: Map<string, DesireReinforcementDecision>
  candidates: DesireCandidate[]
  reinforcementModelCall: AgencyModelCallReport | null
  generationModelCall: AgencyModelCallReport | null
  canGenerate: boolean
  projectedOpenCount: number
}> {
  const output = await runDesireGenerationGraph(
    'cycle',
    inputs,
    existingDesires,
    options.target,
    options.signal,
    options.taskBrief,
    {
      shouldReinforce: options.shouldReinforce,
      hasGenerationInputs: options.hasGenerationInputs,
      cycleCapacity: options.cycleCapacity,
    },
  )
  const reinforcements = options.shouldReinforce && existingDesires.length > 0
    ? validateReinforcementsOutput(output.reinforcements, existingDesires)
    : new Map<string, DesireReinforcementDecision>()
  if (!Array.isArray(output.candidates)) {
    throw new Error('Desire Generator graph returned invalid candidates')
  }
  const projectedOpenCount = typeof output.projectedOpenCount === 'number'
    ? output.projectedOpenCount
    : options.cycleCapacity.currentActiveDesires.length + options.cycleCapacity.currentNascentDesires.length
  return {
    reinforcements,
    candidates: output.candidates as DesireCandidate[],
    reinforcementModelCall: readModelCallReport(output, 'reinforce', 'reinforcementModelCall'),
    generationModelCall: readModelCallReport(output, 'generate', 'generationModelCall'),
    canGenerate: output.canGenerate === true,
    projectedOpenCount,
  }
}

function inputEvidenceToken(prefix: string, item: { id: string; attribution?: MemorySummary['attribution'] }): string {
  // Attribution enriches an existing memory; it is not newly observed evidence.
  const { attribution: _attribution, ...originalMemory } = item;
  const contentHash = createHash('sha256')
    .update(JSON.stringify(prefix === 'memory_pattern' ? originalMemory : item))
    .digest('hex')
    .slice(0, 20)
  return `${prefix}:${item.id}:${contentHash}`
}

type OperationalExecutionEntry = NonNullable<DesireGeneratorInputs['operationalContext']>['executions'][number]

function isSelfInitiatedAutonomousExecution(execution: OperationalExecutionEntry): boolean {
  const hasUserMessage = typeof execution.admittedInput?.userMessage === 'string'
    && execution.admittedInput.userMessage.trim().length > 0
  if (hasUserMessage) return false
  const hasUserInstruction = Array.isArray(execution.instructions)
    && execution.instructions.some(inst => inst.nodeType === 'user_input')
  if (hasUserInstruction) return false
  if (Boolean(execution.admittedInput?.autonomyDecision)) return true
  if (Array.isArray(execution.instructions) && execution.instructions.length > 0) {
    return execution.instructions.every(inst => {
      const decision = isRecord(inst.plannerDecision) ? inst.plannerDecision : null
      return decision?.source === 'autonomy'
    })
  }
  return false
}

function operationalEvidenceTokens(
  inputs: DesireGeneratorInputs,
): Array<{ executionId: string; reference: string; token: string }> {
  return (inputs.operationalContext?.executions ?? []).flatMap(execution => {
    if (!execution.task?.objectiveId) return []
    if (isSelfInitiatedAutonomousExecution(execution)) return []
    return execution.events.filter(event => event.kind === 'physical_result' || event.kind === 'action_accepted').map(event => {
      const reference = `operational:execution:${execution.executionId}:event:${event.eventId}`
      return {
        executionId: execution.executionId,
        reference,
        token: `execution_task:${execution.task!.objectiveId}:${event.eventId}:${createHash('sha256').update(JSON.stringify(event)).digest('hex').slice(0, 20)}`,
      }
    })
  })
}

function inputEvidenceTokens(inputs: DesireGeneratorInputs): string[] {
  return [
    ...inputs.userRequests.map(item => inputEvidenceToken('user_request', item)),
    ...inputs.personaGoals.map(item => inputEvidenceToken('persona_goal', item)),
    ...inputs.urgentTasks.map(item => inputEvidenceToken('urgent_task', item)),
    ...inputs.activeTasks.map(item => inputEvidenceToken('task', item)),
    ...inputs.recentMemories.map(item => inputEvidenceToken('memory_pattern', item)),
    ...inputs.pendingCuriosityQuestions.map(item => inputEvidenceToken('curiosity', item)),
    ...inputs.recentReflections.map(item => inputEvidenceToken('reflection', item)),
    ...inputs.recentDreams.map(item => inputEvidenceToken('dream', item)),
  ].sort()
}

export async function filterFreshGeneratorInputs(
  username: string,
  inputs: DesireGeneratorInputs,
): Promise<{ inputs: DesireGeneratorInputs; tokens: string[] }> {
  const operational = operationalEvidenceTokens(inputs)
  const allTokens = [...inputEvidenceTokens(inputs), ...operational.map(item => item.token)]
  const freshTokens = await filterUnanalyzedGeneratorInputs(allTokens, username)
  const fresh = new Set(freshTokens)
  const filter = <T extends { id: string }>(prefix: string, items: T[]): T[] =>
    items.filter(item => fresh.has(inputEvidenceToken(prefix, item)))
  const recentMemories = filter('memory_pattern', inputs.recentMemories)
  const freshOperational = operational.filter(item => fresh.has(item.token))
  const liveExecutionIds = (inputs.operationalContext?.robotStatus?.executions ?? [])
    .filter(execution => execution.status === 'running' || execution.status === 'waiting')
    .map(execution => execution.executionId)
  const retainedExecutionIds = new Set<string>([
    ...liveExecutionIds,
    ...recentMemories.flatMap(memory => memory.attribution?.executionId ? [memory.attribution.executionId] : []),
    ...freshOperational.map(item => item.executionId),
  ])
  return {
    tokens: freshTokens,
    inputs: {
      ...inputs,
      ...(inputs.operationalContext
        ? {
            operationalContext: {
              ...inputs.operationalContext,
              executions: inputs.operationalContext.executions.filter(
                execution => retainedExecutionIds.has(execution.executionId)
                  && !isSelfInitiatedAutonomousExecution(execution),
              ),
              freshEventReferences: freshOperational.map(item => item.reference),
            },
          }
        : {}),
      userRequests: filter('user_request', inputs.userRequests),
      personaGoals: filter('persona_goal', inputs.personaGoals),
      urgentTasks: filter('urgent_task', inputs.urgentTasks),
      activeTasks: filter('task', inputs.activeTasks),
      recentMemories,
      memoryPatterns: detectMemoryPatterns(recentMemories),
      pendingCuriosityQuestions: filter('curiosity', inputs.pendingCuriosityQuestions),
      recentReflections: filter('reflection', inputs.recentReflections),
      recentDreams: filter('dream', inputs.recentDreams),
    },
  }
}

function reinforcementEvidenceFingerprint(decision: DesireReinforcementDecision): string {
  return createHash('sha256')
    .update(JSON.stringify([...decision.evidenceIds].sort()))
    .digest('hex')
    .slice(0, 24)
}

/**
 * Load the only Desire states governed by reinforcement and decay.
 */
async function loadNurturableDesires(username: string): Promise<Desire[]> {
  return (await listAllDesires(username)).filter(desire => OPEN_DESIRE_STATUSES.includes(desire.status))
}

async function reconcileSavedZeroDesires(username: string): Promise<void> {
  for (const desire of await listAllDesires(username)) {
    if (desire.strength === 0 && (desire.status === 'archived' || OPEN_DESIRE_STATUSES.includes(desire.status))) {
      await submitDesireAgent({ operation: 'archive', desireId: desire.id,
        reason: desire.dispositionReason || 'Desire strength is zero',
        idempotencyKey: `desire-archive:${desire.id}:${desire.completedAt || desire.updatedAt}`,
        username, source: 'system' })
    }
  }
}

function projectedArchiveCount(
  desires: Desire[],
  reinforcements: Map<string, DesireReinforcementDecision>,
  config: Awaited<ReturnType<typeof loadConfig>>,
  now: string,
): number {
  return desires.filter(desire => {
    if (desire.strength === 0) return true
    const decision = reinforcements.get(desire.id)
    if (decision) return decision.targetStrength === 0
    if (!config.thresholds.decay.enabled) return false
    const reduction = calculateElapsedDecay(
      desire.lastDecayAt || desire.lastReviewedAt || desire.updatedAt,
      now,
      desire.decayRate ?? config.thresholds.decay.ratePerDay,
    )
    return reduction > 0
      && Math.max(0, desire.strength - reduction) === 0
  }).length
}

/**
 * Commit already-validated nurture decisions. No model work is allowed here:
 * a malformed generation or reinforcement response must fail before storage changes.
 */
async function applyNurtureDecisions(
  username: string,
  desires: Desire[],
  reinforcements: Map<string, DesireReinforcementDecision>,
  config: Awaited<ReturnType<typeof loadConfig>>,
  now: string,
): Promise<NurtureResult> {
  if (desires.length === 0) {
    console.log(`${LOG_PREFIX} No existing desires to nurture`)
    return { reinforced: [], decayed: [], archived: [] }
  }

  console.log(`${LOG_PREFIX} Nurturing ${desires.length} existing desires...`)
  const reinforced: AgencyStrengthChange[] = [];
  const decayed: AgencyStrengthChange[] = [];
  const archived: AgencyStrengthChange[] = [];

  for (const desire of desires) {
    if (desire.strength === 0) continue
    const decision = reinforcements.get(desire.id)

    if (decision) {
      const primaryEvidence = decision.evidence[0]
      if (primaryEvidence) {
        const evidenceId = `generator:${desire.id}:${reinforcementEvidenceFingerprint(decision)}`
        const alreadyReviewed = desire.evidence?.some(item => item.id === evidenceId)
        const updated = await applyDesireRelevance(desire.id, {
          targetStrength: decision.targetStrength,
          reason: decision.reason,
          evidence: { id: evidenceId, kind: 'relevance', source: primaryEvidence.source,
            sourceId: primaryEvidence.sourceId, summary: decision.reason, observedAt: now },
        }, username)
        if (updated?.strength === 0) {
          await submitDesireAgent({ operation: 'archive', desireId: updated.id, reason: decision.reason, idempotencyKey: `desire-archive:${updated.id}:${updated.completedAt || updated.updatedAt}`, username, source: 'system' })
        }
        if (updated && !alreadyReviewed && updated.strength !== desire.strength) {
          const change = {
            desireId: desire.id, title: desire.title, previousStrength: desire.strength,
            newStrength: updated.strength, change: updated.strength - desire.strength,
            reason: decision.reason, evidence: decision.evidence,
          }
          if (updated.status === 'archived' && desire.status !== 'archived') archived.push(change)
          else if (change.change > 0) reinforced.push(change)
          else decayed.push(change)
        }
      }
    } else {
      if (!config.thresholds.decay.enabled) continue;
      const reduction = calculateElapsedDecay(
        desire.lastDecayAt || desire.lastReviewedAt || desire.updatedAt,
        now,
        desire.decayRate ?? config.thresholds.decay.ratePerDay,
      );
      if (reduction <= 0) continue;
      const finalStrength = Math.max(0, desire.strength - reduction);
      const shouldAbandon = finalStrength === 0;
      const updated = await depreciateDesire(desire.id, {
        reduction,
        reason: `Elapsed-time decay through ${now}`,
      }, username);
      if (!updated) continue;

      if (shouldAbandon) {
        await submitDesireAgent({ operation: 'archive', desireId: desire.id, reason: `Elapsed-time decay through ${now} reduced strength to zero`, idempotencyKey: `desire-archive:${desire.id}:${updated.completedAt || updated.updatedAt}`, username, source: 'system' })
        archived.push({
          desireId: desire.id,
          title: desire.title,
          previousStrength: desire.strength,
          newStrength: updated.strength,
          change: updated.strength - desire.strength,
          reason: `Elapsed-time decay through ${now} reduced strength to the archive threshold`,
        });
        console.log(`${LOG_PREFIX} 📦 Archived "${desire.title}" (decayed below minimum)`);

        audit({
          category: 'agent',
          level: 'info',
          event: 'desire_archived_after_decay',
          actor: 'desire-agent',
          details: { desireId: desire.id, title: desire.title, finalStrength: updated.strength, username },
        });
      } else {
        decayed.push({
          desireId: desire.id,
          title: desire.title,
          previousStrength: desire.strength,
          newStrength: updated.strength,
          change: updated.strength - desire.strength,
          reason: `No fresh reinforcing evidence; elapsed-time decay applied through ${now}`,
        });
        console.log(`${LOG_PREFIX} ↓ Decayed "${desire.title}" → ${updated.strength.toFixed(2)}`);
      }
    }
  }

  console.log(`${LOG_PREFIX} Nurture complete: ${reinforced.length} reinforced, ${decayed.length} decayed, ${archived.length} archived`);
  if (archived.length > 0) await incrementMetric('totalAbandoned', archived.length, username)
  return { reinforced, decayed, archived };
}

// ============================================================================
// Activation Checking (replaces desire-evaluator)
// ============================================================================

/**
 * Check if any desires have crossed the activation threshold.
 * Moves nascent desires to pending when they reach sufficient strength.
 */
async function checkActivations(
  username: string,
  config: Awaited<ReturnType<typeof loadConfig>>
): Promise<AgencyActivation[]> {
  const nascentDesires = await listNascentDesires(username);
  const activeDesires = await listActiveDesires(username);

  const now = new Date().toISOString();
  const activated: AgencyActivation[] = [];

  // Check limit
  const currentActive = activeDesires.length;
  const maxActive = config.limits.maxActiveDesires;

  for (const desire of nascentDesires) {
    if (!hasDesireActivationCapacity(currentActive + activated.length, config)) {
      console.log(`${LOG_PREFIX} Active desire limit reached (${maxActive})`);
      break;
    }

    // Check if above threshold
    if (isDesireActivationEligible(desire)) {
      const oldStatus = desire.status;
      desire.status = 'pending';
      desire.currentStage = 'strengthening';
      desire.activatedAt = now;
      desire.updatedAt = now;
      // Move from nascent to pending
      await moveDesire(desire, oldStatus, 'pending', username);

      const effectiveStrength = calculateEffectiveStrength(desire.strength, desire.baseWeight);
      activated.push({
        desireId: desire.id,
        title: desire.title,
        strength: desire.strength,
        effectiveStrength,
        threshold: desire.threshold,
      });
      console.log(`${LOG_PREFIX} ⬆ Activated "${desire.title}" (effective: ${effectiveStrength.toFixed(2)}, threshold: ${desire.threshold})`);

      audit({
        category: 'agent',
        level: 'info',
        event: 'desire_activated',
        actor: 'desire-agent',
        details: {
          desireId: desire.id,
          title: desire.title,
          strength: desire.strength,
          effectiveStrength,
          threshold: desire.threshold,
          source: desire.source,
          reinforcements: desire.reinforcements,
          runCount: desire.runCount,
          username,
        },
      });
    }
  }

  if (activated.length > 0) {
    console.log(`${LOG_PREFIX} ${activated.length} desire(s) activated (crossed threshold)`);
  }

  return activated;
}

function countEvidenceBySource(inputs: DesireGeneratorInputs): Record<string, number> {
  return {
    'user requests': inputs.userRequests.length,
    'persona goals': inputs.personaGoals.length,
    'urgent tasks': inputs.urgentTasks.length,
    tasks: inputs.activeTasks.length,
    memories: inputs.recentMemories.length,
    'memory patterns': inputs.memoryPatterns.length,
    'curiosity questions': inputs.pendingCuriosityQuestions.length,
    reflections: inputs.recentReflections.length,
    dreams: inputs.recentDreams.length,
  }
}

/** Keep the operational report in audit data; narrative receives only bounded lifecycle facts. */
export function formatAgencyReview(report: AgencyReviewReport): string {
  return `Desire Agent reviewed ${report.freshEvidenceCount} new evidence items: ${report.created.length} new, ${report.reinforced.length} reinforced, ${report.activated.length} ready for planning, ${report.archived.length} archived. Pending work is tracked by Agency; only an approved plan may execute.`
}

// ============================================================================
// Main Generator Function
// ============================================================================

/**
 * Generate desires for a single user
 */
export async function generateDesiresForUser(
  rawUsername: string,
  signal?: AbortSignal,
  taskBrief?: string,
  userId?: string,
): Promise<number> {
  const username = assertValidGeneratorUsername(rawUsername);
  assertMatchesTriggerLock(username);
  assertAgencyOwner(username, 'Desire generation');
  const activeContext = getUserContext();
  const resolvedUserId = (typeof userId === 'string' && userId.trim())
    ? userId.trim()
    : (activeContext?.username === username && activeContext.userId)
      ? activeContext.userId
      : (getUserByUsername(username)?.id ?? username);

  console.log(`${LOG_PREFIX} Processing user: ${username}`);

  // Check if agency is enabled
  const enabled = await isAgencyEnabled(username);
  if (!enabled) {
    console.log(`${LOG_PREFIX} Agency disabled for user ${username}`);
    return 0;
  }

  // Load config
  const config = await loadConfig(username);

  // Initialize storage if needed
  await initializeAgencyStorage(username);

  await reconcileSavedZeroDesires(username)

  // Get enabled sources
  const enabledSources = await getEnabledSources(username);
  if (enabledSources.length === 0) {
    console.log(`${LOG_PREFIX} No enabled sources`);
    return 0;
  }

  // Gather inputs
  const gatheredInputs = await gatherInputs(username, enabledSources);
  const fresh = await filterFreshGeneratorInputs(username, gatheredInputs)
  const inputs = fresh.inputs

  const hasGenerationInputs =
    inputs.userRequests.length > 0 ||
    inputs.personaGoals.length > 0 ||
    inputs.urgentTasks.length > 0 ||
    inputs.activeTasks.length > 0 ||
    inputs.recentMemories.length > 0 ||
    inputs.memoryPatterns.length > 0 ||
    inputs.pendingCuriosityQuestions.length > 0 ||
    inputs.recentReflections.length > 0 ||
    inputs.recentDreams.length > 0 ||
    (inputs.operationalContext?.freshEventReferences?.length ?? 0) > 0;

  // =========================================================================
  // DECISION PHASE: all model output is obtained and validated before mutation.
  // =========================================================================
  const cycleNow = new Date().toISOString()
  const [nurturableDesires, currentActiveDesires] = await Promise.all([
    loadNurturableDesires(username),
    listActiveDesires(username),
  ])
  const hasFreshEvidence = fresh.tokens.length > 0
  const desiresToReinforce = nurturableDesires
  const currentNascentDesires = nurturableDesires.filter(desire => desire.status === 'nascent')
  const maxOpenDesires = config.limits.maxActiveDesires + config.limits.maxPendingDesires
  const shouldReinforce = desiresToReinforce.length > 0 && hasFreshEvidence
  const baselineProjectedOpenCount = currentActiveDesires.length
    + currentNascentDesires.length
    - projectedArchiveCount([...currentActiveDesires, ...currentNascentDesires], new Map(), config, cycleNow)
  const shouldRunCycleGraph = shouldReinforce || (hasGenerationInputs && baselineProjectedOpenCount < maxOpenDesires)
  const cycleDecision = shouldRunCycleGraph
    ? await runDesireGenerationCycle(desiresToReinforce, inputs, {
      target: { username, userId: resolvedUserId },
      shouldReinforce,
      hasGenerationInputs,
      cycleCapacity: {
        currentActiveDesires,
        currentNascentDesires,
        maxOpenDesires,
        decayEnabled: config.thresholds.decay.enabled,
        decayRatePerDay: config.thresholds.decay.ratePerDay,
        now: cycleNow,
      },
      signal,
      taskBrief,
    })
    : {
      reinforcements: new Map<string, DesireReinforcementDecision>(),
      candidates: [] as DesireCandidate[],
      reinforcementModelCall: null,
      generationModelCall: null,
      canGenerate: baselineProjectedOpenCount < maxOpenDesires,
      projectedOpenCount: baselineProjectedOpenCount,
    }
  const reinforcements = cycleDecision.reinforcements
  const projectedOpenCount = cycleDecision.projectedOpenCount
  const canGenerate = cycleDecision.canGenerate
  const reinforcementDecision = { reinforcements, modelCall: cycleDecision.reinforcementModelCall }
  const generationDecision = { candidates: cycleDecision.candidates, modelCall: cycleDecision.generationModelCall }
  const candidates = generationDecision.candidates

  // =========================================================================
  // COMMIT PHASE: apply only the complete, validated cycle decision.
  // =========================================================================
  const nurtureResult = await applyNurtureDecisions(
    username,
    nurturableDesires,
    reinforcements,
    config,
    cycleNow,
  )
  await pruneExpiredDesires(username, config, cycleNow)

  const activated = await checkActivations(username, config);

  if (!hasGenerationInputs) {
    console.log(`${LOG_PREFIX} No inputs available for new desire generation`);
  } else if (!canGenerate) {
    console.log(`${LOG_PREFIX} Desire limit remains reached after projected decay (${projectedOpenCount}), skipping new generation`)
  } else if (candidates.length === 0) {
    console.log(`${LOG_PREFIX} No new desires identified`)
  }

  const [updatedNascent, updatedActive] = await Promise.all([
    listNascentDesires(username),
    listActiveDesires(username),
  ])
  const updatedTotal = updatedActive.length + updatedNascent.length
  const committedOpenDesires = await loadNurturableDesires(username)
  const existingSummaries = [
    ...inputs.recentlyRejected,
    ...committedOpenDesires.map(d => ({ id: d.id, title: d.title, source: d.source, status: d.status, strength: d.strength, outcomeKey: d.outcomeKey, completionCriteria: d.completionCriteria })),
  ];
  const uniqueCandidates = selectUniqueDesireCandidates(candidates, existingSummaries)
  const availableSlots = Math.max(0, maxOpenDesires - updatedTotal)
  const candidatesToCreate = uniqueCandidates.slice(0, availableSlots)
  if (candidates.length > 0) {
    console.log(`${LOG_PREFIX} ${uniqueCandidates.length} unique candidates after deduplication; ${candidatesToCreate.length} fit current capacity`)
  }

  const created: AgencyCreatedDesire[] = [];
  let newlyActive = 0;
  for (const candidate of candidatesToCreate) {
    const desire = createDesireFromCandidate(candidate, config, {
      id: `${candidate.source}:${candidate.sourceId}`,
      kind: 'origin',
      source: candidate.source,
      sourceId: candidate.sourceId,
      summary: candidate.reason,
      observedAt: cycleNow,
    });
    desire.evidence = candidates.filter(item => item.outcomeKey === candidate.outcomeKey)
      .map(item => ({ id: `${item.source}:${item.sourceId}`, kind: 'origin' as const,
        source: item.source, sourceId: item.sourceId, summary: item.reason, observedAt: cycleNow }))
      .filter((item, index, evidence) => evidence.findIndex(other => other.id === item.id) === index)
    if (desire.status === 'pending') {
      if (hasDesireActivationCapacity(updatedActive.length + newlyActive, config)) {
        newlyActive++;
      } else {
        desire.status = 'nascent';
        desire.currentStage = 'nascent';
        delete desire.activatedAt;
      }
    }

    await saveDesire(desire, username);
    created.push({
      desireId: desire.id,
      title: desire.title,
      source: desire.source,
      sourceId: desire.sourceId,
      strength: desire.strength,
      status: desire.status,
      reason: desire.reason,
    });

    console.log(`${LOG_PREFIX} Created desire: ${desire.title} (strength: ${desire.strength.toFixed(2)})`);

    audit({
      category: 'agent',
      level: 'info',
      event: 'desire_generated',
      actor: 'desire-agent',
      details: {
        desireId: desire.id,
        title: desire.title,
        source: desire.source,
        strength: desire.strength,
        risk: desire.risk,
        username,
      },
    });
  }

  // Update metrics
  if (created.length > 0) {
    await incrementMetric('totalGenerated', created.length, username);
  }
  if (reinforcementDecision.modelCall || generationDecision.modelCall) {
    await markGeneratorInputsAnalyzed(fresh.tokens, username)
  }

  // Log to inner dialogue if enabled
  if (config.logging.logToInnerDialogue) {
    const generationSkippedReason = !hasGenerationInputs
      ? 'there was no fresh eligible evidence'
      : !canGenerate
        ? `the open-desire limit was reached (${projectedOpenCount}/${maxOpenDesires})`
        : null
    const agencyReview: AgencyReviewReport = {
      reviewedAt: cycleNow,
      freshEvidenceCount: fresh.tokens.length,
      evidenceBySource: countEvidenceBySource(inputs),
      modelCalls: [reinforcementDecision.modelCall, generationDecision.modelCall]
        .filter((call): call is AgencyModelCallReport => call !== null),
      assessments: [...reinforcements.values()],
      reinforced: nurtureResult.reinforced,
      decayed: nurtureResult.decayed,
      archived: nurtureResult.archived,
      activated,
      created,
      candidatesRejectedAsDuplicates: candidates.length - uniqueCandidates.length,
      candidatesBlockedByCapacity: uniqueCandidates.length - candidatesToCreate.length,
      generationSkippedReason,
    }
    audit({ category: 'agent', level: 'info', event: 'agency_review', actor: 'desire-agent', details: { username, ...agencyReview } })
    const innerDialogue = formatAgencyReview(agencyReview)

    // The admission graph owns both the rolling buffer entry and its matching
    // long-term memory; the agent only supplies semantic metadata.
    await submitInnerReflection(username, innerDialogue, {
      dialogueSource: 'agency-system',
      displayColor: '#10b981', // Emerald for agency
      type: 'desire_generation',
      tags: ['agency', 'desire-generation', 'inner'],
      agency: true,
      desiresGenerated: created.length,
      desiresReinforced: nurtureResult.reinforced.length,
      desiresDecayed: nurtureResult.decayed.length,
      desiresAbandoned: nurtureResult.archived.length,
      desiresActivated: activated.length,
      sources: [...new Set(candidatesToCreate.map(c => c.source))],
    });

    const directlyActivatedCreated = created.filter(item => item.status === 'pending');
    if (directlyActivatedCreated.length > 0 || activated.length > 0) {
      const seenDesireIds = new Set<string>();
      const desireThoughts: Array<{ desireId: string; text: string }> = [];
      for (const item of directlyActivatedCreated) {
        if (seenDesireIds.has(item.desireId)) continue;
        seenDesireIds.add(item.desireId);
        desireThoughts.push({
          desireId: item.desireId,
          text: `I want to ${item.title}: ${item.reason}`,
        });
      }
      for (const item of activated) {
        if (seenDesireIds.has(item.desireId)) continue;
        seenDesireIds.add(item.desireId);
        const reason = reinforcements.get(item.desireId)?.reason
          || nurturableDesires.find(d => d.id === item.desireId)?.reason
          || 'recent experience reinforced it.';
        desireThoughts.push({
          desireId: item.desireId,
          text: `I want to ${item.title}: ${reason}`,
        });
      }
      const selectedThoughts = desireThoughts.slice(0, 2);
      if (selectedThoughts.length > 0) {
        const thoughtText = selectedThoughts.map(item => item.text).join(' ');
        await submitInnerReflection(username, thoughtText, {
          dialogueSource: 'desire-thought',
          displayColor: '#10b981',
          type: 'desire_thought',
          tags: ['desire-thought', 'inner'],
          desireIds: selectedThoughts.map(item => item.desireId),
        });
      }
    }
  }

  return created.length + nurtureResult.reinforced.length + activated.length;
}

// ─────────────────────────────────────────────────────────────
// CLI Entry Point
// ─────────────────────────────────────────────────────────────

/**
 * Run desire generator cycle (CLI usage)
 */
export async function runCycle(options: DesireGeneratorOptions = {}): Promise<DesireGeneratorResult> {
  const result: DesireGeneratorResult = {
    success: true,
    usersProcessed: 0,
    totalGenerated: 0,
    errors: [],
    stats: {},
  };

  try {
    // Log which backend is active
    try {
      const backend = getActiveBackend();
      console.log(`${LOG_PREFIX} Using LLM backend: ${backend}`);
    } catch {
      console.log(`${LOG_PREFIX} Using model router (backend auto-selected)`);
    }

    const requestedUsername = options.username !== undefined
      ? assertValidGeneratorUsername(options.username)
      : undefined;
    const lockedUsername = assertMatchesTriggerLock(requestedUsername);
    const effectiveUsername = lockedUsername ?? requestedUsername;

    const user = getTargetUser(effectiveUsername ? { username: effectiveUsername } : {});

    if (!user) {
      result.success = false;
      result.errors.push('Desire generation requires an active or explicit profile');
      auditCycleOutcome(result)
      return result;
    }
    if (lockedUsername && user.username !== lockedUsername) {
      throw new Error('--username cannot override the Work Coordinator user');
    }
    if (user.role !== 'owner') {
      throw new Error(`Desire generation requires owner role (user '${user.username}' has role '${user.role}')`);
    }
    assertAgencyOwner(user.username, 'Desire generation');

    console.log(`${LOG_PREFIX} Processing user: ${user.username}`);

    const lock = acquireLock(`desire-agent-${createHash('sha256').update(user.username).digest('hex')}`, { exitOnSignal: false });
    try {
      const created = await withUserContext(
        { userId: user.userId, username: user.username, role: user.role },
        async () => {
          if (options.signal?.aborted) throw options.signal.reason || new DOMException('Desire generation cancelled', 'AbortError');
          return generateDesiresForUser(user!.username, options.signal, options.taskBrief, user!.userId);
        }
      );

      result.stats[user.username] = created;
      result.totalGenerated += created;
      result.usersProcessed++;

      if (await isAgencyEnabled(user.username)) {
        const [pending, planning, reviewing, approved, awaitingReview, completed, failed] = await Promise.all([
          listPendingDesires(user.username),
          listDesiresByStatus('planning', user.username),
          listDesiresByStatus('reviewing', user.username),
          listDesiresByStatus('approved', user.username),
          listDesiresByStatus('awaiting_review', user.username),
          listDesiresByStatus('completed', user.username),
          listDesiresByStatus('failed', user.username),
        ]);
        if (pending.length + planning.length + reviewing.length > 0) {
          await submitDesireAgent({
            operation: 'plan',
            username: user.username,
            source: 'autonomy',
            priority: 'high',
            metadata: { producer: 'desire-agent-cycle' },
          });
        }
        if (approved.length > 0) {
          await submitDesireAgent({
            operation: 'execute',
            username: user.username,
            source: 'autonomy',
            priority: 'normal',
            metadata: { producer: 'desire-agent-cycle' },
          });
        }
        const reviewable = [...awaitingReview, ...completed, ...failed]
          .filter(desire => desire.execution && !desire.outcomeReview);
        if (reviewable.length > 0) {
          await submitDesireAgent({
            operation: 'review',
            username: user.username,
            source: 'autonomy',
            priority: 'low',
            metadata: { producer: 'desire-agent-cycle' },
          });
        }
      }
    } catch (error) {
      result.success = false;
      const errorMsg = `Error processing ${user.username}: ${(error as Error).message}`;
      result.errors.push(errorMsg);
    } finally {
      lock.release();
    }

    auditCycleOutcome(result, user.username)

    return result;
  } catch (error) {
    result.success = false;
    result.errors.push((error as Error).message);
    auditCycleOutcome(result, options.username)
    return result;
  }
}

// ─────────────────────────────────────────────────────────────
// Agent Runtime Entry Point
// ─────────────────────────────────────────────────────────────

/**
 * Agent runtime entry point for mobile execution
 */
export async function run(ctx: AgentContext, input: AgentInput): Promise<AgentResult> {
  const startTime = Date.now();
  try {
    const args = input.args || [];
    const opts = input.options || {};

    const parsed = parseDesireGeneratorArgs(args);
    const contextUsername = typeof ctx.username === 'string' && ctx.username.trim()
      ? assertValidGeneratorUsername(ctx.username, 'context username')
      : undefined;
    const optionUsername = typeof opts.username === 'string' && opts.username.trim()
      ? assertValidGeneratorUsername(opts.username)
      : undefined;
    if (contextUsername && optionUsername && optionUsername !== contextUsername) {
      throw new Error('options.username cannot override agent context user');
    }
    if (contextUsername && parsed.username && parsed.username !== contextUsername) {
      throw new Error('--username cannot override agent context user');
    }
    if (optionUsername && parsed.username && optionUsername !== parsed.username) {
      throw new Error('Conflicting username selectors supplied to Desire Generator');
    }
    const resolvedUsername = contextUsername ?? optionUsername ?? parsed.username;
    assertMatchesTriggerLock(resolvedUsername);

    const options: DesireGeneratorOptions = {
      username: resolvedUsername,
      taskBrief: parsed.taskBrief,
      signal: ctx.signal,
    };

    const result = await runCycle(options);

    return {
      success: result.success,
      data: {
        usersProcessed: result.usersProcessed,
        totalGenerated: result.totalGenerated,
        stats: result.stats,
      },
      errors: result.errors.length > 0 ? result.errors : undefined,
      durationMs: Date.now() - startTime,
    };
  } catch (error) {
    return {
      success: false,
      errors: [(error as Error).message],
      durationMs: Date.now() - startTime,
    };
  }
}

function readTaskBriefFromEnv(environment: NodeJS.ProcessEnv): string | undefined {
  const raw = environment.MH_TASK_PAYLOAD?.trim();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed)) return undefined;
    if (isRecord(parsed.graphContext) && typeof parsed.graphContext.taskBrief === 'string' && parsed.graphContext.taskBrief.trim()) {
      return parsed.graphContext.taskBrief.trim();
    }
    if (isRecord(parsed.plannerDecision)) {
      return JSON.stringify(parsed.plannerDecision);
    }
  } catch {
    // Ignore malformed non-task environment payloads
  }
  return undefined;
}

export function parseDesireGeneratorArgs(
  args: string[],
  environment: NodeJS.ProcessEnv = process.env,
): DesireGeneratorOptions {
  const taskBrief = readTaskBriefFromEnv(environment);
  let parsedUsername: string | undefined;

  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    if (flag !== '--username') {
      throw new Error('Desire Generator accepts only --username <profile>');
    }
    const value = args[index + 1]?.trim();
    if (!value || value.startsWith('--')) {
      throw new Error('Desire Generator accepts only --username <profile>');
    }
    if (parsedUsername) {
      throw new Error('Desire Generator received duplicate --username');
    }
    parsedUsername = assertValidGeneratorUsername(value);
  }

  const lockedUsername = assertMatchesTriggerLock(parsedUsername, environment);
  const username = parsedUsername ?? lockedUsername;

  return {
    ...(username ? { username } : {}),
    ...(taskBrief ? { taskBrief } : {}),
  };
}
