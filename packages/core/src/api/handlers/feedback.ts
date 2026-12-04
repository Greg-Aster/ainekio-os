import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { audit } from '../../audit.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { captureEvent } from '../../memory.js';
import { createHelpTicket } from '../../help-tickets/index.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { storageClient } from '../../storage-client.js';

const validTargetTypes = ['conversation', 'task', 'memory'] as const;
type FeedbackTargetType = typeof validTargetTypes[number];

function getProfileLockReason(username: string): string | null {
  const status = storageClient.status(username);
  if (!status.available && status.error && isProfileLockedError(new Error(status.error))) {
    return status.error;
  }
  const resolved = storageClient.resolveProfileRoot(username);
  if (!resolved.success && resolved.error && isProfileLockedError(new Error(resolved.error))) {
    return resolved.error;
  }
  if (
    resolved.success
    && resolved.profileRoot
    && isProfileEncrypted(resolved.profileRoot)
    && !isProfileUnlocked(resolved.profileRoot)
  ) {
    return 'Profile is locked. Please unlock with your encryption password.';
  }
  return null;
}

/**
 * POST /api/feedback
 */
export async function handleSubmitFeedback(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
    || req.user.username.trim() === 'anonymous'
  ) {
    return {
      status: 401,
      data: { error: 'Authentication required' },
    };
  }

  if (req.user.role === 'guest') {
    return {
      status: 403,
      data: { error: 'Guest accounts cannot submit feedback' },
    };
  }

  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return {
      status: 400,
      data: { error: 'Request body must be an object' },
    };
  }

  const username = req.user.username.trim();

  try {
    const { rating, comment, targetType, targetId } = req.body as Record<string, unknown>;

    if (typeof rating !== 'number' || ![-1, 0, 1].includes(rating)) {
      return {
        status: 400,
        data: { error: 'rating must be -1, 0, or 1' },
      };
    }

    if (comment !== undefined && comment !== null && typeof comment !== 'string') {
      return {
        status: 400,
        data: { error: 'comment must be a string' },
      };
    }

    if (targetId !== undefined && targetId !== null && typeof targetId !== 'string') {
      return {
        status: 400,
        data: { error: 'targetId must be a string' },
      };
    }

    if (rating === 0) {
      return {
        status: 200,
        data: {
          success: true,
          message: 'No feedback recorded (neutral)',
        },
      };
    }

    if (typeof targetType !== 'string' || !validTargetTypes.includes(targetType as FeedbackTargetType)) {
      return {
        status: 400,
        data: { error: 'targetType must be conversation, task, or memory' },
      };
    }

    const lockReason = getProfileLockReason(username);
    if (lockReason) {
      return {
        status: 423,
        data: { error: lockReason },
      };
    }

    const normalizedComment = typeof comment === 'string' && comment.length > 0 ? comment : undefined;
    const normalizedTargetId = typeof targetId === 'string' && targetId.length > 0 ? targetId : undefined;
    const validatedTargetType = targetType as FeedbackTargetType;

    const feedbackContent = [
      `[Feedback: ${rating === 1 ? 'Positive' : 'Negative'}]`,
      `Type: ${validatedTargetType}`,
      normalizedTargetId ? `Target: ${normalizedTargetId}` : null,
      normalizedComment ? `Comment: ${normalizedComment}` : null,
    ].filter(Boolean).join('\n');

    const memoryPath = captureEvent(feedbackContent, {
      username,
      type: 'observation',
      tags: ['feedback', 'training-data', `feedback-${validatedTargetType}`],
      metadata: {
        isTrainingData: true,
        feedbackType: 'user_feedback',
        reinforcementSignal: rating,
        source: 'web_feedback',
        targetType: validatedTargetType,
        targetId: normalizedTargetId,
        hasComment: Boolean(normalizedComment),
      },
    });

    let ticketId: string | undefined;
    if (rating === -1) {
      const ticket = createHelpTicket(
        username,
        normalizedComment,
        validatedTargetType,
        normalizedTargetId,
      );
      ticketId = ticket.id;
    }

    audit({
      category: 'action',
      level: 'info',
      event: 'user_feedback_submitted',
      actor: username,
      details: {
        rating,
        targetType: validatedTargetType,
        targetId: normalizedTargetId,
        hasComment: Boolean(normalizedComment),
        memoryPath,
        ticketId,
      },
    });

    let message = `Feedback recorded: ${rating === 1 ? '+1' : '-1'}`;
    if (ticketId) {
      message += ' - help ticket created for review';
    }

    return {
      status: 200,
      data: {
        success: true,
        message,
        ticketId,
      },
    };
  } catch (error) {
    if (isProfileLockedError(error)) {
      return {
        status: 423,
        data: { error: (error as Error).message },
      };
    }
    if (error instanceof Error && /read-only fallback mode|write blocked/i.test(error.message)) {
      return {
        status: 403,
        data: { error: error.message },
      };
    }
    console.error('[feedback] Failed to submit feedback:', error);
    return {
      status: 500,
      data: { error: 'Failed to submit feedback' },
    };
  }
}
