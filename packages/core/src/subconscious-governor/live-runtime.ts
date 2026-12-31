/**
 * Authoritative 5 Hz (`200 ms`) Closed-Loop Live Evaluator for `SubconsciousCore` (`subconscious_core_v1`).
 *
 * Orchestrates:
 * 1. Multimodal `StateTokenSet` assembly (`token-bus.ts`)
 * 2. Stateful recurrent `SubconsciousGovernorSession` forward evaluation (`neural-kernel.ts`)
 * 3. Continuous `ForegroundMindState` affect evolution & cue-triggered desire recall (`foreground-mind.ts`)
 * 4. Non-blocking System-1 parallel social reflex & live objective modulation (`parallel-reflex.ts`)
 * 5. `SubconsciousSituationPacket` & `SalienceGovernorRecommendation` synthesis + Semi-Auto `[0..100%]` integration
 */

import fs from 'node:fs';
import {
  EMBODIED_LANE_BACKGROUND_OPERATIONS,
  evaluateAutonomyGovernorGate,
  evaluateDesirePursuitApprovalBoundary,
  hasExecutableOrReviewableActiveDesire,
  NON_STEERABLE_AUTONOMY_OPERATIONS,
  type AutonomyGovernorEvaluation,
  type SalienceGovernorRecommendation,
} from '../active-operator/governor.js';
import {
  isDesireStatus,
  recommendedOperationForStatus,
} from '../agency/lifecycle-policy.js';
import {
  extractObservationSalienceEvidence,
  extractSalienceObservationVector,
  type SalienceObservationVector,
  type SalienceTickInput,
} from '../active-operator/salience-features.js';
import type {
  LiveSalienceEvaluationResult,
  SalienceLiveEvidenceSummary,
  SemiSalienceAccumulationSnapshot,
} from '../active-operator/salience-live.js';
import { loadConfig as loadActiveOperatorConfig } from '../active-operator/state-persister.js';
import type { Desire } from '../agency/types.js';
import { getBufferPathForUser } from '../buffers/conversation-buffer.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import type { ExecutionStore } from '../durable-execution/store.js';
import { ENCRYPTED_EXTENSION } from '../security/encryption.js';
import {
  executeParallelReflexAndModulation,
  resetParallelReflexState,
  type ParallelReflexExecutionResult,
  type ResumedObjectiveIntention,
} from '../environment-interface/parallel-reflex.js';
import type { EnvironmentPerception } from '../environment-interface/perception.js';
import { getLatestEnvironmentObservation } from '../environment-interface/store.js';
import type { EnvironmentObservation } from '../environment-interface/types.js';
import type { PersonaCore } from '../auth/identity.js';
import {
  readRobotAutonomyActivity,
  type RobotAutonomyActivityRecord,
} from '../nodes/robot-operator/autonomy-activity-history.node.js';
import { DEFAULT_ROBOT_AUTONOMY_TASK_IDS } from '../nodes/robot-operator/autonomy-task-options.js';
import { readActiveQueueItems } from '../queue/queue-persister.js';
import type { AutonomyMode, QueuedTask, TaskInput } from '../queue/types.js';
import { getQueueManager } from '../queue/unified-queue-manager.js';
import { readRobotOperatorBodyConnection } from '../robot/robot-operator.js';
import { resolvePath } from '../storage/storage-client.js';
import {
  clearForegroundEnvironmentContext,
  consumeAutonomousEpisodeAffect,
  DAYDREAM_RESIDUE_MS,
  evolveHomeostaticAffect,
  observeEnvironmentInForegroundMind,
  OVERNIGHT_DREAM_RESIDUE_MS,
  readForegroundMindState,
  recordCueRecalledDesires,
  recordHumanPresenceInForegroundMind,
  recordParkedObjectiveInForegroundMind,
} from './foreground-mind.js';
import { deriveRobotPostureStance } from '../environment-interface/posture-intent.js';
import {
  getDefaultSubconsciousCoreModel,
  SubconsciousCoreModel,
  SubconsciousGovernorSession,
} from './neural-kernel.js';
import {
  assembleStateTokenSet,
  deriveHumanPresenceState,
  resetTokenBusSessionState,
} from './token-bus.js';
import {
  CANONICAL_AUTONOMY_OPERATIONS,
  CORTEX_ESCALATION_ACTIONS,
  type CanonicalAutonomyOperationId,
  type CortexEscalationAction,
  type CueRecalledDesire,
  type DriveChannelId,
  type ForegroundMindState,
  type ObjectiveModulationOutput,
  type ParallelReflexSocialOutput,
  type StateTokenSet,
  type SubconsciousHeadsOutput,
  type SubconsciousSituationPacket,
} from './types.js';

const ESCALATION_ACTION_TO_OP: Record<CortexEscalationAction, CanonicalAutonomyOperationId | null> = {
  hold_subconscious: null,
  escalate_embodied_loop: 'robot-autonomy-executor',
  dispatch_desire_agent: 'desire-agent',
  dispatch_reflector: 'reflector',
  dispatch_train_of_thought: 'train-of-thought',
  dispatch_dreamer: 'dreamer',
  dispatch_curiosity: 'curiosity',
  dispatch_mood: 'mood',
  dispatch_sleep: 'sleep-workflow',
};

const CUE_DESIRE_RECALL_THRESHOLD = 0.50;
const CUE_RECALL_RETENTION_MS = 15 * 60_000;
const AFFECT_DISK_PERSIST_INTERVAL_MS = 2_000;
const GATE_CACHE_TTL_MS = 2_000;

export interface EvaluateLiveSubconsciousParams {
  username: string;
  mode?: AutonomyMode;
  semiAssessmentMinutes?: number;
  modeUpdatedAt?: string;
  candidateTaskIds?: string[];
  sessionId?: string;
  bodyConnected?: boolean;
  observation?: EnvironmentObservation;
  perception?: EnvironmentPerception | null;
  activity?: RobotAutonomyActivityRecord[];
  queueItems?: QueuedTask[];
  store?: ExecutionStore;
  desires?: Desire[];
  persona?: PersonaCore | null;
  nowMs?: number;
  timeZone?: string;
  switchingMargin?: number;
  subconsciousModelDir?: string;
  dryRun?: boolean;
  triggerEmbeddingWarm?: boolean;
  enqueueWork?: (input: TaskInput) => Promise<QueuedTask>;
  signal?: AbortSignal;
}

export interface LiveSubconsciousEvaluationResult extends LiveSalienceEvaluationResult {
  tokens: StateTokenSet;
  heads: SubconsciousHeadsOutput;
  situation: SubconsciousSituationPacket;
  foregroundMind: ForegroundMindState;
  reflexResult: ParallelReflexExecutionResult | null;
  resumedObjective: ResumedObjectiveIntention['resumedObjective'] | null;
  cueRecalledDesires: CueRecalledDesire[];
}

interface CachedGateBundle {
  wallFetchedAtMs: number;
  simNowMs: number;
  candidateKey: string;
  queueSig: string;
  dbStatSig: string | null;
  walStatSig: string | null;
  convStatSig: string | null;
  robotStatSig: string | null;
  bodyEventTs: string;
  activity: RobotAutonomyActivityRecord[];
  gate: AutonomyGovernorEvaluation;
}

interface CachedCandidateIdsEntry {
  wallFetchedAtMs: number;
  simNowMs: number;
  ids: string[];
}

interface LiveSubconsciousUserState {
  session: SubconsciousGovernorSession;
  boundModel: SubconsciousCoreModel;
  lastMode?: AutonomyMode;
  lastModeUpdatedAt?: string;
  lastSemiTickAtMs: number;
  semiAccumulatedLevels: Record<string, number>;
  lastEscalationAtMs: number | null;
  lastCompletedEpisodeAtMs: number | null;
  lastAffectPersistAtMs: number;
  lastPersistedFacet: string;
  prevTickInput: SalienceTickInput | null;
  gateCache: CachedGateBundle | null;
  candidateIdsCache: CachedCandidateIdsEntry | null;
}

const liveSubconsciousStates = new Map<string, LiveSubconsciousUserState>();

function readStatSig(targetPath: string | null): string | null {
  if (!targetPath) return null;
  try {
    const st = fs.statSync(targetPath, { bigint: true, throwIfNoEntry: false })
      ?? fs.statSync(`${targetPath}${ENCRYPTED_EXTENSION}`, { bigint: true, throwIfNoEntry: false });
    if (!st) return 'missing';
    return `${st.dev}:${st.ino}:${st.mtimeNs}:${st.size}`;
  } catch {
    return null;
  }
}

function parseIsoMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function getOrCreateUserState(username: string, model: SubconsciousCoreModel): LiveSubconsciousUserState {
  const key = username.trim() || 'anonymous';
  const existing = liveSubconsciousStates.get(key);
  if (existing && existing.boundModel === model) {
    return existing;
  }
  const created: LiveSubconsciousUserState = {
    session: new SubconsciousGovernorSession(model),
    boundModel: model,
    lastSemiTickAtMs: 0,
    semiAccumulatedLevels: {},
    lastEscalationAtMs: null,
    lastCompletedEpisodeAtMs: null,
    lastAffectPersistAtMs: 0,
    lastPersistedFacet: '',
    prevTickInput: null,
    gateCache: null,
    candidateIdsCache: null,
  };
  liveSubconsciousStates.set(key, created);
  return created;
}

export function getLiveSubconsciousSession(
  username: string,
  modelDir?: string,
): SubconsciousGovernorSession | null {
  const model = getDefaultSubconsciousCoreModel(modelDir);
  if (!model) return null;
  return getOrCreateUserState(username, model).session;
}

export function resetLiveSubconsciousGovernorState(username?: string): void {
  if (username !== undefined) {
    const trimmed = username.trim() || 'anonymous';
    liveSubconsciousStates.delete(trimmed);
    resetTokenBusSessionState(trimmed);
    resetParallelReflexState(trimmed);
    clearForegroundEnvironmentContext(trimmed);
    return;
  }
  liveSubconsciousStates.clear();
  resetTokenBusSessionState();
  resetParallelReflexState();
  clearForegroundEnvironmentContext();
}

function computeQueueSignature(queueItems: QueuedTask[], username: string): string {
  if (queueItems.length === 0) return 'empty';
  const parts: string[] = [];
  for (const item of queueItems) {
    if (!['queued', 'leased', 'waiting'].includes(item.state)) continue;
    if (item.username === username || item.resource === 'local-llm' || item.input?.usesLLM === true) {
      parts.push(`${item.id}:${item.state}:${item.handler}:${item.input?.agentId ?? ''}`);
    }
  }
  return parts.join('|');
}

async function resolveCandidateTaskIdsCached(
  userState: LiveSubconsciousUserState,
  username: string,
  explicitIds: string[] | undefined,
  nowMs: number,
): Promise<string[]> {
  if (explicitIds && explicitIds.length > 0) {
    return explicitIds;
  }
  const wallNowMs = Date.now();
  const cached = userState.candidateIdsCache;
  if (
    cached
    && wallNowMs - cached.wallFetchedAtMs < GATE_CACHE_TTL_MS
    && Math.abs(nowMs - cached.simNowMs) < GATE_CACHE_TTL_MS
  ) {
    return cached.ids;
  }
  const { resolveControllerAdmissibleTaskIds } = await import('../nodes/robot-operator/task-catalog.node.js');
  const resolved = await resolveControllerAdmissibleTaskIds(
    username && username !== 'anonymous' ? username : undefined,
  );
  const ids = resolved.length > 0 ? resolved : [...DEFAULT_ROBOT_AUTONOMY_TASK_IDS];
  userState.candidateIdsCache = {
    wallFetchedAtMs: wallNowMs,
    simNowMs: nowMs,
    ids,
  };
  return ids;
}

async function evaluateGateAndActivityCached(params: {
  userState: LiveSubconsciousUserState;
  username: string;
  candidateIds: string[];
  observation: EnvironmentObservation | undefined;
  explicitActivity: RobotAutonomyActivityRecord[] | undefined;
  queueItems: QueuedTask[];
  explicitStore: ExecutionStore | undefined;
  nowMs: number;
}): Promise<{ gate: AutonomyGovernorEvaluation; activity: RobotAutonomyActivityRecord[] }> {
  const {
    userState,
    username,
    candidateIds,
    observation,
    explicitActivity,
    queueItems,
    explicitStore,
    nowMs,
  } = params;

  const candidateKey = candidateIds.join(',');
  const queueSig = computeQueueSignature(queueItems, username);
  const bodyEventTs = String(
    (observation?.state?.bodyEvent as Record<string, unknown> | undefined)?.timestamp ?? '',
  );

  let dbPath: string | null = null;
  let convPath: string | null = null;
  let robotPath: string | null = null;
  if (username && username !== 'anonymous') {
    const resolvedDb = resolvePath({
      username,
      category: 'state',
      subcategory: 'sessions',
      relativePath: 'executions.sqlite',
    });
    dbPath = resolvedDb.success && resolvedDb.path ? resolvedDb.path : null;
    try { convPath = getBufferPathForUser(username, 'conversation'); } catch { convPath = null; }
    try { robotPath = getBufferPathForUser(username, 'robot'); } catch { robotPath = null; }
  }

  const wallNowMs = Date.now();
  const cached = userState.gateCache;
  if (
    cached
    && explicitStore === undefined
    && explicitActivity === undefined
    && wallNowMs - cached.wallFetchedAtMs < GATE_CACHE_TTL_MS
    && Math.abs(nowMs - cached.simNowMs) < GATE_CACHE_TTL_MS
    && cached.candidateKey === candidateKey
    && cached.queueSig === queueSig
    && cached.bodyEventTs === bodyEventTs
  ) {
    const dbSig = readStatSig(dbPath);
    const walSig = dbPath ? readStatSig(`${dbPath}-wal`) : null;
    const convSig = readStatSig(convPath);
    const robotSig = readStatSig(robotPath);
    if (
      dbSig === cached.dbStatSig
      && walSig === cached.walStatSig
      && convSig === cached.convStatSig
      && robotSig === cached.robotStatSig
    ) {
      return {
        gate: {
          ...cached.gate,
          admittedTaskIds: [...cached.gate.admittedTaskIds],
          gatedOperations: { ...cached.gate.gatedOperations },
          inFlightOperationIds: [...cached.gate.inFlightOperationIds],
          activeExecutionIds: [...cached.gate.activeExecutionIds],
          steerableExecutionIds: [...cached.gate.steerableExecutionIds],
          saturatedOperationIds: [...cached.gate.saturatedOperationIds],
        },
        activity: cached.activity,
      };
    }
  }

  const dbPreSig = readStatSig(dbPath);
  const ownStore = explicitStore || !username || username === 'anonymous' || dbPreSig === 'missing'
    ? null
    : openExecutionStore(username);
  const store = explicitStore ?? ownStore ?? undefined;

  let activity: RobotAutonomyActivityRecord[] = explicitActivity ?? [];
  let gate: AutonomyGovernorEvaluation;
  try {
    if (explicitActivity === undefined && store && username && username !== 'anonymous') {
      try {
        const candidateSet = new Set(candidateIds);
        const historyWork = getQueueManager().getHistory();
        const work = [...queueItems, ...historyWork].filter(item =>
          item.username === username
          && (candidateSet.has(String(item.input?.agentId ?? ''))
            || candidateSet.has(String(item.metadata?.selectedAgent ?? ''))),
        );
        activity = await readRobotAutonomyActivity(store, username, work, 10, candidateIds);
      } catch {
        activity = [];
      }
    }

    gate = evaluateAutonomyGovernorGate({
      username,
      candidateTaskIds: candidateIds,
      observation,
      activity,
      queueItems,
      store,
      nowMs,
    });
  } finally {
    ownStore?.close();
  }

  if (explicitStore === undefined && explicitActivity === undefined) {
    userState.gateCache = {
      wallFetchedAtMs: Date.now(),
      simNowMs: nowMs,
      candidateKey,
      queueSig,
      dbStatSig: readStatSig(dbPath),
      walStatSig: dbPath ? readStatSig(`${dbPath}-wal`) : null,
      convStatSig: readStatSig(convPath),
      robotStatSig: readStatSig(robotPath),
      bodyEventTs,
      activity,
      gate: {
        ...gate,
        admittedTaskIds: [...gate.admittedTaskIds],
        gatedOperations: { ...gate.gatedOperations },
        inFlightOperationIds: [...gate.inFlightOperationIds],
        activeExecutionIds: [...gate.activeExecutionIds],
        steerableExecutionIds: [...gate.steerableExecutionIds],
        saturatedOperationIds: [...gate.saturatedOperationIds],
      },
    };
  }

  return { gate, activity };
}

function lookupRawOperationScore(
  opId: string,
  operationScores: Record<CanonicalAutonomyOperationId, number>,
): number {
  const direct = (operationScores as Record<string, number>)[opId];
  if (typeof direct === 'number' && Number.isFinite(direct)) return direct;
  if (opId === 'daydreamer') return operationScores.dreamer ?? 0;
  if (opId === 'inner-curiosity' || opId === 'curiosity-researcher') return operationScores.curiosity ?? 0;
  return 0;
}

function mappedDriveChannelScore(
  opId: string,
  driveScores: Record<DriveChannelId, number>,
  sleepWindowActive: boolean,
  allowDesirePursuitOnExecutor = true,
): number {
  switch (opId) {
    case 'robot-autonomy-executor':
      return Math.max(
        driveScores.social_engagement ?? 0,
        driveScores.spatial_exploration ?? 0,
        driveScores.object_inspection ?? 0,
        allowDesirePursuitOnExecutor ? (driveScores.desire_pursuit ?? 0) : 0,
      );
    case 'desire-agent':
      return Math.max(driveScores.desire_synthesis ?? 0, driveScores.desire_pursuit ?? 0);
    case 'reflector':
      return driveScores.reflection ?? 0;
    case 'train-of-thought':
      return driveScores.train_of_thought ?? 0;
    case 'dreamer':
    case 'daydreamer':
      return driveScores.daydream ?? 0;
    case 'curiosity':
    case 'inner-curiosity':
    case 'curiosity-researcher':
      return driveScores.curiosity_question ?? 0;
    case 'mood':
      return driveScores.mood_check ?? 0;
    case 'sleep-workflow':
      return sleepWindowActive ? (driveScores.sleep_consolidation ?? 0) : 0;
    default:
      return 0;
  }
}

function buildDryRunResumeIntention(
  modulation: ObjectiveModulationOutput,
  tokens: StateTokenSet,
  foregroundMind: ForegroundMindState,
): ResumedObjectiveIntention | null {
  if (modulation.action !== 'resume_parked_objective') return null;

  const parkedTokens = tokens.goalsDesiresObjectives.filter(t => t.kind === 'parked_objective');
  const byIndex = (
    typeof modulation.targetTokenIndex === 'number'
    && modulation.targetTokenIndex >= 0
    && modulation.targetTokenIndex < tokens.goalsDesiresObjectives.length
    && tokens.goalsDesiresObjectives[modulation.targetTokenIndex]?.kind === 'parked_objective'
  )
    ? tokens.goalsDesiresObjectives[modulation.targetTokenIndex]
    : undefined;

  const matched = byIndex
    ?? (modulation.targetObjectiveId
      ? parkedTokens.find(t => t.objectiveId === modulation.targetObjectiveId || t.id === modulation.targetObjectiveId)
      : undefined)
    ?? parkedTokens[0];

  if (matched) {
    const objectiveId = matched.objectiveId ?? matched.id;
    const executionId = matched.executionId ?? foregroundMind.parkedObjectiveSummary?.executionId ?? '';
    const objective = matched.title;
    const instruction = `Resume parked objective: ${objective}`;
    const reason = modulation.deltaSummary?.trim()
      || `Resuming unfinished parked objective (${objectiveId}).`;
    return {
      operationId: 'robot-autonomy-executor',
      instruction,
      reason,
      resumedObjective: {
        objectiveId,
        executionId,
        objective,
      },
    };
  }

  if (foregroundMind.parkedObjectiveSummary) {
    const p = foregroundMind.parkedObjectiveSummary;
    return {
      operationId: 'robot-autonomy-executor',
      instruction: `Resume parked objective: ${p.objective}`,
      reason: modulation.deltaSummary?.trim() || `Resuming unfinished parked objective (${p.objectiveId}).`,
      resumedObjective: {
        objectiveId: p.objectiveId,
        executionId: p.executionId,
        objective: p.objective,
      },
    };
  }

  return null;
}

export async function evaluateLiveSubconsciousGovernor(
  params: EvaluateLiveSubconsciousParams,
): Promise<LiveSubconsciousEvaluationResult> {
  const nowMs = params.nowMs ?? Date.now();
  const username = params.username.trim() || 'anonymous';
  const timeZone = params.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

  const model = getDefaultSubconsciousCoreModel(params.subconsciousModelDir);
  if (!model) {
    throw new Error('SubconsciousCore model bundle is unavailable');
  }

  const userState = getOrCreateUserState(username, model);
  const configuredMode = params.mode ?? loadActiveOperatorConfig().autonomyMode;

  if (
    (params.mode !== undefined && params.mode !== userState.lastMode)
    || (params.modeUpdatedAt !== undefined && params.modeUpdatedAt !== userState.lastModeUpdatedAt)
  ) {
    userState.lastMode = params.mode;
    userState.lastModeUpdatedAt = params.modeUpdatedAt;
    userState.semiAccumulatedLevels = {};
    userState.lastSemiTickAtMs = 0;
  }

  const candidateIds = await resolveCandidateTaskIdsCached(
    userState,
    username,
    params.candidateTaskIds,
    nowMs,
  );

  const bodyConn = typeof params.bodyConnected === 'boolean'
    ? {
        connected: params.bodyConnected,
        sessionId: params.sessionId ?? params.observation?.sessionId ?? null,
      }
    : readRobotOperatorBodyConnection(params.sessionId);
  const observation = params.observation ?? getLatestEnvironmentObservation(bodyConn.sessionId ?? undefined);

  let queueItems: QueuedTask[] = params.queueItems ?? [];
  if (params.queueItems === undefined) {
    try {
      const inMem = getQueueManager().getAllTasks();
      queueItems = inMem.length > 0 ? inMem : readActiveQueueItems();
    } catch {
      queueItems = [];
    }
  }

  const { gate, activity } = await evaluateGateAndActivityCached({
    userState,
    username,
    candidateIds,
    observation,
    explicitActivity: params.activity,
    queueItems,
    explicitStore: params.store,
    nowMs,
  });

  let latestCompletedEpisodeMs: number | null = null;
  for (const item of activity) {
    if (item.capabilityId === 'workflow.robot-autonomy-controller' || item.state !== 'completed') continue;
    const execs = Array.isArray((item.result as Record<string, unknown> | undefined)?.executions)
      ? ((item.result as Record<string, unknown>).executions as Array<Record<string, unknown>>)
      : [];
    const execUpdatedMs = execs.length > 0 ? parseIsoMs(execs[0]?.updatedAt) : null;
    const doneMs = execUpdatedMs ?? parseIsoMs(item.completedAt) ?? parseIsoMs(item.createdAt);
    if (doneMs !== null && doneMs <= nowMs + 5_000 && (latestCompletedEpisodeMs === null || doneMs > latestCompletedEpisodeMs)) {
      latestCompletedEpisodeMs = doneMs;
    }
  }
  if (userState.lastCompletedEpisodeAtMs === null) {
    userState.lastCompletedEpisodeAtMs = latestCompletedEpisodeMs ?? 0;
  } else if (
    !params.dryRun
    && username !== 'anonymous'
    && latestCompletedEpisodeMs !== null
    && latestCompletedEpisodeMs > userState.lastCompletedEpisodeAtMs
  ) {
    userState.lastCompletedEpisodeAtMs = latestCompletedEpisodeMs;
    userState.lastEscalationAtMs = Math.max(userState.lastEscalationAtMs ?? 0, latestCompletedEpisodeMs);
    consumeAutonomousEpisodeAffect(username, { persistToDisk: true });
    userState.lastAffectPersistAtMs = nowMs;
  }

  if (!params.dryRun && username !== 'anonymous' && observation) {
    observeEnvironmentInForegroundMind(username, observation, {
      sessionId: bodyConn.sessionId ?? null,
      nowMs,
      persistToDisk: false,
    });
  }

  // 1. Assemble multimodal StateTokenSet
  const tokens = await assembleStateTokenSet({
    username,
    nowMs,
    timeZone,
    mode: configuredMode,
    sessionId: bodyConn.sessionId ?? undefined,
    bodyConnected: bodyConn.connected,
    observation,
    perception: params.perception,
    store: params.store,
    queueItems,
    activity,
    desires: params.desires,
    persona: params.persona,
    lastEscalationAtMs: userState.lastEscalationAtMs,
    triggerEmbeddingWarm: params.triggerEmbeddingWarm,
  });

  // 2. Evaluate SubconsciousGovernorSession -> 5 parallel heads + raw escalation logits
  if (tokens.bodyAndCompute.dtSeconds > 900) {
    userState.session.reset();
  }
  const { heads, raw } = userState.boundModel.evaluate(tokens, userState.session.getState());

  // 3. Update ForegroundMindState (continuous homeostatic affect + cue-recalled desires)
  const obsEvidence = extractObservationSalienceEvidence(observation, bodyConn.connected, nowMs);
  const ad = heads.memoryResonance.affectDelta;
  const maxAbsAffectDelta = Math.max(
    Math.abs(ad.valence),
    Math.abs(ad.arousal),
    Math.abs(ad.socialWarmth),
    Math.abs(ad.curiosityDrive),
    Math.abs(ad.restlessness),
    Math.abs(ad.cognitiveLoad),
  );
  const shouldPersistAffect = !params.dryRun
    && username !== 'anonymous'
    && (
      userState.lastAffectPersistAtMs === 0
      || Math.abs(nowMs - userState.lastAffectPersistAtMs) >= AFFECT_DISK_PERSIST_INTERVAL_MS
      || userState.lastPersistedFacet !== tokens.personaAffect.activeFacet
      || maxAbsAffectDelta >= 0.08
    );

  const preAffectState = readForegroundMindState(username);
  const derivedPresence = deriveHumanPresenceState({
    username,
    foregroundMind: preAffectState,
    sceneEntities: tokens.sceneEntities,
    observation,
    nowMs,
  });
  if (!params.dryRun && username !== 'anonymous' && derivedPresence) {
    recordHumanPresenceInForegroundMind(username, derivedPresence, { persistToDisk: false });
  }
  const obsStateRec = observation?.state && typeof observation.state === 'object'
    ? (observation.state as Record<string, unknown>)
    : null;
  const obsBodyRec = obsStateRec?.body && typeof obsStateRec.body === 'object'
    ? (obsStateRec.body as Record<string, unknown>)
    : null;
  const obsImuRec = obsStateRec?.imu && typeof obsStateRec.imu === 'object'
    ? (obsStateRec.imu as Record<string, unknown>)
    : obsBodyRec;
  const outputsReleased = obsBodyRec?.outputs_released === true;
  const bodyStance = typeof obsBodyRec?.stance === 'string' && obsBodyRec.stance.trim()
    ? obsBodyRec.stance.trim().toLowerCase()
    : deriveRobotPostureStance(obsImuRec ?? null, outputsReleased);
  const rawLastAction = obsStateRec?.lastAction && typeof obsStateRec.lastAction === 'object'
    ? (obsStateRec.lastAction as Record<string, unknown>)
    : null;
  const lastMoveReceipt = (() => {
    if (rawLastAction && typeof rawLastAction.status === 'string' && rawLastAction.status.trim()) {
      const desc = typeof rawLastAction.description === 'string' && rawLastAction.description.trim()
        ? rawLastAction.description.trim()
        : (typeof rawLastAction.type === 'string' && rawLastAction.type.trim() ? rawLastAction.type.trim() : 'action');
      return `${desc} (${rawLastAction.status.trim()})`;
    }
    const latestOutcome = preAffectState.recentShortTermOutcomes?.[0];
    if (latestOutcome) {
      return `${latestOutcome.status} ("${latestOutcome.summary.slice(0, 64)}")`;
    }
    return null;
  })();
  const activeWorkForAffect = (
    (tokens.bodyAndCompute.scalars[24] ?? 0) >= 0.5
    || gate.inFlightOperationIds.length > 0
    || gate.activeExecutionIds.length > 0
    || tokens.bodyAndCompute.openUserRequest
    || tokens.bodyAndCompute.voiceActive
  );
  let foregroundMind = evolveHomeostaticAffect(
    username,
    heads.memoryResonance.affectDelta,
    tokens.bodyAndCompute.dtSeconds,
    tokens.personaAffect.activeFacet,
    {
      persistToDisk: shouldPersistAffect,
      bodyConnected: bodyConn.connected,
      activeWork: activeWorkForAffect,
    },
  );
  tokens.personaAffect.affect = { ...foregroundMind.affect };
  tokens.personaAffect.scalars[0] = foregroundMind.affect.valence;
  tokens.personaAffect.scalars[1] = foregroundMind.affect.arousal;
  tokens.personaAffect.scalars[2] = foregroundMind.affect.socialWarmth;
  tokens.personaAffect.scalars[3] = foregroundMind.affect.curiosityDrive;
  tokens.personaAffect.scalars[4] = foregroundMind.affect.restlessness;
  tokens.personaAffect.scalars[5] = foregroundMind.affect.cognitiveLoad;
  if (shouldPersistAffect) {
    userState.lastAffectPersistAtMs = nowMs;
    userState.lastPersistedFacet = tokens.personaAffect.activeFacet;
  }

  const activeGoalDesireIds = new Set(
    tokens.goalsDesiresObjectives
      .filter(g => g.kind === 'desire')
      .map(g => g.desireId ?? g.id),
  );

  const existingCueById = new Map<string, CueRecalledDesire>();
  for (const existing of foregroundMind.cueRecalledDesires) {
    if (!activeGoalDesireIds.has(existing.desireId)) continue;
    const recalledMs = parseIsoMs(existing.recalledAt);
    if (recalledMs !== null && Math.abs(nowMs - recalledMs) <= CUE_RECALL_RETENTION_MS) {
      existingCueById.set(existing.desireId, existing);
    }
  }

  const newlyRecalled: CueRecalledDesire[] = [];
  let cueRecallChanged = false;
  for (const res of heads.memoryResonance.desireResonanceScores) {
    if (res.score < CUE_DESIRE_RECALL_THRESHOLD) continue;
    const matchedGoalTok = tokens.goalsDesiresObjectives[res.tokenIndex]
      ?? tokens.goalsDesiresObjectives.find(g => g.desireId === res.desireId || g.id === res.desireId);
    const nextStatus = matchedGoalTok?.status || 'pending';
    const prior = existingCueById.get(res.desireId);
    if (
      !prior
      || prior.status !== nextStatus
      || Math.abs(prior.resonanceScore - res.score) >= 0.05
    ) {
      cueRecallChanged = true;
    }
    newlyRecalled.push({
      desireId: res.desireId,
      title: res.title,
      status: nextStatus,
      resonanceScore: res.score,
      cueSource: res.cueReason,
      recalledAt: prior ? prior.recalledAt : new Date(nowMs).toISOString(),
    });
  }

  const hasDeletedCachedCue = foregroundMind.cueRecalledDesires.some(
    existing => !activeGoalDesireIds.has(existing.desireId),
  );
  if (!params.dryRun && username !== 'anonymous') {
    if (
      foregroundMind.parkedObjectiveSummary !== null
      && tokens.goalsDesiresObjectives.every(g => g.kind !== 'parked_objective')
    ) {
      foregroundMind = recordParkedObjectiveInForegroundMind(username, null);
    }
    if (newlyRecalled.length > 0 && (cueRecallChanged || hasDeletedCachedCue)) {
      const retainedExisting = foregroundMind.cueRecalledDesires.filter(existing => {
        if (!activeGoalDesireIds.has(existing.desireId)) return false;
        if (newlyRecalled.some(n => n.desireId === existing.desireId)) return false;
        const recalledMs = parseIsoMs(existing.recalledAt);
        return recalledMs !== null && Math.abs(nowMs - recalledMs) <= CUE_RECALL_RETENTION_MS;
      });
      foregroundMind = recordCueRecalledDesires(username, [...newlyRecalled, ...retainedExisting]);
    } else if (
      newlyRecalled.length === 0
      && foregroundMind.cueRecalledDesires.length > 0
      && heads.memoryResonance.desireResonanceScores.every(res => res.score < 0.25)
    ) {
      foregroundMind = recordCueRecalledDesires(username, []);
    } else if (hasDeletedCachedCue) {
      const retainedExisting = foregroundMind.cueRecalledDesires.filter(existing => {
        if (!activeGoalDesireIds.has(existing.desireId)) return false;
        const recalledMs = parseIsoMs(existing.recalledAt);
        return recalledMs !== null && Math.abs(nowMs - recalledMs) <= CUE_RECALL_RETENTION_MS;
      });
      foregroundMind = recordCueRecalledDesires(username, retainedExisting);
    }
  }

  const activeCueRecalledDesires: CueRecalledDesire[] = newlyRecalled.length > 0
    ? newlyRecalled
    : foregroundMind.cueRecalledDesires.filter(d => {
        if (!activeGoalDesireIds.has(d.desireId)) return false;
        const recalledMs = parseIsoMs(d.recalledAt);
        return recalledMs !== null && nowMs - recalledMs >= -5_000 && nowMs - recalledMs <= CUE_RECALL_RETENTION_MS;
      });

  // 4. Execute non-blocking parallel System-1 reflex & objective modulation
  let reflexResult: ParallelReflexExecutionResult | null = null;
  if (
    !params.dryRun
    && username !== 'anonymous'
    && (configuredMode === 'full' || configuredMode === 'semi')
  ) {
    const effectiveReflex: ParallelReflexSocialOutput = configuredMode === 'full'
      ? heads.parallelReflex
      : { ...heads.parallelReflex, fastSocialSpeech: 'silent' };

    const targetReflexEntity = effectiveReflex.targetEntityIndex !== null
      ? tokens.sceneEntities[effectiveReflex.targetEntityIndex]
      : undefined;
    const hasSteerSensoryOrSocialDelta = Boolean(
      heads.objectiveModulation.deltaSummary
      || (effectiveReflex.targetPersonName && (
        Boolean(targetReflexEntity?.justAppeared)
        || effectiveReflex.fastSocialSpeech !== 'silent'
      ))
      || effectiveReflex.fastSocialSpeech !== 'silent'
      || effectiveReflex.motionModulation.attentiveYield
      || newlyRecalled.some(d => d.status === 'approved'),
    );
    const gatedObjectiveModulation: ObjectiveModulationOutput = (
      heads.objectiveModulation.action === 'steer_with_delta'
      && !hasSteerSensoryOrSocialDelta
    )
      ? { ...heads.objectiveModulation, action: 'maintain', deltaSummary: null }
      : heads.objectiveModulation;

    const effectiveModulation: ObjectiveModulationOutput = configuredMode === 'full'
      ? gatedObjectiveModulation
      : (gatedObjectiveModulation.action === 'steer_with_delta'
        || gatedObjectiveModulation.action === 'park_objective')
        ? gatedObjectiveModulation
        : { ...gatedObjectiveModulation, action: 'maintain' };

    if (
      effectiveReflex.faceExpression !== 'maintain'
      || effectiveReflex.fastSocialSpeech !== 'silent'
      || effectiveModulation.action !== 'maintain'
    ) {
      reflexResult = await executeParallelReflexAndModulation({
        username,
        sessionId: tokens.bodyAndCompute.sessionId,
        parallelReflex: effectiveReflex,
        objectiveModulation: effectiveModulation,
        stateTokens: tokens,
        cueDesireTitle: activeCueRecalledDesires.find(d => d.status === 'approved')?.title ?? null,
        personaName: tokens.personaAffect.personaName,
        activeFacet: tokens.personaAffect.activeFacet,
        affect: foregroundMind.affect,
        kokoroSpeaking: tokens.bodyAndCompute.speakingAloud,
        voiceActive: tokens.bodyAndCompute.voiceActive,
        nowMs,
        ...(params.signal ? { signal: params.signal } : {}),
        ...(params.enqueueWork ? { enqueueWork: params.enqueueWork } : {}),
      });

      if (
        reflexResult.speechQueued
        || reflexResult.speechDelivered
        || reflexResult.parkEventId !== null
        || reflexResult.resumeIntention !== null
      ) {
        foregroundMind = readForegroundMindState(username);
        // Invalidate gate cache when objective park/resume modified ExecutionStore
        if (reflexResult.parkEventId !== null || reflexResult.resumeIntention !== null) {
          userState.gateCache = null;
        }
      }
    }
  }

  const resolvedResumeIntention: ResumedObjectiveIntention | null = reflexResult?.resumeIntention
    ?? (params.dryRun ? buildDryRunResumeIntention(heads.objectiveModulation, tokens, foregroundMind) : null);

  // 5. Construct SubconsciousSituationPacket
  const dreamMs = foregroundMind.recentOvernightDream
    ? parseIsoMs(foregroundMind.recentOvernightDream.recordedAt)
    : null;
  const freshOvernightDream = (
    foregroundMind.recentOvernightDream
    && dreamMs !== null
    && nowMs - dreamMs >= -5_000
    && nowMs - dreamMs <= OVERNIGHT_DREAM_RESIDUE_MS
  )
    ? foregroundMind.recentOvernightDream
    : null;

  const daydreamMs = foregroundMind.recentDaydream
    ? parseIsoMs(foregroundMind.recentDaydream.recordedAt)
    : null;
  const freshDaydream = (
    foregroundMind.recentDaydream
    && daydreamMs !== null
    && nowMs - daydreamMs >= -5_000
    && nowMs - daydreamMs <= DAYDREAM_RESIDUE_MS
  )
    ? foregroundMind.recentDaydream
    : null;

  const recentDreamSummary = freshOvernightDream?.summary ?? null;
  const recentDaydreamSummary = freshDaydream
    ? (freshDaydream.desireSeed
        ? `${freshDaydream.summary} (seed: ${freshDaydream.desireSeed})`
        : freshDaydream.summary)
    : null;

  const visiblePeople = tokens.sceneEntities
    .filter(e => (e.scalars[0] ?? 0) >= 0.5 || Boolean(e.personName))
    .map(e => ({
      name: e.personName || 'unknown',
      relationship: e.relationship || 'unknown',
      bearingDeg: Number(e.bearingDeg.toFixed(1)),
      rangeMeters: e.rangeMeters,
    }));

  const salientEntities = tokens.sceneEntities
    .filter(e => (e.scalars[0] ?? 0) < 0.5 && !e.personName)
    .map(e => ({
      label: e.label,
      bearingDeg: Number(e.bearingDeg.toFixed(1)),
      rangeMeters: e.rangeMeters,
      novelty: Number((e.scalars[12] ?? 0).toFixed(3)),
    }));

  // 6. Map CortexEscalation + ResumeIntention + DriveSalience onto SalienceGovernorRecommendation
  const sleepWindowActive = (tokens.personaAffect.scalars[8] ?? 0) >= 0.5;
  const candidateSet = new Set(candidateIds);
  const allKnownOps = new Set<string>([...CANONICAL_AUTONOMY_OPERATIONS, ...candidateIds]);

  const embodiedAlreadyRunning = (
    gate.inFlightOperationIds.includes('robot-autonomy-executor')
    || (gate.activeExecutionIds.length > 0 && (reflexResult?.parkEventId ?? null) === null)
  );

  const reflectionMs = foregroundMind.recentReflection
    ? parseIsoMs(foregroundMind.recentReflection.recordedAt)
    : null;
  const hasUnreflectedDream = Boolean(
    freshOvernightDream
    && (reflectionMs === null || (dreamMs !== null && dreamMs > reflectionMs)),
  );
  const latestDesireAttemptMs = parseIsoMs(gate.latestDesireAttemptAt);
  const hasUnprocessedCueCatalyst = newlyRecalled.some(recalled => {
    if (!isDesireStatus(recalled.status) || recommendedOperationForStatus(recalled.status) === null) {
      return false;
    }
    const recalledMs = parseIsoMs(recalled.recalledAt);
    return recalledMs !== null && (latestDesireAttemptMs === null || recalledMs > latestDesireAttemptMs);
  });
  const hasUnprocessedDaydreamCatalyst = Boolean(
    freshDaydream
    && (Boolean(freshDaydream.desireSeed) || tokens.streamMemories.some(m => m.sourceKind === 'daydream' && (m.scalars[11] ?? 0) >= 0.5))
    && (latestDesireAttemptMs === null || (daydreamMs !== null && daydreamMs > latestDesireAttemptMs)),
  );
  const hasFreshDesireCatalyst = hasUnprocessedCueCatalyst || hasUnprocessedDaydreamCatalyst;

  // Release saturated gate if fresh subconscious dream/daydream/cue catalyst arrived
  const effectiveGatedOperations = { ...gate.gatedOperations };
  if (effectiveGatedOperations.reflector === 'saturated_unchanged_evidence' && hasUnreflectedDream) {
    delete effectiveGatedOperations.reflector;
    if (candidateSet.has('reflector') && !gate.admittedTaskIds.includes('reflector')) {
      gate.admittedTaskIds.push('reflector');
    }
  }
  if (effectiveGatedOperations['desire-agent'] === 'saturated_unchanged_evidence' && hasFreshDesireCatalyst) {
    delete effectiveGatedOperations['desire-agent'];
    if (candidateSet.has('desire-agent') && !gate.admittedTaskIds.includes('desire-agent')) {
      gate.admittedTaskIds.push('desire-agent');
    }
  }
  const holdEmbodiedLane = embodiedAlreadyRunning && heads.objectiveModulation.action !== 'stop_or_replan';
  if (holdEmbodiedLane) {
    if (!('robot-autonomy-executor' in effectiveGatedOperations)) {
      effectiveGatedOperations['robot-autonomy-executor'] = 'in_flight';
    }
    for (const opId of candidateIds) {
      if (EMBODIED_LANE_BACKGROUND_OPERATIONS.has(opId) && !(opId in effectiveGatedOperations)) {
        effectiveGatedOperations[opId] = 'embodied_lane_active';
      }
    }
    gate.admittedTaskIds = gate.admittedTaskIds.filter(id => !(id in effectiveGatedOperations));
  } else if (reflexResult?.parkEventId !== null && reflexResult?.parkEventId !== undefined) {
    for (const [opId, reason] of Object.entries(effectiveGatedOperations)) {
      if (reason === 'embodied_lane_active') {
        delete effectiveGatedOperations[opId];
        if (candidateSet.has(opId) && !gate.admittedTaskIds.includes(opId)) {
          gate.admittedTaskIds.push(opId);
        }
      }
    }
  }
  gate.gatedOperations = effectiveGatedOperations;

  const activeDesireSummaries = tokens.goalsDesiresObjectives
    .filter(g => g.kind === 'desire')
    .map(g => ({ id: g.desireId ?? g.id, status: g.status }));
  const hasExecutableOrReviewable = hasExecutableOrReviewableActiveDesire(
    activeDesireSummaries,
    activeCueRecalledDesires,
  );
  const awakeDesireAgentDeferred = bodyConn.connected && !sleepWindowActive && !hasExecutableOrReviewable;

  const operationScores: Record<string, number> = {};
  for (const opId of allKnownOps) {
    if (opId === 'sleep-workflow' && !sleepWindowActive) {
      operationScores[opId] = 0;
      continue;
    }
    if (opId === 'desire-agent' && awakeDesireAgentDeferred) {
      operationScores[opId] = 0;
      continue;
    }
    if (opId in effectiveGatedOperations) {
      operationScores[opId] = 0;
      continue;
    }
    if (NON_STEERABLE_AUTONOMY_OPERATIONS.has(opId) && gate.inFlightOperationIds.includes(opId)) {
      operationScores[opId] = 0;
      continue;
    }
    const raw = lookupRawOperationScore(opId, heads.driveSalience.operationScores);
    operationScores[opId] = Math.round(Math.max(0, Math.min(100, raw)) * 10) / 10;
  }

  const latestHumanStream = [...tokens.streamMemories].reverse().find(m => m.sourceKind === 'human_turn');
  const secSinceHuman = latestHumanStream ? latestHumanStream.ageSeconds : null;

  const mapCanonicalOpToCandidate = (op: CanonicalAutonomyOperationId | null): string | null => {
    if (!op) return null;
    if (op === 'desire-agent' && awakeDesireAgentDeferred) return null;
    if (op === 'curiosity') {
      if (candidateSet.has('curiosity') && candidateSet.has('inner-curiosity')) {
        if ('curiosity' in effectiveGatedOperations && !('inner-curiosity' in effectiveGatedOperations)) {
          return 'inner-curiosity';
        }
        const ownerPresent = (tokens.personaAffect.scalars[14] ?? 0) >= 0.5;
        if (!ownerPresent && (secSinceHuman ?? 999) < 180 && !('inner-curiosity' in effectiveGatedOperations)) {
          return 'inner-curiosity';
        }
        return 'curiosity';
      }
      if (candidateSet.has('curiosity')) return 'curiosity';
      if (candidateSet.has('inner-curiosity')) return 'inner-curiosity';
      return null;
    }
    if (candidateSet.has(op)) return op;
    if (op === 'dreamer' && candidateSet.has('daydreamer')) return 'daydreamer';
    if (
      op === 'robot-autonomy-executor'
      && !bodyConn.connected
      && newlyRecalled.some(r => isDesireStatus(r.status) && recommendedOperationForStatus(r.status) !== null)
      && candidateSet.has('desire-agent')
    ) {
      return 'desire-agent';
    }
    return null;
  };

  let escalatedOpId: string | null = mapCanonicalOpToCandidate(heads.cortexEscalation.selectedOperationId);
  let effectiveEscalationConfidence = heads.cortexEscalation.confidence;
  let effectiveEscalationAction: CortexEscalationAction = heads.cortexEscalation.action;

  const escTargetTok = (
    typeof heads.cortexEscalation.targetTokenIndex === 'number'
    && heads.cortexEscalation.targetTokenIndex >= 0
    && heads.cortexEscalation.targetTokenIndex < tokens.goalsDesiresObjectives.length
  )
    ? tokens.goalsDesiresObjectives[heads.cortexEscalation.targetTokenIndex]
    : undefined;
  const desirePursuitBoundary = evaluateDesirePursuitApprovalBoundary({
    selectedOperationId: escalatedOpId,
    dominantDrive: heads.driveSalience.dominantDrive,
    driveScores: heads.driveSalience.driveScores,
    reason: heads.cortexEscalation.reason,
    cueRecalledDesires: activeCueRecalledDesires,
    activeDesires: activeDesireSummaries,
    targetDesireStatus: escTargetTok?.kind === 'desire' ? escTargetTok.status : null,
    hasResumedObjective: heads.objectiveModulation.action === 'resume_parked_objective' && resolvedResumeIntention !== null,
    bodyConnected: bodyConn.connected,
    sleepWindowActive,
    candidateTaskIds: candidateIds,
    gatedOperations: effectiveGatedOperations,
  });

  if (desirePursuitBoundary.blockedEmbodiedDesirePursuit) {
    operationScores['robot-autonomy-executor'] = 0;
    if (desirePursuitBoundary.rerouteOperationId === 'desire-agent' && !awakeDesireAgentDeferred) {
      escalatedOpId = 'desire-agent';
      effectiveEscalationAction = 'dispatch_desire_agent';
    } else {
      escalatedOpId = null;
    }
  }

  // If the unmasked top escalation targets a disabled, gated, deferred-downtime, or unapproved-desire-pursuit agent,
  // evaluate masked escalation probabilities over `{ hold_subconscious } U { admissible enabled candidates }`.
  if (
    heads.cortexEscalation.action !== 'hold_subconscious'
    && (
      !escalatedOpId
      || escalatedOpId in effectiveGatedOperations
      || (escalatedOpId === 'sleep-workflow' && !sleepWindowActive)
      || (escalatedOpId === 'desire-agent' && awakeDesireAgentDeferred)
    )
  ) {
    const holdLogit = raw.escalationLogits[0] ?? 0;
    let bestAdmissibleIdx = 0;
    let bestAdmissibleLogit = holdLogit;
    let bestAdmissibleOp: string | null = null;

    const blockEmbodiedInMaskedFallback = Boolean(
      (
        desirePursuitBoundary.isDesirePursuit
        || heads.cortexEscalation.action === 'dispatch_desire_agent'
        || heads.driveSalience.dominantDrive === 'desire_synthesis'
      )
      && !desirePursuitBoundary.hasApprovedDesire
      && !(heads.objectiveModulation.action === 'resume_parked_objective' && resolvedResumeIntention !== null),
    );
    for (let i = 1; i < CORTEX_ESCALATION_ACTIONS.length; i += 1) {
      const act = CORTEX_ESCALATION_ACTIONS[i]!;
      const mappedOp = mapCanonicalOpToCandidate(ESCALATION_ACTION_TO_OP[act]);
      if (!mappedOp) continue;
      if (mappedOp in effectiveGatedOperations) continue;
      if (mappedOp === 'sleep-workflow' && !sleepWindowActive) continue;
      if (mappedOp === 'desire-agent' && awakeDesireAgentDeferred) continue;
      if (blockEmbodiedInMaskedFallback && mappedOp === 'robot-autonomy-executor') continue;
      if (
        desirePursuitBoundary.blockedEmbodiedDesirePursuit
        && mappedOp === 'desire-agent'
        && !desirePursuitBoundary.hasEligibleUnapprovedLifecycleDesire
      ) {
        continue;
      }
      const logit = raw.escalationLogits[i] ?? -100;
      if (logit > bestAdmissibleLogit) {
        bestAdmissibleLogit = logit;
        bestAdmissibleIdx = i;
        bestAdmissibleOp = mappedOp;
      }
    }

    if (bestAdmissibleIdx > 0 && bestAdmissibleOp) {
      escalatedOpId = bestAdmissibleOp;
      effectiveEscalationAction = CORTEX_ESCALATION_ACTIONS[bestAdmissibleIdx]!;
      const diff = Math.min(40, Math.max(-40, bestAdmissibleLogit - holdLogit));
      effectiveEscalationConfidence = 1 / (1 + Math.exp(-diff));
    } else {
      escalatedOpId = null;
      effectiveEscalationAction = 'hold_subconscious';
    }
  }

  if (
    effectiveEscalationAction !== 'hold_subconscious'
    && escalatedOpId
    && !(escalatedOpId in effectiveGatedOperations)
    && (escalatedOpId !== 'sleep-workflow' || sleepWindowActive)
    && (escalatedOpId !== 'desire-agent' || !awakeDesireAgentDeferred)
  ) {
    const escBoost = Math.round(
      Math.max(effectiveEscalationConfidence, heads.cortexEscalation.expectedValueOfControl) * 1000,
    ) / 10;
    operationScores[escalatedOpId] = Math.max(operationScores[escalatedOpId] ?? 0, escBoost);
  }

  const blockedByHumanOrLlm = Boolean(
    tokens.bodyAndCompute.openUserRequest
    || tokens.bodyAndCompute.voiceActive
    || tokens.bodyAndCompute.llm9bBusy,
  );
  const hasActiveWork = embodiedAlreadyRunning || gate.inFlightOperationIds.length > 0;

  let action: 'continue' | 'stay_available' | 'propose_switch' = hasActiveWork ? 'continue' : 'stay_available';
  let selectedOperationId: string | null = null;
  let resumedObjective: ResumedObjectiveIntention['resumedObjective'] | null = null;
  let recommendationInstruction: string | undefined;
  let recommendationReason = (
    desirePursuitBoundary.blockedEmbodiedDesirePursuit
    && effectiveEscalationAction === 'hold_subconscious'
  )
    ? 'Holding embodied desire pursuit: no approved desire is eligible for embodied execution'
    : heads.cortexEscalation.reason;

  if (configuredMode === 'reactive') {
    action = 'stay_available';
    selectedOperationId = null;
    recommendationReason = 'Reactive mode: autonomous dispatch disabled';
  } else if (tokens.bodyAndCompute.openUserRequest || tokens.bodyAndCompute.voiceActive) {
    action = 'stay_available';
    selectedOperationId = null;
    recommendationReason = reflexResult?.parkEventId
      ? `Parked active objective for incoming human turn (${heads.objectiveModulation.deltaSummary ?? 'user request'})`
      : 'Holding autonomous dispatch while human turn or voice input is active';
  } else if (tokens.bodyAndCompute.llm9bBusy) {
    action = hasActiveWork ? 'continue' : 'stay_available';
    selectedOperationId = null;
    recommendationReason = 'Holding Cortex escalation while 9B reasoning lane is busy';
  } else if (holdEmbodiedLane) {
    action = 'continue';
    selectedOperationId = null;
    recommendationReason = 'Holding background Cortex escalation while active embodied Environment Mode execution owns the 9B lane';
  } else if (
    heads.objectiveModulation.action === 'resume_parked_objective'
    && resolvedResumeIntention !== null
    && !blockedByHumanOrLlm
    && candidateSet.has('robot-autonomy-executor')
    && !embodiedAlreadyRunning
    && !('robot-autonomy-executor' in effectiveGatedOperations)
  ) {
    action = 'propose_switch';
    selectedOperationId = 'robot-autonomy-executor';
    resumedObjective = resolvedResumeIntention.resumedObjective;
    recommendationInstruction = resolvedResumeIntention.instruction;
    recommendationReason = resolvedResumeIntention.reason;
    const resumeScore = Math.max(
      operationScores['robot-autonomy-executor'] ?? 0,
      Math.round(heads.objectiveModulation.confidence * 1000) / 10,
      85,
    );
    operationScores['robot-autonomy-executor'] = Math.min(100, resumeScore);
    userState.lastEscalationAtMs = nowMs;
  } else if (
    effectiveEscalationAction !== 'hold_subconscious'
    && escalatedOpId !== null
    && candidateSet.has(escalatedOpId)
    && !(escalatedOpId in effectiveGatedOperations)
    && (operationScores[escalatedOpId] ?? 0) > 0
  ) {
    action = 'propose_switch';
    selectedOperationId = escalatedOpId;
    recommendationReason = effectiveEscalationAction === heads.cortexEscalation.action
      ? heads.cortexEscalation.reason
      : `SubconsciousCore ${effectiveEscalationAction} (conf=${(effectiveEscalationConfidence * 100).toFixed(1)}%, EVC=${heads.cortexEscalation.expectedValueOfControl.toFixed(2)}, drive=${heads.driveSalience.dominantDrive})`;
    userState.lastEscalationAtMs = nowMs;
  }

  const holdConfidencePct = Math.round(
    Math.max(0, Math.min(1, 1 - heads.cortexEscalation.expectedValueOfControl)) * 1000,
  ) / 10;
  const continueScore = action === 'continue'
    ? Math.max(50, holdConfidencePct)
    : action === 'propose_switch'
      ? Math.round((1 - heads.cortexEscalation.confidence) * 500) / 10
      : 0;
  const stayAvailableScore = action === 'stay_available'
    ? Math.max(50, holdConfidencePct)
    : action === 'propose_switch'
      ? Math.round((1 - heads.cortexEscalation.confidence) * 500) / 10
      : Math.round(heads.cortexEscalation.expectedValueOfControl * 300) / 10;

  const situation: SubconsciousSituationPacket = {
    evaluatedAt: heads.evaluatedAt,
    escalationAction: effectiveEscalationAction,
    reason: recommendationReason,
    activeInnerThread: foregroundMind.activeInnerThread || heads.memoryResonance.foregroundFocusSummary,
    affect: { ...foregroundMind.affect },
    activeFacet: foregroundMind.activeFacet,
    visiblePeople,
    salientEntities,
    cueRecalledDesires: activeCueRecalledDesires.map(d => ({ ...d })),
    recentDreamSummary,
    recentDaydreamSummary,
    parkedObjective: foregroundMind.parkedObjectiveSummary ? { ...foregroundMind.parkedObjectiveSummary } : null,
    ...(foregroundMind.environmentContext ? { environmentContext: { ...foregroundMind.environmentContext } } : {}),
    ...((foregroundMind.humanPresence ?? derivedPresence)
      ? { humanPresence: { ...(foregroundMind.humanPresence ?? derivedPresence)! } }
      : {}),
    bodyStance,
    ...(lastMoveReceipt ? { lastMoveReceipt } : {}),
  };

  const salience: SalienceGovernorRecommendation = {
    policyId: heads.policyId,
    action,
    continueScore,
    stayAvailableScore,
    selectedOperationId,
    operationScores,
    reason: recommendationReason,
    ...(recommendationInstruction ? { instruction: recommendationInstruction } : {}),
    subconsciousHeads: heads,
    subconsciousSituation: situation,
    resumedObjective,
    cueRecalledDesires: activeCueRecalledDesires.map(d => ({ ...d })),
    driveScores: { ...heads.driveSalience.driveScores },
    parallelReflexResult: reflexResult,
  };
  gate.salience = salience;

  // Build compatible SalienceLiveEvidenceSummary & SalienceObservationVector
  const topCueAsDesire = activeCueRecalledDesires[0]
    ? {
        id: activeCueRecalledDesires[0].desireId,
        title: activeCueRecalledDesires[0].title,
        status: activeCueRecalledDesires[0].status,
        strength: activeCueRecalledDesires[0].resonanceScore,
      }
    : null;
  const topGoalDesireTok = tokens.goalsDesiresObjectives.find(g => g.kind === 'desire');
  const topDesire = topCueAsDesire
    ?? (topGoalDesireTok
      ? {
          id: topGoalDesireTok.desireId ?? topGoalDesireTok.id,
          title: topGoalDesireTok.title,
          status: topGoalDesireTok.status,
          strength: topGoalDesireTok.strength,
        }
      : null);

  const matchedPersonNames = visiblePeople
    .map(p => p.name)
    .filter(n => Boolean(n) && n !== 'unknown');
  if (matchedPersonNames.length === 0 && obsEvidence.matchedPersonNames.length > 0) {
    matchedPersonNames.push(...obsEvidence.matchedPersonNames);
  }

  const evidenceSummary: SalienceLiveEvidenceSummary = {
    matchedPersonNames,
    visibleObjectLabels: salientEntities.length > 0
      ? salientEntities.map(e => e.label)
      : obsEvidence.visibleObjectLabels,
    topAffordance: obsEvidence.topAffordance,
    unexploredSectors: obsEvidence.unexploredSectors,
    topDesire,
    activeFacet: foregroundMind.activeFacet || null,
    openUserRequest: tokens.bodyAndCompute.openUserRequest,
    lastUserMessage: latestHumanStream?.text ?? null,
    secondsStationary: obsEvidence.bodyFields.secondsStationary ?? null,
    secondsSinceHumanTurn: secSinceHuman,
    recentFailureCount: Math.round((tokens.bodyAndCompute.scalars[28] ?? 0) * 3),
  };

  const innerStreamToks = tokens.streamMemories.filter(
    m => m.sourceKind === 'reflection' || m.sourceKind === 'thought' || m.sourceKind === 'daydream' || m.sourceKind === 'overnight_dream',
  );
  let computedInnerRumination: number | null = null;
  if (innerStreamToks.length >= 1) {
    if (innerStreamToks.length === 1) {
      computedInnerRumination = 0.05;
    } else {
      const latestEmb = innerStreamToks[innerStreamToks.length - 1]!.semanticEmbedding;
      let maxSim = 0;
      for (let i = 0; i < innerStreamToks.length - 1; i += 1) {
        const prevEmb = innerStreamToks[i]!.semanticEmbedding;
        let dot = 0;
        for (let d = 0; d < latestEmb.length; d += 1) dot += (latestEmb[d] ?? 0) * (prevEmb[d] ?? 0);
        if (dot > maxSim) maxSim = dot;
      }
      computedInnerRumination = Math.max(0, Math.min(1, maxSim));
    }
  }

  const latestHumanAbsMs = secSinceHuman !== null ? nowMs - secSinceHuman * 1000 : 0;
  const recentNonCancelledActivity = activity.filter(rec => {
    if (rec.state === 'cancelled') return false;
    const ts = parseIsoMs(rec.result?.updatedAt ?? rec.completedAt ?? rec.createdAt);
    if (ts === null || nowMs - ts > 15 * 60_000) return false;
    if (latestHumanAbsMs > 0 && ts < latestHumanAbsMs) return false;
    return true;
  });
  let consecutiveSameOp = 0;
  if (recentNonCancelledActivity.length > 0) {
    const headOp = recentNonCancelledActivity[0]!.capabilityId;
    for (const rec of recentNonCancelledActivity) {
      if (rec.capabilityId === headOp) consecutiveSameOp += 1;
      else break;
    }
  }
  const latestExecRec = activity.find(
    rec => rec.capabilityId === 'robot-autonomy-executor' && rec.state !== 'cancelled',
  );
  const latestExecMs = latestExecRec
    ? parseIsoMs(latestExecRec.result?.updatedAt ?? latestExecRec.completedAt ?? latestExecRec.createdAt)
    : null;
  const secSinceExecRun = latestExecMs !== null && nowMs >= latestExecMs
    ? (nowMs - latestExecMs) / 1000
    : null;

  const tickInput: SalienceTickInput = {
    timestampMs: nowMs,
    timeZone,
    secondsSinceHumanTurn: secSinceHuman,
    ...obsEvidence.bodyFields,
    ...(computedInnerRumination !== null ? { innerRuminationScore: computedInnerRumination } : {}),
    consecutiveSameOperation: consecutiveSameOp,
    lastModelLatencySec: Number(((tokens.bodyAndCompute.scalars[27] ?? 0) * 30).toFixed(3)),
    ...(secSinceExecRun !== null ? { secondsSinceExecutorRun: secSinceExecRun } : {}),
    openUserRequest: tokens.bodyAndCompute.openUserRequest,
    activeEmbodiedExecution: embodiedAlreadyRunning,
    activeExecutionSteerable: gate.steerableExecutionIds.length > 0,
    localLlmInFlightCount: gate.localLlmInFlightCount,
    autonomousInFlightCount: gate.autonomousInFlightCount + gate.activeExecutionIds.length,
    sleepWindowEligible: sleepWindowActive,
  };
  const vector: SalienceObservationVector = extractSalienceObservationVector(
    tickInput,
    userState.prevTickInput,
    tokens.bodyAndCompute.dtSeconds,
  );
  userState.prevTickInput = tickInput;

  // Semi-Auto [0..100%] continuous drive integrator (scaled smoothly by dtSeconds & semiAssessmentMinutes)
  let semiAccumulation: SemiSalienceAccumulationSnapshot | undefined;
  if (configuredMode === 'semi') {
    const semiDtSec = userState.lastSemiTickAtMs > 0
      ? Math.min(3600, Math.max(0, (nowMs - userState.lastSemiTickAtMs) / 1000))
      : 0;
    userState.lastSemiTickAtMs = nowMs;

    const horizonSec = Math.max(1, (params.semiAssessmentMinutes ?? 5) * 60);
    const holdForLiveSpeech = tokens.bodyAndCompute.openUserRequest || tokens.bodyAndCompute.voiceActive;
    const nextLevels: Record<string, number> = {};
    const candidatesAtHundred: string[] = [];

    for (const opId of candidateIds) {
      const prevLevel = userState.semiAccumulatedLevels[opId] ?? 0;
      if (
        opId in effectiveGatedOperations
        || (opId === 'sleep-workflow' && !sleepWindowActive)
        || (opId === 'desire-agent' && awakeDesireAgentDeferred)
      ) {
        nextLevels[opId] = effectiveGatedOperations[opId] === 'in_flight' ? 0 : prevLevel;
        continue;
      }
      if (holdForLiveSpeech || semiDtSec <= 0) {
        nextLevels[opId] = prevLevel;
        continue;
      }
      const driveSignal = Math.max(
        0,
        operationScores[opId] ?? 0,
        mappedDriveChannelScore(opId, heads.driveSalience.driveScores, sleepWindowActive, desirePursuitBoundary.hasApprovedDesire),
      );
      const advanced = Math.max(0, Math.min(100, prevLevel + (driveSignal / horizonSec) * semiDtSec));
      nextLevels[opId] = advanced;
      if (advanced >= 99.95) {
        candidatesAtHundred.push(opId);
      }
    }

    candidatesAtHundred.sort((a, b) => {
      const scoreB = Math.max(
        operationScores[b] ?? 0,
        mappedDriveChannelScore(b, heads.driveSalience.driveScores, sleepWindowActive, desirePursuitBoundary.hasApprovedDesire),
      );
      const scoreA = Math.max(
        operationScores[a] ?? 0,
        mappedDriveChannelScore(a, heads.driveSalience.driveScores, sleepWindowActive, desirePursuitBoundary.hasApprovedDesire),
      );
      return scoreB - scoreA;
    });

    const winner = candidatesAtHundred[0] ?? null;
    const triggeredOperationIds = winner ? [winner] : [];
    const levelsBeforeReset: Record<string, number> = {};
    const levelsAfterReset: Record<string, number> = {};

    for (const opId of candidateIds) {
      const val = nextLevels[opId] ?? 0;
      if (winner && opId === winner) {
        levelsBeforeReset[opId] = 100;
        levelsAfterReset[opId] = 0;
        userState.semiAccumulatedLevels[opId] = 0;
      } else if (winner && candidatesAtHundred.includes(opId)) {
        levelsBeforeReset[opId] = 99;
        levelsAfterReset[opId] = 99;
        userState.semiAccumulatedLevels[opId] = 99;
      } else {
        const rounded = Math.min(99.9, Math.round(val * 10) / 10);
        levelsBeforeReset[opId] = rounded;
        levelsAfterReset[opId] = rounded;
        userState.semiAccumulatedLevels[opId] = val;
      }
    }

    semiAccumulation = {
      levelsBeforeReset,
      levelsAfterReset,
      triggeredOperationIds,
    };
  }

  return {
    gate,
    salience,
    vector,
    evidenceSummary,
    ...(semiAccumulation ? { semiAccumulation } : {}),
    tokens,
    heads,
    situation,
    foregroundMind,
    reflexResult,
    resumedObjective,
    cueRecalledDesires: activeCueRecalledDesires,
  };
}
