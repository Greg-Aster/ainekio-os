/**
 * Canonical episodic-memory persistence for MetaHuman OS.
 *
 * New producers use `captureEventWithDetails()` so persistence, validation,
 * encryption state, idempotency, and index admission stay on one path.
 * Existing-record readers use `scanEpisodicMemoryRecords()` for profile-scoped,
 * encryption-aware access. Semantic indexing and retrieval are owned by
 * `vector-index.ts`; graph nodes delegate to that owner rather than maintaining
 * a second memory worker or index implementation.
 *
 * `captureEvent()` remains a compatibility wrapper for maintained callers that
 * only require the resulting file path.
 *
 * @module memory
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { generateId, timestamp } from '../storage/paths.js';
import { storageClient } from '../storage/storage-client.js';
import { submitCoordinatorWork } from '../queue/work-submission.js';
import { auditDataChange } from '../system/audit.js';
import { getUserContext } from '../storage/context.js';
import type { CognitiveModeId } from '../graph/cognitive-mode.js';
import { canWriteMemory, type EventType } from './memory-policy.js';
import { validateEvent } from './memory-validation.js';
import { encrypt, ENCRYPTED_EXTENSION } from '../security/encryption.js';
import { safeWriteJSON } from '../storage/safe-file.js';
import { assertProfileMemoryAvailable } from '../system/locks.js';
import type {
  CaptureEventOptions,
  CaptureResult,
  EpisodicEvent,
} from './memory-types.js';
import {
  LOG_PREFIX,
  buildEventDirectory,
  getEncryptionContext,
  isDuplicateContent,
  reconcileExistingIdempotentCapture,
  rememberCapturedContent,
  resolveEventCategory,
  writeExclusiveAtomicJSON,
} from './memory-capture-helpers.js';

export {
  toToolParameters,
  episodicSourceHash,
  matchesEpisodicSourceHash,
  type ToolParameter,
  type ToolParameters,
  type EpisodicEventMetadata,
  type EpisodicValidationRecord,
  type EpisodicValidationPatch,
  type EpisodicEvent,
  type Task,
  type Project,
  type CaptureResult,
  type CaptureEventOptions,
  type EpisodicMemoryRecord,
  type EpisodicMemoryScanOutcome,
  type EpisodicMemoryScanOptions,
  type EpisodicMemoryMetadataUpdate,
  type EpisodicMemoryCurationUpdate,
  type EpisodicMemoryUpdateResult,
  type EpisodicSourceHashInput,
  type EpisodicDeleteResult,
  type EpisodicValidationUpdateResult,
} from './memory-types.js';

export { clearMemoryCaptureCache } from './memory-capture-helpers.js';

export {
  readCapturedEpisodicEvent,
  scanEpisodicMemoryRecords,
  searchMemory,
  listEpisodicFiles,
} from './memory-episodic-scan.js';

export {
  updateEpisodicMemoryMetadata,
  deleteEpisodicMemoryFile,
  updateEpisodicValidation,
} from './memory-episodic-mutations.js';

export {
  createTask,
  updateTaskStatus,
  updateTask,
  deleteTask,
  listActiveTasks,
  listCompletedTasks,
} from './memory-tasks.js';

export {
  createProject,
  getProject,
  updateProject,
  listProjects,
  getProjectTasks,
  deleteProject,
  areDependenciesMet,
  getBlockingDependencies,
  getDependentTasks,
  addTaskDependency,
  removeTaskDependency,
  assignTaskToProject,
  getActionableTasks,
  getBlockedTasks,
} from './memory-projects.js';

export function captureEventWithDetails(content: string, opts: CaptureEventOptions = {}): CaptureResult {
  // Resolve target profile: explicit opts.username overrides ambient user context
  const ctx = getUserContext();
  const explicitUsername = opts.username !== undefined ? opts.username.trim() : undefined;
  if (opts.username !== undefined && (!explicitUsername || explicitUsername === 'anonymous')) {
    throw new Error('Memory capture username must be a non-empty authenticated username');
  }
  const targetUsername = explicitUsername
    ?? (ctx?.username && ctx.username !== 'anonymous' ? ctx.username : undefined);

  if (targetUsername) assertProfileMemoryAvailable(targetUsername);
  const encryptionCtx = getEncryptionContext(targetUsername);

  const idempotencyKey = opts.idempotencyKey?.trim();
  if (opts.idempotencyKey !== undefined && !idempotencyKey) {
    throw new Error('Memory capture idempotencyKey must be a non-empty string');
  }
  if (idempotencyKey && idempotencyKey.length > 512) {
    throw new Error('Memory capture idempotencyKey must not exceed 512 characters');
  }

  if (idempotencyKey && (!opts.timestamp || Number.isNaN(Date.parse(opts.timestamp)))) {
    throw new Error('Idempotent memory capture requires a valid stable timestamp');
  }
  if (opts.timestamp !== undefined && (!opts.timestamp.trim() || Number.isNaN(Date.parse(opts.timestamp)))) {
    throw new Error('Memory capture timestamp must be a valid date string');
  }
  const eventTimestamp = opts.timestamp || timestamp();

  const idempotencyDigest = idempotencyKey
    ? crypto.createHash('sha256').update(idempotencyKey).digest('hex')
    : undefined;
  const eventId = idempotencyDigest
    ? `evt-idempotent-${idempotencyDigest.slice(0, 24)}`
    : generateId('evt');

  const resolvedUserId = opts.userId !== undefined
    ? opts.userId
    : explicitUsername && explicitUsername !== ctx?.username
      ? undefined
      : ctx?.userId;

  const rawEvent: EpisodicEvent = {
    id: eventId,
    timestamp: eventTimestamp,
    content,
    type: opts.type || 'observation',
    response: opts.response,
    entities: opts.entities || [],
    tags: opts.tags || [],
    importance: opts.importance || 0.5,
    links: opts.links || [],
    userId: resolvedUserId,
    metadata: idempotencyKey
      ? { ...opts.metadata, idempotencyKeyHash: idempotencyDigest }
      : opts.metadata || {},
  };

  // Validate and sanitize the event data before deriving its durable path.
  const validation = validateEvent(rawEvent);

  if (validation.warnings.length > 0) {
    console.warn(`${LOG_PREFIX} Event validation warnings:`, validation.warnings);
  }

  if (!validation.valid || !validation.sanitized) {
    throw new Error(`Invalid episodic event: ${validation.errors.join('; ') || 'validation failed'}`);
  }

  const event = validation.sanitized;
  const category = resolveEventCategory(event);
  const dir = buildEventDirectory(category, event.timestamp, targetUsername);
  const slug = idempotencyKey
    ? ''
    : `-${content.toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 50) || 'event'}`;
  const baseFilename = `${event.id}${slug}.json`;

  const idempotentCandidates = (): string[] => {
    const candidates = [
      path.join(dir, baseFilename + ENCRYPTED_EXTENSION),
      path.join(dir, baseFilename),
    ];
    const localDir = buildEventDirectory(category, event.timestamp, targetUsername, true);
    if (localDir !== dir) {
      candidates.push(
        path.join(localDir, baseFilename + ENCRYPTED_EXTENSION),
        path.join(localDir, baseFilename),
      );
    }
    return candidates;
  };

  if (idempotencyKey) {
    const existingPath = idempotentCandidates().find(candidate => fs.existsSync(candidate));
    if (existingPath) {
      return reconcileExistingIdempotentCapture(targetUsername, existingPath, event);
    }
  }

  // Durable producers deduplicate by their persisted identity above. Distinct
  // identities may legitimately have the same text, including imported records.
  // Keep recent-content suppression for captures without a producer identity.
  const skipDedup = opts.metadata?.skipDedup === true;
  if (!idempotencyKey && !skipDedup && isDuplicateContent(content, targetUsername)) {
    return {
      eventId: 'duplicate',
      filePath: '',
      encrypted: false,
      timestamp: timestamp(),
      eventType: opts.type || 'observation',
      bytesWritten: 0,
      deduplicated: true,
    };
  }

  fs.mkdirSync(dir, { recursive: true });

  // Check encryption status
  let filepath: string;
  let bytesWritten: number;
  let encrypted = false;

  if (encryptionCtx.enabled && encryptionCtx.key && encryptionCtx.type === 'aes256') {
    // Encrypt the event before writing
    const plaintext = JSON.stringify(event, null, 2);
    const encryptedData = encrypt(Buffer.from(plaintext, 'utf8'), encryptionCtx.key);
    const serializedEncrypted = JSON.stringify(encryptedData, null, 2);

    filepath = path.join(dir, baseFilename + ENCRYPTED_EXTENSION);
    if (idempotencyKey) {
      const created = writeExclusiveAtomicJSON(filepath, serializedEncrypted);
      if (!created) {
        const existingPath = idempotentCandidates().find(candidate => fs.existsSync(candidate));
        if (!existingPath) {
          throw new Error(`Concurrent idempotent capture disappeared before reconciliation: ${filepath}`);
        }
        return reconcileExistingIdempotentCapture(targetUsername, existingPath, event);
      }
      bytesWritten = Buffer.byteLength(serializedEncrypted, 'utf8');
    } else {
      safeWriteJSON(filepath, encryptedData);
      bytesWritten = fs.statSync(filepath).size;
    }
    encrypted = true;

    // Mark in metadata that this event is encrypted
    event.metadata = { ...event.metadata, encrypted: true };
  } else {
    // Write plain JSON
    const plaintext = JSON.stringify(event, null, 2);
    filepath = path.join(dir, baseFilename);
    if (idempotencyKey) {
      const created = writeExclusiveAtomicJSON(filepath, plaintext);
      if (!created) {
        const existingPath = idempotentCandidates().find(candidate => fs.existsSync(candidate));
        if (!existingPath) {
          throw new Error(`Concurrent idempotent capture disappeared before reconciliation: ${filepath}`);
        }
        return reconcileExistingIdempotentCapture(targetUsername, existingPath, event);
      }
    } else {
      safeWriteJSON(filepath, event);
    }
    bytesWritten = Buffer.byteLength(plaintext, 'utf8');
  }

  rememberCapturedContent(content, targetUsername);

  const cognitiveMode = (event.metadata?.cognitiveMode as CognitiveModeId) || 'dual';

  if (canWriteMemory(cognitiveMode, (event.type || 'observation') as EventType)) {
    try {
      void submitCoordinatorWork({
        type: 'index_update',
        handler: 'vector.append-event',
        resource: 'vector-index',
        source: 'system',
        username: targetUsername || ctx?.userId || 'system',
        priority: 'normal',
        idempotencyKey: `memory-index:${event.id}`,
        maxAttempts: 3,
        input: {
          id: event.id,
          timestamp: event.timestamp,
          content: event.content,
          type: event.type,
          tags: event.tags,
          entities: event.entities,
          metadata: event.metadata,
          path: filepath,
        },
        metadata: { producer: 'memory-capture' },
      }).catch(error => {
        console.warn(`${LOG_PREFIX} Failed to hand index work to the server coordinator:`, error);
      });
    } catch (error) {
      console.warn(`${LOG_PREFIX} Failed to create index work submission:`, error);
    }
  }

  return {
    eventId: event.id,
    filePath: filepath,
    encrypted,
    encryptionType: encrypted ? encryptionCtx.type : undefined,
    timestamp: event.timestamp,
    eventType: event.type || 'observation',
    bytesWritten,
  };
}

/**
 * Capture event (backward compatible - returns file path string)
 */
export function captureEvent(content: string, opts: CaptureEventOptions = {}): string {
  const result = captureEventWithDetails(content, opts);
  return result.filePath;
}

// ============================================================================
// Existing Episodic Memory Records
// ============================================================================

