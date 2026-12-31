/** Thin history transport. Process history belongs to training-process. */
import path from 'node:path';
import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { audit } from '../../system/audit.js';
import {
  readTrainingHistoryForUser,
  listUnconfirmedTrainingCleanup,
  recoverTrainingCleanup,
} from '../../training/training-process.js';
import {
  listTrainingCandidates,
  prepareTrainingCandidate,
  testTrainingCandidate,
  decideTrainingCandidate,
  reopenTrainingCandidateReview,
} from '../../training/adapters.js';
import type {
  TrainingCandidateReview,
  TrainingCandidateSummary,
  TrainingTarget,
} from '../../training/training-schema.js';
import {
  hasPrototypePollutionKeys,
  isPlainObject,
  mapTrainingHandlerError,
  requireOwnerTrainingAccess,
  trainingFailure,
  trainingSuccess,
} from './training-access.js';

const REVIEW_ACTIONS = ['prepare', 'test', 'decide', 'reopen', 'recover-cleanup'] as const;
type ReviewAction = (typeof REVIEW_ACTIONS)[number];

function relativizeArtifactPath(rawPath: string, fallbackSubpath?: string): string {
  const normalized = rawPath.replace(/\\/g, '/');
  const marker = '/out/adapters/';
  const markerIndex = normalized.lastIndexOf(marker);
  if (markerIndex >= 0) {
    return normalized.slice(markerIndex + 1);
  }
  if (normalized.startsWith('out/adapters/')) {
    return normalized;
  }
  if (fallbackSubpath) {
    return fallbackSubpath;
  }
  const base = path.posix.basename(normalized);
  return base || 'artifact';
}

export function sanitizeTrainingCandidateReview(
  review: TrainingCandidateReview,
): TrainingCandidateReview {
  if (!review.servingConfiguration) {
    return { ...review };
  }
  return {
    ...review,
    servingConfiguration: {
      ...review.servingConfiguration,
      lora: Array.isArray(review.servingConfiguration.lora)
        ? review.servingConfiguration.lora.map(entry => ({
            ...entry,
            path: relativizeArtifactPath(entry.path),
          }))
        : [],
    },
  };
}

export function sanitizeTrainingCandidateSummary(
  candidate: TrainingCandidateSummary,
): TrainingCandidateSummary {
  const subdir = candidate.method === 'fine-tune' ? 'model' : 'adapter';
  const fallback = /^\d{4}-\d{2}-\d{2}T/.test(candidate.runLabel)
    ? `out/adapters/${candidate.runLabel.slice(0, 10)}/${candidate.runLabel}/${subdir}`
    : subdir;
  return {
    ...candidate,
    candidateDirectory: relativizeArtifactPath(candidate.candidateDirectory, fallback),
    ...(candidate.review ? { review: sanitizeTrainingCandidateReview(candidate.review) } : {}),
  };
}

function auditEventForReviewAction(action: ReviewAction): string {
  switch (action) {
    case 'prepare':
      return 'training_candidate_prepared';
    case 'test':
      return 'training_candidate_tested';
    case 'decide':
      return 'training_candidate_decided';
    case 'reopen':
      return 'training_candidate_reopened';
    case 'recover-cleanup':
      return 'training_cleanup_recovered';
  }
}

function classifyHistoryReviewError(error: Error): { status: number; message?: string } | null {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EEXIST') {
    return { status: 409, message: 'Another review or cleanup operation is already in progress for this run' };
  }

  const message = error.message;
  if (
    /already accepted|accepted review is immutable|worker still owns cleanup|missing, superseded, or already accepted|changed during review|identity changed after review|dataset manifest changed|checksum mismatch|differs from the submitted configuration|differs from the candidate receipt|did not load these exact weights|read-only fallback mode/i.test(message)
  ) {
    return { status: 409, message };
  }
  if (
    /No unconfirmed cleanup receipt belongs to this run|has no passing candidate to review|has no prior serving review/i.test(message)
  ) {
    return { status: 404, message };
  }
  if (
    /Invalid training run label|Unsupported baseline serving provider|Supply a baseline model|Baseline and candidate must be different|A review decision and notes are required|Review every candidate response|Configure RunPod credentials|retired serving provider|evaluation gate failed|Load this exact candidate artifact|Ollama did not confirm|llama\.cpp did not confirm|Serving review returned an empty response|Unsupported candidate serving provider|escapes its/i.test(message)
  ) {
    return { status: 400, message };
  }
  return null;
}

/** GET /api/training/history */
export async function handleGetTrainingHistory(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  const username = req.user.username.trim();
  try {
    const runs = readTrainingHistoryForUser(username);
    const candidates = listTrainingCandidates(username).map(sanitizeTrainingCandidateSummary);
    const cleanup = listUnconfirmedTrainingCleanup(username);
    return trainingSuccess({
      success: true,
      runs,
      count: runs.length,
      candidates,
      cleanup,
    });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to load training history', {
      logPrefix: '[training-history]',
    });
  }
}

export async function handleReviewTrainingCandidate(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  const body = req.body;
  if (!isPlainObject(body) || hasPrototypePollutionKeys(body)) {
    return trainingFailure('Request body must be a JSON object', 400);
  }
  if (typeof body.runLabel !== 'string' || !body.runLabel.trim()) {
    return trainingFailure('A training run is required', 400);
  }
  if (typeof body.action !== 'string' || !REVIEW_ACTIONS.includes(body.action as ReviewAction)) {
    return trainingFailure('Unknown candidate review action', 400);
  }

  const username = req.user.username.trim();
  const runLabel = body.runLabel.trim();
  const action = body.action as ReviewAction;

  try {
    let result: unknown;
    if (action === 'prepare') {
      result = await prepareTrainingCandidate(username, runLabel);
    } else if (action === 'test') {
      const review = await testTrainingCandidate(username, runLabel, {
        baselineModel: body.baselineModel as string,
        baselineProvider: body.baselineProvider as TrainingTarget,
        prompts: body.prompts as string[],
      });
      result = sanitizeTrainingCandidateReview(review);
    } else if (action === 'decide') {
      const review = await decideTrainingCandidate(username, runLabel, {
        reviewId: body.reviewId as string,
        decision: body.decision as 'accepted' | 'rejected',
        notes: body.notes as string,
        checks: body.checks as boolean[],
      });
      result = sanitizeTrainingCandidateReview(review);
    } else if (action === 'reopen') {
      const review = await reopenTrainingCandidateReview(username, runLabel);
      result = sanitizeTrainingCandidateReview(review);
    } else {
      result = await recoverTrainingCleanup(username, runLabel);
    }

    audit({
      level: 'info',
      category: 'action',
      event: auditEventForReviewAction(action),
      actor: username,
      details: {
        username,
        action,
        runLabel,
        ...(action === 'decide' && typeof body.decision === 'string' ? { decision: body.decision } : {}),
      },
    });

    return trainingSuccess({ success: true, result });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to process training candidate review', {
      logPrefix: '[training-history]',
      classify: classifyHistoryReviewError,
    });
  }
}
