import { audit } from '../../system/audit.js';
import {
  curiosityQuestionStore,
  CuriosityQuestionNotFoundError,
  CuriosityQuestionResolutionConflictError,
} from '../../curiosity/curiosity-questions.js';
import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  agencyFailure,
  agencySuccess,
  isValidCuriosityQuestionId,
  mapAgencyHandlerError,
  rejectUnknownKeys,
  requireNonGuestAccess,
  validatePlainObjectBody,
} from './agency-access.js';

const SKIP_QUESTION_KEYS = new Set(['questionId']);

export async function handleSkipCuriosityQuestion(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireNonGuestAccess(req, {
    forbiddenMessage: 'Guest accounts cannot skip curiosity questions',
  });
  if (denied) return denied;

  const parsedBody = validatePlainObjectBody(req.body, 'Request body');
  if (!parsedBody.ok) return parsedBody.response;

  const unknownKey = rejectUnknownKeys(parsedBody.value, SKIP_QUESTION_KEYS, 'field');
  if (unknownKey) return unknownKey;

  const questionId = parsedBody.value.questionId;
  if (typeof questionId !== 'string' || !questionId.trim()) {
    return agencyFailure('questionId is required', 400);
  }
  if (!isValidCuriosityQuestionId(questionId)) {
    return agencyFailure('questionId must be a path-safe identifier', 400);
  }

  const username = req.user.username.trim();

  try {
    const result = await curiosityQuestionStore.resolve(username, questionId, 'skipped');
    if (result.changed) {
      audit({
        category: 'action',
        level: 'info',
        event: 'curiosity_question_skipped',
        actor: username,
        details: {
          questionId,
          status: result.record.status,
        },
      });
    }
    return agencySuccess({ success: true, question: result.record, changed: result.changed });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to skip curiosity question', {
      logPrefix: '[curiosity-questions] POST',
      classify: err => {
        if (err instanceof CuriosityQuestionNotFoundError) {
          return { status: 404, message: 'Curiosity question not found' };
        }
        if (err instanceof CuriosityQuestionResolutionConflictError) {
          return { status: 409, message: err.message };
        }
        return null;
      },
    });
  }
}
