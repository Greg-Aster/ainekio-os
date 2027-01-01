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
  getTargetUser,
  getUserByUsername,
  withUserContext,
  submitInnerReflection,
  getActiveBackend,
  getUserContext,
  submitDesireAgent,
  createDesireFromCandidate,
  hasDesireActivationCapacity,
  loadConfig,
  isAgencyEnabled,
  getEnabledSources,
  saveDesire,
  listPendingDesires,
  listActiveDesires,
  listNascentDesires,
  listDesiresByStatus,
  incrementMetric,
  initializeAgencyStorage,
  pruneExpiredDesires,
  markGeneratorInputsAnalyzed,
  type DesireCandidate,
  type DesireReinforcementDecision,
} from '@metahuman/core';
import {
  LOG_PREFIX,
  assertValidGeneratorUsername,
  assertMatchesTriggerLock,
  auditCycleOutcome,
  parseDesireGeneratorArgs,
  type DesireGeneratorOptions,
  type DesireGeneratorResult,
  type AgencyModelCallReport,
  type AgencyCreatedDesire,
  type AgencyReviewReport,
} from './types.js';
import {
  selectRecentUserRequests,
  gatherInputs,
  filterFreshGeneratorInputs,
  countEvidenceBySource,
} from './inputs.js';
import { runDesireGenerationCycle } from './graph-runner.js';
import {
  selectUniqueDesireCandidates,
  loadNurturableDesires,
  reconcileSavedZeroDesires,
  projectedArchiveCount,
  applyNurtureDecisions,
  checkActivations,
  formatAgencyReview,
} from './nurture.js';

export type {
  DesireGeneratorOptions,
  DesireGeneratorResult,
  AgencyReviewReport,
};
export {
  selectUniqueDesireCandidates,
  selectRecentUserRequests,
  gatherInputs,
  filterFreshGeneratorInputs,
  formatAgencyReview,
  parseDesireGeneratorArgs,
};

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

  const enabled = await isAgencyEnabled(username);
  if (!enabled) {
    console.log(`${LOG_PREFIX} Agency disabled for user ${username}`);
    return 0;
  }

  const config = await loadConfig(username);
  await initializeAgencyStorage(username);
  await reconcileSavedZeroDesires(username);

  const enabledSources = await getEnabledSources(username);
  if (enabledSources.length === 0) {
    console.log(`${LOG_PREFIX} No enabled sources`);
    return 0;
  }

  const gatheredInputs = await gatherInputs(username, enabledSources);
  const fresh = await filterFreshGeneratorInputs(username, gatheredInputs);
  const inputs = fresh.inputs;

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

  // DECISION PHASE: all model output is obtained and validated before mutation.
  const cycleNow = new Date().toISOString();
  const [nurturableDesires, currentActiveDesires] = await Promise.all([
    loadNurturableDesires(username),
    listActiveDesires(username),
  ]);
  const hasFreshEvidence = fresh.tokens.length > 0;
  const desiresToReinforce = nurturableDesires;
  const currentNascentDesires = nurturableDesires.filter(desire => desire.status === 'nascent');
  const maxOpenDesires = config.limits.maxActiveDesires + config.limits.maxPendingDesires;
  const shouldReinforce = desiresToReinforce.length > 0 && hasFreshEvidence;
  const baselineProjectedOpenCount = currentActiveDesires.length
    + currentNascentDesires.length
    - projectedArchiveCount([...currentActiveDesires, ...currentNascentDesires], new Map(), config, cycleNow);
  const shouldRunCycleGraph = shouldReinforce || (hasGenerationInputs && baselineProjectedOpenCount < maxOpenDesires);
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
      };
  const reinforcements = cycleDecision.reinforcements;
  const projectedOpenCount = cycleDecision.projectedOpenCount;
  const canGenerate = cycleDecision.canGenerate;
  const reinforcementDecision = { reinforcements, modelCall: cycleDecision.reinforcementModelCall };
  const generationDecision = { candidates: cycleDecision.candidates, modelCall: cycleDecision.generationModelCall };
  const candidates = generationDecision.candidates;

  // COMMIT PHASE: apply only the complete, validated cycle decision.
  const nurtureResult = await applyNurtureDecisions(
    username,
    nurturableDesires,
    reinforcements,
    config,
    cycleNow,
  );
  await pruneExpiredDesires(username, config, cycleNow);

  const activated = await checkActivations(username, config);

  if (!hasGenerationInputs) {
    console.log(`${LOG_PREFIX} No inputs available for new desire generation`);
  } else if (!canGenerate) {
    console.log(`${LOG_PREFIX} Desire limit remains reached after projected decay (${projectedOpenCount}), skipping new generation`);
  } else if (candidates.length === 0) {
    console.log(`${LOG_PREFIX} No new desires identified`);
  }

  const [updatedNascent, updatedActive] = await Promise.all([
    listNascentDesires(username),
    listActiveDesires(username),
  ]);
  const updatedTotal = updatedActive.length + updatedNascent.length;
  const committedOpenDesires = await loadNurturableDesires(username);
  const existingSummaries = [
    ...inputs.recentlyRejected,
    ...committedOpenDesires.map(d => ({
      id: d.id,
      title: d.title,
      source: d.source,
      status: d.status,
      strength: d.strength,
      outcomeKey: d.outcomeKey,
      completionCriteria: d.completionCriteria,
    })),
  ];
  const uniqueCandidates = selectUniqueDesireCandidates(candidates, existingSummaries);
  const availableSlots = Math.max(0, maxOpenDesires - updatedTotal);
  const candidatesToCreate = uniqueCandidates.slice(0, availableSlots);
  if (candidates.length > 0) {
    console.log(`${LOG_PREFIX} ${uniqueCandidates.length} unique candidates after deduplication; ${candidatesToCreate.length} fit current capacity`);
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
      .map(item => ({
        id: `${item.source}:${item.sourceId}`,
        kind: 'origin' as const,
        source: item.source,
        sourceId: item.sourceId,
        summary: item.reason,
        observedAt: cycleNow,
      }))
      .filter((item, index, evidence) => evidence.findIndex(other => other.id === item.id) === index);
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

  if (created.length > 0) {
    await incrementMetric('totalGenerated', created.length, username);
  }
  if (reinforcementDecision.modelCall || generationDecision.modelCall) {
    await markGeneratorInputsAnalyzed(fresh.tokens, username);
  }

  if (config.logging.logToInnerDialogue) {
    const generationSkippedReason = !hasGenerationInputs
      ? 'there was no fresh eligible evidence'
      : !canGenerate
        ? `the open-desire limit was reached (${projectedOpenCount}/${maxOpenDesires})`
        : null;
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
    };
    audit({ category: 'agent', level: 'info', event: 'agency_review', actor: 'desire-agent', details: { username, ...agencyReview } });
    const innerDialogue = formatAgencyReview(agencyReview);

    await submitInnerReflection(username, innerDialogue, {
      dialogueSource: 'agency-system',
      displayColor: '#10b981',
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

export async function runCycle(options: DesireGeneratorOptions = {}): Promise<DesireGeneratorResult> {
  const result: DesireGeneratorResult = {
    success: true,
    usersProcessed: 0,
    totalGenerated: 0,
    errors: [],
    stats: {},
  };

  try {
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
      auditCycleOutcome(result);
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

    auditCycleOutcome(result, user.username);
    return result;
  } catch (error) {
    result.success = false;
    result.errors.push((error as Error).message);
    auditCycleOutcome(result, options.username);
    return result;
  }
}

// ─────────────────────────────────────────────────────────────
// Agent Runtime Entry Point
// ─────────────────────────────────────────────────────────────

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
