/**
 * Desire Generator — Input Gathering, Pattern Detection, and Freshness Filtering
 */

import { createHash } from 'node:crypto';
import {
  getUserByUsername,
  withUserContext,
  loadPersonaCore,
  readDesireOperationalContext,
  getStandingPersonaGoals,
  listActiveTasks,
  scanEpisodicMemoryRecords,
  loadTrustLevel,
  curiosityQuestionStore,
  getUserContext,
  loadBufferForUser,
  listActiveDesires,
  listNascentDesires,
  listDesiresByStatus,
  type ConversationMessage,
  type DesireSource,
  type DesireGeneratorInputs,
  type PersonaGoal,
  type TaskSummary,
  type MemorySummary,
  type CuriosityQuestion,
  type ReflectionSummary,
  type DreamSummary,
  type DesireSummary,
} from '@metahuman/core';
import {
  LOG_PREFIX,
  MAX_USER_REQUESTS,
  isRecord,
  assertValidGeneratorUsername,
  assertMatchesTriggerLock,
  type EpisodicDocument,
} from './types.js';
import { detectMemoryPatterns } from './inputs-freshness.js';

export { filterFreshGeneratorInputs, countEvidenceBySource } from './inputs-freshness.js';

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

function selectFreshPersonaGoals(persona: Awaited<ReturnType<typeof loadPersonaCore>>): PersonaGoal[] {
  if (!persona?.goals) return [];

  const goals: PersonaGoal[] = [];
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

async function loadCuriosityQuestions(username: string): Promise<CuriosityQuestion[]> {
  return (await curiosityQuestionStore.listPending(username)).map(record => ({
    id: record.id,
    question: record.question,
    askedAt: record.askedAt,
  }));
}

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
