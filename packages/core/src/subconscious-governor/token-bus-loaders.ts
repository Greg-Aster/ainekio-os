import fs from 'node:fs';
import { loadConfig as loadActiveOperatorConfig } from '../active-operator/state-persister.js';
import { getDesireFolderPath, listAllDesires } from '../agency/storage.js';
import type { Desire } from '../agency/types.js';
import { getBufferPathForUser, loadBufferForUser } from '../buffers/conversation-buffer.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import type { ExecutionStore } from '../durable-execution/store.js';
import type { ExecutionObjective } from '../durable-execution/types.js';
import { ENCRYPTED_EXTENSION } from '../security/encryption.js';
import { readFactualQuietHours } from '../environment-interface/tool-loop.js';
import { getActiveFacet, loadPersonaCore, type PersonaCore } from '../auth/identity.js';
import { readActiveQueueItems } from '../queue/queue-persister.js';
import type { QueuedTask } from '../queue/types.js';
import { getQueueManager } from '../queue/unified-queue-manager.js';
import { loadSleepConfig, type SleepConfig } from '../settings/sleep-config.js';
import { resolvePath, storageClient } from '../storage/storage-client.js';
import { peekTTSQueue } from '../tts/delivery-queue.js';
import { getUserByUsername } from '../auth/users.js';
import {
  type EmbodiedExecutionScope,
  matchesEmbodiedScope,
  resolveExecutionEmbodiedScope,
} from './foreground-mind.js';
import type { ForegroundMindState } from './types.js';
import {
  asObj,
  ensureAgencyChangedSubscription,
  isTtlFresh,
  perUserBuffersCache,
  perUserDesiresCache,
  perUserPersonaHintsCache,
  perUserProjectedTasksCache,
  perUserTtsSpeakingCache,
  readStatSignature,
  type CachedPersonaHintsEntry,
  type ScopedParkedGoal,
} from './token-bus-cache.js';

function computeBaseOwnerIdentityHints(
  username: string,
  persona: PersonaCore | null,
): { baseOwnerHints: string[]; baseKnownHints: string[] } {
  const ownerHints = new Set<string>(['owner']);
  const knownHints = new Set<string>();

  const addOwnerToken = (raw?: string | null) => {
    if (!raw || typeof raw !== 'string') return;
    const cleaned = raw.trim().toLowerCase();
    if (!cleaned) return;
    ownerHints.add(cleaned);
    const firstWord = cleaned.split(/[\s_-]+/)[0];
    if (firstWord && firstWord.length >= 3) {
      ownerHints.add(firstWord);
    }
  };

  const trimmedUser = username.trim();
  if (trimmedUser && trimmedUser !== 'anonymous') {
    addOwnerToken(trimmedUser);
    try {
      const userRecord = getUserByUsername(trimmedUser);
      if (userRecord?.role === 'owner') {
        addOwnerToken(userRecord.metadata?.displayName);
      }
    } catch {
      // Ignore lookup failures in isolated fixtures.
    }
  }

  if (persona?.identity?.humanName) {
    addOwnerToken(persona.identity.humanName);
  }

  if (trimmedUser && trimmedUser !== 'anonymous') {
    try {
      const relRead = storageClient.readSync({
        username: trimmedUser,
        category: 'config',
        subcategory: 'persona',
        relativePath: 'relationships.json',
        encoding: 'utf8',
      });
      if (relRead.success && typeof relRead.data === 'string' && relRead.data.trim()) {
        const parsed = JSON.parse(relRead.data) as { relationships?: Array<Record<string, unknown>> };
        if (Array.isArray(parsed.relationships)) {
          for (const rel of parsed.relationships) {
            const relId = typeof rel.id === 'string' ? rel.id.trim().toLowerCase() : '';
            const relName = typeof rel.name === 'string' ? rel.name.trim().toLowerCase() : '';
            const relType = typeof rel.type === 'string' ? rel.type.trim().toLowerCase() : '';
            if (
              relId === 'owner'
              || ['owner', 'creator', 'self', 'primary_user', 'human_owner'].includes(relType)
            ) {
              addOwnerToken(relId);
              addOwnerToken(relName);
            } else if (relName) {
              knownHints.add(relName);
              if (relId) knownHints.add(relId);
            }
          }
        }
      }
    } catch {
      // Optional relationships file may be absent or locked.
    }
  }

  return {
    baseOwnerHints: [...ownerHints],
    baseKnownHints: [...knownHints],
  };
}

export function getCachedPersonaAndHints(username: string, nowMs: number): CachedPersonaHintsEntry {
  const wallNowMs = Date.now();
  const cached = perUserPersonaHintsCache.get(username);
  if (cached && isTtlFresh(cached.wallFetchedAtMs, cached.simNowMs, nowMs, wallNowMs)) {
    return cached;
  }

  let persona: PersonaCore | null = null;
  let activeFacet = '';
  let sleepConfig: SleepConfig | null = null;

  if (username && username !== 'anonymous') {
    try {
      persona = loadPersonaCore(username);
    } catch {
      persona = null;
    }
    try {
      activeFacet = getActiveFacet(username);
    } catch {
      activeFacet = '';
    }
    try {
      sleepConfig = loadSleepConfig(username);
    } catch {
      sleepConfig = null;
    }
  }

  const { baseOwnerHints, baseKnownHints } = computeBaseOwnerIdentityHints(username, persona);
  const quietHoursActive = readFactualQuietHours(new Date(nowMs)).active;
  const configuredMode = loadActiveOperatorConfig().autonomyMode;

  const entry: CachedPersonaHintsEntry = {
    wallFetchedAtMs: wallNowMs,
    simNowMs: nowMs,
    persona,
    activeFacet,
    baseOwnerHints,
    baseKnownHints,
    sleepConfig,
    quietHoursActive,
    configuredMode,
  };
  perUserPersonaHintsCache.set(username, entry);
  return entry;
}

export function resolveOwnerIdentityHints(
  username: string,
  persona: PersonaCore | null,
  foregroundMind: ForegroundMindState,
  cachedBase?: { baseOwnerHints: string[]; baseKnownHints: string[] } | null,
): { ownerHints: Set<string>; knownHints: Set<string> } {
  const base = cachedBase ?? computeBaseOwnerIdentityHints(username, persona);
  const ownerHints = new Set<string>(base.baseOwnerHints);
  const knownHints = new Set<string>(base.baseKnownHints);

  if (persona?.identity?.humanName) {
    const cleanHuman = persona.identity.humanName.trim().toLowerCase();
    if (cleanHuman) {
      ownerHints.add(cleanHuman);
      const first = cleanHuman.split(/[\s_-]+/)[0];
      if (first && first.length >= 3) ownerHints.add(first);
    }
  }

  for (const enc of Object.values(foregroundMind.recentEncounters)) {
    if (enc.relationship === 'owner') {
      const clean = enc.personName.trim().toLowerCase();
      if (clean) {
        ownerHints.add(clean);
        const first = clean.split(/[\s_-]+/)[0];
        if (first && first.length >= 3) ownerHints.add(first);
      }
    } else if (enc.relationship === 'known') {
      knownHints.add(enc.personName.trim().toLowerCase());
    }
  }

  return { ownerHints, knownHints };
}

export async function loadDesiresCached(username: string, nowMs: number): Promise<Desire[]> {
  if (!username || username === 'anonymous') return [];
  ensureAgencyChangedSubscription();

  const wallNowMs = Date.now();
  const cached = perUserDesiresCache.get(username);
  if (cached && isTtlFresh(cached.wallFetchedAtMs, cached.simNowMs, nowMs, wallNowMs)) {
    // Fast stat-signature guard (~10 us) ensures in-process or CLI `saveDesire` /
    // `deleteDesire` invalidates immediately even when `eventBus` WS is offline.
    const currentFoldersSig = readStatSignature(cached.foldersDirPath);
    if (currentFoldersSig !== null && currentFoldersSig === cached.foldersStatSig) {
      let manifestsUnchanged = true;
      for (let i = 0; i < cached.manifestSigs.length; i += 1) {
        const item = cached.manifestSigs[i]!;
        if (readStatSignature(item.path) !== item.sig) {
          manifestsUnchanged = false;
          break;
        }
      }
      if (manifestsUnchanged) {
        return cached.desires;
      }
    }
  }

  let desires: Desire[] = [];
  try {
    desires = await listAllDesires(username);
  } catch {
    desires = [];
  }

  const foldersResolved = storageClient.resolvePath({
    username,
    category: 'config',
    subcategory: 'desires',
    relativePath: 'folders',
  });
  const foldersDirPath = foldersResolved.success && foldersResolved.path ? foldersResolved.path : null;
  const foldersStatSig = readStatSignature(foldersDirPath);
  const manifestSigs: Array<{ path: string; sig: string }> = [];

  if (foldersDirPath) {
    for (const d of desires) {
      try {
        const relFolder = getDesireFolderPath(d.id);
        const manifestResolved = storageClient.resolvePath({
          username,
          category: 'config',
          subcategory: 'desires',
          relativePath: `${relFolder}/manifest.json`,
        });
        if (manifestResolved.success && manifestResolved.path) {
          const sig = readStatSignature(manifestResolved.path);
          if (sig !== null) {
            manifestSigs.push({ path: manifestResolved.path, sig });
          }
        }
      } catch {
        // Ignore legacy non-folder desire path resolution.
      }
    }
  }

  perUserDesiresCache.set(username, {
    wallFetchedAtMs: Date.now(),
    simNowMs: nowMs,
    foldersDirPath,
    foldersStatSig,
    manifestSigs,
    desires,
  });
  return desires;
}

export function loadBuffersCached(username: string, nowMs: number): {
  convMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
  innerMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
} {
  if (!username || username === 'anonymous') {
    return { convMessages: [], innerMessages: [] };
  }
  const wallNowMs = Date.now();
  const cached = perUserBuffersCache.get(username);
  if (cached && isTtlFresh(cached.wallFetchedAtMs, cached.simNowMs, nowMs, wallNowMs)) {
    const convSig = readStatSignature(cached.convPath);
    const innerSig = readStatSignature(cached.innerPath);
    if (
      convSig !== null
      && innerSig !== null
      && convSig === cached.convStatSig
      && innerSig === cached.innerStatSig
    ) {
      return {
        convMessages: cached.convMessages,
        innerMessages: cached.innerMessages,
      };
    }
  }

  let convPath: string | null = null;
  let innerPath: string | null = null;
  try { convPath = getBufferPathForUser(username, 'conversation'); } catch { convPath = null; }
  try { innerPath = getBufferPathForUser(username, 'inner'); } catch { innerPath = null; }

  let convMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }> = [];
  let innerMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }> = [];
  try {
    convMessages = loadBufferForUser(username, 'conversation').messages.slice(-20);
  } catch {
    convMessages = [];
  }
  try {
    innerMessages = loadBufferForUser(username, 'inner').messages.slice(-24);
  } catch {
    innerMessages = [];
  }

  perUserBuffersCache.set(username, {
    wallFetchedAtMs: wallNowMs,
    simNowMs: nowMs,
    convPath,
    convStatSig: readStatSignature(convPath),
    innerPath,
    innerStatSig: readStatSignature(innerPath),
    convMessages,
    innerMessages,
  });
  return { convMessages, innerMessages };
}

export function resolveInFlightEnvironmentObjectiveFallback(
  store: ExecutionStore,
  username: string,
  nowMs: number,
): ExecutionObjective | null {
  try {
    for (const rec of store.active(username)) {
      if (!['running', 'waiting'].includes(rec.status) || rec.cancelledAt !== null) continue;
      const graphId = (rec.definition?.graphId ?? '').trim().toLowerCase();
      if (
        graphId.includes('autonomy-controller')
        || graphId === 'active operator'
        || graphId.includes('environment-conversation')
        || graphId.includes('active-task')
      ) {
        continue;
      }
      const cognitiveMode = store.entryOrNull(rec.executionId, ['context', 'cognitiveMode']);
      if (cognitiveMode !== 'environment' && !graphId.includes('environment')) continue;

      const resumedObj = asObj(
        store.entryOrNull(rec.executionId, ['context', 'robotOperatorContext', 'resumedObjective']),
      );
      const plannerDec = asObj(
        store.entryOrNull(rec.executionId, ['context', 'robotOperatorContext', 'plannerDecision']),
      );
      const rawUserMsg = store.entryOrNull(rec.executionId, ['context', 'userMessage']);
      const objectiveText = (typeof resumedObj?.objective === 'string' && resumedObj.objective.trim())
        || (typeof plannerDec?.instruction === 'string' && plannerDec.instruction.trim())
        || (typeof rawUserMsg === 'string' && rawUserMsg.trim())
        || '';
      if (!objectiveText) continue;

      const objectiveId = (typeof resumedObj?.objectiveId === 'string' && resumedObj.objectiveId.trim())
        || rec.executionId;
      const instructionText = (typeof plannerDec?.instruction === 'string' && plannerDec.instruction.trim())
        || objectiveText;
      const completionCriteria = (typeof resumedObj?.completionCriteria === 'string' && resumedObj.completionCriteria.trim())
        || objectiveText;

      const fallbackObjective: ExecutionObjective = {
        objectiveId,
        executionId: rec.executionId,
        objective: objectiveText,
        instruction: instructionText,
        completionCriteria,
        source: plannerDec ? 'autonomy' : 'user',
        decision: {
          outcome: 'continue',
          reason: (typeof plannerDec?.reason === 'string' && plannerDec.reason.trim()) || 'In-flight embodied execution',
          objectiveComplete: false,
        },
        selectedAction: null,
        actionId: '',
        actionStatus: 'running',
        feedback: null,
        baselineFrame: null,
        executionStatus: rec.status,
        updatedAt: new Date(rec.updatedAt || nowMs).toISOString(),
      };
      return fallbackObjective;
    }
  } catch {
    // Ignore fallback lookup errors on minimal mock stores
  }
  return null;
}

export function loadProjectedTasksCached(
  username: string,
  nowMs: number,
  currentScope: EmbodiedExecutionScope,
): {
  currentTask: ExecutionObjective | null;
  parkedGoals: ExecutionObjective[];
} {
  if (!username || username === 'anonymous') {
    return { currentTask: null, parkedGoals: [] };
  }
  const wallNowMs = Date.now();
  const cached = perUserProjectedTasksCache.get(username);
  if (cached && isTtlFresh(cached.wallFetchedAtMs, cached.simNowMs, nowMs, wallNowMs)) {
    const dbSig = readStatSignature(cached.dbPath);
    const walSig = cached.dbPath ? readStatSignature(`${cached.dbPath}-wal`) : null;
    if (dbSig !== null && dbSig === cached.dbStatSig && walSig === cached.walStatSig) {
      return {
        currentTask: cached.currentTask,
        parkedGoals: cached.parkedGoals
          .filter(entry => matchesEmbodiedScope(entry.scope, currentScope))
          .map(entry => entry.goal),
      };
    }
  }

  const resolved = resolvePath({
    username,
    category: 'state',
    subcategory: 'sessions',
    relativePath: 'executions.sqlite',
  });
  const dbPath = resolved.success && resolved.path ? resolved.path : null;
  const dbPreSig = readStatSignature(dbPath);
  if (dbPreSig === 'missing') {
    perUserProjectedTasksCache.set(username, {
      wallFetchedAtMs: wallNowMs,
      simNowMs: nowMs,
      dbPath,
      dbStatSig: 'missing',
      walStatSig: 'missing',
      currentTask: null,
      parkedGoals: [],
    });
    return { currentTask: null, parkedGoals: [] };
  }

  let currentTask: ExecutionObjective | null = null;
  let parkedGoals: ScopedParkedGoal[] = [];
  let ownStore: ExecutionStore | null = null;
  try {
    ownStore = openExecutionStore(username);
    const projected = ownStore.projectedTasks(username);
    currentTask = projected.currentTask ?? resolveInFlightEnvironmentObjectiveFallback(ownStore, username, nowMs);
    parkedGoals = projected.parkedGoals.map(goal => ({
      goal,
      scope: resolveExecutionEmbodiedScope(ownStore, goal.executionId),
    }));
  } catch {
    currentTask = null;
    parkedGoals = [];
  } finally {
    ownStore?.close();
  }

  perUserProjectedTasksCache.set(username, {
    wallFetchedAtMs: Date.now(),
    simNowMs: nowMs,
    dbPath,
    dbStatSig: readStatSignature(dbPath),
    walStatSig: dbPath ? readStatSignature(`${dbPath}-wal`) : null,
    currentTask,
    parkedGoals,
  });
  return {
    currentTask,
    parkedGoals: parkedGoals
      .filter(entry => matchesEmbodiedScope(entry.scope, currentScope))
      .map(entry => entry.goal),
  };
}


export function detectActiveTtsSpeaking(username: string, nowMs: number): boolean {
  if (!username || username === 'anonymous') return false;
  const wallNowMs = Date.now();
  const cached = perUserTtsSpeakingCache.get(username);
  if (cached && wallNowMs - cached.wallFetchedAtMs < 400 && Math.abs(nowMs - cached.simNowMs) < 400) {
    return cached.speaking;
  }
  let speaking = false;
  try {
    const items = peekTTSQueue(username);
    speaking = items.some(
      item =>
        item.mode !== 'inner'
        && (
          (item.lease && item.lease.expiresAt > nowMs && item.lease.expiresAt - nowMs <= 60_000)
          || (nowMs >= item.timestamp && nowMs - item.timestamp < 8_000)
        ),
    );
  } catch {
    speaking = false;
  }
  perUserTtsSpeakingCache.set(username, {
    wallFetchedAtMs: wallNowMs,
    simNowMs: nowMs,
    speaking,
  });
  return speaking;
}

