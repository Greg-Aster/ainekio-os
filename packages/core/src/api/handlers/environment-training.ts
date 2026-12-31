import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { audit } from '../../system/audit.js';
import {
  readEnvironmentTrainingBank,
  readEnvironmentTrainingReviews,
  readEnvironmentTrainingEvidenceForProfile,
  readEnvironmentTrainingProposal,
  reviewEnvironmentTrainingCandidate,
} from '../../training/environment-training-bank.js';
import {
  hasPrototypePollutionKeys,
  isPlainObject,
  mapTrainingHandlerError,
  requireOwnerTrainingAccess,
  trainingFailure,
  trainingSuccess,
} from './training-access.js';

const VALID_REVIEW_DECISIONS = new Set(['accept', 'correct', 'reject', 'defer']);

function reviewInventory(username: string) {
  const decisions = readEnvironmentTrainingBank(username).candidates;
  const decisionReviews = new Map(
    readEnvironmentTrainingReviews(username).reviews.map(review => [review.candidateId, review]),
  );
  return { decisions, decisionReviews };
}

function classifyEnvironmentTrainingReadError(error: Error): { status: number; message?: string } | null {
  if (/belongs to another profile/i.test(error.message)) {
    return { status: 403, message: 'Execution belongs to another profile' };
  }
  if (/execution not found|not found/i.test(error.message)) {
    return { status: 404, message: 'Training execution record not found' };
  }
  if (/invalid training decision identity/i.test(error.message)) {
    return { status: 400, message: error.message };
  }
  return null;
}

function classifyEnvironmentTrainingReviewError(error: Error): { status: number; message?: string } | null {
  if (/does not exist/i.test(error.message)) {
    return { status: 404, message: error.message };
  }
  if (/requires a reason|corrected training output is required/i.test(error.message)) {
    return { status: 400, message: error.message };
  }
  return null;
}

export async function handleGetEnvironmentTraining(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  const username = req.user.username.trim();
  try {
    const inventory = reviewInventory(username);
    const id = req.query?.id;
    if (id !== undefined && id !== '') {
      if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) {
        return trainingFailure('Invalid training record ID', 400);
      }
      const candidate = inventory.decisions.find(value => value.id === id);
      if (!candidate) return trainingFailure('Training record not found', 404);
      const review = inventory.decisionReviews.get(id);
      const executionEvidence = readEnvironmentTrainingEvidenceForProfile(
        username,
        candidate.executionId,
        inventory.decisions,
      );
      return trainingSuccess({
        candidate,
        review: review ?? null,
        proposal: readEnvironmentTrainingProposal(username, 'decision', id),
        executionEvidence,
      });
    }

    const items = inventory.decisions
      .map(candidate => ({
        id: candidate.id,
        bank: 'decision' as const,
        specialist: candidate.specialist,
        recordedAt: candidate.recordedAt,
        executionId: candidate.executionId,
        preview: candidate.observedOutput.slice(0, 180),
        review: inventory.decisionReviews.get(candidate.id)?.decision ?? 'pending',
      }))
      .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt) || a.id.localeCompare(b.id));
    return trainingSuccess({ items });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to load environment training records', {
      logPrefix: '[environment-training]',
      classify: classifyEnvironmentTrainingReadError,
    });
  }
}

export async function handleReviewEnvironmentTraining(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  const body = req.body;
  if (!isPlainObject(body) || hasPrototypePollutionKeys(body)) {
    return trainingFailure('Review payload must be a JSON object', 400);
  }
  if (
    body.bank !== 'decision'
    || typeof body.id !== 'string'
    || !body.id.trim()
    || typeof body.decision !== 'string'
    || !VALID_REVIEW_DECISIONS.has(body.decision)
    || typeof body.reason !== 'string'
    || !body.reason.trim()
    || (body.correctedOutput !== undefined && typeof body.correctedOutput !== 'string')
    || (body.decision === 'correct' && (typeof body.correctedOutput !== 'string' || !body.correctedOutput.trim()))
  ) {
    return trainingFailure(
      'Review requires a bank, record ID, decision, reason and corrected output when correcting',
      400,
    );
  }

  const username = req.user.username.trim();
  const candidateId = body.id.trim();
  const decision = body.decision as 'accept' | 'correct' | 'reject' | 'defer';
  const reason = body.reason;
  const correctedOutput = body.correctedOutput as string | undefined;

  try {
    reviewEnvironmentTrainingCandidate(username, {
      candidateId,
      decision,
      reason,
      correctedOutput,
    });

    audit({
      level: 'info',
      category: 'action',
      event: 'training_environment_reviewed',
      actor: username,
      details: {
        username,
        bank: body.bank,
        candidateId,
        decision,
      },
    });

    return trainingSuccess({ reviewed: candidateId, decision });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to save environment training review', {
      logPrefix: '[environment-training]',
      classify: classifyEnvironmentTrainingReviewError,
    });
  }
}
