import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { readTrainingLogForUser } from '../../training/training-process.js';
import {
  mapTrainingHandlerError,
  requireOwnerTrainingAccess,
  trainingFailure,
  trainingSuccess,
} from './training-access.js';

const DEFAULT_MAX_LINES = 500;
const MIN_MAX_LINES = 1;
const MAX_MAX_LINES = 5000;

function parseBoundedMaxLines(raw: string | undefined): number | null {
  if (raw === undefined) return DEFAULT_MAX_LINES;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_MAX_LINES || parsed > MAX_MAX_LINES) {
    return null;
  }
  return parsed;
}

function validateOptionalLogFile(raw: string | undefined): { valid: true; file?: string } | { valid: false } {
  if (raw === undefined || raw === '') return { valid: true, file: undefined };
  if (
    typeof raw !== 'string'
    || raw.length > 255
    || raw.includes('/')
    || raw.includes('\\')
    || raw.includes('..')
    || raw.includes('\0')
    || /[\r\n\x00-\x1f\x7f]/.test(raw)
  ) {
    return { valid: false };
  }
  return { valid: true, file: raw };
}

function classifyConsoleLogError(error: Error): { status: number; message?: string } | null {
  if (/not owned by this profile|escapes its directory|unsupported training log name|invalid training log/i.test(error.message)) {
    return { status: 400, message: error.message };
  }
  return null;
}

export async function handleGetTrainingConsoleLogs(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  const maxLines = parseBoundedMaxLines(req.query?.maxLines);
  if (maxLines === null) {
    return trainingFailure(`maxLines must be an integer from ${MIN_MAX_LINES} to ${MAX_MAX_LINES}`, 400);
  }

  const fileCheck = validateOptionalLogFile(req.query?.file);
  if (!fileCheck.valid) {
    return trainingFailure('Invalid log file parameter', 400);
  }

  try {
    const log = readTrainingLogForUser(
      req.user.username.trim(),
      fileCheck.file,
      { maxLines },
    );
    if (!log) return trainingFailure('No training logs for this profile', 404);
    const logs = log.lines.slice(-maxLines);
    const truncated = log.truncated || log.lines.length > maxLines;
    return trainingSuccess({
      success: true,
      logFile: log.fileName,
      logs,
      count: logs.length,
      truncated,
    });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to load training console logs', {
      logPrefix: '[training-console-logs]',
      classify: classifyConsoleLogError,
    });
  }
}
