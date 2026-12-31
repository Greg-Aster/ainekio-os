/**
 * Multimodal `StateTokenSet` Assembler (`SubconsciousCore` Input Token Bus)
 *
 * Projects all live companion streams — Body Control object/person tracks & SFace
 * identities, depth/IMU/joint/battery telemetry, SpatialCuriosity sectors,
 * Persona & homeostatic affect, standing goals, active & dormant Agency desires,
 * active & parked Durable Execution objectives, conversation & inner buffers,
 * and `ForegroundMindState` — into the 5 typed token groups of `StateTokenSet`
 * with zero semantic loss and `< 1 ms` CPU latency on warm ticks.
 */

import type { Desire } from '../agency/types.js';
import type { ExecutionStore } from '../durable-execution/store.js';
import type { ExecutionObjective } from '../durable-execution/types.js';
import { currentEnvironmentPerception, type EnvironmentPerception } from '../environment-interface/perception.js';
import { getEnvironmentPerception, getLatestEnvironmentObservation } from '../environment-interface/store.js';
import type { EnvironmentObservation } from '../environment-interface/types.js';
import type { PersonaCore } from '../auth/identity.js';
import type { RobotAutonomyActivityRecord } from '../nodes/robot-operator/autonomy-activity-history.node.js';
import { readActiveQueueItems } from '../queue/queue-persister.js';
import type { AutonomyMode, QueuedTask } from '../queue/types.js';
import { getQueueManager } from '../queue/unified-queue-manager.js';
import { readRobotOperatorBodyConnection } from '../robot/robot-operator.js';
import type { SleepConfig } from '../settings/sleep-config.js';
import {
  DEFAULT_SOCIAL_GREETING_COOLDOWN_MS,
  type EmbodiedExecutionScope,
  matchesEmbodiedScope,
  readForegroundMindState,
  resolveExecutionEmbodiedScope,
  resolveObservationRobotId,
} from './foreground-mind.js';
import {
  SUBCONSCIOUS_CONTRACT_VERSION,
  type ForegroundMindState,
  type StateTokenSet,
} from './types.js';
import {
  asObj,
  deriveHumanPresenceState,
  parseTsMs,
  resetTokenBusSessionState,
  sessionRuntimeStates,
  type EntityTrackHistory,
} from './token-bus-cache.js';
import {
  getCachedPersonaAndHints,
  loadBuffersCached,
  loadDesiresCached,
  loadProjectedTasksCached,
  resolveInFlightEnvironmentObjectiveFallback,
  resolveOwnerIdentityHints,
} from './token-bus-loaders.js';
import { assembleSceneEntityTokens } from './token-bus-scene.js';
import {
  assembleBodyAndComputeToken,
  assemblePersonaAffectToken,
} from './token-bus-body-affect.js';
import { assembleStreamMemoryTokens } from './token-bus-stream.js';
import { assembleGoalDesireObjectiveTokens } from './token-bus-goals.js';

export { deriveHumanPresenceState, resetTokenBusSessionState };

export interface AssembleStateTokenSetParams {
  username: string;
  nowMs?: number;
  timeZone?: string;
  mode?: AutonomyMode;
  sessionId?: string;
  bodyConnected?: boolean;
  observation?: EnvironmentObservation | null;
  perception?: EnvironmentPerception | null;
  store?: ExecutionStore | null;
  queueItems?: QueuedTask[];
  activity?: RobotAutonomyActivityRecord[];
  desires?: Desire[];
  persona?: PersonaCore | null;
  activeFacet?: string;
  foregroundMind?: ForegroundMindState;
  speakingAloud?: boolean;
  greetingCooldownMs?: number;
  lastEscalationAtMs?: number | null;
  triggerEmbeddingWarm?: boolean;
  conversationMessages?: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
  innerMessages?: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
}


export async function assembleStateTokenSet(
  params: AssembleStateTokenSetParams,
): Promise<StateTokenSet> {
  const nowMs = params.nowMs ?? Date.now();
  const username = params.username.trim() || 'anonymous';
  const timeZone = params.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const triggerEmbeddingWarm = params.triggerEmbeddingWarm !== false && username !== 'anonymous';

  const cachedPersonaBundle = getCachedPersonaAndHints(username, nowMs);
  const effectiveMode: AutonomyMode = params.mode ?? cachedPersonaBundle.configuredMode;

  // 1. Body connection & latest observation
  const bodyConn = typeof params.bodyConnected === 'boolean'
    ? { connected: params.bodyConnected, sessionId: params.sessionId ?? params.observation?.sessionId ?? null }
    : params.observation
      ? {
          connected: asObj(params.observation.state)?.adapterConnected !== false
            && asObj(asObj(params.observation.state)?.body)?.authenticated !== false,
          sessionId: params.sessionId ?? params.observation.sessionId ?? null,
        }
      : readRobotOperatorBodyConnection(params.sessionId);

  const sessionId = bodyConn.sessionId;
  const observation = params.observation !== undefined
    ? params.observation
    : getLatestEnvironmentObservation(sessionId ?? undefined);

  const scopeKey = `${username}:${sessionId || 'default'}`;
  let runtimeState = sessionRuntimeStates.get(scopeKey);
  if (!runtimeState) {
    runtimeState = {
      tickIndex: 0,
      lastTickAtMs: 0,
      tracks: new Map<string, EntityTrackHistory>(),
    };
    sessionRuntimeStates.set(scopeKey, runtimeState);
  }
  const dtSeconds = runtimeState.lastTickAtMs > 0
    ? Math.max(0.02, (nowMs - runtimeState.lastTickAtMs) / 1000)
    : 0.2;
  runtimeState.lastTickAtMs = nowMs;
  const tickIndex = runtimeState.tickIndex;
  runtimeState.tickIndex += 1;

  // 2. Persona (2_000 ms TTL cached when omitted), active facet, and ForegroundMindState
  const persona: PersonaCore | null = params.persona !== undefined
    ? params.persona
    : cachedPersonaBundle.persona;

  const foregroundMind = params.foregroundMind ?? readForegroundMindState(username);
  const activeFacet = params.activeFacet
    || cachedPersonaBundle.activeFacet
    || foregroundMind.activeFacet
    || 'default';

  // 3. Read-only conversation & inner dialogue buffers (statSignature + 2_000 ms TTL cached, or explicit replay messages)
  const { convMessages, innerMessages } = (
    params.conversationMessages !== undefined || params.innerMessages !== undefined
  )
    ? {
        convMessages: params.conversationMessages ?? [],
        innerMessages: params.innerMessages ?? [],
      }
    : loadBuffersCached(username, nowMs);

  let latestUserTs: number | null = null;
  let latestAssistantTs: number | null = null;
  for (const m of convMessages) {
    const ts = parseTsMs(m.timestamp);
    if (ts === null || !m.content?.trim()) continue;
    if (m.role === 'user' && (latestUserTs === null || ts > latestUserTs)) latestUserTs = ts;
    if (m.role === 'assistant' && (latestAssistantTs === null || ts > latestAssistantTs)) latestAssistantTs = ts;
  }

  // 4. Queue items & Durable Execution projected tasks
  let queueItems: QueuedTask[] = params.queueItems ?? [];
  if (params.queueItems === undefined) {
    try {
      const inMem = getQueueManager().getAllTasks();
      queueItems = inMem.length > 0 ? inMem : readActiveQueueItems();
    } catch {
      queueItems = [];
    }
  }

  const hasQueuedUserTurn = queueItems.some(
    t => t.username === username
      && t.type === 'user_message'
      && (t.state === 'queued' || t.state === 'leased' || t.state === 'waiting'),
  );
  const openUserRequest = Boolean(
    hasQueuedUserTurn
    || (latestUserTs !== null
      && latestUserTs > (latestAssistantTs ?? 0)
      && nowMs - latestUserTs <= 90_000),
  );
  const secSinceHumanSpeech = latestUserTs !== null
    ? Math.max(0, (nowMs - latestUserTs) / 1000)
    : null;

  const currentScope: EmbodiedExecutionScope = {
    sessionId: sessionId ? sessionId.trim() || null : null,
    robotId: resolveObservationRobotId(observation),
  };
  let currentTask: ExecutionObjective | null = null;
  let parkedGoals: ExecutionObjective[] = [];
  if (username !== 'anonymous') {
    if (params.store !== undefined) {
      if (params.store) {
        try {
          const projected = params.store.projectedTasks(username);
          currentTask = projected.currentTask ?? resolveInFlightEnvironmentObjectiveFallback(params.store, username, nowMs);
          parkedGoals = projected.parkedGoals.filter(goal =>
            matchesEmbodiedScope(resolveExecutionEmbodiedScope(params.store, goal.executionId), currentScope),
          );
        } catch {
          currentTask = null;
          parkedGoals = [];
        }
      }
    } else {
      const projected = loadProjectedTasksCached(username, nowMs, currentScope);
      currentTask = projected.currentTask;
      parkedGoals = projected.parkedGoals;
    }
  }

  // 5. Agency Desires (2_000 ms TTL cached + invalidated immediately on `agency.changed` / manifest updates)
  const desires: Desire[] = params.desires !== undefined
    ? params.desires
    : await loadDesiresCached(username, nowMs);

  // 6. Assemble Token Group 1: SceneEntityTokens
  const sceneEntities = assembleSceneEntityTokens({
    username, nowMs, bodyConnected: bodyConn.connected, observation, explicitPerception: params.perception,
    sessionId, persona, cachedIdentityHints: params.persona === undefined ? cachedPersonaBundle : null,
    foregroundMind, runtimeState, greetingCooldownMs: params.greetingCooldownMs ?? DEFAULT_SOCIAL_GREETING_COOLDOWN_MS, triggerEmbeddingWarm,
  });

  // 7. Assemble Token Group 2: BodyAndComputeToken
  const bodyAndCompute = assembleBodyAndComputeToken({
    username, sessionId, connected: bodyConn.connected, observation, currentTask, queueItems,
    activity: params.activity ?? [], secSinceHumanSpeech, openUserRequest, speakingAloudOverride: params.speakingAloud,
    dtSeconds, nowMs, lastEscalationAtMs: params.lastEscalationAtMs,
  });

  // 8. Scope ForegroundMindState to current `(sessionId, robotId)` and require a live ExecutionStore parked goal
  const hasAuthoritativeExecutionStore = username !== 'anonymous' && params.store !== null;
  const fgParkedBackedByStore = !hasAuthoritativeExecutionStore || parkedGoals.some(
    goal => goal.executionId === foregroundMind.parkedObjectiveSummary?.executionId || goal.objectiveId === foregroundMind.parkedObjectiveSummary?.objectiveId,
  );
  const fgParkedInScope = foregroundMind.parkedObjectiveSummary && fgParkedBackedByStore
    && matchesEmbodiedScope({ sessionId: foregroundMind.parkedObjectiveSummary.sessionId ?? null, robotId: foregroundMind.parkedObjectiveSummary.robotId ?? null }, currentScope)
    ? foregroundMind.parkedObjectiveSummary : null;
  const fgOutcomesInScope = (foregroundMind.recentShortTermOutcomes ?? []).filter(item =>
    matchesEmbodiedScope({ sessionId: item.sessionId, robotId: item.robotId }, currentScope),
  );
  const scopedForegroundMind: ForegroundMindState = (
    fgParkedInScope === foregroundMind.parkedObjectiveSummary && fgOutcomesInScope.length === (foregroundMind.recentShortTermOutcomes?.length ?? 0)
  ) ? foregroundMind : { ...foregroundMind, parkedObjectiveSummary: fgParkedInScope, recentShortTermOutcomes: fgOutcomesInScope };

  // Assemble Token Group 5: StreamMemoryTokens (computed before Group 4 so `cue_resonance_prior` sees newest stream memories!)
  const personaName = persona?.identity?.name?.trim() || 'MetaHuman';
  const streamMemories = assembleStreamMemoryTokens({
    username, personaName, foregroundMind: scopedForegroundMind, conversationMessages: convMessages,
    innerMessages, openUserRequest, nowMs, triggerEmbeddingWarm,
  });

  // 9. Assemble Token Group 4: GoalDesireObjectiveTokens (with `cue_resonance_prior` against SceneEntityTokens + StreamMemoryTokens!)
  const goalsDesiresObjectives = assembleGoalDesireObjectiveTokens({
    username, persona, desires, currentTask, parkedGoals, foregroundMind: scopedForegroundMind,
    sceneEntities, streamMemories, bodyConnected: bodyConn.connected, openUserRequest, nowMs, triggerEmbeddingWarm,
  });

  // 10. Assemble Token Group 3: PersonaAffectToken
  const hasParkedObjective = parkedGoals.length > 0 || fgParkedInScope !== null;
  const ownerPresent = sceneEntities.some(e => e.relationship === 'owner');
  const personaAffect = assemblePersonaAffectToken({
    username, persona, activeFacet, foregroundMind: scopedForegroundMind,
    mode: effectiveMode, sleepConfig: cachedPersonaBundle.sleepConfig, quietHoursActive: cachedPersonaBundle.quietHoursActive,
    hasParkedObjective, ownerPresent, bodyConnected: bodyConn.connected, nowMs, timeZone, triggerEmbeddingWarm,
  });

  return {
    contractVersion: SUBCONSCIOUS_CONTRACT_VERSION, observedAt: new Date(nowMs).toISOString(), tickIndex,
    sceneEntities, bodyAndCompute, personaAffect, goalsDesiresObjectives, streamMemories,
  };
}
