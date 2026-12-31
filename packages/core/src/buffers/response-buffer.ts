/**
 * Response Buffer System
 *
 * Manages multi-turn conversations for card responses.
 * Storage routes strictly through `storageClient` under `state/response-buffers/`
 * so AES-256 encryption, lock enforcement, read-only fallback blocking, and
 * atomic persistence apply uniformly.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { Desire } from '../agency/types.js';
import { acquireLock, assertProfileMemoryAvailable } from '../system/locks.js';
import { storageClient } from '../storage/storage-client.js';

const LOG_PREFIX = '[response-buffer]';
const VALID_BUFFER_ID = /^[a-zA-Z0-9_-]{1,128}$/;

// ============================================================================
// Types
// ============================================================================

export interface ResponseBufferExchange {
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  action?: string;  // What action was taken (if any)
}

export interface ResponseBuffer {
  id: string;
  cardType: string;              // 'desire_rejection', 'clarifying_questions', etc.
  cardId: string;                // desireId, questionId, etc.
  cardContent: string;           // Original card text
  createdAt: string;
  updatedAt: string;
  exchanges: ResponseBufferExchange[];
  resolved: boolean;             // True when conversation concludes
  desireSnapshot?: Desire;       // Snapshot of desire at buffer creation
  metadata?: Record<string, unknown>;  // Additional card-specific data
}

// ============================================================================
// Validation & Storage Helpers
// ============================================================================

function validateBufferId(bufferId: string): string {
  if (typeof bufferId !== 'string' || !VALID_BUFFER_ID.test(bufferId)) {
    throw new Error('Invalid response buffer ID');
  }
  return bufferId;
}

function responseBufferRequest(username: string, bufferId: string) {
  return {
    username,
    category: 'state' as const,
    subcategory: 'response-buffers',
    relativePath: `${bufferId}.json`,
  };
}

function isNotFoundError(error?: string): boolean {
  return typeof error === 'string' && error.startsWith('File not found:');
}

function responseBufferLockName(username: string, bufferId: string): string {
  const digest = createHash('sha256').update(`${username}\0${bufferId}`).digest('hex');
  return `response-buffer-${digest}`;
}

function withResponseBufferLock<T>(username: string, bufferId: string, fn: () => T): T {
  const lockName = responseBufferLockName(username, bufferId);
  let handle: ReturnType<typeof acquireLock>;
  try {
    handle = acquireLock(lockName, { exitOnSignal: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`Response buffer ${bufferId} is currently locked by another operation`);
    }
    throw error;
  }

  try {
    return fn();
  } finally {
    try {
      handle.release();
    } catch (releaseError) {
      console.error(`${LOG_PREFIX} Failed to release lock for buffer ${bufferId}:`, releaseError);
    }
  }
}

function readResponseBufferFromStorage(username: string, validBufferId: string): ResponseBuffer | null {
  const readResult = storageClient.readSync({
    ...responseBufferRequest(username, validBufferId),
    encoding: 'utf8',
  });
  if (!readResult.success) {
    if (isNotFoundError(readResult.error)) {
      console.log(`${LOG_PREFIX} Buffer not found: ${validBufferId}`);
      return null;
    }
    throw new Error(readResult.error || `Failed to read response buffer ${validBufferId}`);
  }

  const raw = String(readResult.data ?? '');
  if (!raw.trim()) {
    console.warn(`${LOG_PREFIX} Buffer ${validBufferId} is empty`);
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as ResponseBuffer;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.exchanges)) {
      console.warn(`${LOG_PREFIX} Buffer ${validBufferId} has invalid structure`);
      return null;
    }
    return parsed;
  } catch (error) {
    console.error(`${LOG_PREFIX} Failed to parse buffer ${validBufferId}:`, error);
    return null;
  }
}

function writeResponseBufferToStorage(username: string, buffer: ResponseBuffer): void {
  const writeResult = storageClient.writeSync({
    ...responseBufferRequest(username, buffer.id),
    data: JSON.stringify(buffer, null, 2),
    encoding: 'utf8',
  });
  if (!writeResult.success) {
    throw new Error(writeResult.error || `Failed to save response buffer ${buffer.id}`);
  }
}

// ============================================================================
// CRUD Operations
// ============================================================================

/**
 * Create a new response buffer for a card interaction.
 */
export function createResponseBuffer(
  username: string,
  cardType: string,
  cardId: string,
  cardContent: string,
  desireSnapshot?: Desire,
  metadata?: Record<string, unknown>
): ResponseBuffer {
  assertProfileMemoryAvailable(username);
  const id = validateBufferId(randomUUID());
  const now = new Date().toISOString();
  const buffer: ResponseBuffer = {
    id,
    cardType,
    cardId,
    cardContent,
    createdAt: now,
    updatedAt: now,
    exchanges: [],
    resolved: false,
    desireSnapshot,
    metadata,
  };

  withResponseBufferLock(username, id, () => {
    writeResponseBufferToStorage(username, buffer);
  });

  console.log(`${LOG_PREFIX} Created buffer ${buffer.id} for ${cardType}:${cardId}`);
  return buffer;
}

/**
 * Load an existing response buffer without creating directories.
 * Returns null if buffer doesn't exist or has corrupt JSON; propagates lock/storage errors.
 */
export function loadResponseBuffer(
  username: string,
  bufferId: string
): ResponseBuffer | null {
  const validId = validateBufferId(bufferId);
  return readResponseBufferFromStorage(username, validId);
}

/**
 * Append one complete user/assistant exchange with a single locked durable write.
 * Card-response graphs use this owner contract so a failed second write cannot
 * leave half of an exchange behind while the graph reports success.
 */
export function appendExchangeToResponseBuffer(
  username: string,
  bufferId: string,
  userContent: string,
  assistantContent: string,
  action: string
): ResponseBuffer | null {
  const validId = validateBufferId(bufferId);
  assertProfileMemoryAvailable(username);

  const userMessage = userContent.trim();
  const assistantMessage = assistantContent.trim();
  const actionTaken = action.trim();
  if (!userMessage || !assistantMessage || !actionTaken) {
    throw new Error('Response buffer exchange requires user text, assistant text, and an action receipt');
  }

  return withResponseBufferLock(username, validId, () => {
    const buffer = readResponseBufferFromStorage(username, validId);
    if (!buffer) {
      console.error(`${LOG_PREFIX} Cannot append exchange: buffer ${validId} not found`);
      return null;
    }

    const timestamp = new Date().toISOString();
    buffer.exchanges.push(
      { role: 'user', content: userMessage, timestamp },
      { role: 'assistant', content: assistantMessage, timestamp, action: actionTaken },
    );
    buffer.updatedAt = timestamp;

    writeResponseBufferToStorage(username, buffer);
    console.log(`${LOG_PREFIX} Appended complete exchange to buffer ${validId} (${buffer.exchanges.length} entries)`);
    return buffer;
  });
}

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Build LLM context from response buffer history.
 * Returns a formatted string of previous exchanges for the LLM.
 */
export function buildContextFromBuffer(buffer: ResponseBuffer): string {
  if (buffer.exchanges.length === 0) {
    return '';
  }

  const lines: string[] = ['## Previous Exchanges in This Thread'];

  for (const exchange of buffer.exchanges) {
    const role = exchange.role === 'user' ? 'User' : 'Assistant';
    lines.push(`\n**${role}** (${exchange.timestamp}):`);
    lines.push(exchange.content);
    if (exchange.action) {
      lines.push(`_Action taken: ${exchange.action}_`);
    }
  }

  return lines.join('\n');
}
