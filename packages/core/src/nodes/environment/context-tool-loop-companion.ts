import { isRecord } from './context-builder-helpers.js';
import { getActiveFacet, loadPersonaCore, type PersonaCore } from '../../identity.js';
import { storageClient } from '../../storage-client.js';
import {
  buildSubconsciousCompanionContext,
  DEFAULT_HOMEOSTATIC_AFFECT,
  ENVIRONMENT_TRANSITION_WINDOW_MS,
  resolveObservationRobotId,
} from '../../subconscious-governor/foreground-mind.js';
import type { EnvironmentObservation } from '../../environment-interface/index.js';

const MAX_COMPANION_CONTEXT_CHARS = 600;
const TERMINAL_GOAL_STATUSES = new Set(['completed', 'archived', 'rejected', 'abandoned']);
const GENERIC_HUMAN_SPEAKER_NAMES = new Set([
  'robot microphone',
  'microphone',
  'mic',
  'operator',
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

export function resolveToolLoopPersonaName(params: {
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
  companionContext?: Record<string, unknown> | null;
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

  // 2b. Configured companion.human_name when owner === personaName and view is not multi-person ambiguous
  const configuredHumanName = typeof params.companionContext?.human_name === 'string'
    ? params.companionContext.human_name.trim()
    : '';
  if (
    matchedPersonNames.size <= 1
    && configuredHumanName
    && !GENERIC_HUMAN_SPEAKER_NAMES.has(configuredHumanName.toLowerCase())
    && !equalsPersonaName(configuredHumanName, personaName)
  ) {
    return configuredHumanName;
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

export function buildCompactToolLoopCompanionContext(params: {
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
