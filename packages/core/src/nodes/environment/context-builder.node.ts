import { compactLiveRobotStatusForModel, projectRobotStatusContext } from '../../robot-status.js';
import { readRobotStatusLive } from '../../robot-status-live.js';
import { serializeContext } from '../../context-serialization.js';
import {
  resolveBigBrotherDelegationModel,
  resolveModel,
  resolveModelForCognitiveMode,
  type ModelRole,
} from '../../model-resolver.js';
import { selectedEnvironmentRoutes } from './context-routing.js';
import { resolveMemoryWork } from '../memory/memory-router.node.js';
import { compactLocomotionMeasurement, filterExecutionLoopChurn } from '../../durable-execution/execution-context-helpers.js';
import { defineNode } from '../types.js';
import { getActiveFacet, loadPersonaCore, loadPersonaWithFacet, type PersonaCore } from '../../identity.js';
import { PersonaFormatterNode } from '../cognitive/persona-formatter.node.js';
import { isPersonaPromptInjectionEnabled } from '../../persona-lora-lifecycle.js';
import { storageClient } from '../../storage-client.js';
import {
  buildSubconsciousCompanionContext,
  DEFAULT_HOMEOSTATIC_AFFECT,
  ENVIRONMENT_TRANSITION_WINDOW_MS,
  isOperationalStatusInnerEntry,
  resolveObservationRobotId,
} from '../../subconscious-governor/foreground-mind.js';
import { getUser } from '../../users.js';
import { withVisualObservationSchema } from '../../visual-observation.js';
import type { EnvironmentObservation, EnvironmentVisualFrame } from '../../environment-interface/index.js';
import {
  PLANNING_DELEGATION_DESCRIPTION,
  buildEnvironmentSelectorEnvelope,
  buildEnvironmentSelectorJsonSchema,
  buildEnvironmentSelectorSystemPrompt,
  projectEnvironmentHistory,
  projectSpatialAffordances,
  type EnvironmentExecutionTarget,
} from '../../environment-interface/task-selection.js';
import {
  TOOL_LOOP_SYSTEM_HEADER,
  buildEmbodiedNativeTools,
  buildToolLoopDialoguePrefixMessages,
  buildToolLoopInitialUserMessage,
  buildToolLoopSystemPrompt,
  compactInnerDialogueProjection,
  readFactualQuietHours,
  type EmbodiedTurnOrigin,
} from '../../environment-interface/tool-loop.js';
import { projectVlmJpegDataUrl } from '../../environment-interface/vlm-image.js';
import type { ProviderMessage, ProviderMessageContent } from '../../providers/types.js';

const INLINE_IMAGE_DATA_URL_RE = /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+=*$/;

function extractInlineObservationImage(
  observation: EnvironmentObservation | null,
): { frame: EnvironmentVisualFrame; dataUrl: string } | null {
  if (!observation) return null;
  const candidates: EnvironmentVisualFrame[] = [];
  if (isRecord(observation.visual)) {
    candidates.push(observation.visual as unknown as EnvironmentVisualFrame);
  }
  if (Array.isArray(observation.visuals) && observation.visuals.length > 0 && isRecord(observation.visuals[0])) {
    candidates.push(observation.visuals[0] as unknown as EnvironmentVisualFrame);
  }
  for (const frame of candidates) {
    const raw = typeof frame.dataUrl === 'string' ? frame.dataUrl.trim() : '';
    if (raw && INLINE_IMAGE_DATA_URL_RE.test(raw)) {
      return { frame, dataUrl: raw };
    }
  }
  return null;
}

export const PROMPT_DISTILLED_SPECIALIST_HEADERS = {
  intent: 'Role: environment_intent_specialist',
  'autonomy-context': 'Role: autonomy_context_specialist',
  task: 'Role: environment_task_specialist',
  'tool-loop': TOOL_LOOP_SYSTEM_HEADER,
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveProfileUsername(context: { username?: string; userId?: string }): string | undefined {
  const direct = typeof context.username === 'string' ? context.username.trim() : '';
  if (direct) return direct;
  const userId = typeof context.userId === 'string' ? context.userId.trim() : '';
  if (!userId) return undefined;
  try {
    return getUser(userId)?.username || undefined;
  } catch {
    return undefined;
  }
}

const MAX_COMPANION_CONTEXT_CHARS = 600;
const TERMINAL_GOAL_STATUSES = new Set(['completed', 'archived', 'rejected', 'abandoned']);
const GENERIC_HUMAN_SPEAKER_NAMES = new Set([
  'robot microphone',
  'microphone',
  'mic',
  'player',
  'user',
  'human',
  'anonymous',
  'unknown',
  'speaker',
  'system',
  'environment',
  'robot',
]);

function equalsPersonaName(candidate: string, personaName: string): boolean {
  return Boolean(personaName) && candidate.trim().toLowerCase() === personaName.trim().toLowerCase();
}

function resolveToolLoopPersonaName(params: {
  owner?: string;
  personaInput?: unknown;
  companionContext?: Record<string, unknown> | null;
}): string {
  if (
    isRecord(params.personaInput)
    && isRecord(params.personaInput.identity)
    && typeof params.personaInput.identity.name === 'string'
    && params.personaInput.identity.name.trim()
  ) {
    return params.personaInput.identity.name.trim();
  }
  if (
    typeof params.companionContext?.persona_name === 'string'
    && params.companionContext.persona_name.trim()
  ) {
    return params.companionContext.persona_name.trim();
  }
  const owner = params.owner && params.owner !== 'anonymous' ? params.owner : undefined;
  if (owner) {
    try {
      const hasCoreFile = storageClient.exists({
        username: owner,
        category: 'config',
        subcategory: 'persona',
        relativePath: 'core.json',
      });
      if (hasCoreFile) {
        const core = loadPersonaCore(owner);
        if (typeof core?.identity?.name === 'string' && core.identity.name.trim()) {
          return core.identity.name.trim();
        }
      }
    } catch {
      // Ignore missing or unreadable core.json in isolated fixtures.
    }
  }
  return '';
}

export function resolveToolLoopHumanSpeaker(params: {
  owner?: string;
  personaName?: string;
  observation?: EnvironmentObservation | null;
}): string {
  const personaName = typeof params.personaName === 'string' ? params.personaName.trim() : '';
  const observation = params.observation ?? null;

  // 1a. Single enrolled recognized person identity in current perception
  const perception = isRecord(observation?.state?.perception) ? observation!.state!.perception : null;
  const objects = Array.isArray(perception?.objects) ? perception.objects : [];
  const matchedPersonNames = new Set<string>();
  for (const obj of objects) {
    if (!isRecord(obj)) continue;
    const label = typeof obj.label === 'string' ? obj.label.trim().toLowerCase() : '';
    if (label !== 'person') continue;
    const identity = isRecord(obj.identity) ? obj.identity : null;
    if (!identity) continue;
    const isMatched = identity.matched === true
      || identity.state === 'face_match'
      || identity.state === 'tracked';
    const name = typeof identity.name === 'string' ? identity.name.trim() : '';
    if (isMatched && name) {
      matchedPersonNames.add(name);
    }
  }
  if (matchedPersonNames.size === 1) {
    const [onlyName] = matchedPersonNames;
    if (onlyName && !equalsPersonaName(onlyName, personaName)) {
      return onlyName;
    }
  }

  // 1b. Explicit human senderName on observation.text (excluding generic device/role labels & personaName)
  const rawText = (observation as Record<string, unknown> | null)?.text;
  const textEvents = Array.isArray(rawText)
    ? rawText
    : (isRecord(rawText) ? [rawText] : []);
  for (let i = textEvents.length - 1; i >= 0; i -= 1) {
    const entry = textEvents[i];
    if (!isRecord(entry)) continue;
    const source = typeof entry.source === 'string' ? entry.source.trim().toLowerCase() : '';
    if (source && source !== 'player') continue;
    const senderName = typeof entry.senderName === 'string' ? entry.senderName.trim() : '';
    if (
      senderName
      && !GENERIC_HUMAN_SPEAKER_NAMES.has(senderName.toLowerCase())
      && !equalsPersonaName(senderName, personaName)
    ) {
      return senderName;
    }
  }

  // 2. Installation profile username when distinct from the robot's own persona name
  const trimmedOwner = typeof params.owner === 'string' ? params.owner.trim() : '';
  if (
    trimmedOwner
    && trimmedOwner.toLowerCase() !== 'anonymous'
    && !equalsPersonaName(trimmedOwner, personaName)
  ) {
    return trimmedOwner;
  }

  // 3. Fallback: never conflate the human speaker with the robot's own name
  return 'user';
}

export function resolveToolLoopHumanChannel(
  observation?: EnvironmentObservation | null,
): string | undefined {
  const rawText = (observation as Record<string, unknown> | null)?.text;
  const textEvents = Array.isArray(rawText)
    ? rawText
    : (isRecord(rawText) ? [rawText] : []);
  for (let i = textEvents.length - 1; i >= 0; i -= 1) {
    const entry = textEvents[i];
    if (!isRecord(entry)) continue;
    const source = typeof entry.source === 'string' ? entry.source.trim().toLowerCase() : '';
    if (source && source !== 'player') continue;
    const channel = typeof entry.channel === 'string' ? entry.channel.trim() : '';
    if (channel) return channel;
  }
  return undefined;
}

function compactFactualSlice(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function buildCompactToolLoopCompanionContext(params: {
  owner?: string;
  personaInput?: unknown;
  robotOperatorContext?: unknown;
  observation?: EnvironmentObservation | null;
  sessionId?: string | null;
  referenceTime?: string;
}): Record<string, unknown> | null {
  const owner = params.owner && params.owner !== 'anonymous' ? params.owner : undefined;
  let persona: PersonaCore | null = null;
  if (isRecord(params.personaInput) && isRecord(params.personaInput.identity)) {
    persona = params.personaInput as unknown as PersonaCore;
  } else if (owner) {
    try {
      const hasCoreFile = storageClient.exists({
        username: owner,
        category: 'config',
        subcategory: 'persona',
        relativePath: 'core.json',
      });
      if (hasCoreFile) {
        persona = loadPersonaCore(owner);
      }
    } catch {
      persona = null;
    }
  }

  let explicitFacet = '';
  let hasFacetsConfig = false;
  if (owner) {
    try {
      hasFacetsConfig = storageClient.exists({
        username: owner,
        category: 'config',
        subcategory: 'persona',
        relativePath: 'facets.json',
      });
      if (hasFacetsConfig) {
        explicitFacet = getActiveFacet(owner).trim();
      }
    } catch {
      explicitFacet = '';
    }
  }

  const currentScope = {
    sessionId: (typeof params.observation?.sessionId === 'string' && params.observation.sessionId.trim())
      ? params.observation.sessionId.trim()
      : (typeof params.sessionId === 'string' && params.sessionId.trim() ? params.sessionId.trim() : null),
    robotId: resolveObservationRobotId(params.observation),
  };

  const refNowMs = typeof params.referenceTime === 'string' && Number.isFinite(Date.parse(params.referenceTime))
    ? Date.parse(params.referenceTime)
    : Date.now();

  const subCtx = owner ? (() => {
    try {
      return buildSubconsciousCompanionContext(owner, currentScope, refNowMs);
    } catch {
      return null;
    }
  })() : null;

  const resolvedFacet = explicitFacet
    || (subCtx?.activeFacet && subCtx.activeFacet !== 'default' ? subCtx.activeFacet.trim() : '');
  const includeFacet = Boolean(
    resolvedFacet
    && resolvedFacet !== 'inactive'
    && (resolvedFacet !== 'default' || hasFacetsConfig),
  );

  const rawGoals = [
    ...(Array.isArray(persona?.goals?.shortTerm) ? persona!.goals.shortTerm : []),
    ...(Array.isArray(persona?.goals?.midTerm) ? persona!.goals.midTerm : []),
  ].filter(entry =>
    entry
    && typeof entry.goal === 'string'
    && Boolean(entry.goal.trim())
    && !TERMINAL_GOAL_STATUSES.has(String(entry.status ?? '').toLowerCase()),
  );

  const opCtx = isRecord(params.robotOperatorContext) ? params.robotOperatorContext : null;
  const hasDesireStep = opCtx?.desireStepReview === true;
  const rawStep = hasDesireStep && isRecord(opCtx?.desireStep) ? opCtx.desireStep : null;
  const plannerDec = hasDesireStep && isRecord(opCtx?.plannerDecision) ? opCtx.plannerDecision : null;

  const affectModified = Boolean(
    subCtx && (
      Math.abs(subCtx.affect.valence - DEFAULT_HOMEOSTATIC_AFFECT.valence) > 1e-3
      || Math.abs(subCtx.affect.arousal - DEFAULT_HOMEOSTATIC_AFFECT.arousal) > 1e-3
      || Math.abs(subCtx.affect.socialWarmth - DEFAULT_HOMEOSTATIC_AFFECT.socialWarmth) > 1e-3
      || Math.abs(subCtx.affect.curiosityDrive - DEFAULT_HOMEOSTATIC_AFFECT.curiosityDrive) > 1e-3
      || Math.abs(subCtx.affect.restlessness - DEFAULT_HOMEOSTATIC_AFFECT.restlessness) > 1e-3
      || Math.abs(subCtx.affect.cognitiveLoad - DEFAULT_HOMEOSTATIC_AFFECT.cognitiveLoad) > 1e-3
    ),
  );

  const envCtx = subCtx?.environmentContext ?? null;
  const recentEnvTransition = (() => {
    if (!envCtx?.transitionedAt) return null;
    const transMs = Date.parse(envCtx.transitionedAt);
    if (!Number.isFinite(transMs) || Math.abs(refNowMs - transMs) > ENVIRONMENT_TRANSITION_WINDOW_MS) return null;
    return {
      currentBody: envCtx.robotId || envCtx.environmentId || envCtx.sessionId || 'new',
      isSimulated: envCtx.isSimulated,
      ...(envCtx.previousRobotId || envCtx.previousEnvironmentId
        ? { previousBody: envCtx.previousRobotId || envCtx.previousEnvironmentId }
        : {}),
      transitionedAt: envCtx.transitionedAt,
    };
  })();
  const recentShortTermGoals = (subCtx?.recentShortTermOutcomes ?? []).slice(0, 2);

  const hasNonEmptyMind = Boolean(
    subCtx && (
      Boolean(subCtx.activeInnerThread)
      || Boolean(subCtx.recentOvernightDream?.summary)
      || Boolean(subCtx.recentDaydream?.summary)
      || subCtx.cueRecalledDesires.length > 0
      || Boolean(subCtx.parkedObjective)
      || Boolean(recentEnvTransition)
      || recentShortTermGoals.length > 0
      || affectModified
    ),
  );

  const assemble = (budget: {
    goalCount: number;
    goalChars: number;
    textChars: number;
    seedChars: number;
    desireCount: number;
    includeRole: boolean;
    includeAffect: boolean;
    includeDreamsWhenBusy: boolean;
  }): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    const personaName = compactFactualSlice(persona?.identity?.name, 40);
    const humanName = compactFactualSlice((persona?.identity as Record<string, unknown> | undefined)?.humanName, 40);
    const personaRole = budget.includeRole ? compactFactualSlice(persona?.identity?.role, budget.textChars) : '';
    if (personaName) out.persona_name = personaName;
    if (humanName) out.human_name = humanName;
    if (personaRole) out.role = personaRole;
    if (includeFacet) out.active_facet = compactFactualSlice(resolvedFacet, 32);

    const standingGoals = rawGoals
      .slice(0, budget.goalCount)
      .map(g => compactFactualSlice(g.goal, budget.goalChars))
      .filter(Boolean);
    if (standingGoals.length > 0) {
      out.standing_goals = standingGoals;
    }

    if (subCtx && (hasNonEmptyMind || Boolean(personaName) || includeFacet)) {
      const fg: Record<string, unknown> = {};
      const dreamSum = subCtx.recentOvernightDream?.summary ?? '';
      const daydreamSum = subCtx.recentDaydream?.summary ?? '';
      const desireSeed = subCtx.recentDaydream?.desireSeed ?? '';
      const threadIsDuplicate = Boolean(
        subCtx.activeInnerThread
        && (subCtx.activeInnerThread === dreamSum || subCtx.activeInnerThread === daydreamSum),
      );
      if (subCtx.activeInnerThread && !threadIsDuplicate) {
        fg.activeInnerThread = compactFactualSlice(subCtx.activeInnerThread, budget.textChars);
      }
      if (budget.includeAffect && (affectModified || hasNonEmptyMind || Boolean(personaName))) {
        fg.affect = subCtx.affect;
      }
      const busyWithStepAndCues = hasDesireStep && subCtx.cueRecalledDesires.length > 0;
      if (dreamSum && (budget.includeDreamsWhenBusy || !busyWithStepAndCues)) {
        fg.recentOvernightDream = compactFactualSlice(dreamSum, budget.textChars);
      }
      if (daydreamSum && (budget.includeDreamsWhenBusy || !busyWithStepAndCues)) {
        const strippedDaydream = desireSeed && daydreamSum.includes(desireSeed)
          ? daydreamSum.replace(desireSeed, '').trim() || daydreamSum
          : daydreamSum;
        fg.recentDaydream = compactFactualSlice(strippedDaydream, budget.textChars);
        if (desireSeed) {
          fg.daydreamDesireSeed = compactFactualSlice(desireSeed, budget.seedChars);
        }
      }
      if (subCtx.cueRecalledDesires.length > 0 && budget.desireCount > 0) {
        fg.cueRecalledDesires = subCtx.cueRecalledDesires.slice(0, budget.desireCount).map(d => ({
          desireId: d.desireId,
          title: compactFactualSlice(d.title, budget.goalChars),
          status: d.status,
          resonanceScore: d.resonanceScore,
          ...(budget.includeRole ? { cueSource: compactFactualSlice(d.cueSource, 32) } : {}),
        }));
      }
      if (subCtx.parkedObjective) {
        fg.parkedObjective = {
          objectiveId: subCtx.parkedObjective.objectiveId,
          objective: compactFactualSlice(subCtx.parkedObjective.objective, budget.goalChars),
          reason: compactFactualSlice(subCtx.parkedObjective.reason, 36),
        };
      }
      if (recentEnvTransition) {
        fg.environmentTransition = recentEnvTransition;
      }
      if (recentShortTermGoals.length > 0 && budget.includeRole) {
        fg.recentShortTermGoals = recentShortTermGoals.map(item => ({
          objective: compactFactualSlice(item.objective, budget.goalChars),
          status: item.status,
          summary: compactFactualSlice(item.summary, budget.textChars),
        }));
      }
      if (Object.keys(fg).length > 0) {
        out.foreground_mind = fg;
      }
    }

    if (hasDesireStep) {
      const action = compactFactualSlice(rawStep?.action ?? plannerDec?.instruction, budget.textChars);
      const instruction = compactFactualSlice(plannerDec?.instruction ?? rawStep?.action, budget.textChars);
      const expectedOutcome = compactFactualSlice(rawStep?.expectedOutcome, budget.goalChars);
      const reason = compactFactualSlice(plannerDec?.reason, budget.textChars);
      out.desire_step = {
        ...(typeof rawStep?.desireId === 'string' && rawStep.desireId && budget.includeRole ? { desire_id: rawStep.desireId } : {}),
        ...(typeof rawStep?.stepOrder === 'number' && budget.includeRole ? { step_order: rawStep.stepOrder } : {}),
        ...(action ? { action } : {}),
        ...(instruction && instruction !== action ? { instruction } : {}),
        ...(expectedOutcome ? { expected_outcome: expectedOutcome } : (reason ? { reason } : {})),
        ...(reason && !expectedOutcome ? {} : (reason && budget.includeRole ? { reason } : {})),
        requires_evidence_frame_id: true,
      };
    }

    return out;
  };

  const budgets = [
    { goalCount: 4, goalChars: 56, textChars: 96, seedChars: 88, desireCount: 2, includeRole: true, includeAffect: true, includeDreamsWhenBusy: true },
    { goalCount: 4, goalChars: 52, textChars: 72, seedChars: 76, desireCount: 1, includeRole: false, includeAffect: true, includeDreamsWhenBusy: false },
    { goalCount: 4, goalChars: 48, textChars: 44, seedChars: 68, desireCount: 1, includeRole: false, includeAffect: false, includeDreamsWhenBusy: false },
    { goalCount: 3, goalChars: 42, textChars: 36, seedChars: 52, desireCount: 1, includeRole: false, includeAffect: false, includeDreamsWhenBusy: false },
  ];
  let candidate = assemble(budgets[0]!);
  if (Object.keys(candidate).length === 0) return null;
  for (let i = 1; i < budgets.length && JSON.stringify(candidate).length > MAX_COMPANION_CONTEXT_CHARS; i += 1) {
    candidate = assemble(budgets[i]!);
  }
  return Object.keys(candidate).length > 0 ? candidate : null;
}

function stripInnerThoughtPrefix(content: string): string {
  return content.replace(/^\[Inner thought(?:\s*-\s*[^\]]+)?\]:\s*/i, '');
}

function filterOperationalInnerHistoryEntries(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter((entry: unknown) => {
      if (!isRecord(entry)) return true;
      const meta = isRecord(entry.meta) ? entry.meta : null;
      if (meta?.isInnerDialogue !== true) return true;
      const rawContent = typeof entry.content === 'string' ? entry.content : '';
      return !isOperationalStatusInnerEntry(meta, stripInnerThoughtPrefix(rawContent));
    });
  }
  if (isRecord(value) && Array.isArray(value.messages)) {
    return {
      ...value,
      messages: filterOperationalInnerHistoryEntries(value.messages),
    };
  }
  return value;
}

function conversationMessages(
  value: unknown,
  includeRecent: boolean,
  currentInstruction: string,
): Array<{ role: string; content: string; timestamp?: string | number }> {
  if (!includeRecent) return [];
  const candidates = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.messages)
      ? value.messages
      : [];

  const messages = candidates
    .filter(isRecord)
    .map(message => ({
      role: typeof message.role === 'string' ? message.role : 'user',
      content: typeof message.content === 'string' ? message.content.trim() : '',
      ...(message.timestamp !== undefined ? { timestamp: message.timestamp as string | number } : {}),
    }))
    .filter(message => ['user', 'assistant'].includes(message.role) && message.content);

  // persona-chat persists the current user message before graph execution.
  // Do not send that same instruction twice when recent context is selected.
  const last = messages.at(-1);
  if (last?.role === 'user' && last.content === currentInstruction) messages.pop();
  return messages;
}

function relevantMemoryItems(value: unknown): Array<string | Record<string, unknown>> {
  const candidates = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.memories)
      ? value.memories
      : [];

  return candidates
    .flatMap(memory => typeof memory === 'string' && memory.trim()
      ? [memory as string | Record<string, unknown>]
      : isRecord(memory) && typeof memory.content === 'string' && memory.content.trim()
        ? [memory]
        : []);
}

function compactRecognitionTelemetry(value: unknown, includeVisionOperations: boolean): Record<string, unknown> | unknown {
  if (!isRecord(value)) return value;
  const {
    receivedFrames: _rf, processedFrames: _pf, freshResults: _fr,
    freshResultsPerSecond: _frps, droppedFrames: _df, staleFrames: _sf,
    queueDepth: _qd, queueWaitMs: _qw, inferenceMs: _im,
    processedFps: _pfps, freshFps: _ffps, maxFrameAgeMs: _mfa,
    rateBasis: _rb, rateScope: _rs, processingReportedAt: _pra,
    processingAgeMs: _pa, model: _model, backend: _backend,
    visionOperations,
    ...rest
  } = value;
  const sourceFrame = isRecord(rest.sourceFrame)
    ? (() => {
        const { gatewayInstance: _gi, ...frame } = rest.sourceFrame;
        return frame;
      })()
    : rest.sourceFrame;
  return {
    ...rest,
    ...(sourceFrame !== undefined ? { sourceFrame } : {}),
    ...(includeVisionOperations && visionOperations !== undefined ? { visionOperations } : {}),
  };
}

function compactEnvironmentPayload(
  env: unknown,
  options: {
    includeExpressions: boolean;
    includeProgramSteps: boolean;
    includeLocomotionMeasurement: boolean;
    includeActiveMovementUpdates: boolean;
    includeVisionOperations: boolean;
  },
): unknown {
  if (!isRecord(env)) return env;
  const capabilities = isRecord(env.capabilities) ? (() => {
    const { expressionLibrary, ...rest } = env.capabilities;
    const projectedExpressions = options.includeExpressions && Array.isArray(expressionLibrary)
      ? expressionLibrary.map(entry => isRecord(entry) && typeof entry.name === 'string'
        ? { name: entry.name, ...(typeof entry.label === 'string' ? { label: entry.label } : {}) }
        : entry)
      : undefined;
    const locomotion = isRecord(rest.locomotion) ? (() => {
      if (options.includeProgramSteps) return rest.locomotion;
      const { programSteps: _programSteps, ...restLocomotion } = rest.locomotion;
      return restLocomotion;
    })() : rest.locomotion;
    return {
      ...rest,
      ...(projectedExpressions !== undefined ? { expressionLibrary: projectedExpressions } : {}),
      ...(locomotion !== undefined ? { locomotion } : {}),
    };
  })() : env.capabilities;
  const state = isRecord(env.state) ? (() => {
    const {
      locomotionMeasurement,
      freestyleMovement: _freestyleMovement,
      spatialCuriosity: _spatialCuriosity,
      lastAudioResult: _lastAudioResult,
      lastAudioUtterance: _lastAudioUtterance,
      activeMovementUpdates,
      ...restState
    } = env.state;
    let nextState: Record<string, unknown> = {
      ...restState,
      ...(options.includeActiveMovementUpdates && activeMovementUpdates !== undefined ? { activeMovementUpdates } : {}),
      ...(options.includeLocomotionMeasurement && locomotionMeasurement !== undefined
        ? { locomotionMeasurement: compactLocomotionMeasurement(locomotionMeasurement) }
        : {}),
    };
    if (isRecord(nextState.recognition)) {
      nextState = {
        ...nextState,
        recognition: compactRecognitionTelemetry(nextState.recognition, options.includeVisionOperations),
      };
    }
    if (isRecord(nextState.gateway) && isRecord(nextState.gateway.selectedRobot)) {
      const { status: _rawStatus, ...selectedRobot } = nextState.gateway.selectedRobot;
      nextState = { ...nextState, gateway: { ...nextState.gateway, selectedRobot } };
    }
    return nextState;
  })() : env.state;
  const recognition = isRecord(env.recognition)
    ? compactRecognitionTelemetry(env.recognition, options.includeVisionOperations)
    : env.recognition;
  return {
    ...env,
    capabilities,
    state,
    ...(recognition !== undefined ? { recognition } : {}),
  };
}

export const environmentContextBuilderNode = defineNode({
  id: 'environment_context_builder',
  name: 'Environment Context Builder',
  category: 'environment',
  inputs: [
    { name: 'origin', type: 'string', optional: true, description: 'Turn provenance: human, body_event, or autonomy.' },
    { name: 'autonomyTasks', type: 'array', optional: true, description: 'Available autonomy tasks supplied on an autonomous tick.' },
    { name: 'activeDesires', type: 'array', optional: true, description: 'Active desires supplied on an autonomous tick.' },
    { name: 'activationState', type: 'object', optional: true, description: 'Autonomy activation snapshot supplied on an autonomous tick.' },
    { name: 'batteryVoltage', type: 'number', optional: true, description: 'Reported battery voltage from Environment Bridge Input.' },
    { name: 'bodyState', type: 'string', optional: true, description: 'Reported body state string from Environment Bridge Input.' },
    { name: 'event', type: 'object', optional: true, description: 'Original autonomous event with its recorded source and time.' },
    { name: 'persona', type: 'object', optional: true, description: 'Active persona supplied by Persona Loader.' },
    { name: 'autonomy', type: 'boolean', optional: true, description: 'Select the saved autonomous-input instructions.' },
    { name: 'toolWork', type: 'object', optional: true, description: 'Attributed delegated-work identity, state, result, and error.' },
    { name: 'plannerDecision', type: 'object', optional: true, description: 'Internally authored intention with its recorded observation, reason and time' },
    { name: 'robotObserver', type: 'object', optional: true, description: 'Source and cycle identity of the internally authored intention' },
    { name: 'sourceObservationAt', type: 'string', optional: true, description: 'Recorded observation time supplied with the planner intention' },
    { name: 'delegatedMemories', type: 'array', optional: true, description: 'Historical memories supplied with the planner intention' },
    { name: 'memoryWork', type: 'object', optional: true, description: 'Coordinator lookup selected by intent' },
    { name: 'sourceObservation', type: 'object', optional: true, description: 'Environment observation supplied before task execution' },
    { name: 'sourceExecution', type: 'object', optional: true, description: 'Execution context supplied before task execution' },
    { name: 'selectedContext', type: 'object', optional: true, description: 'Already selected evidence package from the task context builder' },
    { name: 'continueHere', type: 'boolean', optional: true, description: 'Whether the task planner retained this turn instead of transferring it' },
    { name: 'selectedTask', type: 'object', optional: true, description: 'Parsed task selection and its admission result' },
    { name: 'program', type: 'object', optional: true, description: 'Program admitted by the task parser for execution, or null' },
    { name: 'taskResult', type: 'object', optional: true, description: 'Returned program progress, evidence and failure from the execution owner' },
    { name: 'goalAssessment', type: 'object', optional: true, description: 'Completed goal assessment supplied before final response generation' },
    { name: 'resultImages', type: 'array', optional: true, description: 'Validated camera images returned by the selected program' },
    { name: 'resultFrames', type: 'array', optional: true, description: 'Recorded identities and times of the returned images' },
    { name: 'activeExecutions', type: 'array', optional: true, description: 'Unfinished executions available for steering or cancellation' },
    { name: 'observationHistory', type: 'array', optional: true, description: 'Image-linked interpretations supplied by Observation History' },
    { name: 'execution', type: 'object', optional: true, description: 'Checkpointed objective and execution events' },
    { name: 'observation', type: 'object', optional: true, description: 'Environment observation selected for this turn' },
    { name: 'observationCurrent', type: 'boolean', optional: true, description: 'Whether the observation directly triggered this graph execution' },
    { name: 'instruction', type: 'string', optional: true, description: 'Additional task instruction' },
    { name: 'userInstruction', type: 'string', optional: true, description: 'Current human-authored instruction, when present' },
    { name: 'images', type: 'array', optional: true, description: 'Validated model image content parts' },
    { name: 'frames', type: 'array', optional: true, description: 'Frames selected alongside images, in the same order' },
    { name: 'conversationHistory', type: 'array', optional: true, description: 'Shared rolling conversation history' },
    { name: 'memories', type: 'array', optional: true, description: 'Relevant long-term conversational memories' },
    { name: 'personaText', type: 'string', optional: true, description: 'Formatted active persona supplied once to the selector' },
    { name: 'routingAnalysis', type: 'object', optional: true, description: 'Intent Orchestrator route switches for this turn' },
    { name: 'robotStatus', type: 'object', optional: true, description: 'Reusable Robot Status supporting context' },
  ],
  outputs: [
    { name: 'tools', type: 'array', description: 'Exact 6 native OpenAI tool definitions filtered to advertised body capabilities.' },
    { name: 'loopMessages', type: 'array', description: 'Immutable messages[0] + initial user messages[1] for native tool-loop execution.' },
    { name: 'supportsImages', type: 'boolean', description: 'Whether the resolved loop model advertises multimodal image capability.' },
    { name: 'modelRole', type: 'string', description: 'Resolved semantic role for the reasoning loop (persona, autonomy, or fallback planner).' },
    { name: 'enableThinking', type: 'boolean', description: 'True for self-directed autonomy and body_event turns; false on interactive human iteration 1.' },
    { name: 'activeExecutions', type: 'array', description: 'Execution targets supplied to this task decision and its parser' },
    { name: 'currentVisualEvidence', type: 'boolean', description: 'Current images supplied to this task decision' },
    { name: 'receivedInput', type: 'object', description: 'Input received while awaiting selected context' },
    { name: 'selectedContext', type: 'object', description: 'Selected evidence reused by the conversation context builder without new retrieval' },
    { name: 'precomputedResponse', type: 'string', optional: true, description: 'Saved task interpretation for the connected task model only' },
    { name: 'frames', type: 'array', description: 'Exact source frames attached to this model call' },
    { name: 'message', type: 'string', description: 'Prompt-ready environment message' },
    { name: 'messages', type: 'array', description: 'Compact action-selector message array' },
    { name: 'planningMessages', type: 'array', description: 'Original task messages for optional larger-model planning' },
    { name: 'planningSchema', type: 'object', description: 'Original task schema without delegation' },
    { name: 'jsonSchema', type: 'object', description: 'Provider schema constrained to currently advertised capabilities' },
    { name: 'context', type: 'object', description: 'Structured environment context package' },
    { name: 'currentInstruction', type: 'string', description: 'Current user message or internally authored intention' },
    { name: 'instructionSource', type: 'string', description: 'Instruction provenance: user or autonomy' },
    { name: 'location', type: 'object', description: 'Resolved location data' },
    { name: 'map', type: 'object', description: 'Resolved map data' },
    { name: 'images', type: 'array', description: 'Visual frames suitable for image-capable models' },
    { name: 'availableActions', type: 'array', description: 'Available action types' },
  ],
  properties: {
    purpose: 'combined',
    planningDelegation: false,
    specialistPrompt: '',
    systemPrompt: '',
  },
  propertySchemas: {
    autonomySystemPrompt: { type: 'text_multiline', default: '', label: 'Autonomy System Prompt', rows: 16 },
    specialistPrompt: { type: 'text_multiline', default: '', label: 'Specialist Instructions',
      description: 'Instructions for the small Task model only; excluded from delegated and direct larger-planner messages.', rows: 5 },
    planningDelegation: { type: 'boolean', default: false, label: 'Allow Planning Delegation', description: 'Expose the approved optional larger-model planning output for task-only decisions.' },
    purpose: { type: 'select', default: 'combined', label: 'Context Purpose',
      description: 'Tool Loop builds an immutable KV-cacheable prefix and 6 compact tools; Conversation serves single-turn wake-up/delivery; Combined/Task preserve legacy contracts.',
      options: [
        { value: 'tool_loop', label: 'Native Tool Loop Init' },
        { value: 'combined', label: 'Combined Selection' },
        { value: 'task', label: 'Task Decision' },
        { value: 'conversation', label: 'Conversation' },
      ] },
    systemPrompt: {
      type: 'text_multiline',
      default: '',
      label: 'System Prompt',
      description: 'Editable instructions for the connected model call.',
      rows: 5,
    },
  },
  description: 'Builds independently selected task or conversation context from shared sources and correlated recall. Conversation includes the validated selection and returned evidence.',
  async execute(inputs, context, properties) {
    context.abortSignal?.throwIfAborted();
    // ------------------------------------------------------------------------
    // Gate 1 Native Tool-Loop Init (`purpose: 'tool_loop'`)
    // ------------------------------------------------------------------------
    if (properties?.purpose === 'tool_loop') {
      const origin: EmbodiedTurnOrigin = inputs.origin === 'autonomy'
        ? 'autonomy'
        : inputs.origin === 'body_event'
          ? 'body_event'
          : 'human';
      const enableThinking = origin === 'autonomy' || origin === 'body_event';
      const rawInstruction = (typeof inputs.instruction === 'string' && inputs.instruction.trim())
        || (typeof inputs.userInstruction === 'string' && inputs.userInstruction.trim())
        || (isRecord(inputs.plannerDecision) && typeof inputs.plannerDecision.instruction === 'string'
          ? inputs.plannerDecision.instruction.trim()
          : '')
        || (typeof context.userMessage === 'string' ? context.userMessage.trim() : '');
      const observation = isRecord(inputs.observation)
        ? inputs.observation as unknown as EnvironmentObservation
        : null;
      const recalled = inputs.memoryWork
        ? await resolveMemoryWork(inputs.memoryWork, context)
        : undefined;
      const memoryItems = relevantMemoryItems(recalled?.memories ?? inputs.memories);
      const filteredConversationHistory = filterOperationalInnerHistoryEntries(inputs.conversationHistory);
      const suppliedHistory = projectEnvironmentHistory(filteredConversationHistory);
      const recentDialogue = conversationMessages(suppliedHistory.conversation, true, rawInstruction);
      const recentInnerDialogue = suppliedHistory.innerDialogue
        .filter(entry => {
          const rawContent = typeof entry.content === 'string' ? entry.content : '';
          const meta = typeof entry.source === 'string' && entry.source ? { dialogueSource: entry.source } : null;
          return !isOperationalStatusInnerEntry(meta, stripInnerThoughtPrefix(rawContent));
        })
        .map(entry => ({
          ...(typeof entry.type === 'string' && entry.type ? { type: entry.type } : {}),
          content: typeof entry.content === 'string' ? compactInnerDialogueProjection(entry.content) : '',
          ...(typeof entry.source === 'string' && entry.source ? { source: entry.source } : {}),
          ...(typeof entry.timestamp === 'string' && entry.timestamp ? { timestamp: entry.timestamp } : {}),
        }))
        .filter(entry => entry.content.length > 0);
      const personaText = typeof inputs.personaText === 'string' ? inputs.personaText.trim() : '';
      const quietHours = readFactualQuietHours();

      let modelRole: ModelRole = origin === 'autonomy' ? 'autonomy' : 'persona';
      const owner = resolveProfileUsername(context);
      const profileHasModelsRegistry = Boolean(
        owner
        && owner !== 'anonymous'
        && storageClient.exists({
          username: owner,
          category: 'config',
          subcategory: 'etc',
          relativePath: 'models.json',
        }),
      );
      const promptInjectionEnabled = !profileHasModelsRegistry || isPersonaPromptInjectionEnabled(
        owner,
        typeof context.cognitiveMode === 'string' ? context.cognitiveMode : undefined,
      );
      let effectivePersonaText = '';
      if (promptInjectionEnabled) {
        if (personaText) {
          effectivePersonaText = personaText;
        } else if (profileHasModelsRegistry && owner) {
          try {
            const hasCoreFile = storageClient.exists({
              username: owner,
              category: 'config',
              subcategory: 'persona',
              relativePath: 'core.json',
            });
            if (hasCoreFile) {
              const loadedPersona = loadPersonaWithFacet(owner);
              if (loadedPersona !== null) {
                const formattedResult = await PersonaFormatterNode.execute(
                  { persona: loadedPersona },
                  context,
                  {
                    includeIdentity: true,
                    includeBackground: true,
                    includePersonality: true,
                    includeValues: true,
                    includeGoals: true,
                  },
                );
                if (typeof formattedResult.formatted === 'string') {
                  effectivePersonaText = formattedResult.formatted.trim();
                }
              }
            }
          } catch (error) {
            if (error instanceof Error && /locked|unavailable|fallback/i.test(error.message)) {
              throw error;
            }
            // Missing or uninitialized persona facet config in partial profiles: leave empty.
          }
        }
      }
      let loopPromptDistilled = (context as Record<string, unknown>).promptDistilledToolLoop === true;
      let supportsImages = false;
      if (owner || context.cognitiveMode) {
        const resolveForRole = (role: ModelRole) => (
          context.cognitiveMode
            ? resolveModelForCognitiveMode(context.cognitiveMode, role, owner)
            : resolveModel(role, undefined, owner)
        );
        try {
          const resolved = resolveForRole(modelRole);
          if (resolved.metadata?.promptDistilled === true || resolved.options?.promptDistilled === true) {
            loopPromptDistilled = true;
          }
          supportsImages = Array.isArray(resolved.capabilities) && resolved.capabilities.includes('image');
        } catch {
          if (modelRole === 'persona') {
            try {
              const fallback = resolveForRole('planner');
              modelRole = 'planner';
              if (fallback.metadata?.promptDistilled === true || fallback.options?.promptDistilled === true) {
                loopPromptDistilled = true;
              }
              supportsImages = Array.isArray(fallback.capabilities) && fallback.capabilities.includes('image');
            } catch {
              // Leave defaults when no profile registry is present (e.g., isolated unit test).
            }
          }
        }
      }

      const allowBigBrother = loopPromptDistilled
        ? true
        : (!owner ? true : Boolean(resolveBigBrotherDelegationModel(owner, context.cognitiveMode ?? 'environment')));
      const tools = buildEmbodiedNativeTools(
        observation?.capabilities ?? null,
        loopPromptDistilled ? undefined : { allowBigBrother },
      );
      const systemContent = buildToolLoopSystemPrompt({
        promptDistilled: loopPromptDistilled,
        personaSummary: (!loopPromptDistilled && personaText && promptInjectionEnabled) ? personaText : undefined,
        customSystemPrompt: typeof properties?.systemPrompt === 'string' ? properties.systemPrompt : undefined,
      });

      const currentTask = context.graphExecution?.task?.();
      const activeObjective = currentTask && !currentTask.decision.objectiveComplete
        ? {
            objectiveId: currentTask.objectiveId,
            objective: currentTask.objective,
            ...(currentTask.decision.nextInstruction ? { nextHint: currentTask.decision.nextInstruction } : {}),
            ...(currentTask.decision.completionEvidence ? { evidenceFrameId: currentTask.decision.completionEvidence } : {}),
          }
        : null;

      const autonomyTasks = Array.isArray(inputs.autonomyTasks) ? inputs.autonomyTasks : [];
      const activeDesires = Array.isArray(inputs.activeDesires) ? inputs.activeDesires : [];
      const activationState = isRecord(inputs.activationState) ? inputs.activationState : null;
      const autonomyContext = origin === 'autonomy'
        ? {
            ...(activationState?.mode ? { mode: activationState.mode } : {}),
            ...(activationState?.inactivity ? { inactivity: activationState.inactivity } : {}),
            ...(autonomyTasks.length
              ? {
                  available_agents: autonomyTasks.map((t: any) => ({
                    id: t.id,
                    name: t.name,
                    description: t.description,
                  })),
                }
              : {}),
            ...(activeDesires.length
              ? {
                  active_desires: activeDesires.map((d: any) => ({
                    id: d.id,
                    title: d.title,
                    status: d.status,
                    ...(d.description ? { description: String(d.description) } : {}),
                  })),
                }
              : {}),
          }
        : null;

      const turnTimestamp = typeof context.currentTime === 'string' ? context.currentTime : new Date().toISOString();
      const companionContext = buildCompactToolLoopCompanionContext({
        owner,
        personaInput: inputs.persona,
        robotOperatorContext: (context as Record<string, unknown>).robotOperatorContext,
        observation,
        sessionId: typeof context.sessionId === 'string' ? context.sessionId : null,
        referenceTime: turnTimestamp,
      });

      const personaName = resolveToolLoopPersonaName({
        owner,
        personaInput: inputs.persona,
        companionContext,
      });
      const resolvedSpeaker = origin === 'human'
        ? resolveToolLoopHumanSpeaker({ owner, personaName, observation })
        : origin;
      const resolvedChannel = origin === 'human'
        ? resolveToolLoopHumanChannel(observation)
        : undefined;

      const userContent = buildToolLoopInitialUserMessage({
        origin,
        speaker: resolvedSpeaker,
        ...(resolvedChannel ? { channel: resolvedChannel } : {}),
        request: rawInstruction,
        observation,
        batteryVoltage: typeof inputs.batteryVoltage === 'number' ? inputs.batteryVoltage : null,
        bodyState: typeof inputs.bodyState === 'string' ? inputs.bodyState : undefined,
        bodyEvent: isRecord(inputs.event)
          ? inputs.event
          : (origin === 'body_event' && isRecord(observation?.state?.bodyEvent) ? observation.state.bodyEvent : null),
        autonomyContext,
        activeObjective,
        recentDialogue,
        recentInnerDialogue,
        recalledMemories: memoryItems,
        personaPrompt: effectivePersonaText || undefined,
        companionContext,
        quietHours,
        timestamp: turnTimestamp,
      });

      const inlineBodyEventVisual = origin === 'body_event' && supportsImages
        ? extractInlineObservationImage(observation)
        : null;
      let initialUserContent: ProviderMessageContent = userContent;
      if (inlineBodyEventVisual) {
        context.graphExecution?.recordFrames?.([inlineBodyEventVisual.frame]);
        const projectedDataUrl = await projectVlmJpegDataUrl(inlineBodyEventVisual.dataUrl);
        initialUserContent = [
          { type: 'image_url', image_url: { url: projectedDataUrl } },
          { type: 'text', text: userContent },
        ];
      }

      const dialoguePrefix = buildToolLoopDialoguePrefixMessages(recentDialogue);
      const loopMessages: ProviderMessage[] = [
        { role: 'system', content: systemContent },
        ...dialoguePrefix,
        { role: 'user', content: initialUserContent },
      ];

      return {
        tools,
        loopMessages,
        messages: loopMessages,
        supportsImages,
        modelRole,
        enableThinking,
        frames: inlineBodyEventVisual ? [inlineBodyEventVisual.frame] : [],
        message: userContent,
        currentInstruction: rawInstruction,
        instructionSource: origin === 'human' ? 'user' : 'autonomy',
        availableActions: observation?.capabilities.actions ?? [],
        context: {
          kind: 'environment_tool_loop',
          origin,
          enableThinking,
          quietHours,
          supportsImages,
          modelRole,
          memoryCount: memoryItems.length,
          recentDialogueCount: dialoguePrefix.length,
          recentInnerDialogueCount: recentInnerDialogue.length,
        },
      };
    }

    const userTurnRequestsReply = Boolean(typeof inputs.userInstruction === 'string' && inputs.userInstruction.trim())
      && (inputs.selectedTask?.taskDecision?.outcome === 'request_user'
        || inputs.goalAssessment?.outcome === 'request_user');
    const needsConversation = !isRecord(inputs.routingAnalysis)
      || inputs.routingAnalysis.needsResponse !== false
      || userTurnRequestsReply;
    // An interrupted program hands input to continuation before conversation recall.
    if (properties?.purpose === 'conversation'
      && (!needsConversation || inputs.continueHere === false || inputs.program && inputs.taskResult?.done !== true)) return {};
    // Quiet hours are supplied as factual context rather than silently suppressing speech.
    const consumer = properties?.purpose === 'conversation' ? 'conversation' : 'task';
    const useTaskSelectedContext = consumer === 'conversation'
      && (!Array.isArray(inputs.routingAnalysis?.conversationContext)
        || (inputs.routingAnalysis.needsResponse === false && userTurnRequestsReply
          && inputs.routingAnalysis.conversationContext.length === 0 && isRecord(inputs.selectedContext)));
    const directlyConnectedContext = consumer === 'conversation' && !isRecord(inputs.routingAnalysis);
    const routingAnalysis = selectedEnvironmentRoutes(isRecord(inputs.routingAnalysis) ? inputs.routingAnalysis : {}, consumer);
    const recalled = routingAnalysis.needsMemory === true && inputs.memoryWork
      ? await resolveMemoryWork(inputs.memoryWork, context) : undefined;
    const environmentSelected = directlyConnectedContext || routingAnalysis.needsEnvironment === true || routingAnalysis.needsVision === true
      || (!Array.isArray(inputs.routingAnalysis?.taskContext) && routingAnalysis.needsAction === true);
    const initialObservation = consumer === 'conversation' ? inputs.sourceObservation : inputs.observation;
    const suppliedObservation = isRecord(initialObservation)
      ? initialObservation as unknown as EnvironmentObservation
      : null;
    // Intent selects optional evidence, not the interfaces the informed model
    // may use. Keep the adapter's capability catalog available after retrieval.
    const observation = suppliedObservation && (environmentSelected ? suppliedObservation : {
      adapter: suppliedObservation.adapter, environmentId: suppliedObservation.environmentId,
      sessionId: suppliedObservation.sessionId, timestamp: suppliedObservation.timestamp,
      capabilities: suppliedObservation.capabilities,
    });

    const location = observation?.location ?? null;
    const map = observation?.map ?? null;
    const images = Array.isArray(inputs.images)
      ? inputs.images.filter(part => isRecord(part) && part.type === 'image_url')
      : [];
    const effectiveObservation: EnvironmentObservation | null = observation;

    const systemPrompt = String((inputs.autonomy === true ? properties?.autonomySystemPrompt : properties?.systemPrompt) ?? '');
    const conversationalInstruction = typeof inputs.instruction === 'string'
      ? inputs.instruction.trim()
      : '';
    const personaText = (Array.isArray(inputs.routingAnalysis?.taskContext) ? routingAnalysis.needsPersona : true) && typeof inputs.personaText === 'string'
      ? inputs.personaText.trim()
      : '';
    const liveStatus = (routingAnalysis.needsRobotStatus === true || environmentSelected
      || (consumer === 'conversation' && Array.isArray(inputs.resultImages) && inputs.resultImages.length > 0)) && typeof context.username === 'string'
      ? await readRobotStatusLive(context.username, suppliedObservation?.sessionId ?? inputs.robotStatus?.body?.sessionId) : undefined;
    const robotStatus = routingAnalysis.needsRobotStatus === true
      ? { ...(isRecord(inputs.robotStatus) ? inputs.robotStatus : {}), ...(liveStatus ? { live: compactLiveRobotStatusForModel(liveStatus) } : {}) } : null;
    const userInstruction = typeof inputs.userInstruction === 'string'
      ? inputs.userInstruction.trim()
      : '';
    const plannerDecision = !userInstruction && !conversationalInstruction && isRecord(inputs.plannerDecision)
      && typeof inputs.plannerDecision.instruction === 'string' ? inputs.plannerDecision : null;
    const rawInstruction = conversationalInstruction || userInstruction
      || (typeof plannerDecision?.instruction === 'string' ? plannerDecision.instruction : '');
    const inputSource = plannerDecision || isRecord(inputs.event) && !userInstruction && !conversationalInstruction ? 'autonomy' : 'user';
    const directUserTurn = Boolean(userInstruction);
    const replyToContent = directUserTurn && typeof context.replyToContent === 'string'
      ? context.replyToContent.trim()
      : '';
    const includeRecentHistory = routingAnalysis.needsConversationHistory === true
      && (directUserTurn || Boolean(plannerDecision));
    const taskSelectedVision = useTaskSelectedContext
      && Array.isArray(inputs.routingAnalysis?.taskContext)
      && inputs.routingAnalysis.taskContext.includes('vision');
    const useImages = (directlyConnectedContext || routingAnalysis.needsVision === true || taskSelectedVision)
      && images.length > 0;
    const selectedImages = useImages ? images : [];
    const selectedFrames = useImages && Array.isArray(inputs.frames)
      ? inputs.frames as EnvironmentVisualFrame[] : [];
    const execution = routingAnalysis.needsExecutionContext === true ? (consumer === 'conversation' ? inputs.sourceExecution : inputs.execution) : null;
    const activeExecutions = routingAnalysis.needsExecutionContext === true && Array.isArray(inputs.activeExecutions)
      ? inputs.activeExecutions as EnvironmentExecutionTarget[] : [];
    const observationFrameIds = new Set([
      suppliedObservation?.visual?.id,
      ...(suppliedObservation?.visuals ?? []).map(frame => frame.id),
    ].filter(Boolean));
    const currentVision = useImages && inputs.observationCurrent === true
      && selectedFrames.some(frame => observationFrameIds.has(frame.id));
    const actionRouteSelected = Boolean(observation?.capabilities.actions.length);
    const withoutUnselectedVision = effectiveObservation
      ? useImages
        ? effectiveObservation
        : { ...effectiveObservation, visual: undefined, visuals: undefined }
      : null;
    const promptObservation = withoutUnselectedVision && inputs.observationCurrent !== true
      ? {
          ...withoutUnselectedVision,
          feedback: [],
          metadata: {},
        }
      : withoutUnselectedVision;
    const suppliedHistory = projectEnvironmentHistory(filterOperationalInnerHistoryEntries(inputs.conversationHistory));
    const history = conversationMessages(
      suppliedHistory.conversation,
      includeRecentHistory,
      rawInstruction,
    );
    const routedMemories = routingAnalysis.needsMemory === true ? (recalled?.memories ?? inputs.memories) : [];
    const memoryItems = relevantMemoryItems(routedMemories);
    const selectorContext = buildEnvironmentSelectorSystemPrompt({
      systemPrompt,
    });
    const renderedContent = (content: string) => selectedImages.length
      ? [{
          type: 'text' as const,
          text: `The attached images are what you saw at the corresponding visualFrames times.\n${content}`,
        }, ...selectedImages]
      : content;
    const envelope = buildEnvironmentSelectorEnvelope({
      execution: execution ?? null,
      activeExecutions,
      instruction: rawInstruction,
      observation: promptObservation,
      visualFrames: selectedFrames,
      observationHistory: environmentSelected && Array.isArray(inputs.observationHistory) ? inputs.observationHistory : [],
      recentConversation: history,
      innerDialogue: (directUserTurn || inputSource === 'autonomy')
        ? suppliedHistory.innerDialogue.slice(-8)
        : [],
      currentTime: typeof context.currentTime === 'string' ? context.currentTime : undefined,
      memories: memoryItems,
      personaText,
      robotStatus,
      recognition: liveStatus?.recognition,
      replyToContent,
      inputSource,
      routing: routingAnalysis as Record<string, boolean>,
      currentObservation: inputs.observationCurrent === true,
      currentVisionAvailable: currentVision,
    });
    const selectedSleepCycle = recalled?.selectedSleepCycle;
    const taskEnvelope = context.environmentTaskEvidence || selectedSleepCycle !== undefined
      ? JSON.stringify({ ...JSON.parse(envelope),
          ...(context.environmentTaskEvidence ? { taskResultEvidence: context.environmentTaskEvidence } : {}),
          ...(selectedSleepCycle !== undefined ? { selectedSleepCycle } : {}),
        }) : envelope;
    let message = plannerDecision ? JSON.stringify({ ...JSON.parse(taskEnvelope), plannerDecision,
      robotObserver: inputs.robotObserver ?? null,
      sourceObservationAt: inputs.sourceObservationAt ?? null,
      delegatedMemories: relevantMemoryItems(inputs.delegatedMemories),
    }) : taskEnvelope;
    if (properties?.purpose === 'conversation') {
      const selected = useTaskSelectedContext ? (inputs.selectedContext ?? JSON.parse(message)) : JSON.parse(message);
      const { capabilityRules: _rules, ...evidence } = selected;
      if (evidence.robotStatus?.live && liveStatus) evidence.robotStatus = { ...evidence.robotStatus, live: liveStatus };
      if (evidence.robotStatus) evidence.robotStatus = projectRobotStatusContext(evidence.robotStatus, false);
      if (evidence.currentEnvironment && liveStatus) {
        // Rebuild frame association and ages for this model call, including saved
        // task context. A recent detection is not necessarily in an attached still.
        evidence.currentEnvironment.recognition = JSON.parse(buildEnvironmentSelectorEnvelope({
          instruction: rawInstruction, observation: suppliedObservation,
          visualFrames: selectedFrames.length ? selectedFrames : (inputs.frames ?? []),
          recognition: liveStatus.recognition,
        })).currentEnvironment?.recognition;
      }
      const environment = evidence.currentEnvironment;
      const selectedTask = inputs.selectedTask ?? {};
      const taskResult = inputs.taskResult;
      const hasReturnedImages = Array.isArray(inputs.resultImages) && inputs.resultImages.length > 0;
      const returned = taskResult && isRecord(inputs.observation)
        ? JSON.parse(buildEnvironmentSelectorEnvelope({ instruction: evidence.currentInstruction,
            observation: inputs.observation as unknown as EnvironmentObservation,
            visualFrames: hasReturnedImages ? inputs.resultFrames : (selectedFrames.length ? selectedFrames : (inputs.frames ?? [])),
            recognition: liveStatus?.recognition }))
        : undefined;
      // Retain dated input images when this program returned none. Their old
      // frame times remain explicit alongside the new action evidence.
      if (returned && !hasReturnedImages) returned.currentEnvironment.visualFrames = environment?.visualFrames ?? [];
      const includeLocomotionMeasurement = Boolean(taskResult || selectedTask.program);
      const compactEnvironment = (env: unknown) => compactEnvironmentPayload(env, {
        includeExpressions: false,
        includeProgramSteps: false,
        includeLocomotionMeasurement,
        includeActiveMovementUpdates: false,
        includeVisionOperations: false,
      });
      const compactEvidence = (items: unknown) => {
        if (!Array.isArray(items)) return items;
        return items.map(item => {
          if (typeof item !== 'string' || !item.trimStart().startsWith('{')) return item;
          try {
            const parsed = JSON.parse(item);
            if (!isRecord(parsed)) return item;
            const next: Record<string, unknown> = { ...parsed };
            if (next.initial !== undefined) next.initial = compactLocomotionMeasurement(next.initial);
            if (next.latest !== undefined) next.latest = compactLocomotionMeasurement(next.latest);
            if (isRecord(next.progress)) {
              if (next.latest !== undefined && next.progress.measurement !== undefined) {
                const { measurement: _duplicateLatest, ...restProgress } = next.progress;
                if (Object.keys(restProgress).length > 0) next.progress = restProgress;
                else delete next.progress;
              } else if (next.progress.measurement !== undefined) {
                next.progress = {
                  ...next.progress,
                  measurement: compactLocomotionMeasurement(next.progress.measurement),
                };
              }
            }
            return next;
          } catch {
            return item;
          }
        });
      };
      const hasCurrentEnvironment = Boolean(returned?.currentEnvironment || evidence.currentEnvironment);
      const includeTelemetrySnapshots = inputs.routingAnalysis?.needsExecutionContext === true || !hasCurrentEnvironment;
      const compactExecution = (exec: unknown) => {
        if (!isRecord(exec) || !Array.isArray(exec.events)) return exec;
        const events = (filterExecutionLoopChurn(exec.events as any[]) as any[])
          .filter(event => {
            if (includeTelemetrySnapshots || !isRecord(event)) return true;
            if (event.kind === 'perception_received') return false;
            if (event.kind === 'observation_received') {
              const payload = isRecord(event.payload) ? event.payload : undefined;
              const obs = isRecord(payload?.environmentObservation) ? payload.environmentObservation : undefined;
              const hasAction = Boolean(event.actionId);
              const hasVisual = Boolean(obs && (obs.visual !== undefined || (Array.isArray(obs.visuals) && obs.visuals.length > 0)));
              const hasFeedback = Boolean(obs && obs.feedback !== undefined);
              return hasAction || hasVisual || hasFeedback;
            }
            return true;
          })
          .map(event => {
            if (!isRecord(event) || !isRecord(event.payload)) return event;
            const payload = event.payload;
            if (event.kind === 'observation_received' && payload.environmentObservation !== undefined) {
              return {
                ...event,
                payload: { ...payload, environmentObservation: compactEnvironment(payload.environmentObservation) },
              };
            }
            if (event.kind === 'perception_received' && payload.locomotionMeasurement !== undefined) {
              return {
                ...event,
                payload: { ...payload, locomotionMeasurement: compactLocomotionMeasurement(payload.locomotionMeasurement) },
              };
            }
            if (event.kind === 'work_result' && isRecord(payload.result) && isRecord(payload.result.result)
              && isRecord(payload.result.result.vision) && payload.result.result.vision.locomotionMeasurement !== undefined) {
              const vision = payload.result.result.vision;
              return {
                ...event,
                payload: {
                  ...payload,
                  result: {
                    ...payload.result,
                    result: {
                      ...payload.result.result,
                      vision: { ...vision, locomotionMeasurement: compactLocomotionMeasurement(vision.locomotionMeasurement) },
                    },
                  },
                },
              };
            }
            return event;
          });
        return { ...exec, events };
      };
      if (evidence.currentEnvironment) evidence.currentEnvironment = compactEnvironment(evidence.currentEnvironment);
      if (evidence.execution) evidence.execution = compactExecution(evidence.execution);
      const conversationOwner = resolveProfileUsername(context);
      const conversationProfileHasModelsRegistry = Boolean(
        conversationOwner
        && conversationOwner !== 'anonymous'
        && storageClient.exists({
          username: conversationOwner,
          category: 'config',
          subcategory: 'etc',
          relativePath: 'models.json',
        }),
      );
      const conversationPromptInjectionEnabled = !conversationProfileHasModelsRegistry
        || isPersonaPromptInjectionEnabled(
          conversationOwner,
          typeof context.cognitiveMode === 'string' ? context.cognitiveMode : undefined,
        );
      if (!conversationPromptInjectionEnabled && 'activePersona' in evidence) {
        delete evidence.activePersona;
      }
      const activePersona = isRecord(inputs.persona) ? (() => {
        const { $schema: _s, version: _v, lastUpdated: _u, learningProvenance: _l, notes: _n, decisionHeuristics: _d, ...rest } = inputs.persona;
        return rest;
      })() : inputs.persona;
      const conversationMessage = serializeContext({ ...evidence,
        ...(inputs.event ? { event: inputs.event } : {}),
        ...(Object.hasOwn(inputs, 'persona') && conversationPromptInjectionEnabled ? { activePersona } : {}),
        ...(Object.hasOwn(inputs, 'robotStatus') && !Array.isArray(inputs.routingAnalysis?.conversationContext)
          ? { robotStatus: projectRobotStatusContext(inputs.robotStatus, false) } : {}),
        ...(Array.isArray(inputs.frames) && !Array.isArray(inputs.routingAnalysis?.conversationContext)
          ? { visualFrames: inputs.frames.map(({ dataUrl: _pixels, url: _url, ...frame }: EnvironmentVisualFrame) => frame) } : {}),
        ...(inputs.goalAssessment ? { goalAssessment: inputs.goalAssessment } : {}),
        ...(inputs.toolWork ? { toolWork: inputs.toolWork } : inputs.routingAnalysis?.needsToolUse === true
          ? { toolWork: { state: 'selected', request: rawInstruction } } : {}),
        ...(returned ? { currentEnvironment: compactEnvironment(returned.currentEnvironment),
          evidenceAvailability: returned.evidenceAvailability } : {}),
        ...(taskResult ? { execution: compactExecution(inputs.execution ?? evidence.execution),
          taskResult: { done: taskResult.done, objectiveComplete: taskResult.objectiveComplete,
            stepIndex: taskResult.stepIndex, evidence: compactEvidence(taskResult.evidence),
            failure: taskResult.failure, identificationError: taskResult.identificationError, capturedFrameIds: taskResult.capturedFrameIds,
            planningRequired: taskResult.planningRequired, acquisition: taskResult.acquisition,
            visionResult: taskResult.visionResult, queryId: taskResult.queryId,
            perception: taskResult.perception } } : {}),
        selectedTask });
      const images = hasReturnedImages ? inputs.resultImages : selectedImages;
      return { receivedInput: recalled?.receivedInput, selectedContext: evidence, message: conversationMessage, messages: [
        { role: 'system', content: systemPrompt.trim() },
        { role: 'user', content: images.length ? [
          { type: 'text', text: `The attached images are what you saw at the corresponding visualFrames times.\n${conversationMessage}` }, ...images,
        ] : conversationMessage },
      ] };
    }

    const jsonSchema = buildEnvironmentSelectorJsonSchema({
      includeResponse: properties?.purpose !== 'task',
      activeExecutions,
      actions: promptObservation?.capabilities.actions ?? [],
      locomotion: promptObservation?.capabilities.locomotion,
      expressions: promptObservation?.capabilities.expressionLibrary?.map(entry => entry.name) ?? [],
      actionRouteSelected,
      // Detector operations are advertised interfaces, independent of whether
      // intent selected recognition evidence for this model call.
      visionOperations: (suppliedObservation?.state?.recognition as { visionOperations?: string[] } | undefined)?.visionOperations ?? [],
    });

    const delegation = properties?.purpose === 'task' && properties.planningDelegation === true;
    const readableContext = JSON.parse(message);
    const promptDistilledSelector = delegation && (
      (context as Record<string, unknown>).promptDistilledSpecialist === true
      || (() => {
        try {
          const owner = resolveProfileUsername(context);
          if (!owner && !context.cognitiveMode) return false;
          const resolved = context.cognitiveMode
            ? resolveModelForCognitiveMode(context.cognitiveMode, 'environmentActionSelector', owner)
            : resolveModel('environmentActionSelector', undefined, owner);
          return resolved.metadata?.promptDistilled === true || resolved.options?.promptDistilled === true;
        } catch {
          return false;
        }
      })()
    );
    const specialistReadableContext = (() => {
      let next = readableContext;
      if (delegation && next.currentEnvironment) {
        next = {
          ...next,
          currentEnvironment: compactEnvironmentPayload(next.currentEnvironment, {
            includeExpressions: true,
            includeProgramSteps: false,
            includeLocomotionMeasurement: true,
            includeActiveMovementUpdates: true,
            includeVisionOperations: true,
          }),
        };
      }
      if (promptDistilledSelector) {
        const { capabilityRules: _capabilityRules, ...rest } = next;
        return rest;
      }
      return next;
    })();
    const specialistMessage = delegation ? serializeContext(specialistReadableContext) : undefined;
    const plannerAffordances = isRecord(effectiveObservation?.state)
      ? projectSpatialAffordances((effectiveObservation.state as Record<string, unknown>).spatialCuriosity)
      : undefined;
    if (plannerAffordances && isRecord(readableContext.currentEnvironment)) {
      readableContext.currentEnvironment.spatialAffordances = plannerAffordances;
      message = JSON.stringify(readableContext);
    }
    const modelMessage = serializeContext(readableContext);
    const planningSchema = withVisualObservationSchema(jsonSchema, selectedFrames);
    const planningMessages = [
      { role: 'system', content: selectorContext },
      { role: 'user', content: renderedContent(modelMessage) },
    ];
    const specialistPrompt = delegation && typeof properties.specialistPrompt === 'string' ? properties.specialistPrompt.trim() : '';
    const delegatedSchema = delegation ? { ...planningSchema, anyOf: [...planningSchema.anyOf, {
      type: 'object', description: PLANNING_DELEGATION_DESCRIPTION,
      properties: { delegatePlanning: { const: true } }, required: ['delegatePlanning'], additionalProperties: false,
    }] } : planningSchema;
    const specialistSystemContent = promptDistilledSelector
      ? PROMPT_DISTILLED_SPECIALIST_HEADERS.task
      : [selectorContext, PLANNING_DELEGATION_DESCRIPTION, specialistPrompt].filter(Boolean).join('\n\n');
    return {
      planningMessages, planningSchema,
      activeExecutions, currentVisualEvidence: currentVision,
      receivedInput: recalled?.receivedInput,
      selectedContext: JSON.parse(message),
      precomputedResponse: context.environmentInterpretation?.response
        ?? context.precomputedEnvironmentPlan?.response
        ?? (routingAnalysis.needsToolUse === true && routingAnalysis.needsAction !== true
          ? JSON.stringify({ taskDecision: null, program: null }) : undefined),
      message: specialistMessage ?? message,
      jsonSchema: delegatedSchema,
      frames: selectedFrames,
      messages: [
        { role: 'system', content: delegation ? specialistSystemContent : selectorContext },
        {
          role: 'user',
          content: delegation ? specialistMessage! : renderedContent(modelMessage),
        },
      ],
      context: {
        kind: 'environment',
        observation: effectiveObservation,
        state: effectiveObservation?.state ?? {},
        text: effectiveObservation?.text ?? [],
        location,
        map,
        visual: selectedFrames.at(-1) ?? null,
        visuals: selectedFrames,
        feedback: effectiveObservation?.feedback ?? [],
        conversationHistory: history,
        memories: Array.isArray(routedMemories)
          ? routedMemories
          : isRecord(routedMemories) && Array.isArray(routedMemories.memories)
            ? routedMemories.memories
            : [],
        personaIncluded: Boolean(personaText),
        robotStatusIncluded: routingAnalysis.needsRobotStatus === true && Boolean(robotStatus),
        routingAnalysis,
        contextSelection: {
          recentHistory: includeRecentHistory,
          recentHistoryCount: history.length,
          semanticMemory: memoryItems.length > 0,
        },
        contextAdmission: {
          environment: Boolean(effectiveObservation),
          vision: useImages,
          actionContracts: actionRouteSelected,
          selector: true,
        },
        imageSelection: {
          requested: routingAnalysis.needsVision === true,
          available: images.length,
          used: selectedImages.length,
        },
      },
      currentInstruction: rawInstruction,
      instructionSource: inputSource,
      location,
      map,
      images: selectedImages,
      availableActions: effectiveObservation?.capabilities.actions ?? [],
    };
  },
});
