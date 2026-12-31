import type { UnifiedHandler } from '../types.js';
import { audit } from '../../system/audit.js';
import { buildSystemErrorTicketId, getTicket, recordSystemError } from '../../help-tickets/index.js';
import { submitSystemEvent } from '../../buffers/buffer-admission.js';
import {
  agencyFailure,
  agencySuccess,
  mapAgencyHandlerError,
  rejectUnknownKeys,
  requireNonGuestAccess,
  validatePlainObjectBody,
} from './agency-access.js';

const MAX_EVENT_ID_LENGTH = 256;
const MAX_MESSAGE_LENGTH = 8192;
const MAX_STACK_LENGTH = 32768;
const MAX_REQUEST_ID_LENGTH = 256;
const MAX_SESSION_ID_LENGTH = 256;
const MAX_OCCURRED_AT_LENGTH = 64;

const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const SYSTEM_ERROR_KEYS = new Set([
  'eventId',
  'message',
  'occurredAt',
  'stack',
  'requestId',
  'sessionId',
]);

export const handleSystemError: UnifiedHandler = async req => {
  const denied = requireNonGuestAccess(req, {
    forbiddenMessage: 'Guest accounts cannot report system errors',
    includeDataError: true,
  });
  if (denied) return denied;

  const parsedBody = validatePlainObjectBody(req.body, 'System error payload', true);
  if (!parsedBody.ok) return parsedBody.response;

  const unknownKey = rejectUnknownKeys(parsedBody.value, SYSTEM_ERROR_KEYS, 'system error field', true);
  if (unknownKey) return unknownKey;

  const body = parsedBody.value;
  const fail400 = (message: string) => agencyFailure(message, 400, { error: message });

  if (typeof body.message !== 'string' || !body.message.trim() || typeof body.eventId !== 'string' || !body.eventId.trim()) {
    return fail400('An error message and event identity are required');
  }
  if (body.eventId.length > MAX_EVENT_ID_LENGTH) {
    return fail400(`eventId must be at most ${MAX_EVENT_ID_LENGTH} characters`);
  }
  if (body.message.length > MAX_MESSAGE_LENGTH) {
    return fail400(`message must be at most ${MAX_MESSAGE_LENGTH} characters`);
  }

  let stack: string | undefined;
  if (body.stack !== undefined && body.stack !== null) {
    if (typeof body.stack !== 'string') {
      return fail400('stack must be a string');
    }
    if (body.stack.length > MAX_STACK_LENGTH) {
      return fail400(`stack must be at most ${MAX_STACK_LENGTH} characters`);
    }
    stack = body.stack;
  }

  let requestId: string | undefined;
  if (body.requestId !== undefined && body.requestId !== null) {
    if (typeof body.requestId !== 'string') {
      return fail400('requestId must be a string');
    }
    if (body.requestId.length > MAX_REQUEST_ID_LENGTH) {
      return fail400(`requestId must be at most ${MAX_REQUEST_ID_LENGTH} characters`);
    }
    requestId = body.requestId;
  }

  let sessionId: string | undefined;
  if (body.sessionId !== undefined && body.sessionId !== null) {
    if (typeof body.sessionId !== 'string') {
      return fail400('sessionId must be a string');
    }
    if (body.sessionId.length > MAX_SESSION_ID_LENGTH) {
      return fail400(`sessionId must be at most ${MAX_SESSION_ID_LENGTH} characters`);
    }
    sessionId = body.sessionId;
  }

  let occurredAt: string;
  if (body.occurredAt !== undefined && body.occurredAt !== null) {
    if (typeof body.occurredAt !== 'string') {
      return fail400('occurredAt must be an ISO-8601 timestamp string');
    }
    const trimmed = body.occurredAt.trim();
    if (
      !trimmed
      || trimmed.length > MAX_OCCURRED_AT_LENGTH
      || !ISO_TIMESTAMP_PATTERN.test(trimmed)
      || !Number.isFinite(Date.parse(trimmed))
    ) {
      return fail400('occurredAt must be a valid ISO-8601 timestamp');
    }
    occurredAt = trimmed;
  } else {
    occurredAt = new Date().toISOString();
  }

  const username = req.user.username.trim();
  const evidence = {
    source: 'chat-interface',
    eventId: body.eventId,
    message: body.message,
    occurredAt,
    ...(stack !== undefined ? { stack } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
  };

  try {
    const ticketId = buildSystemErrorTicketId(evidence);
    const alreadyRecorded = Boolean(getTicket(username, ticketId));
    const ticket = recordSystemError(username, evidence);
    await submitSystemEvent(username, evidence.message, {
      source: 'chat-interface',
      type: 'chat_error',
      severity: 'error',
      ticketId: ticket.id,
      idempotencyKey: evidence.eventId,
      sessionId: evidence.sessionId,
    });

    if (!alreadyRecorded) {
      audit({
        category: 'action',
        level: 'warn',
        event: 'system_error_reported',
        actor: username,
        details: {
          ticketId: ticket.id,
          source: evidence.source,
          eventId: evidence.eventId,
          ...(evidence.requestId ? { requestId: evidence.requestId } : {}),
        },
      });
    }

    return agencySuccess({ success: true, ticketId: ticket.id });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to record system error', {
      logPrefix: '[system-error] POST',
      includeDataError: true,
    });
  }
};
