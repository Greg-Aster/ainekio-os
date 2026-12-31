/**
 * Agency API Handlers
 *
 * Owner-only unified handlers for the agency system (desires lifecycle).
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  listDesiresByStatus,
  listAllDesires,
  loadDesire,
  saveDesire,
  deleteDesire,
  moveDesire,
  saveDesireManifest,
  addScratchpadEntryToFolder,
  loadExecutionAttempts,
  loadExecutionAttempt,
  generateDesireId,
  initializeDesireMetrics,
  initializeScratchpadSummary,
  initializeStageIterations,
  loadConfig,
  statusToStage,
  allowedOwnerAdvanceTargets,
  canOwnerAdvanceDesire,
  allowedOwnerResetTargets,
  canOwnerResetDesireTo,
  validateDesireForUserApproval,
  statusesForDesireGroup,
  isDesireStatus,
  isActiveDesire,
  isOpenDesire,
  approveDesireForExecution,
  archiveCurrentDesireCycle,
  DESIRE_SOURCE_WEIGHTS,
  type Desire,
  type DesireStatus,
  type DesireGoalType,
  type DesireStage,
  type ClarifyingAnswer,
  type DesireStatusGroup,
  type DesireSource,
} from '../../agency/index.js';
import { audit } from '../../system/audit.js';
import { submitDesireAgent } from '../../queue/index.js';
import {
  agencyFailure,
  agencySuccess,
  isPlainObject,
  isValidDesireId,
  mapAgencyHandlerError,
  parseBoundedIntegerQuery,
  rejectUnknownKeys,
  requireOwnerAgencyAccess,
  validatePlainObjectBody,
} from './agency-access.js';

const MAX_DESIRE_TITLE_LENGTH = 500;
const MAX_DESIRE_TEXT_LENGTH = 16_384;
const MAX_DESIRE_TAGS = 20;
const MAX_DESIRE_TAG_LENGTH = 100;
const MAX_CLARIFYING_ANSWERS = 50;
const MAX_QUESTION_ID_LENGTH = 256;
const MAX_STATUS_FILTER_PARTS = 25;

const CREATE_DESIRE_KEYS = new Set([
  'title',
  'description',
  'reason',
  'risk',
  'source',
  'goalType',
  'strength',
  'status',
  'decayRate',
  'completionCriteria',
  'tags',
]);
const REJECT_DESIRE_KEYS = new Set(['reason']);
const ADVANCE_DESIRE_KEYS = new Set(['newStatus', 'reason']);
const ANSWER_BODY_KEYS = new Set(['answers']);
const ANSWER_ITEM_KEYS = new Set(['questionId', 'answer']);
const CHECKIN_BODY_KEYS = new Set(['force']);
const REVISE_BODY_KEYS = new Set(['critique']);
const EMPTY_BODY_KEYS = new Set<string>();

// Legacy/invalid statuses that might exist in old data - map them to valid statuses
const LEGACY_STATUS_MAP: Record<string, DesireStatus> = {
  'executed': 'completed',  // "executed" was used before, should be "completed"
  'active': 'executing',    // "active" was used before, should be "executing"
};

/**
 * Normalize legacy status values in the response without turning a GET into a
 * hidden migration write. The explicit Agency migration owns persistence.
 */
function normalizeDesireStatus(desire: Desire): Desire {
  const currentStatus = desire.status as string;

  if (LEGACY_STATUS_MAP[currentStatus]) {
    const newStatus = LEGACY_STATUS_MAP[currentStatus];
    return { ...desire, status: newStatus, currentStage: statusToStage(newStatus) };
  }

  return desire;
}

/**
 * GET /api/agency/desires - List desires (owner only)
 *
 * Query params:
 *   - status: filter by status ('all', 'active', 'pending', or comma-separated list)
 */
export async function handleListDesires(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to view desires',
    forbiddenMessage: 'Owner role required to view desires.',
  });
  if (denied) return denied;

  const username = req.user.username.trim();
  const { query } = req;

  try {
    const statusParam = (query?.status || 'all').trim();
    let desires: Desire[];

    const semanticGroups = new Set<DesireStatusGroup>([
      'all', 'open', 'active', 'waiting', 'needs_action', 'completed', 'archived',
    ]);
    if (semanticGroups.has(statusParam as DesireStatusGroup)) {
      desires = await listAllDesires(username);
      if (statusParam !== 'all') {
        const accepted = statusesForDesireGroup(statusParam as DesireStatusGroup);
        desires = desires.filter(desire => accepted.includes(desire.status));
      }
    } else if (statusParam.includes(',')) {
      const parts = statusParam.split(',').map(s => s.trim()).filter(Boolean);
      if (parts.length === 0 || parts.length > MAX_STATUS_FILTER_PARTS) {
        return agencyFailure('Invalid desire status filter.', 400);
      }
      const uniqueStatuses = [...new Set(parts)];
      for (const s of uniqueStatuses) {
        if (!isDesireStatus(s)) {
          return agencyFailure(`Unknown desire status filter: ${s}`, 400);
        }
      }
      desires = [];
      for (const s of uniqueStatuses as DesireStatus[]) {
        const d = await listDesiresByStatus(s, username);
        desires.push(...d);
      }
    } else if (isDesireStatus(statusParam)) {
      desires = await listDesiresByStatus(statusParam, username);
    } else {
      return agencyFailure(`Unknown desire status filter: ${statusParam}`, 400);
    }

    desires = desires.map(normalizeDesireStatus);
    desires.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return agencySuccess({
      desires,
      count: desires.length,
    });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to list desires', {
      logPrefix: '[agency/desires] GET',
    });
  }
}

/**
 * POST /api/agency/desires - Create a new desire (owner only)
 *
 * Body: { title, description, reason?, risk?, source?, goalType?, strength?, status?, decayRate?, completionCriteria?, tags? }
 */
export async function handleCreateDesire(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to create desires',
    forbiddenMessage: 'Owner role required to create desires.',
  });
  if (denied) return denied;

  const parsedBody = validatePlainObjectBody(req.body, 'Desire payload');
  if (!parsedBody.ok) return parsedBody.response;

  const unknownKey = rejectUnknownKeys(parsedBody.value, CREATE_DESIRE_KEYS, 'desire field');
  if (unknownKey) return unknownKey;

  const username = req.user.username.trim();
  const {
    title,
    description,
    reason,
    risk = 'low',
    source = 'user_request',
    goalType = 'one_time',
    strength: initialStrength = 0.8,
    status: initialStatus = 'pending',
    decayRate: customDecayRate,
    completionCriteria,
    tags = [],
  } = parsedBody.value as {
    title?: unknown;
    description?: unknown;
    reason?: unknown;
    risk?: unknown;
    source?: unknown;
    goalType?: unknown;
    strength?: unknown;
    status?: unknown;
    decayRate?: unknown;
    completionCriteria?: unknown;
    tags?: unknown;
  };

  if (typeof title !== 'string' || !title.trim()
    || typeof description !== 'string' || !description.trim()) {
    return agencyFailure('Missing required fields: title, description', 400);
  }
  if (title.trim().length > MAX_DESIRE_TITLE_LENGTH) {
    return agencyFailure(`title must be at most ${MAX_DESIRE_TITLE_LENGTH} characters.`, 400);
  }
  if (description.trim().length > MAX_DESIRE_TEXT_LENGTH) {
    return agencyFailure(`description must be at most ${MAX_DESIRE_TEXT_LENGTH} characters.`, 400);
  }
  if (reason !== undefined && (typeof reason !== 'string' || reason.length > MAX_DESIRE_TEXT_LENGTH)) {
    return agencyFailure(`reason must be a string of at most ${MAX_DESIRE_TEXT_LENGTH} characters.`, 400);
  }
  if (typeof risk !== 'string' || !['none', 'low', 'medium', 'high', 'critical'].includes(risk)) {
    return agencyFailure('risk is invalid.', 400);
  }
  if (typeof source !== 'string' || !Object.prototype.hasOwnProperty.call(DESIRE_SOURCE_WEIGHTS, source)) {
    return agencyFailure('source is invalid.', 400);
  }
  if (typeof goalType !== 'string' || !['one_time', 'recurring', 'long_running'].includes(goalType)) {
    return agencyFailure('goalType must be one_time, recurring, or long_running.', 400);
  }
  if (typeof initialStrength !== 'number' || !Number.isFinite(initialStrength)) {
    return agencyFailure('strength must be a finite number.', 400);
  }
  if (typeof initialStatus !== 'string' || !['nascent', 'pending'].includes(initialStatus)) {
    return agencyFailure('status must be nascent or pending.', 400);
  }
  if (customDecayRate !== undefined
    && (typeof customDecayRate !== 'number' || !Number.isFinite(customDecayRate)
      || customDecayRate < 0 || customDecayRate > 1)) {
    return agencyFailure('decayRate must be between 0 and 1.', 400);
  }
  if (completionCriteria !== undefined
    && (typeof completionCriteria !== 'string' || completionCriteria.length > MAX_DESIRE_TEXT_LENGTH)) {
    return agencyFailure(`completionCriteria must be a string of at most ${MAX_DESIRE_TEXT_LENGTH} characters.`, 400);
  }
  if (!Array.isArray(tags)
    || tags.length > MAX_DESIRE_TAGS
    || tags.some(tag => typeof tag !== 'string' || tag.length > MAX_DESIRE_TAG_LENGTH)) {
    return agencyFailure(`tags must be an array of at most ${MAX_DESIRE_TAGS} strings (max ${MAX_DESIRE_TAG_LENGTH} characters each).`, 400);
  }

  const validRisk = risk as Desire['risk'];
  const validSource = source as DesireSource;
  const validGoalType = goalType as DesireGoalType;
  const strength = Math.max(0, Math.min(1, initialStrength));
  const status: DesireStatus = initialStatus === 'nascent' ? 'nascent' : 'pending';
  const currentStage: DesireStage = status === 'nascent' ? 'nascent' : 'strengthening';

  try {
    const now = new Date().toISOString();
    const config = await loadConfig(username);
    const sourceConfig = config.sources[validSource];
    if (!sourceConfig?.enabled) {
      return agencyFailure(`Desire source '${validSource}' is not enabled.`, 400);
    }
    if (status === 'pending' && strength < config.thresholds.activation) {
      return agencyFailure(
        `A pending desire must meet the configured activation strength (${config.thresholds.activation}). Create it as nascent or increase its strength.`,
        400,
      );
    }
    const existingDesires = await listAllDesires(username);
    const openCount = existingDesires.filter(desire =>
      isOpenDesire(desire) && desire.status !== 'paused').length;
    if (openCount >= config.limits.maxActiveDesires + config.limits.maxPendingDesires) {
      return agencyFailure(
        'Agency desire capacity is full. Archive an open desire or increase the configured limits.',
        409,
      );
    }
    if (status === 'pending'
      && existingDesires.filter(isActiveDesire).length >= config.limits.maxActiveDesires) {
      return agencyFailure(
        'Agency operational capacity is full. Create this desire as nascent or increase Maximum operational desires.',
        409,
      );
    }
    const desireId = generateDesireId();
    const trimmedTitle = title.trim();
    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    const desire: Desire = {
      id: desireId,
      title: trimmedTitle,
      description: description.trim(),
      reason: trimmedReason || 'User-created desire',
      source: validSource,
      sourceId: `manual-${desireId}`,
      evidence: [{
        id: `manual:${desireId}`,
        kind: 'origin',
        source: validSource,
        sourceId: `manual-${desireId}`,
        summary: trimmedReason || 'User-created desire',
        observedAt: now,
      }],
      status,
      currentStage,
      stageIterations: initializeStageIterations(),
      strength,
      baseWeight: sourceConfig.weight,
      threshold: config.thresholds.activation,
      decayRate: customDecayRate ?? config.thresholds.decay.ratePerDay,
      lastReviewedAt: now,
      lastDecayAt: now,
      reinforcements: 0,
      runCount: status === 'nascent' ? 0 : 1,
      risk: validRisk,
      requiredTrustLevel: validRisk === 'none' || validRisk === 'low'
        ? 'suggest'
        : validRisk === 'medium' ? 'supervised_auto' : 'bounded_auto',
      metrics: {
        ...initializeDesireMetrics(),
        peakStrength: strength,
        lastActivityAt: now,
      },
      scratchpad: initializeScratchpadSummary(),
      createdAt: now,
      updatedAt: now,
      goalType: validGoalType,
      completionCriteria: completionCriteria || (validGoalType === 'recurring'
        ? 'This is a recurring desire - it cycles continuously and is never fully complete.'
        : undefined),
      tags: tags.length > 0 ? [...new Set(tags.map(tag => tag.trim()).filter(Boolean))].slice(0, MAX_DESIRE_TAGS) : undefined,
      userId: username,
    };

    await saveDesire(desire, username);

    await addScratchpadEntryToFolder(desire.id, {
      timestamp: now,
      type: 'origin',
      description: `Desire "${trimmedTitle}" created manually by ${username}`,
      actor: 'user',
      data: {
        source: validSource,
        risk: validRisk,
        initialStrength: desire.strength,
        initialStatus: desire.status,
        goalType: desire.goalType,
        decayRate: desire.decayRate,
        username,
      },
    }, username);

    audit({
      category: 'agent',
      level: 'info',
      event: 'desire_created_manually',
      actor: username,
      details: {
        desireId: desire.id,
        title: desire.title,
      },
    });

    console.log(`[agency-handler] Desire created: "${desire.title}" (${desire.id})`);

    const planningTask = desire.status === 'pending'
      ? await submitDesireAgent({
          operation: 'plan',
          username,
          desireId: desire.id,
          source: 'user',
          idempotencyKey: `desire-plan:${desire.id}:manual-create`,
          metadata: { producer: 'desire-manual-create' },
        })
      : undefined;

    return agencySuccess({ desire, taskId: planningTask?.id, success: true }, 201);
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to create desire', {
      logPrefix: '[agency/desires] POST',
    });
  }
}

/**
 * DELETE /api/agency/desires/:id - Delete a desire (owner only)
 */
export async function handleDeleteDesire(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to delete desire',
    forbiddenMessage: 'Owner role required to delete desires.',
  });
  if (denied) return denied;

  const id = req.params?.id;
  if (!isValidDesireId(id)) {
    return agencyFailure('Invalid or missing desire ID', 400);
  }

  const username = req.user.username.trim();

  try {
    const desire = await loadDesire(id, username);
    if (!desire) {
      return agencyFailure('Desire not found', 404);
    }

    await deleteDesire(desire, username);

    audit({
      category: 'agent',
      level: 'info',
      event: 'desire_deleted',
      actor: username,
      details: {
        desireId: id,
        title: desire.title,
        status: desire.status,
      },
    });

    return agencySuccess({ success: true });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to delete desire', {
      logPrefix: '[agency/desires] DELETE',
    });
  }
}

/**
 * POST /api/agency/desires/:id/approve - Approve a desire for execution (owner only)
 */
export async function handleApproveDesire(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to approve desires.',
    forbiddenMessage: 'Owner role required to approve desires.',
  });
  if (denied) return denied;

  const id = req.params?.id;
  if (!isValidDesireId(id)) {
    return agencyFailure('Invalid or missing desire ID', 400);
  }

  if (req.body !== undefined) {
    const parsedBody = validatePlainObjectBody(req.body, 'Approve payload');
    if (!parsedBody.ok) return parsedBody.response;
    const unknownKey = rejectUnknownKeys(parsedBody.value, EMPTY_BODY_KEYS, 'approve field');
    if (unknownKey) return unknownKey;
  }

  const username = req.user.username.trim();

  try {
    const desire = await loadDesire(id, username);
    if (!desire) {
      return agencyFailure('Desire not found', 404);
    }

    const approvalError = validateDesireForUserApproval(desire);
    if (approvalError) {
      return agencyFailure(approvalError, 400);
    }

    const oldStatus = desire.status;
    const updatedDesire = await approveDesireForExecution(desire, username);

    audit({
      category: 'agent',
      level: 'info',
      event: 'desire_approved',
      actor: username,
      details: {
        desireId: id,
        title: desire.title,
        approvedBy: username,
        hadPlan: !!desire.plan,
        fromStatus: oldStatus,
      },
    });

    let executionTaskId: string | undefined;
    if (desire.plan?.steps?.length) {
      const task = await submitDesireAgent({
        operation: 'execute',
        username,
        desireId: id,
        source: 'user',
        metadata: { producer: 'agency-approval' },
      });
      executionTaskId = task.id;
      audit({
        category: 'agent',
        level: 'info',
        event: 'desire_execution_queued',
        actor: username,
        details: {
          desireId: id,
          title: desire.title,
          planSteps: desire.plan.steps.length,
          taskId: task.id,
        },
      });
    }

    return agencySuccess({
      desire: updatedDesire,
      success: true,
      executionQueued: Boolean(executionTaskId),
      taskId: executionTaskId,
      message: executionTaskId
        ? `Approved and queued "${desire.title}" for execution (${desire.plan?.steps?.length || 0} steps).`
        : `Approved "${desire.title}". Click Execute to run when ready.`,
    });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to approve desire', {
      logPrefix: '[agency/desires/approve] POST',
    });
  }
}

/**
 * POST /api/agency/desires/:id/reject - Reject a desire (owner only)
 */
export async function handleRejectDesire(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to reject desires.',
    forbiddenMessage: 'Owner role required to reject desires.',
  });
  if (denied) return denied;

  const id = req.params?.id;
  if (!isValidDesireId(id)) {
    return agencyFailure('Invalid or missing desire ID', 400);
  }

  let bodyReason: unknown;
  if (req.body !== undefined) {
    const parsedBody = validatePlainObjectBody(req.body, 'Reject payload');
    if (!parsedBody.ok) return parsedBody.response;
    const unknownKey = rejectUnknownKeys(parsedBody.value, REJECT_DESIRE_KEYS, 'reject field');
    if (unknownKey) return unknownKey;
    bodyReason = parsedBody.value.reason;
  }

  if (bodyReason !== undefined && typeof bodyReason !== 'string') {
    return agencyFailure('reason must be a string.', 400);
  }
  if (typeof bodyReason === 'string' && bodyReason.length > MAX_DESIRE_TEXT_LENGTH) {
    return agencyFailure(`reason must be at most ${MAX_DESIRE_TEXT_LENGTH} characters.`, 400);
  }

  const reason = typeof bodyReason === 'string' && bodyReason.trim()
    ? bodyReason.trim()
    : 'User rejected';
  const username = req.user.username.trim();

  try {
    const desire = await loadDesire(id, username);
    if (!desire) {
      return agencyFailure('Desire not found', 404);
    }

    const rejectableStatuses: DesireStatus[] = [
      'reviewing',
      'awaiting_approval',
      'approved',
      'pending',
      'evaluating',
      'planning',
      'nascent',
      'questioning',
      'needs_attention',
      'paused',
    ];
    if (!rejectableStatuses.includes(desire.status)) {
      return agencyFailure(`Cannot reject desire in '${desire.status}' status.`, 400);
    }

    const now = new Date().toISOString();
    const oldStatus = desire.status;
    const updatedDesire: Desire = {
      ...archiveCurrentDesireCycle(desire),
      status: 'archived',
      currentStage: 'archived',
      dispositionReason: reason,
      completedAt: now,
      updatedAt: now,
      rejectionHistory: [
        ...(desire.rejectionHistory || []),
        {
          rejectedAt: now,
          rejectedBy: 'user',
          reason,
          canRetry: true,
        },
      ],
    };

    await moveDesire(updatedDesire, oldStatus, 'archived', username);

    audit({
      category: 'agent',
      level: 'info',
      event: 'desire_archived_after_owner_denial',
      actor: username,
      details: {
        desireId: id,
        title: desire.title,
        rejectedBy: username,
        reason,
      },
    });

    return agencySuccess({ desire: updatedDesire, success: true });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to reject desire', {
      logPrefix: '[agency/desires/reject] POST',
    });
  }
}

/**
 * POST /api/agency/desires/:id/reset - Reset a desire back to planning/pending (owner only)
 */
export async function handleResetDesire(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to reset desires.',
    forbiddenMessage: 'Owner role required to reset desires.',
  });
  if (denied) return denied;

  const id = req.params?.id;
  if (!isValidDesireId(id)) {
    return agencyFailure('Invalid or missing desire ID', 400);
  }

  const targetStatus = (req.query?.target || 'planning') as DesireStatus;
  const validTargets = allowedOwnerResetTargets();
  if (!canOwnerResetDesireTo(targetStatus)) {
    return agencyFailure(
      `Invalid target status: ${targetStatus}. Valid options: ${validTargets.join(', ')}`,
      400,
    );
  }

  const username = req.user.username.trim();

  try {
    const desire = await loadDesire(id, username);
    if (!desire) {
      return agencyFailure('Desire not found', 404);
    }

    if (desire.status === 'executing') {
      return agencyFailure(
        'Cannot reset a desire while its Work Coordinator execution is active. Cancel that task first, then reset after the desire reaches outcome review.',
        409,
      );
    }

    const now = new Date().toISOString();
    const oldStatus = desire.status;
    const updatedDesire: Desire = {
      ...(targetStatus === 'planning' || targetStatus === 'pending'
        ? archiveCurrentDesireCycle(desire)
        : desire),
      status: targetStatus,
      currentStage: statusToStage(targetStatus),
      updatedAt: now,
      clarifyingQuestions: targetStatus === 'planning' ? undefined : desire.clarifyingQuestions,
    };

    await moveDesire(updatedDesire, oldStatus, targetStatus, username);
    const planningTask = targetStatus === 'planning' || targetStatus === 'pending'
      ? await submitDesireAgent({
          operation: 'plan',
          username,
          desireId: id,
          source: 'user',
          idempotencyKey: `desire-plan:${id}:owner-reset:${now}`,
          metadata: { producer: 'desire-owner-reset' },
        })
      : undefined;

    audit({
      category: 'agent',
      level: 'warn',
      event: 'desire_reset',
      actor: username,
      details: {
        desireId: id,
        title: desire.title,
        oldStatus,
        newStatus: targetStatus,
        reason: 'manual_reset',
      },
    });

    const message = `Reset "${desire.title}" from ${oldStatus} to ${targetStatus}.`;

    return agencySuccess({
      success: true,
      desire: updatedDesire,
      message,
      taskId: planningTask?.id,
    });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to reset desire', {
      logPrefix: '[agency/desires/reset] POST',
    });
  }
}

/**
 * GET /api/agency/desires/:id/executions - Get execution attempts for a desire (owner only)
 *
 * Query params:
 *   - attempt: specific attempt number (optional)
 */
export async function handleGetDesireExecutions(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required.',
    forbiddenMessage: 'Owner role required to view desire executions.',
  });
  if (denied) return denied;

  const id = req.params?.id;
  if (!isValidDesireId(id)) {
    return agencyFailure('Invalid or missing desire ID', 400);
  }

  const attemptParam = req.query?.attempt;
  let attemptNumber: number | null = null;
  if (attemptParam !== undefined && attemptParam !== '') {
    attemptNumber = parseBoundedIntegerQuery(attemptParam, 0, 1, Number.MAX_SAFE_INTEGER);
    if (attemptNumber === null) {
      return agencyFailure('Invalid attempt number', 400);
    }
  }

  const username = req.user.username.trim();

  try {
    const desire = await loadDesire(id, username);
    if (!desire) {
      return agencyFailure('Desire not found', 404);
    }

    if (attemptNumber !== null) {
      const attempt = await loadExecutionAttempt(id, attemptNumber, username);
      if (!attempt) {
        return agencyFailure('Execution attempt not found', 404);
      }

      return agencySuccess({
        desireId: id,
        attempt: attemptNumber,
        execution: attempt,
      });
    }

    const executions = await loadExecutionAttempts(id, username);
    return agencySuccess({
      desireId: id,
      total: executions.length,
      executions,
    });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to load desire executions', {
      logPrefix: '[agency/desires/executions] GET',
    });
  }
}

/**
 * POST /api/agency/desires/:id/advance - Advance a desire to a requested status (owner only)
 */
export async function handleAdvanceDesire(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to advance desires.',
    forbiddenMessage: 'Owner role required to advance desires.',
  });
  if (denied) return denied;

  const id = req.params?.id;
  if (!isValidDesireId(id)) {
    return agencyFailure('Invalid or missing desire ID', 400);
  }

  const parsedBody = validatePlainObjectBody(req.body, 'Advance payload');
  if (!parsedBody.ok) return parsedBody.response;

  const unknownKey = rejectUnknownKeys(parsedBody.value, ADVANCE_DESIRE_KEYS, 'advance field');
  if (unknownKey) return unknownKey;

  const { newStatus, reason } = parsedBody.value;
  if (typeof newStatus !== 'string' || !newStatus.trim()) {
    return agencyFailure('newStatus is required', 400);
  }
  if (!isDesireStatus(newStatus)) {
    return agencyFailure(`Unknown desire status '${newStatus}'.`, 400);
  }
  if (reason !== undefined && (typeof reason !== 'string' || reason.length > MAX_DESIRE_TEXT_LENGTH)) {
    return agencyFailure(`reason must be a string of at most ${MAX_DESIRE_TEXT_LENGTH} characters.`, 400);
  }

  const username = req.user.username.trim();

  try {
    const desire = await loadDesire(id, username);
    if (!desire) {
      return agencyFailure('Desire not found', 404);
    }

    const allowedTransitions = allowedOwnerAdvanceTargets(desire.status);
    if (!canOwnerAdvanceDesire(desire.status, newStatus)) {
      return agencyFailure(
        `Cannot transition from '${desire.status}' to '${newStatus}'. Allowed: ${allowedTransitions.join(', ') || 'none'}`,
        400,
      );
    }

    const now = new Date().toISOString();
    const oldStatus = desire.status;
    const updatedDesire: Desire = {
      ...(newStatus === 'planning' || newStatus === 'pending' || newStatus === 'nascent'
        ? archiveCurrentDesireCycle(desire)
        : desire),
      status: newStatus,
      currentStage: statusToStage(newStatus),
      updatedAt: now,
      activatedAt: desire.activatedAt || now,
      dispositionReason: newStatus === 'archived' || newStatus === 'paused'
        ? (typeof reason === 'string' && reason.trim() ? reason.trim() : desire.dispositionReason)
        : undefined,
    };

    await moveDesire(updatedDesire, oldStatus, newStatus, username);
    const planningTask = newStatus === 'planning' || newStatus === 'pending'
      ? await submitDesireAgent({
          operation: 'plan',
          username,
          desireId: id,
          source: 'user',
          idempotencyKey: `desire-plan:${id}:owner-advance:${now}`,
          metadata: { producer: 'desire-owner-advance' },
        })
      : undefined;

    audit({
      category: 'agent',
      level: 'info',
      event: 'desire_advanced',
      actor: username,
      details: {
        desireId: id,
        title: desire.title,
        fromStatus: oldStatus,
        toStatus: newStatus,
        hasPlan: !!desire.plan,
      },
    });

    return agencySuccess({ desire: updatedDesire, taskId: planningTask?.id, success: true });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to advance desire', {
      logPrefix: '[agency/desires/advance] POST',
    });
  }
}

/**
 * POST /api/agency/desires/:id/answer - Submit clarifying question answers (owner only)
 */
export async function handleAnswerDesireQuestions(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to answer questions.',
    forbiddenMessage: 'Owner role required to answer desire questions.',
  });
  if (denied) return denied;

  const id = req.params?.id;
  if (!isValidDesireId(id)) {
    return agencyFailure('Invalid or missing desire ID', 400);
  }

  const parsedBody = validatePlainObjectBody(req.body, 'Answer payload');
  if (!parsedBody.ok) return parsedBody.response;

  const unknownKey = rejectUnknownKeys(parsedBody.value, ANSWER_BODY_KEYS, 'answer field');
  if (unknownKey) return unknownKey;

  const { answers } = parsedBody.value;
  if (!Array.isArray(answers) || answers.length > MAX_CLARIFYING_ANSWERS) {
    return agencyFailure(`answers must be an array of at most ${MAX_CLARIFYING_ANSWERS} items`, 400);
  }

  const normalizedAnswers: Array<{ questionId: string; answer: string }> = [];
  for (const item of answers) {
    if (!isPlainObject(item)) {
      return agencyFailure('Each answer must be an object with questionId and answer strings.', 400);
    }
    const itemUnknown = rejectUnknownKeys(item, ANSWER_ITEM_KEYS, 'answer item field');
    if (itemUnknown) return itemUnknown;
    if (typeof item.questionId !== 'string' || !item.questionId.trim() || item.questionId.length > MAX_QUESTION_ID_LENGTH) {
      return agencyFailure(`Each answer requires a questionId string (max ${MAX_QUESTION_ID_LENGTH} characters).`, 400);
    }
    if (typeof item.answer !== 'string' || item.answer.length > MAX_DESIRE_TEXT_LENGTH) {
      return agencyFailure(`Each answer requires an answer string (max ${MAX_DESIRE_TEXT_LENGTH} characters).`, 400);
    }
    normalizedAnswers.push({ questionId: item.questionId, answer: item.answer });
  }

  const username = req.user.username.trim();

  try {
    const desire = await loadDesire(id, username);
    if (!desire) {
      return agencyFailure('Desire not found', 404);
    }

    if (desire.status !== 'questioning') {
      return agencyFailure(
        `Cannot answer questions for desire in '${desire.status}' status. Expected 'questioning'.`,
        400,
      );
    }

    if (!desire.clarifyingQuestions?.questions?.length) {
      return agencyFailure('No clarifying questions found for this desire.', 400);
    }

    const now = new Date().toISOString();
    const declaredQuestionIds = new Set(desire.clarifyingQuestions.questions.map(question => question.id));
    const incomingIds = new Set<string>();
    for (const answer of normalizedAnswers) {
      if (!declaredQuestionIds.has(answer.questionId)) {
        return agencyFailure(`Unknown clarifying question '${answer.questionId}'.`, 400);
      }
      if (incomingIds.has(answer.questionId)) {
        return agencyFailure(`Duplicate answer for clarifying question '${answer.questionId}'.`, 400);
      }
      incomingIds.add(answer.questionId);
    }
    const answerMap = new Map(
      (desire.clarifyingQuestions.answers || [])
        .filter(answer => declaredQuestionIds.has(answer.questionId))
        .map(answer => [answer.questionId, answer] as const),
    );
    for (const answer of normalizedAnswers) {
      const value = answer.answer.trim();
      if (value) {
        answerMap.set(answer.questionId, { questionId: answer.questionId, answer: value, answeredAt: now });
      } else {
        answerMap.delete(answer.questionId);
      }
    }
    const formattedAnswers: ClarifyingAnswer[] = [...answerMap.values()];

    const requiredQuestionIds = desire.clarifyingQuestions.questions
      .filter((question) => question.required)
      .map((question) => question.id);
    const answeredQuestionIds = new Set(
      formattedAnswers.filter(answer => answer.answer.trim()).map((answer) => answer.questionId),
    );
    const missingRequired = requiredQuestionIds.filter((questionId) => !answeredQuestionIds.has(questionId));

    if (missingRequired.length > 0) {
      return agencyFailure('Missing required answers', 400, {
        missingQuestionIds: missingRequired,
      });
    }

    const updatedDesire: Desire = {
      ...desire,
      clarifyingQuestions: {
        ...desire.clarifyingQuestions,
        answers: formattedAnswers,
        completedAt: now,
      },
      status: 'planning',
      currentStage: 'planning',
      updatedAt: now,
      metrics: {
        ...(desire.metrics || initializeDesireMetrics()),
        userInputCount: (desire.metrics?.userInputCount || 0) + 1,
        lastActivityAt: now,
      },
    };

    await saveDesireManifest(updatedDesire, username);
    await addScratchpadEntryToFolder(id, {
      timestamp: now,
      type: 'questions_answered',
      description: `Owner answered ${formattedAnswers.length} clarifying question(s).`,
      actor: 'user',
      data: {
        questionIds: formattedAnswers.map(answer => answer.questionId),
        idempotencyKey: `desire-questions:${id}:${desire.clarifyingQuestions.askedAt || 'unknown'}`,
      },
    }, username);
    const planningTask = await submitDesireAgent({
      operation: 'plan',
      username,
      desireId: id,
      source: 'user',
      idempotencyKey: `desire-plan:${id}:${now}`,
      metadata: { producer: 'desire-questions-answered' },
    });

    audit({
      category: 'agent',
      level: 'info',
      event: 'desire_questions_answered',
      actor: username,
      details: {
        desireId: id,
        title: desire.title,
        answerCount: formattedAnswers.length,
        questionsCount: desire.clarifyingQuestions.questions.length,
      },
    });

    return agencySuccess({
      success: true,
      desire: updatedDesire,
      taskId: planningTask.id,
      message: `Answers submitted. Generating plan for "${desire.title}"...`,
    });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to submit clarifying answers', {
      logPrefix: '[agency/desires/answer] POST',
    });
  }
}

/**
 * POST /api/agency/desires/:id/checkin - Request a long-running desire check-in (owner only)
 */
export async function handleCheckinDesire(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required.',
    forbiddenMessage: 'Owner role required to request desire check-ins.',
  });
  if (denied) return denied;

  const id = req.params?.id;
  if (!isValidDesireId(id)) {
    return agencyFailure('Invalid or missing desire ID', 400);
  }

  let force = false;
  if (req.body !== undefined) {
    const parsedBody = validatePlainObjectBody(req.body, 'Check-in payload');
    if (!parsedBody.ok) return parsedBody.response;
    const unknownKey = rejectUnknownKeys(parsedBody.value, CHECKIN_BODY_KEYS, 'check-in field');
    if (unknownKey) return unknownKey;
    if (parsedBody.value.force !== undefined && typeof parsedBody.value.force !== 'boolean') {
      return agencyFailure('force must be a boolean.', 400);
    }
    force = parsedBody.value.force === true;
  }

  const username = req.user.username.trim();

  try {
    const desire = await loadDesire(id, username);
    if (!desire) {
      return agencyFailure('Desire not found', 404);
    }

    if (desire.goalType !== 'long_running') {
      return agencyFailure('Check-ins are only available for long-running goals.', 400);
    }

    const task = await submitDesireAgent({
      operation: 'checkin',
      source: 'user',
      priority: 'high',
      desireId: id,
      force,
      username,
      idempotencyKey: `desire-checkin:${id}:${force ? 'force' : 'manual'}:${desire.goalProgress?.lastCheckinAt || 'initial'}`,
      metadata: { producer: 'agency-api', desireId: id },
    });

    audit({
      category: 'agent',
      level: 'info',
      event: 'desire_checkin_requested',
      actor: username,
      details: {
        desireId: id,
        title: desire.title,
        progress: desire.goalProgress?.progressPercent || 0,
        currentMilestone: desire.goalProgress?.currentMilestone || 0,
        force,
        taskId: task.id,
        taskState: task.state,
      },
    });

    return agencySuccess({
      success: true,
      desireId: id,
      title: desire.title,
      taskId: task.id,
      taskState: task.state,
      message: `Check-in queued for "${desire.title}".`,
      currentProgress: {
        percent: desire.goalProgress?.progressPercent || 0,
        currentMilestone: desire.goalProgress?.currentMilestone || 0,
        totalMilestones: desire.goalProgress?.totalMilestones || 0,
      },
    });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to request desire check-in', {
      logPrefix: '[agency/desires/checkin] POST',
    });
  }
}

/**
 * POST /api/agency/desires/:id/revise - Request plan revision with critique (owner only)
 */
export async function handleReviseDesire(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to revise desires.',
    forbiddenMessage: 'Owner role required to revise desires.',
  });
  if (denied) return denied;

  const id = req.params?.id;
  if (!isValidDesireId(id)) {
    return agencyFailure('Invalid or missing desire ID', 400);
  }

  const parsedBody = validatePlainObjectBody(req.body, 'Revision payload');
  if (!parsedBody.ok) return parsedBody.response;

  const unknownKey = rejectUnknownKeys(parsedBody.value, REVISE_BODY_KEYS, 'revision field');
  if (unknownKey) return unknownKey;

  const { critique } = parsedBody.value;
  if (typeof critique !== 'string' || !critique.trim()) {
    return agencyFailure('Critique text is required', 400);
  }
  if (critique.length > MAX_DESIRE_TEXT_LENGTH) {
    return agencyFailure(`Critique text must be at most ${MAX_DESIRE_TEXT_LENGTH} characters.`, 400);
  }

  const username = req.user.username.trim();
  const trimmedCritique = critique.trim();

  try {
    const desire = await loadDesire(id, username);
    if (!desire) {
      return agencyFailure('Desire not found', 404);
    }

    const revisableStatuses = ['nascent', 'pending', 'planning', 'reviewing', 'approved', 'awaiting_approval'];
    if (!revisableStatuses.includes(desire.status)) {
      return agencyFailure(
        `Cannot add instructions to a desire in '${desire.status}' status. Must be in: ${revisableStatuses.join(', ')}`,
        400,
      );
    }

    const now = new Date().toISOString();
    const oldStatus = desire.status;
    const hasPlan = !!desire.plan;

    const targetStatus: DesireStatus = hasPlan
      ? 'planning'
      : (desire.status === 'nascent' ? 'pending' : desire.status);

    const updatedDesire: Desire = {
      ...(hasPlan ? archiveCurrentDesireCycle(desire) : desire),
      status: targetStatus,
      currentStage: statusToStage(targetStatus),
      updatedAt: now,
      userCritique: trimmedCritique,
      critiqueAt: now,
      metrics: {
        ...(desire.metrics || initializeDesireMetrics()),
        userCritiqueCount: (desire.metrics?.userCritiqueCount || 0) + 1,
        lastActivityAt: now,
      },
    };

    if (oldStatus !== targetStatus) {
      await moveDesire(updatedDesire, oldStatus, targetStatus, username);
    } else {
      await saveDesire(updatedDesire, username);
    }
    const planningTask = targetStatus === 'planning' || targetStatus === 'pending'
      ? await submitDesireAgent({
          operation: 'plan',
          username,
          desireId: id,
          source: 'user',
          idempotencyKey: `desire-plan:${id}:owner-critique:${now}`,
          metadata: { producer: 'desire-owner-critique' },
        })
      : undefined;

    audit({
      category: 'agent',
      level: 'info',
      event: hasPlan ? 'desire_revision_requested' : 'desire_instructions_added',
      actor: username,
      details: {
        desireId: id,
        title: desire.title,
        fromStatus: oldStatus,
        toStatus: targetStatus,
        critique: trimmedCritique.substring(0, 200),
        hadPlan: hasPlan,
        planVersion: hasPlan ? (desire.plan?.version || 1) : 0,
        historyCount: updatedDesire.planHistory?.length || 0,
      },
    });

    const message = hasPlan
      ? 'Plan revision requested. The planner will generate a new plan based on your critique.'
      : planningTask
        ? 'Instructions saved and planning queued.'
        : 'Instructions saved.';

    return agencySuccess({
      success: true,
      desire: updatedDesire,
      message,
      planVersion: hasPlan ? ((desire.plan?.version || 1) + 1) : 1,
      taskId: planningTask?.id,
    });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to revise desire', {
      logPrefix: '[agency/desires/revise] POST',
    });
  }
}
