import { isOpenDesire, WAITING_DESIRE_STATUSES } from '../agency/lifecycle-policy.js';
import type { Desire } from '../agency/types.js';
import type { ExecutionObjective } from '../durable-execution/types.js';
import type { PersonaCore } from '../auth/identity.js';
import { cosineSimilarityFloat32, getSemanticEmbeddingSync } from './semantic-cache.js';
import {
  GOAL_OBJECTIVE_SCALAR_DIM,
  MAX_GOAL_DESIRE_OBJECTIVES,
  type ForegroundMindState,
  type GoalDesireObjectiveToken,
  type SceneEntityToken,
  type StreamMemoryToken,
} from './types.js';
import {
  clamp,
  clamp01,
  compactText,
  parseTsMs,
} from './token-bus-cache.js';
import { EMBODIED_TEXT_HINT_RE } from './token-bus-stream.js';

function computeCueResonancePrior(
  targetEmbedding: Float32Array,
  sceneEntities: SceneEntityToken[],
  streamMemories: StreamMemoryToken[],
  username: string,
  triggerEmbeddingWarm: boolean,
  excludeSelfEchoStreamMemories = false,
): number {
  let maxSim = 0;

  for (const entity of sceneEntities) {
    const sim = cosineSimilarityFloat32(targetEmbedding, entity.semanticEmbedding);
    if (sim > maxSim) maxSim = sim;

    // For recognized people whose semanticText includes "person: Name (role)",
    // also compare bare label/personName so e.g. "Greg" matches "Greg's keys" cleanly.
    if (entity.personName) {
      const nameEmb = getSemanticEmbeddingSync(entity.personName, {
        username,
        triggerWarm: triggerEmbeddingWarm,
      });
      const nameSim = cosineSimilarityFloat32(targetEmbedding, nameEmb);
      if (nameSim > maxSim) maxSim = nameSim;
    }
  }

  // Compare against newest non-foreground stream memories (excluding self-echo assistant turns and agent status outputs on desires)
  const nonFgMemories = streamMemories.filter(
    m => m.sourceKind !== 'foreground_mind'
      && (!excludeSelfEchoStreamMemories || (m.sourceKind !== 'assistant_turn' && m.sourceKind !== 'agent_output')),
  );
  for (const mem of nonFgMemories.slice(-8)) {
    const sim = cosineSimilarityFloat32(targetEmbedding, mem.semanticEmbedding);
    if (sim > maxSim) maxSim = sim;
  }

  return clamp01(maxSim);
}

export function assembleGoalDesireObjectiveTokens(params: {
  username: string;
  persona: PersonaCore | null;
  desires: Desire[];
  currentTask: ExecutionObjective | null;
  parkedGoals: ExecutionObjective[];
  foregroundMind: ForegroundMindState;
  sceneEntities: SceneEntityToken[];
  streamMemories: StreamMemoryToken[];
  bodyConnected: boolean;
  openUserRequest: boolean;
  nowMs: number;
  triggerEmbeddingWarm: boolean;
}): GoalDesireObjectiveToken[] {
  const candidates: Array<{ token: GoalDesireObjectiveToken; rankScore: number }> = [];

  const buildToken = (spec: {
    id: string;
    kind: GoalDesireObjectiveToken['kind'];
    title: string;
    description: string;
    status: string;
    executionId?: string;
    objectiveId?: string;
    desireId?: string;
    strength: number;
    isDormant: boolean;
    isNascent: boolean;
    isActiveReady: boolean;
    isEmbodied: boolean;
    progressNorm: number;
    stalled: boolean;
    steerable: boolean;
    ageSeconds: number;
    interruptedByUser: boolean;
    actionableNow: boolean;
    semanticText: string;
    baseOrderBonus: number;
  }) => {
    const semanticEmbedding = getSemanticEmbeddingSync(spec.semanticText, {
      username: params.username,
      triggerWarm: params.triggerEmbeddingWarm,
    });
    const cueResonance = computeCueResonancePrior(
      semanticEmbedding,
      params.sceneEntities,
      params.streamMemories,
      params.username,
      params.triggerEmbeddingWarm,
      spec.kind === 'desire',
    );

    const scalars = new Float32Array(GOAL_OBJECTIVE_SCALAR_DIM);
    scalars[0] = spec.kind === 'standing_goal' ? 1 : 0;
    scalars[1] = spec.kind === 'desire' ? 1 : 0;
    scalars[2] = spec.kind === 'active_objective' ? 1 : 0;
    scalars[3] = spec.kind === 'parked_objective' ? 1 : 0;
    scalars[4] = clamp01(spec.strength);
    scalars[5] = spec.isDormant ? 1 : 0;
    scalars[6] = spec.isNascent ? 1 : 0;
    scalars[7] = spec.isActiveReady ? 1 : 0;
    scalars[8] = spec.isEmbodied ? 1 : 0;
    scalars[9] = clamp01(spec.progressNorm);
    scalars[10] = spec.stalled ? 1 : 0;
    scalars[11] = spec.steerable ? 1 : 0;
    scalars[12] = clamp01(Math.log1p(Math.max(0, spec.ageSeconds)) / Math.log1p(86400));
    scalars[13] = cueResonance;
    scalars[14] = spec.interruptedByUser ? 1 : 0;
    scalars[15] = spec.actionableNow ? 1 : 0;

    const rankScore = spec.baseOrderBonus + clamp01(spec.strength) + cueResonance * 1.5;

    candidates.push({
      rankScore,
      token: {
        id: spec.id,
        kind: spec.kind,
        title: spec.title,
        description: spec.description,
        status: spec.status,
        ...(spec.executionId ? { executionId: spec.executionId } : {}),
        ...(spec.objectiveId ? { objectiveId: spec.objectiveId } : {}),
        ...(spec.desireId ? { desireId: spec.desireId } : {}),
        strength: clamp01(spec.strength),
        isDormant: spec.isDormant,
        steerable: spec.steerable,
        semanticText: spec.semanticText,
        semanticEmbedding,
        scalars,
      },
    });
  };

  // 1. Active Durable Execution Objective (`currentTask`)
  if (params.currentTask) {
    const t = params.currentTask;
    const updatedMs = parseTsMs(t.updatedAt) ?? params.nowMs;
    const ageSec = Math.max(0, (params.nowMs - updatedMs) / 1000);
    const title = compactText(t.objective || t.instruction || 'Active objective', 160);
    const description = compactText(t.instruction || t.completionCriteria || t.objective, 220);
    const feedbackMsg = (t.feedback?.message || '').toLowerCase();
    const stalled = t.actionStatus === 'failed'
      || feedbackMsg.includes('stall')
      || feedbackMsg.includes('blocked')
      || feedbackMsg.includes('not_visible');
    const semanticText = description && description.toLowerCase() !== title.toLowerCase()
      ? `${title}: ${description}`
      : title;

    buildToken({
      id: t.objectiveId || t.executionId || 'active-objective',
      kind: 'active_objective',
      title,
      description,
      status: t.executionStatus || t.actionStatus || 'running',
      executionId: t.executionId,
      objectiveId: t.objectiveId,
      desireId: t.desireId,
      strength: 0.95,
      isDormant: false,
      isNascent: false,
      isActiveReady: true,
      isEmbodied: true,
      progressNorm: 0.5,
      stalled,
      steerable: true,
      ageSeconds: ageSec,
      interruptedByUser: params.openUserRequest,
      actionableNow: true,
      semanticText,
      baseOrderBonus: 100,
    });
  }

  // 2. Parked Durable Execution Objectives (`parkedGoals` + `foregroundMind.parkedObjectiveSummary`)
  const seenParkedIds = new Set<string>();
  for (const p of params.parkedGoals) {
    const id = p.objectiveId || p.executionId || `parked-${seenParkedIds.size}`;
    seenParkedIds.add(id);
    if (p.executionId) seenParkedIds.add(p.executionId);
    const updatedMs = parseTsMs(p.updatedAt) ?? params.nowMs;
    const ageSec = Math.max(0, (params.nowMs - updatedMs) / 1000);
    const title = compactText(p.objective || p.instruction || 'Parked objective', 160);
    const description = compactText(p.decision?.reason || p.instruction || p.objective, 220);
    const reasonLower = (p.decision?.reason || '').toLowerCase();
    const interruptedByUser = reasonLower.includes('user')
      || reasonLower.includes('human')
      || reasonLower.includes('interrupt')
      || reasonLower.includes('park');
    const semanticText = description && description.toLowerCase() !== title.toLowerCase()
      ? `${title}: ${description}`
      : title;

    buildToken({
      id,
      kind: 'parked_objective',
      title,
      description,
      status: p.executionStatus || 'idle',
      executionId: p.executionId,
      objectiveId: p.objectiveId,
      desireId: p.desireId,
      strength: 0.78,
      isDormant: true,
      isNascent: false,
      isActiveReady: false,
      isEmbodied: true,
      progressNorm: 0.35,
      stalled: false,
      steerable: true,
      ageSeconds: ageSec,
      interruptedByUser,
      actionableNow: params.bodyConnected,
      semanticText,
      baseOrderBonus: 80,
    });
  }

  const fgParked = params.foregroundMind.parkedObjectiveSummary;
  if (
    fgParked
    && !seenParkedIds.has(fgParked.objectiveId)
    && !seenParkedIds.has(fgParked.executionId)
  ) {
    const parkedMs = parseTsMs(fgParked.parkedAt) ?? params.nowMs;
    const ageSec = Math.max(0, (params.nowMs - parkedMs) / 1000);
    const title = compactText(fgParked.objective, 160);
    const description = compactText(fgParked.reason, 220);
    const reasonLower = fgParked.reason.toLowerCase();

    buildToken({
      id: fgParked.objectiveId || fgParked.executionId,
      kind: 'parked_objective',
      title,
      description,
      status: 'parked',
      executionId: fgParked.executionId,
      objectiveId: fgParked.objectiveId,
      strength: 0.78,
      isDormant: true,
      isNascent: false,
      isActiveReady: false,
      isEmbodied: true,
      progressNorm: 0.35,
      stalled: false,
      steerable: true,
      ageSeconds: ageSec,
      interruptedByUser: reasonLower.includes('user') || reasonLower.includes('human') || reasonLower.includes('interrupt'),
      actionableNow: params.bodyConnected,
      semanticText: `${title}: ${description}`,
      baseOrderBonus: 80,
    });
  }

  // 3. Open Agency Desires (active + nascent + pending + paused/dormant + evaluating/approved!)
  for (const desire of params.desires) {
    if (!isOpenDesire(desire)) continue;
    const updatedMs = parseTsMs(desire.updatedAt || desire.createdAt) ?? params.nowMs;
    const ageSec = Math.max(0, (params.nowMs - updatedMs) / 1000);
    const title = compactText(desire.title, 160);
    const motivation = compactText(desire.description || desire.reason || '', 180);
    const semanticText = motivation && motivation.toLowerCase() !== title.toLowerCase()
      ? `${title}. ${motivation}`
      : title;

    const isDormant = WAITING_DESIRE_STATUSES.includes(desire.status)
      || desire.status === 'awaiting_approval'
      || desire.status === 'questioning'
      || desire.status === 'needs_attention';
    const isNascent = desire.status === 'nascent';
    const isActiveReady = desire.status === 'approved' || desire.status === 'executing';
    const isEmbodied = EMBODIED_TEXT_HINT_RE.test(semanticText);
    const progressNorm = (desire as unknown as { goalProgress?: { progressPercent?: number } }).goalProgress?.progressPercent !== undefined
      ? clamp01(((desire as unknown as { goalProgress: { progressPercent: number } }).goalProgress.progressPercent) / 100)
      : desire.status === 'executing'
        ? 0.5
        : desire.status === 'approved'
          ? 0.25
          : 0;

    buildToken({
      id: desire.id,
      kind: 'desire',
      title,
      description: motivation || title,
      status: desire.status,
      desireId: desire.id,
      strength: clamp01(desire.strength),
      isDormant,
      isNascent,
      isActiveReady,
      isEmbodied,
      progressNorm,
      stalled: desire.status === 'needs_attention',
      steerable: desire.status === 'executing',
      ageSeconds: ageSec,
      interruptedByUser: false,
      actionableNow: (!isEmbodied || params.bodyConnected) && desire.status !== 'awaiting_approval' && desire.status !== 'questioning',
      semanticText,
      baseOrderBonus: 40,
    });
  }

  // 4. Standing Persona Goals (`shortTerm`, `midTerm`, `longTerm`)
  if (params.persona?.goals) {
    const tiers: Array<{ key: 'shortTerm' | 'midTerm' | 'longTerm'; priority: number }> = [
      { key: 'shortTerm', priority: 0.8 },
      { key: 'midTerm', priority: 0.65 },
      { key: 'longTerm', priority: 0.5 },
    ];
    const personaUpdatedMs = parseTsMs(params.persona.lastUpdated) ?? params.nowMs;
    const defaultGoalAgeSec = Math.max(0, (params.nowMs - personaUpdatedMs) / 1000);

    for (const tier of tiers) {
      const entries = Array.isArray(params.persona.goals[tier.key]) ? params.persona.goals[tier.key] : [];
      for (let idx = 0; idx < entries.length; idx += 1) {
        const entry = entries[idx];
        if (!entry || typeof entry.goal !== 'string' || !entry.goal.trim()) continue;
        const stLower = (entry.status || 'active').toLowerCase();
        if (stLower === 'completed' || stLower === 'archived' || stLower === 'rejected') continue;
        const title = compactText(entry.goal, 160);
        const desc = compactText(entry.description || `${tier.key} standing persona goal`, 180);
        const semanticText = entry.description ? `${title}. ${desc}` : title;
        const goalTs = parseTsMs(entry.approvedAt || entry.proposedAt) ?? personaUpdatedMs;
        const ageSec = Math.max(0, (params.nowMs - goalTs) / 1000) || defaultGoalAgeSec;
        const isDormant = stLower === 'paused' || stLower === 'dormant' || stLower === 'aspirational';

        buildToken({
          id: entry.id || `goal-${tier.key}-${idx}`,
          kind: 'standing_goal',
          title,
          description: desc,
          status: entry.status || 'active',
          strength: tier.priority,
          isDormant,
          isNascent: false,
          isActiveReady: false,
          isEmbodied: false,
          progressNorm: 0,
          stalled: false,
          steerable: false,
          ageSeconds: ageSec,
          interruptedByUser: false,
          actionableNow: false,
          semanticText,
          baseOrderBonus: 20,
        });
      }
    }
  }

  candidates.sort((a, b) => b.rankScore - a.rankScore);
  return candidates.slice(0, MAX_GOAL_DESIRE_OBJECTIVES).map(c => c.token);
}

/**
 * Assembles the complete 5-group `StateTokenSet` for a 5 Hz `SubconsciousCore` tick
 * (or immediate perception / speech event tick).
 */
