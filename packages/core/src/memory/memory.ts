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
import {
  decrypt,
  encrypt,
  getCachedKey,
  isProfileEncrypted,
  isProfileUnlocked,
  ENCRYPTED_EXTENSION,
  type EncryptedData,
} from '../security/encryption.js';
import { getProfileStorageConfig } from '../auth/users.js';
import { safeWriteJSON } from '../storage/safe-file.js';
import { assertProfileMemoryAvailable } from '../system/locks.js';

const LOG_PREFIX = '[memory]';

// ============================================================================
// Memory Deduplication
// ============================================================================

// Cache of recent content hashes to detect duplicates
// Key: normalized content hash, Value: timestamp when first seen
const recentContentHashes = new Map<string, number>();
const DEDUP_CACHE_MAX_SIZE = 500;
const DEDUP_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Normalize content for duplicate detection.
 * Strips formatting differences to catch semantic duplicates.
 */
function normalizeContent(content: string): string {
  return content
    .toLowerCase()
    .replace(/\s+/g, ' ')           // Collapse whitespace
    .replace(/[^\w\s]/g, '')        // Remove punctuation
    .trim();
}

/**
 * Generate a hash of normalized content for fast duplicate lookup.
 */
function contentHash(content: string): string {
  const normalized = normalizeContent(content);
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

function pruneDuplicateCache(now: number): void {
  for (const [hash, seenAt] of recentContentHashes) {
    if (now - seenAt >= DEDUP_CACHE_TTL_MS) {
      recentContentHashes.delete(hash);
    }
  }
  while (recentContentHashes.size > DEDUP_CACHE_MAX_SIZE) {
    const oldestKey = recentContentHashes.keys().next().value;
    if (oldestKey === undefined) break;
    recentContentHashes.delete(oldestKey);
  }
}

/**
 * Check if content is a duplicate of a recent memory.
 * Returns true if duplicate detected within the TTL window.
 */
function isDuplicateContent(content: string, username?: string): boolean {
  const now = Date.now();
  const hash = JSON.stringify([username, contentHash(content)]);
  const existingTimestamp = recentContentHashes.get(hash);
  if (existingTimestamp !== undefined) {
    if (now - existingTimestamp < DEDUP_CACHE_TTL_MS) {
      console.log(`${LOG_PREFIX} Duplicate content detected, skipping save (hash: ${hash.slice(0, 8)}...)`);
      return true;
    }
    recentContentHashes.delete(hash);
  }

  if (recentContentHashes.size > DEDUP_CACHE_MAX_SIZE) {
    pruneDuplicateCache(now);
  }
  return false;
}

function rememberCapturedContent(content: string, username?: string): void {
  const now = Date.now();
  const hash = JSON.stringify([username, contentHash(content)]);
  recentContentHashes.delete(hash);
  recentContentHashes.set(hash, now);
  if (recentContentHashes.size > DEDUP_CACHE_MAX_SIZE) {
    pruneDuplicateCache(now);
  }
}

export function clearMemoryCaptureCache(username: string): void {
  for (const key of recentContentHashes.keys()) {
    if (JSON.parse(key)[0] === username) recentContentHashes.delete(key);
  }
}

/**
 * Tool parameters and results - flexible structure for various tools
 */
export type ToolParameter = string | number | boolean | null | ToolParameter[] | { [key: string]: ToolParameter };
export type ToolParameters = Record<string, ToolParameter>;

function toToolParameter(value: unknown): ToolParameter | undefined {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map(item => toToolParameter(item) ?? null);
  }
  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, nestedValue]) => {
        const serialized = toToolParameter(nestedValue);
        return serialized === undefined ? [] : [[key, serialized]];
      }),
    );
  }
  return undefined;
}

/** Convert a structured value into JSON-safe episodic metadata. */
export function toToolParameters(value: object): ToolParameters {
  return toToolParameter(value) as ToolParameters;
}

/**
 * Enhanced metadata schema for episodic events
 * Supports memory continuity features and mode-aware capture
 */
export interface EpisodicEventMetadata {
  // Conversation tracking
  conversationId?: string;      // Session ID for linking related messages
  sessionId?: string;            // Alias for conversationId
  parentEventId?: string;        // Link to triggering event (e.g., user message that caused tool invocation)

  // Tool invocation fields
  toolName?: string;             // Name of skill/tool executed
  toolInputs?: ToolParameters;   // Tool input parameters
  toolOutputs?: ToolParameters;  // Tool output results
  success?: boolean;             // Tool execution success status
  error?: string;                // Error message if failed
  executionTimeMs?: number;      // Performance tracking

  // File operation fields
  filePath?: string;             // File path for read/write operations
  fileSize?: number;             // File size in bytes
  snippet?: string;              // Content preview (first 300 chars)
  overwrite?: boolean;           // Whether file was overwritten

  // Code approval fields
  approvalId?: string;           // Unique approval ID
  skillId?: string;              // Skill being approved/rejected
  skillInputs?: ToolParameters;  // Skill parameters
  decision?: 'approved' | 'rejected';  // Approval decision

  // Cognitive context
  cognitiveMode?: 'dual' | 'agent' | 'emulation' | 'environment';  // Active cognitive mode
  usedOperator?: boolean;        // Whether operator pipeline was used
  trustLevel?: string;           // Trust level at time of event
  facet?: string;                // Active persona facet

  // Display properties for Inner Dialogue UI
  displayColor?: string;         // Color for inner dialogue text (e.g., '#22c55e' for green)
  dialogueSource?: string;       // Source identifier (e.g., 'dreamer', 'reflector', 'curiosity')

  // Legacy fields (maintain backward compatibility)
  processed?: boolean;           // Organizer agent processed flag
  processedAt?: string;          // When organizer processed
  model?: string;                // Model used for generation

  // General timestamp
  timestamp?: string;            // ISO 8601 timestamp

  // Allow additional custom fields for flexibility
  // This is needed for future extensibility without breaking changes
  [key: string]: ToolParameter | undefined;
}

export interface EpisodicValidationRecord {
  status: 'correct' | 'incorrect';
  by: string;
  timestamp: string;
  notes?: string;
}

export interface EpisodicValidationPatch {
  status: 'correct' | 'incorrect';
  by?: string;
  timestamp?: string;
  notes?: string;
}

export interface EpisodicEvent {
  id: string;
  timestamp: string;
  content: string;
  type?: string;
  response?: string;
  entities?: string[];
  tags?: string[];
  importance?: number;
  links?: Array<{ type: string; target: string }>;
  userId?: string; // NEW: Track which user owns this memory
  metadata?: EpisodicEventMetadata; // Enhanced typed metadata
  validation?: EpisodicValidationRecord;
}

export interface Task {
  id: string;
  title: string;
  description?: string;
  status: 'todo' | 'in_progress' | 'blocked' | 'done' | 'cancelled';
  priority?: string;
  due?: string;
  tags?: string[];
  dependencies?: string[]; // Task IDs that must complete before this task can start
  projectId?: string; // Project this task belongs to
  userId?: string; // Track which user owns this task
  created: string;
  updated: string;
  completed?: string;
  /** Source of task creation (e.g., 'reflection', 'desire', 'user', 'operator') */
  source?: string;
  /** ID of source entity (e.g., reflection event ID, desire ID) */
  sourceId?: string;
  /** Estimated effort in minutes */
  estimatedMinutes?: number;
  /** Actual time spent in minutes */
  actualMinutes?: number;
}

/**
 * Project: A container for related tasks with shared goals
 * Projects can have their own status and track overall progress
 */
export interface Project {
  id: string;
  title: string;
  description?: string;
  status: 'active' | 'paused' | 'completed' | 'archived';
  priority?: string;
  /** Target completion date */
  targetDate?: string;
  /** Tags for categorization */
  tags?: string[];
  /** User who owns this project */
  userId?: string;
  /** Calculated from task completion */
  progress?: number;
  /** Source of project creation */
  source?: string;
  sourceId?: string;
  created: string;
  updated: string;
  completed?: string;
}

/**
 * Result of memory capture operation
 * Includes file path and encryption status for pipeline transparency
 */
export interface CaptureResult {
  /** Event ID */
  eventId: string;
  /** Full file path where event was saved */
  filePath: string;
  /** Whether the file was encrypted */
  encrypted: boolean;
  /** Encryption type used (if encrypted) */
  encryptionType?: 'aes256' | 'veracrypt';
  /** Event timestamp */
  timestamp: string;
  /** Event type */
  eventType: string;
  /** Bytes written */
  bytesWritten: number;
  /** True if this was detected as duplicate content and not saved */
  deduplicated?: boolean;
}

export type CaptureEventOptions = Partial<EpisodicEvent> & {
  /**
   * Stable producer-owned identity for retryable captures. Callers must also
   * provide a stable timestamp so retries resolve to the same dated memory
   * path. The key is hashed and is not used as a filename directly.
   */
  idempotencyKey?: string;
  /**
   * Optional explicit target profile username. When provided, storage path
   * resolution, encryption, reset locks, deduplication scope, and index work
   * target this profile instead of ambient AsyncLocalStorage context.
   */
  username?: string;
};

const DEFAULT_EVENT_CATEGORY = 'episodic';

function normalizeTag(value: string): string {
  return value.toLowerCase().trim();
}

function resolveEventCategory(event: EpisodicEvent): string {
  const type = normalizeTag(event.type || '');
  const tags = new Set((event.tags || []).map(normalizeTag));

  // Dedicated categories by explicit type
  if (type === 'reflection') return 'reflections';
  if (type === 'dream' && (tags.has('audio') || tags.has('transcript'))) return 'audio-dreams';
  if (type === 'dream') return 'dreams';
  if (type === 'audio') return 'audio';

  // Tag-driven categories
  // NOTE: 'ingested' and 'ai' tags no longer route to separate directory
  // They now go to the default episodic directory so training pipeline can find them
  if (tags.has('curated')) return 'curated';
  if (tags.has('audio') || tags.has('transcript')) return 'audio';

  // Tool/Action logging
  if (type === 'tool_invocation') return 'tool-invocations';
  if (type === 'action') return 'actions';

  return DEFAULT_EVENT_CATEGORY;
}

function buildEventDirectory(
  category: string,
  eventTimestamp: string,
  username?: string,
  useLocalDate = false,
): string {
  const date = new Date(eventTimestamp);
  const year = (useLocalDate ? date.getFullYear() : date.getUTCFullYear()).toString();
  const month = ((useLocalDate ? date.getMonth() : date.getUTCMonth()) + 1).toString().padStart(2, '0'); // 01-12
  const day = (useLocalDate ? date.getDate() : date.getUTCDate()).toString().padStart(2, '0'); // 01-31

  // Resolve episodic path via storage router
  const episodicResult = storageClient.resolvePath({
    username,
    category: 'memory',
    subcategory: 'episodic',
  });
  if (!episodicResult.success || !episodicResult.path) {
    throw new Error(episodicResult.error || 'Cannot resolve episodic memory path');
  }
  if (episodicResult.usingFallback) {
    throw new Error(
      `Write blocked: profile is in read-only fallback mode (${episodicResult.error || 'primary storage unavailable'})`
    );
  }
  const episodicPath = episodicResult.path;

  const safeCategory = category.replace(/[^a-z0-9-_]/g, '-');
  if (!safeCategory || safeCategory === DEFAULT_EVENT_CATEGORY) {
    return path.join(episodicPath, year, month, day);
  }
  return path.join(episodicPath, safeCategory, year, month, day);
}

/**
 * Encryption context result
 */
interface EncryptionContext {
  enabled: boolean;
  key: Buffer | null;
  type?: 'aes256' | 'veracrypt';
}

/**
 * Check if profile encryption is enabled and get encryption key
 * Configured encryption must be available before any capture can be written.
 */
function getEncryptionContext(username?: string): EncryptionContext {
  if (!username) {
    return { enabled: false, key: null };
  }

  const config = getProfileStorageConfig(username);
  if (!config?.encryption || config.encryption.type === 'none') {
    const resolved = storageClient.resolveProfileRoot(username);
    if (resolved.success && resolved.profileRoot && isProfileEncrypted(resolved.profileRoot)) {
      if (!isProfileUnlocked(resolved.profileRoot)) {
        throw new Error('Profile is locked. Unlock it before capturing memories.');
      }
      const key = getCachedKey(resolved.profileRoot);
      if (!key) {
        throw new Error('Profile encryption key is unavailable; memory capture was not written.');
      }
      return { enabled: true, key, type: 'aes256' };
    }
    return { enabled: false, key: null };
  }

  // For VeraCrypt, the container handles encryption at the filesystem level
  // No application-level encryption needed - the mounted volume is encrypted
  if (config.encryption.type === 'veracrypt') {
    return { enabled: false, key: null, type: 'veracrypt' };
  }

  // For AES-256, we need the cached key
  if (config.encryption.type === 'aes256') {
    const resolved = storageClient.resolveProfileRoot(username);
    if (!resolved.success || !resolved.profileRoot) throw new Error(resolved.error || 'Cannot resolve encrypted profile');
    const profilePath = resolved.profileRoot;
    if (!isProfileUnlocked(profilePath)) {
      throw new Error('Profile is locked. Unlock it before capturing memories.');
    }
    const key = getCachedKey(profilePath);
    if (!key) {
      throw new Error('Profile encryption key is unavailable; memory capture was not written.');
    }
    return { enabled: true, key, type: 'aes256' };
  }

  return { enabled: false, key: null };
}

/**
 * Atomically create a new JSON file without ever overwriting an existing file.
 * Uses a unique temp file + POSIX hardlink so readers never observe partial
 * contents and concurrent writers receive false (EEXIST) cleanly.
 */
function writeExclusiveAtomicJSON(filePath: string, serializedJson: string): boolean {
  JSON.parse(serializedJson);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}`;
  let tempCreated = false;
  try {
    fs.writeFileSync(tempPath, serializedJson, 'utf8');
    tempCreated = true;
    try {
      fs.linkSync(tempPath, filePath);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        return false;
      }
      if (code === 'EPERM' || code === 'EXDEV' || code === 'ENOTSUP' || code === 'ENOSYS') {
        try {
          fs.writeFileSync(filePath, serializedJson, { encoding: 'utf8', flag: 'wx' });
          return true;
        } catch (wxError) {
          if ((wxError as NodeJS.ErrnoException).code === 'EEXIST') {
            return false;
          }
          throw wxError;
        }
      }
      throw error;
    }
  } finally {
    if (tempCreated) {
      try { fs.unlinkSync(tempPath); } catch {}
    }
  }
}

function reconcileExistingIdempotentCapture(
  username: string | undefined,
  existingPath: string,
  event: EpisodicEvent,
): CaptureResult {
  if (!username) throw new Error('Idempotent capture requires a profile identity');
  const existing = readCapturedEpisodicEvent(username, existingPath);
  if (
    existing.content !== event.content ||
    existing.response !== event.response ||
    existing.timestamp !== event.timestamp ||
    existing.type !== event.type ||
    existing.metadata?.idempotencyKeyHash !== event.metadata?.idempotencyKeyHash
  ) {
    throw new Error('Memory capture idempotency key conflicts with a different persisted message');
  }
  const encrypted = existingPath.endsWith(ENCRYPTED_EXTENSION);
  return {
    eventId: event.id,
    filePath: existingPath,
    encrypted,
    encryptionType: encrypted ? 'aes256' : undefined,
    timestamp: event.timestamp,
    eventType: event.type || 'observation',
    bytesWritten: 0,
    deduplicated: true,
  };
}

/**
 * Capture event with full metadata (encryption-aware)
 * Returns detailed result including file path and encryption status
 */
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

const DEFAULT_MAX_EPISODIC_RECORD_BYTES = 2 * 1024 * 1024;

export interface EpisodicMemoryRecord {
  relativePath: string;
  encrypted: boolean;
  sizeBytes: number;
  event: EpisodicEvent;
}

export type EpisodicMemoryScanOutcome =
  | { status: 'record'; record: EpisodicMemoryRecord }
  | { status: 'failed'; relativePath: string; error: string };

export interface EpisodicMemoryScanOptions {
  maxFileSizeBytes?: number;
  maxFiles?: number;
  newestFirst?: boolean;
}

export interface EpisodicMemoryMetadataUpdate {
  username: string;
  relativePath: string;
  expectedId: string;
  tags: string[];
  entities: string[];
  metadata: {
    processed: true;
    processedAt: string;
    model?: string;
    organizerStatus: 'updated' | 'skipped' | 'no-content';
  };
}

export interface EpisodicMemoryCurationUpdate {
  username: string;
  relativePath: string;
  expectedId: string;
  tags?: never;
  entities?: never;
  metadata: {
    curated: true;
    curatedAt: string;
    curatorRecordId: string;
    curatorRecordFile: string;
    curatorSourceHash: string;
    curatorPolicyVersion: number;
    curationStatus: 'accepted' | 'rejected';
  };
}

export interface EpisodicMemoryUpdateResult {
  relativePath: string;
  encrypted: boolean;
  event: EpisodicEvent;
}

export interface EpisodicSourceHashInput {
  id: string;
  timestamp: string;
  type?: string;
  content: string;
  response?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

function legacyEpisodicSourceHash(event: EpisodicSourceHashInput): string {
  const reviewFields = new Set(['curated', 'curatedAt', 'curationStatus', 'processed', 'processedAt', 'organizerStatus']);
  const metadata = Object.entries(event.metadata ?? {})
    .filter(([key]) => !reviewFields.has(key) && !key.startsWith('curator'))
    .sort(([left], [right]) => left.localeCompare(right));
  return crypto.createHash('sha256').update(JSON.stringify([
    event.id, event.timestamp, event.type, event.content, event.response,
    [...(event.tags ?? [])].sort(), metadata,
  ])).digest('hex');
}

/**
 * Identity of the source reviewed by Curator, excluding Curator review markers
 * and Organizer enrichment fields (tags, entities, processed*, organizerStatus, model).
 */
export function episodicSourceHash(event: EpisodicSourceHashInput): string {
  const reviewFields = new Set(['curated', 'curatedAt', 'curationStatus', 'processed', 'processedAt', 'organizerStatus', 'model']);
  const metadata = Object.entries(event.metadata ?? {})
    .filter(([key]) => !reviewFields.has(key) && !key.startsWith('curator'))
    .sort(([left], [right]) => left.localeCompare(right));
  return crypto.createHash('sha256').update(JSON.stringify([
    event.id, event.timestamp, event.type, event.content, event.response,
    [], metadata,
  ])).digest('hex');
}

/** Accepts either Organizer-decoupled source hashes or pre-decoupling hashes. */
export function matchesEpisodicSourceHash(event: EpisodicSourceHashInput, expectedHash: string): boolean {
  return typeof expectedHash === 'string'
    && expectedHash.length > 0
    && (episodicSourceHash(event) === expectedHash || legacyEpisodicSourceHash(event) === expectedHash);
}

const SAFE_RECORD_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

function assertSafeRecordId(id: string, label: string): string {
  if (typeof id !== 'string' || !SAFE_RECORD_ID_PATTERN.test(id)) {
    throw new Error(`Invalid ${label}: must match /^[a-zA-Z0-9_-]{1,128}$/`);
  }
  return id;
}

function isPathWithin(target: string, root: string): boolean {
  const normalizedTarget = path.resolve(target);
  const normalizedRoot = path.resolve(root);
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}${path.sep}`);
}

function assertNoEscapingSymlink(root: string, targetPath: string, label: string): void {
  const normalizedRoot = path.resolve(root);
  const normalizedTarget = path.resolve(targetPath);
  if (!isPathWithin(normalizedTarget, normalizedRoot)) {
    throw new Error(`${label} escapes its profile root`);
  }
  if (!fs.existsSync(normalizedRoot)) {
    return;
  }
  const realRoot = fs.realpathSync(normalizedRoot);
  const rel = path.relative(normalizedRoot, normalizedTarget);
  if (!rel || rel === '.') return;

  let current = normalizedRoot;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    try {
      const lstat = fs.lstatSync(current);
      if (lstat.isSymbolicLink()) {
        throw new Error(`${label} cannot traverse a symbolic link`);
      }
      const realCurrent = fs.realpathSync(current);
      if (!isPathWithin(realCurrent, realRoot)) {
        throw new Error(`${label} escapes its profile root`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        break;
      }
      throw error;
    }
  }
}

function isEpisodicRecordFilename(name: string): boolean {
  return name.endsWith('.json') || name.endsWith(`.json${ENCRYPTED_EXTENSION}`);
}

function episodicRootFor(username: string, options: { forWrite?: boolean } = {}): string {
  const normalized = username.trim();
  if (!normalized || normalized === 'anonymous') {
    throw new Error('Episodic memory access requires an authenticated username');
  }
  const resolved = storageClient.resolvePath({ username: normalized, category: 'memory', subcategory: 'episodic' });
  if (!resolved.success || !resolved.path || !resolved.profileRoot) {
    throw new Error(resolved.error || `Cannot resolve episodic memory path for ${normalized}`);
  }
  if (options.forWrite && resolved.usingFallback) {
    throw new Error(
      `Write blocked: profile is in read-only fallback mode (${resolved.error || 'primary storage unavailable'})`
    );
  }
  const status = storageClient.status(normalized);
  if (!status.available && !resolved.usingFallback) {
    throw new Error(status.error || 'Profile is locked. Please unlock with your encryption password.');
  }
  if (isProfileEncrypted(resolved.profileRoot) && !isProfileUnlocked(resolved.profileRoot)) {
    throw new Error('Profile is locked. Please unlock with your encryption password.');
  }
  return path.resolve(resolved.path);
}

function resolveEpisodicRecordPath(root: string, relativePath: string): string {
  if (!relativePath || relativePath.includes('\0') || path.isAbsolute(relativePath)) {
    throw new Error('Episodic memory path must be a non-empty relative path');
  }
  if (!isEpisodicRecordFilename(relativePath)) {
    throw new Error(`Unsupported episodic memory file: ${relativePath}`);
  }

  const resolved = path.resolve(root, relativePath);
  if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Episodic memory path escapes its profile root: ${relativePath}`);
  }
  return resolved;
}

function encryptionKeyForRecord(username: string, relativePath: string): Buffer {
  const resolved = storageClient.resolvePath({
    username,
    category: 'memory',
    subcategory: 'episodic',
  });
  if (!resolved.success || !resolved.profileRoot) {
    throw new Error(resolved.error || `Cannot resolve encrypted profile storage for ${relativePath}`);
  }
  if (!isProfileUnlocked(resolved.profileRoot)) {
    throw new Error(`Encrypted episodic memory is unavailable while the profile is locked: ${relativePath}`);
  }
  const key = getCachedKey(resolved.profileRoot);
  if (!key) {
    throw new Error(`Encrypted episodic memory key is unavailable: ${relativePath}`);
  }
  return key;
}

function parseEpisodicRecord(username: string, fullPath: string, relativePath: string): EpisodicEvent {
  const encrypted = relativePath.endsWith(ENCRYPTED_EXTENSION);
  const serialized = encrypted
    ? decrypt(
      JSON.parse(fs.readFileSync(fullPath, 'utf8')) as EncryptedData,
      encryptionKeyForRecord(username, relativePath),
    ).toString('utf8')
    : fs.readFileSync(fullPath, 'utf8');
  const parsed = JSON.parse(serialized) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Episodic memory must contain a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.id !== 'string'
      || typeof record.timestamp !== 'string'
      || Number.isNaN(Date.parse(record.timestamp))
      || typeof record.content !== 'string') {
    throw new Error('Episodic memory requires string id, timestamp, and content fields');
  }
  if (typeof record.tags !== 'undefined'
      && (!Array.isArray(record.tags) || !record.tags.every(value => typeof value === 'string'))) {
    throw new Error('Episodic memory tags must be an array of strings');
  }
  if (typeof record.entities !== 'undefined'
      && (!Array.isArray(record.entities) || !record.entities.every(value => typeof value === 'string'))) {
    throw new Error('Episodic memory entities must be an array of strings');
  }
  if (typeof record.metadata !== 'undefined'
      && (!record.metadata || typeof record.metadata !== 'object' || Array.isArray(record.metadata))) {
    throw new Error('Episodic memory metadata must be an object');
  }

  const validation = validateEvent(parsed as Partial<EpisodicEvent>);
  if (!validation.valid) {
    throw new Error(`Invalid episodic memory: ${validation.errors.join('; ')}`);
  }
  if (validation.warnings.length > 0) {
    throw new Error(`Episodic memory requires normalization: ${validation.warnings.join('; ')}`);
  }
  return parsed as EpisodicEvent;
}

/**
 * Re-read a capture result through the canonical profile and encryption owner.
 * Retryable producers use this to return the already-durable event rather than
 * a newly regenerated value when an idempotent capture is replayed.
 */
export function readCapturedEpisodicEvent(username: string, filePath: string): EpisodicEvent {
  const normalizedUsername = username.trim();
  if (!normalizedUsername) throw new Error('Captured episodic memory read requires a username');
  if (!filePath.trim() || !path.isAbsolute(filePath)) {
    throw new Error('Captured episodic memory read requires an absolute capture path');
  }

  const root = episodicRootFor(normalizedUsername);
  const relativePath = path.relative(root, path.resolve(filePath));
  const fullPath = resolveEpisodicRecordPath(root, relativePath);
  const realRoot = fs.realpathSync(root);
  const realPath = fs.realpathSync(fullPath);
  if (!realPath.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`Captured episodic memory path escapes its profile root: ${relativePath}`);
  }
  const stats = fs.statSync(realPath);
  if (!stats.isFile()) throw new Error(`Captured episodic memory is not a file: ${relativePath}`);
  if (stats.size > DEFAULT_MAX_EPISODIC_RECORD_BYTES) {
    throw new Error(`Captured episodic memory exceeds ${DEFAULT_MAX_EPISODIC_RECORD_BYTES} bytes`);
  }
  return parseEpisodicRecord(normalizedUsername, realPath, relativePath);
}

type NewestFirstScanUnit =
  | { kind: 'dir'; dir: string; dateKey: string; priority: number; name: string }
  | { kind: 'file'; fullPath: string; dateKey: string; priority: number; name: string };

function newestFirstCategoryPriority(name: string): number {
  if (name === 'tool-invocations' || name === 'actions') return 2;
  return 1;
}

function extractFilenameDateKey(name: string): string {
  const dashed = /^(\d{4})-(\d{2})-(\d{2})\b/.exec(name);
  if (dashed) return `${dashed[1]}/${dashed[2]}/${dashed[3]}`;
  const compact = /^(\d{4})(\d{2})(\d{2})\b/.exec(name);
  if (compact) return `${compact[1]}/${compact[2]}/${compact[3]}`;
  return '';
}

/**
 * Enumerate existing episodic records through the canonical profile and
 * encryption owners. Per-file failures are explicit so finite maintenance work
 * cannot turn malformed, locked, or oversized records into an empty success.
 */
export function* scanEpisodicMemoryRecords(
  username: string,
  options: EpisodicMemoryScanOptions = {},
): Generator<EpisodicMemoryScanOutcome> {
  const maxFileSizeBytes = options.maxFileSizeBytes ?? DEFAULT_MAX_EPISODIC_RECORD_BYTES;
  if (!Number.isInteger(maxFileSizeBytes) || maxFileSizeBytes < 1) {
    throw new Error('Episodic memory maximum file size must be a positive integer');
  }
  const maxFiles = options.maxFiles ?? Number.POSITIVE_INFINITY;
  if (maxFiles !== Number.POSITIVE_INFINITY && (!Number.isInteger(maxFiles) || maxFiles < 1)) {
    throw new Error('Episodic memory maximum file count must be a positive integer');
  }

  const root = episodicRootFor(username);
  if (!fs.existsSync(root)) return;
  let filesConsidered = 0;

  function readSingleFile(fullPath: string): EpisodicMemoryScanOutcome {
    filesConsidered += 1;
    const relativePath = path.relative(root, fullPath);
    try {
      const stats = fs.statSync(fullPath);
      if (stats.size > maxFileSizeBytes) {
        throw new Error(`Memory file exceeds ${maxFileSizeBytes} bytes`);
      }
      return {
        status: 'record',
        record: {
          relativePath,
          encrypted: relativePath.endsWith(ENCRYPTED_EXTENSION),
          sizeBytes: stats.size,
          event: parseEpisodicRecord(username, fullPath, relativePath),
        },
      };
    } catch (error) {
      return {
        status: 'failed',
        relativePath,
        error: (error as Error).message,
      };
    }
  }

  function* walk(directory: string): Generator<EpisodicMemoryScanOutcome> {
    if (filesConsidered >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
        .sort((left, right) => left.name.localeCompare(right.name));
      if (options.newestFirst) entries.reverse();
    } catch (error) {
      yield {
        status: 'failed',
        relativePath: path.relative(root, directory) || '.',
        error: `Cannot read episodic memory directory: ${(error as Error).message}`,
      };
      return;
    }

    for (const entry of entries) {
      if (filesConsidered >= maxFiles) return;
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        yield* walk(fullPath);
        continue;
      }
      if (!entry.isFile() || !isEpisodicRecordFilename(entry.name)) {
        continue;
      }
      yield readSingleFile(fullPath);
    }
  }

  if (!options.newestFirst) {
    yield* walk(root);
    return;
  }

  // Date-ordered traversal across root YYYY/MM/DD trees and category subtrees so
  // numeric year dirs (e.g. 2026/) are never starved behind alphabetically greater
  // category dirs (e.g. tool-invocations/, reflections/, dreams/).
  const units: NewestFirstScanUnit[] = [];
  const dirErrors: Array<{ relativePath: string; error: string }> = [];

  const readDirSafe = (directory: string): fs.Dirent[] | null => {
    try {
      return fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      dirErrors.push({
        relativePath: path.relative(root, directory) || '.',
        error: `Cannot read episodic memory directory: ${(error as Error).message}`,
      });
      return null;
    }
  };

  const collectYearDir = (yearDir: string, year: string, priority: number, labelPrefix: string): void => {
    const yearEntries = readDirSafe(yearDir);
    if (!yearEntries) return;
    for (const entry of yearEntries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(yearDir, entry.name);
      if (entry.isDirectory() && /^\d{2}$/.test(entry.name)) {
        const monthEntries = readDirSafe(fullPath);
        if (!monthEntries) continue;
        for (const monthEntry of monthEntries) {
          if (monthEntry.name.startsWith('.')) continue;
          const monthChildPath = path.join(fullPath, monthEntry.name);
          if (monthEntry.isDirectory() && /^\d{2}$/.test(monthEntry.name)) {
            units.push({
              kind: 'dir',
              dir: monthChildPath,
              dateKey: `${year}/${entry.name}/${monthEntry.name}`,
              priority,
              name: `${labelPrefix}${year}/${entry.name}/${monthEntry.name}`,
            });
          } else if (monthEntry.isDirectory()) {
            units.push({
              kind: 'dir',
              dir: monthChildPath,
              dateKey: `${year}/${entry.name}`,
              priority,
              name: `${labelPrefix}${year}/${entry.name}/${monthEntry.name}`,
            });
          } else if (monthEntry.isFile() && isEpisodicRecordFilename(monthEntry.name)) {
            units.push({
              kind: 'file',
              fullPath: monthChildPath,
              dateKey: `${year}/${entry.name}`,
              priority,
              name: `${labelPrefix}${year}/${entry.name}/${monthEntry.name}`,
            });
          }
        }
      } else if (entry.isDirectory()) {
        units.push({
          kind: 'dir',
          dir: fullPath,
          dateKey: year,
          priority,
          name: `${labelPrefix}${year}/${entry.name}`,
        });
      } else if (entry.isFile() && isEpisodicRecordFilename(entry.name)) {
        units.push({
          kind: 'file',
          fullPath,
          dateKey: year,
          priority,
          name: `${labelPrefix}${year}/${entry.name}`,
        });
      }
    }
  };

  const rootEntries = readDirSafe(root);
  if (!rootEntries) {
    for (const err of dirErrors) {
      yield { status: 'failed', relativePath: err.relativePath, error: err.error };
    }
    return;
  }

  for (const entry of rootEntries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory() && /^\d{4}$/.test(entry.name)) {
      collectYearDir(fullPath, entry.name, 0, '');
    } else if (entry.isDirectory()) {
      const priority = newestFirstCategoryPriority(entry.name);
      const catEntries = readDirSafe(fullPath);
      if (!catEntries) continue;
      for (const catEntry of catEntries) {
        if (catEntry.name.startsWith('.')) continue;
        const catChildPath = path.join(fullPath, catEntry.name);
        if (catEntry.isDirectory() && /^\d{4}$/.test(catEntry.name)) {
          collectYearDir(catChildPath, catEntry.name, priority, `${entry.name}/`);
        } else if (catEntry.isDirectory()) {
          units.push({
            kind: 'dir',
            dir: catChildPath,
            dateKey: '',
            priority,
            name: `${entry.name}/${catEntry.name}`,
          });
        } else if (catEntry.isFile() && isEpisodicRecordFilename(catEntry.name)) {
          units.push({
            kind: 'file',
            fullPath: catChildPath,
            dateKey: extractFilenameDateKey(catEntry.name),
            priority,
            name: `${entry.name}/${catEntry.name}`,
          });
        }
      }
    } else if (entry.isFile() && isEpisodicRecordFilename(entry.name)) {
      units.push({
        kind: 'file',
        fullPath,
        dateKey: extractFilenameDateKey(entry.name),
        priority: 0,
        name: entry.name,
      });
    }
  }

  units.sort((left, right) => {
    const dateDiff = right.dateKey.localeCompare(left.dateKey);
    if (dateDiff !== 0) return dateDiff;
    const prioDiff = left.priority - right.priority;
    if (prioDiff !== 0) return prioDiff;
    return right.name.localeCompare(left.name);
  });

  for (const err of dirErrors) {
    if (filesConsidered >= maxFiles) return;
    yield { status: 'failed', relativePath: err.relativePath, error: err.error };
  }

  for (const unit of units) {
    if (filesConsidered >= maxFiles) return;
    if (unit.kind === 'file') {
      yield readSingleFile(unit.fullPath);
    } else {
      yield* walk(unit.dir);
    }
  }
}

/**
 * Atomically update only enrichment-owned fields on an existing memory. The
 * record is re-read and identity-checked immediately before writing so a stale
 * graph result cannot replace another writer's memory content.
 */
export function updateEpisodicMemoryMetadata(
  input: EpisodicMemoryMetadataUpdate | EpisodicMemoryCurationUpdate,
): EpisodicMemoryUpdateResult {
  if (!input.username.trim()) throw new Error('Episodic memory update requires a username');
  assertProfileMemoryAvailable(input.username);
  if (!input.expectedId.trim()) throw new Error('Episodic memory update requires an expected memory id');
  if (!input.metadata || typeof input.metadata !== 'object' || Array.isArray(input.metadata)) {
    throw new Error('Episodic memory metadata update must be an object');
  }
  const metadata = input.metadata;
  const metadataKeys = Object.keys(metadata);
  const curation = 'curated' in metadata;
  if ('curated' in metadata) {
    if (input.tags !== undefined || input.entities !== undefined
        || metadataKeys.some(key => !['curated', 'curatedAt', 'curatorRecordId', 'curatorRecordFile',
          'curatorSourceHash', 'curatorPolicyVersion', 'curationStatus'].includes(key))) {
      throw new Error('Episodic memory update contains fields outside the Curator contract');
    }
    if (metadata.curated !== true || !Number.isFinite(Date.parse(metadata.curatedAt))
        || typeof metadata.curatorRecordId !== 'string' || !metadata.curatorRecordId.trim()
        || typeof metadata.curatorRecordFile !== 'string' || !/^[A-Za-z0-9._-]+\.json$/.test(metadata.curatorRecordFile)
        || typeof metadata.curatorSourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(metadata.curatorSourceHash)
        || !Number.isSafeInteger(metadata.curatorPolicyVersion) || metadata.curatorPolicyVersion < 1
        || !['accepted', 'rejected'].includes(metadata.curationStatus)) {
      throw new Error('Episodic memory Curator metadata is invalid');
    }
  } else {
    if (!Array.isArray(input.tags) || !input.tags.every(value => typeof value === 'string')) {
      throw new Error('Episodic memory tags must be an array of strings');
    }
    if (!Array.isArray(input.entities) || !input.entities.every(value => typeof value === 'string')) {
      throw new Error('Episodic memory entities must be an array of strings');
    }
    if (metadataKeys.some(key => !['processed', 'processedAt', 'model', 'organizerStatus'].includes(key))) {
      throw new Error('Episodic memory update contains metadata outside the Organizer contract');
    }
    if (metadata.processed !== true
        || !metadata.processedAt
        || Number.isNaN(Date.parse(metadata.processedAt))) {
      throw new Error('Episodic memory Organizer metadata requires a valid processed timestamp');
    }
    if (typeof metadata.model !== 'undefined' && typeof metadata.model !== 'string') {
      throw new Error('Episodic memory Organizer model must be a string');
    }
    if (!['updated', 'skipped', 'no-content'].includes(metadata.organizerStatus)) {
      throw new Error('Episodic memory Organizer status is invalid');
    }
  }

  const root = episodicRootFor(input.username, { forWrite: true });
  const fullPath = resolveEpisodicRecordPath(root, input.relativePath);
  assertNoEscapingSymlink(root, fullPath, 'Episodic memory path');
  const realRoot = fs.realpathSync(root);
  const realPath = fs.realpathSync(fullPath);
  if (!realPath.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`Episodic memory path escapes its profile root: ${input.relativePath}`);
  }

  const current = parseEpisodicRecord(input.username, fullPath, input.relativePath);
  if (current.id !== input.expectedId) {
    throw new Error(`Episodic memory identity changed before update: ${input.relativePath}`);
  }
  if ('curated' in metadata && !matchesEpisodicSourceHash(current, metadata.curatorSourceHash)) {
    throw new Error(`Episodic memory source changed after Curator review: ${input.relativePath}`);
  }

  let updatedMetadata: EpisodicEventMetadata = { ...current.metadata, ...input.metadata };
  if ('curated' in metadata) {
    const previous = current.metadata ?? {};
    const savedReviews = previous.curatorReviews;
    const reviews: ToolParameters = savedReviews && typeof savedReviews === 'object' && !Array.isArray(savedReviews)
      ? { ...savedReviews } : {};
    if (typeof previous.curatorRecordId === 'string' && !reviews[previous.curatorRecordId]) {
      reviews[previous.curatorRecordId] = toToolParameters({
        recordFile: previous.curatorRecordFile, sourceHash: previous.curatorSourceHash,
        policyVersion: previous.curatorPolicyVersion, status: previous.curationStatus,
        reviewedAt: previous.curatedAt,
      });
    }
    reviews[metadata.curatorRecordId] = {
      recordFile: metadata.curatorRecordFile, sourceHash: metadata.curatorSourceHash,
      policyVersion: metadata.curatorPolicyVersion, status: metadata.curationStatus,
      reviewedAt: metadata.curatedAt,
    };
    updatedMetadata = { ...current.metadata, curated: true, curatedAt: metadata.curatedAt, curatorReviews: reviews };
    for (const key of ['curatorRecordId', 'curatorRecordFile', 'curatorSourceHash', 'curatorPolicyVersion', 'curationStatus']) {
      delete updatedMetadata[key];
    }
  }
  const candidate: EpisodicEvent = {
    ...current,
    ...(curation ? {} : { tags: input.tags, entities: input.entities }),
    metadata: updatedMetadata,
  };
  const validation = validateEvent(candidate);
  if (!validation.valid || !validation.sanitized) {
    throw new Error(`Invalid enriched memory: ${validation.errors.join('; ')}`);
  }
  if (validation.warnings.length > 0) {
    throw new Error(`Enriched memory requires normalization: ${validation.warnings.join('; ')}`);
  }
  const durable: EpisodicEvent = {
    ...current,
    tags: validation.sanitized.tags,
    entities: validation.sanitized.entities,
    metadata: updatedMetadata,
  };

  const encrypted = input.relativePath.endsWith(ENCRYPTED_EXTENSION);
  if (encrypted) {
    const key = encryptionKeyForRecord(input.username, input.relativePath);
    safeWriteJSON(fullPath, encrypt(Buffer.from(JSON.stringify(durable, null, 2), 'utf8'), key));
  } else {
    const encryptionConfig = getProfileStorageConfig(input.username)?.encryption;
    if (encryptionConfig?.type === 'aes256') {
      encryptionKeyForRecord(input.username, input.relativePath);
    }
    safeWriteJSON(fullPath, durable);
  }

  auditDataChange({
    type: 'update',
    resource: 'episodic-memory-metadata',
    path: input.relativePath,
    actor: curation ? 'curator' : 'organizer',
    details: {
      eventId: durable.id,
      tagCount: durable.tags?.length ?? 0,
      entityCount: durable.entities?.length ?? 0,
      encrypted,
    },
  });

  return { relativePath: input.relativePath, encrypted, event: durable };
}

export interface EpisodicDeleteResult {
  deleted: true;
  relativePath: string;
  encrypted: boolean;
}

export interface EpisodicValidationUpdateResult {
  relativePath: string;
  encrypted: boolean;
  validation: EpisodicValidationRecord;
  event: EpisodicEvent;
}

function createNotFoundError(message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  return error;
}

function resolveEpisodicMutationTarget(username: string, relPath: string): {
  username: string;
  root: string;
  profileRoot: string;
  logicalRelativePath: string;
  targetRelativePath: string;
  targetFullPath: string;
  plainFullPath: string;
  encryptedFullPath: string;
} {
  const normalizedUsername = typeof username === 'string' ? username.trim() : '';
  if (!normalizedUsername || normalizedUsername === 'anonymous') {
    throw new Error('Episodic memory operation requires an authenticated username');
  }
  assertProfileMemoryAvailable(normalizedUsername);

  const resolved = storageClient.resolvePath({
    username: normalizedUsername,
    category: 'memory',
    subcategory: 'episodic',
  });
  if (!resolved.success || !resolved.path || !resolved.profileRoot) {
    throw new Error(resolved.error || `Cannot resolve episodic memory path for ${normalizedUsername}`);
  }
  if (resolved.usingFallback) {
    throw new Error(
      `Write blocked: profile is in read-only fallback mode (${resolved.error || 'primary storage unavailable'})`
    );
  }
  const status = storageClient.status(normalizedUsername);
  if (!status.available) {
    throw new Error(status.error || 'Profile is locked. Please unlock with your encryption password.');
  }
  if (isProfileEncrypted(resolved.profileRoot) && !isProfileUnlocked(resolved.profileRoot)) {
    throw new Error('Profile is locked. Please unlock with your encryption password.');
  }

  const root = path.resolve(resolved.path);
  const profileRoot = path.resolve(resolved.profileRoot);
  assertNoEscapingSymlink(profileRoot, root, 'Episodic memory root');

  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error('Episodic memory path must be a non-empty relative path');
  }
  const normalizedRelPath = relPath.replace(/\\/g, '/');
  resolveEpisodicRecordPath(root, normalizedRelPath);

  const explicitEncrypted = normalizedRelPath.endsWith(ENCRYPTED_EXTENSION);
  const logicalRelativePath = explicitEncrypted
    ? normalizedRelPath.slice(0, -ENCRYPTED_EXTENSION.length)
    : normalizedRelPath;
  const encryptedRelativePath = `${logicalRelativePath}${ENCRYPTED_EXTENSION}`;

  const plainFullPath = resolveEpisodicRecordPath(root, logicalRelativePath);
  const encryptedFullPath = resolveEpisodicRecordPath(root, encryptedRelativePath);
  assertNoEscapingSymlink(root, plainFullPath, 'Episodic memory path');
  assertNoEscapingSymlink(root, encryptedFullPath, 'Episodic memory path');

  const encryptedExists = fs.existsSync(encryptedFullPath);
  const plainExists = fs.existsSync(plainFullPath);

  let targetRelativePath: string;
  let targetFullPath: string;
  if (explicitEncrypted) {
    if (!encryptedExists) {
      throw createNotFoundError(`Episodic memory file not found: ${normalizedRelPath}`);
    }
    targetRelativePath = encryptedRelativePath;
    targetFullPath = encryptedFullPath;
  } else if (encryptedExists) {
    targetRelativePath = encryptedRelativePath;
    targetFullPath = encryptedFullPath;
  } else if (plainExists) {
    targetRelativePath = logicalRelativePath;
    targetFullPath = plainFullPath;
  } else {
    throw createNotFoundError(`Episodic memory file not found: ${normalizedRelPath}`);
  }

  const realRoot = fs.realpathSync(root);
  const realTarget = fs.realpathSync(targetFullPath);
  if (!isPathWithin(realTarget, realRoot) || realTarget === realRoot) {
    throw new Error(`Episodic memory path escapes its profile root: ${normalizedRelPath}`);
  }
  const stats = fs.statSync(realTarget);
  if (!stats.isFile()) {
    throw new Error(`Episodic memory target is not a file: ${normalizedRelPath}`);
  }

  return {
    username: normalizedUsername,
    root,
    profileRoot,
    logicalRelativePath,
    targetRelativePath,
    targetFullPath: realTarget,
    plainFullPath,
    encryptedFullPath,
  };
}

/**
 * Delete one episodic memory file through the canonical profile, confinement,
 * lock, fallback, and encryption owners. Supports both `.json` and `.json.enc`.
 */
export function deleteEpisodicMemoryFile(username: string, relPath: string): EpisodicDeleteResult {
  const target = resolveEpisodicMutationTarget(username, relPath);
  fs.unlinkSync(target.targetFullPath);

  // If caller targeted the logical .json path and both encrypted + plaintext copies
  // somehow coexisted, also remove the plaintext copy so no unencrypted duplicate remains.
  if (
    !relPath.endsWith(ENCRYPTED_EXTENSION) &&
    target.targetFullPath === target.encryptedFullPath &&
    fs.existsSync(target.plainFullPath)
  ) {
    assertNoEscapingSymlink(target.root, target.plainFullPath, 'Episodic memory path');
    fs.unlinkSync(target.plainFullPath);
  }

  const encrypted = target.targetRelativePath.endsWith(ENCRYPTED_EXTENSION);
  auditDataChange({
    type: 'delete',
    resource: 'episodic-memory',
    path: target.targetRelativePath,
    actor: target.username,
    details: { encrypted },
  });

  return {
    deleted: true,
    relativePath: target.targetRelativePath,
    encrypted,
  };
}

/**
 * Update the validation block on an episodic memory file through the canonical
 * profile, confinement, lock, fallback, and encryption owners.
 */
export function updateEpisodicValidation(
  username: string,
  relPath: string,
  validationPatch: EpisodicValidationPatch,
): EpisodicValidationUpdateResult {
  if (
    !validationPatch ||
    typeof validationPatch !== 'object' ||
    (validationPatch.status !== 'correct' && validationPatch.status !== 'incorrect')
  ) {
    throw new Error('Episodic validation status must be "correct" or "incorrect"');
  }
  if (
    validationPatch.timestamp !== undefined &&
    (!validationPatch.timestamp.trim() || Number.isNaN(Date.parse(validationPatch.timestamp)))
  ) {
    throw new Error('Episodic validation timestamp must be a valid date string');
  }

  const target = resolveEpisodicMutationTarget(username, relPath);
  const current = parseEpisodicRecord(target.username, target.targetFullPath, target.targetRelativePath);

  const validationRecord: EpisodicValidationRecord = {
    status: validationPatch.status,
    by: typeof validationPatch.by === 'string' && validationPatch.by.trim()
      ? validationPatch.by.trim()
      : 'user',
    timestamp: validationPatch.timestamp || timestamp(),
    ...(typeof validationPatch.notes === 'string' ? { notes: validationPatch.notes } : {}),
  };

  const updated: EpisodicEvent = {
    ...current,
    validation: validationRecord,
  };

  const serialized = JSON.stringify(updated, null, 2);
  const configuredAes = getProfileStorageConfig(target.username)?.encryption?.type === 'aes256';
  const profileHasEncMeta = isProfileEncrypted(target.profileRoot);

  let writtenRelativePath: string;
  if (!configuredAes && (profileHasEncMeta || target.targetRelativePath.endsWith(ENCRYPTED_EXTENSION))) {
    // Preserve encryption when encryption metadata exists outside users.json
    const key = encryptionKeyForRecord(target.username, target.targetRelativePath);
    safeWriteJSON(target.encryptedFullPath, encrypt(Buffer.from(serialized, 'utf8'), key));
    if (fs.existsSync(target.plainFullPath)) {
      fs.unlinkSync(target.plainFullPath);
    }
    writtenRelativePath = `${target.logicalRelativePath}${ENCRYPTED_EXTENSION}`;
  } else {
    const writeResult = storageClient.writeSync({
      username: target.username,
      category: 'memory',
      subcategory: 'episodic',
      relativePath: target.logicalRelativePath,
      data: serialized,
      encoding: 'utf8',
    });
    if (!writeResult.success || !writeResult.path) {
      throw new Error(writeResult.error || 'Failed to persist episodic memory validation');
    }
    writtenRelativePath = path.relative(target.root, writeResult.path);
  }

  const encrypted = writtenRelativePath.endsWith(ENCRYPTED_EXTENSION);
  auditDataChange({
    type: 'update',
    resource: 'episodic-memory-validation',
    path: writtenRelativePath,
    actor: target.username,
    details: {
      eventId: current.id,
      status: validationRecord.status,
      encrypted,
    },
  });

  return {
    relativePath: writtenRelativePath,
    encrypted,
    validation: validationRecord,
    event: updated,
  };
}

// ============================================================================
// Task & Project Storage Helpers (Confinement + Encryption + Lock Enforcement)
// ============================================================================

function resolveTasksStorage(options: { write: boolean }): {
  username?: string;
  tasksRoot: string;
  profileRoot: string;
} {
  const ctx = getUserContext();
  const username = ctx?.username && ctx.username !== 'anonymous' ? ctx.username : undefined;

  if (options.write && username) {
    assertProfileMemoryAvailable(username);
  }

  const resolved = storageClient.resolvePath({
    username,
    category: 'memory',
    subcategory: 'tasks',
  });
  if (!resolved.success || !resolved.path || !resolved.profileRoot) {
    throw new Error(resolved.error || 'Cannot resolve tasks path');
  }
  if (options.write && resolved.usingFallback) {
    throw new Error(
      `Write blocked: profile is in read-only fallback mode (${resolved.error || 'primary storage unavailable'})`
    );
  }
  if (username) {
    const status = storageClient.status(username);
    if (!status.available && !resolved.usingFallback) {
      throw new Error(status.error || 'Profile is locked. Please unlock with your encryption password.');
    }
  }
  if (isProfileEncrypted(resolved.profileRoot) && !isProfileUnlocked(resolved.profileRoot)) {
    throw new Error('Profile is locked. Please unlock with your encryption password.');
  }

  const tasksRoot = path.resolve(resolved.path);
  const profileRoot = path.resolve(resolved.profileRoot);
  assertNoEscapingSymlink(profileRoot, tasksRoot, 'Tasks storage path');

  return { username, tasksRoot, profileRoot };
}

function resolveTaskSubdirPath(
  tasksRoot: string,
  subdir: 'active' | 'completed' | 'deleted' | 'projects',
  filename: string,
  label: string,
): { relativePath: string; fullPath: string; encryptedPath: string } {
  if (!filename || filename.includes('\0') || filename.includes('/') || filename.includes('\\')) {
    throw new Error(`Invalid ${label} filename`);
  }
  const dir = path.resolve(tasksRoot, subdir);
  if (!isPathWithin(dir, tasksRoot)) {
    throw new Error(`Invalid ${label} directory`);
  }
  const fullPath = path.resolve(dir, filename);
  if (!isPathWithin(fullPath, dir) || fullPath === dir) {
    throw new Error(`${label} escapes tasks directory`);
  }
  const encryptedPath = `${fullPath}${ENCRYPTED_EXTENSION}`;
  assertNoEscapingSymlink(tasksRoot, fullPath, label);
  assertNoEscapingSymlink(tasksRoot, encryptedPath, label);
  return {
    relativePath: path.posix.join(subdir, filename),
    fullPath,
    encryptedPath,
  };
}

function resolveTaskRecordPath(
  tasksRoot: string,
  subdir: 'active' | 'completed' | 'projects',
  recordId: string,
  label: string,
): { relativePath: string; fullPath: string; encryptedPath: string } {
  assertSafeRecordId(recordId, label);
  return resolveTaskSubdirPath(tasksRoot, subdir, `${recordId}.json`, label);
}

function readTaskJsonRecord<T>(
  username: string | undefined,
  tasksRoot: string,
  target: { relativePath: string; fullPath: string; encryptedPath: string },
  label: string,
): { found: false } | { found: true; data: T; path: string } {
  assertNoEscapingSymlink(tasksRoot, target.fullPath, label);
  assertNoEscapingSymlink(tasksRoot, target.encryptedPath, label);

  const hasEncrypted = fs.existsSync(target.encryptedPath);
  const hasPlain = fs.existsSync(target.fullPath);
  if (!hasEncrypted && !hasPlain) {
    return { found: false };
  }

  const read = storageClient.readSync({
    username,
    category: 'memory',
    subcategory: 'tasks',
    relativePath: target.relativePath,
    encoding: 'utf8',
  });
  if (!read.success || read.data === undefined) {
    throw new Error(read.error || `Failed to read ${label}`);
  }
  return {
    found: true,
    data: JSON.parse(String(read.data)) as T,
    path: read.path || target.fullPath,
  };
}

function writeTaskJsonRecord(
  username: string | undefined,
  tasksRoot: string,
  target: { relativePath: string; fullPath: string; encryptedPath: string },
  payload: unknown,
  label: string,
): string {
  assertNoEscapingSymlink(tasksRoot, target.fullPath, label);
  assertNoEscapingSymlink(tasksRoot, target.encryptedPath, label);

  const write = storageClient.writeSync({
    username,
    category: 'memory',
    subcategory: 'tasks',
    relativePath: target.relativePath,
    data: JSON.stringify(payload, null, 2),
    encoding: 'utf8',
  });
  if (!write.success || !write.path) {
    throw new Error(write.error || `Failed to write ${label}`);
  }
  return write.path;
}

function removeTaskJsonRecord(
  tasksRoot: string,
  target: { fullPath: string; encryptedPath: string },
  label: string,
): void {
  assertNoEscapingSymlink(tasksRoot, target.fullPath, label);
  assertNoEscapingSymlink(tasksRoot, target.encryptedPath, label);
  for (const candidate of [target.encryptedPath, target.fullPath]) {
    try {
      fs.unlinkSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
}

function listLogicalJsonRecordsInTaskSubdir<T>(
  subdir: 'active' | 'completed' | 'projects',
  label: string,
): T[] {
  const { username, tasksRoot } = resolveTasksStorage({ write: false });
  const dir = path.resolve(tasksRoot, subdir);
  assertNoEscapingSymlink(tasksRoot, dir, label);
  if (!fs.existsSync(dir)) {
    return [];
  }

  const logicalNames = new Set<string>();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink() || !entry.isFile()) {
      continue;
    }
    if (entry.name.endsWith('.json')) {
      logicalNames.add(entry.name);
    } else if (entry.name.endsWith(`.json${ENCRYPTED_EXTENSION}`)) {
      logicalNames.add(entry.name.slice(0, -ENCRYPTED_EXTENSION.length));
    }
  }

  const records: T[] = [];
  for (const logicalName of [...logicalNames].sort()) {
    const target = resolveTaskSubdirPath(tasksRoot, subdir, logicalName, label);
    try {
      const read = storageClient.readSync({
        username,
        category: 'memory',
        subcategory: 'tasks',
        relativePath: target.relativePath,
        encoding: 'utf8',
      });
      if (!read.success || read.data === undefined) {
        if (/locked/i.test(read.error || '')) {
          throw new Error(read.error);
        }
        console.warn(`${LOG_PREFIX} Failed to read ${label} file:`, target.relativePath, read.error);
        continue;
      }
      records.push(JSON.parse(String(read.data)) as T);
    } catch (error) {
      if (/locked/i.test((error as Error).message)) {
        throw error;
      }
      console.warn(`${LOG_PREFIX} Failed to read ${label} file:`, target.relativePath, error);
    }
  }
  return records;
}

function readTasksFromDirectory(subdir: 'active' | 'completed'): Task[] {
  return listLogicalJsonRecordsInTaskSubdir<Task>(subdir, 'task');
}

export function createTask(title: string, opts: Partial<Task> = {}): string {
  // Get current user context (if any)
  const ctx = getUserContext();
  if (opts.projectId !== undefined) {
    assertSafeRecordId(opts.projectId, 'projectId');
  }
  const dependencies = opts.dependencies || [];
  for (const depId of dependencies) {
    assertSafeRecordId(depId, 'dependencyId');
  }

  const { username, tasksRoot } = resolveTasksStorage({ write: true });

  const now = timestamp();
  const task: Task = {
    id: generateId('task'),
    title,
    description: opts.description || '',
    status: opts.status || 'todo',
    priority: opts.priority || 'P2',
    due: opts.due,
    tags: opts.tags || [],
    dependencies,
    ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
    userId: ctx?.userId, // NEW: Track owner (undefined for legacy/anonymous)
    created: now,
    updated: now,
    ...(opts.source !== undefined ? { source: opts.source } : {}),
    ...(opts.sourceId !== undefined ? { sourceId: opts.sourceId } : {}),
    ...(opts.estimatedMinutes !== undefined ? { estimatedMinutes: opts.estimatedMinutes } : {}),
    ...(opts.actualMinutes !== undefined ? { actualMinutes: opts.actualMinutes } : {}),
  };

  const target = resolveTaskRecordPath(tasksRoot, 'active', task.id, 'taskId');
  return writeTaskJsonRecord(username, tasksRoot, target, task, 'task');
}

export function updateTaskStatus(taskId: string, status: Task['status']): void {
  assertSafeRecordId(taskId, 'taskId');
  const { username, tasksRoot } = resolveTasksStorage({ write: true });

  const activeTarget = resolveTaskRecordPath(tasksRoot, 'active', taskId, 'taskId');
  const completedTarget = resolveTaskRecordPath(tasksRoot, 'completed', taskId, 'taskId');

  let loaded = readTaskJsonRecord<Task>(username, tasksRoot, activeTarget, 'task');
  let inCompleted = false;
  if (!loaded.found) {
    loaded = readTaskJsonRecord<Task>(username, tasksRoot, completedTarget, 'task');
    inCompleted = true;
  }

  if (!loaded.found) {
    throw new Error(`Task not found: ${taskId}`);
  }

  const task = loaded.data;
  task.status = status;
  task.updated = timestamp();

  if (status === 'done' || status === 'cancelled') {
    task.completed = timestamp();
    writeTaskJsonRecord(username, tasksRoot, completedTarget, task, 'task');
    if (!inCompleted || fs.existsSync(activeTarget.fullPath) || fs.existsSync(activeTarget.encryptedPath)) {
      removeTaskJsonRecord(tasksRoot, activeTarget, 'task');
    }
  } else {
    delete task.completed;
    writeTaskJsonRecord(username, tasksRoot, activeTarget, task, 'task');
    if (inCompleted) {
      removeTaskJsonRecord(tasksRoot, completedTarget, 'task');
    }
  }
}

/**
 * Update task fields (title, description, priority, tags, due, etc.)
 * For status changes, use updateTaskStatus instead.
 */
export function updateTask(taskId: string, updates: Partial<Omit<Task, 'id' | 'created'>>): void {
  assertSafeRecordId(taskId, 'taskId');
  if (updates.projectId !== undefined) {
    assertSafeRecordId(updates.projectId, 'projectId');
  }
  if (updates.dependencies !== undefined) {
    for (const depId of updates.dependencies) {
      assertSafeRecordId(depId, 'dependencyId');
    }
  }

  const { username, tasksRoot } = resolveTasksStorage({ write: true });

  const activeTarget = resolveTaskRecordPath(tasksRoot, 'active', taskId, 'taskId');
  const completedTarget = resolveTaskRecordPath(tasksRoot, 'completed', taskId, 'taskId');

  let sourceTarget = activeTarget;
  let loaded = readTaskJsonRecord<Task>(username, tasksRoot, activeTarget, 'task');
  if (!loaded.found) {
    sourceTarget = completedTarget;
    loaded = readTaskJsonRecord<Task>(username, tasksRoot, completedTarget, 'task');
  }

  if (!loaded.found) {
    throw new Error(`Task not found: ${taskId}`);
  }

  const task = loaded.data;

  // Apply updates (excluding protected fields)
  const { status, id: _ignoredId, created: _ignoredCreated, ...safeUpdates } = updates as Partial<Task>;
  Object.assign(task, safeUpdates);
  task.updated = timestamp();

  writeTaskJsonRecord(username, tasksRoot, sourceTarget, task, 'task');

  // If status is being changed, delegate to updateTaskStatus
  if (status && status !== task.status) {
    updateTaskStatus(taskId, status);
  }
}

export function deleteTask(taskId: string): string {
  assertSafeRecordId(taskId, 'taskId');
  const { username, tasksRoot } = resolveTasksStorage({ write: true });

  const activeTarget = resolveTaskRecordPath(tasksRoot, 'active', taskId, 'taskId');
  const completedTarget = resolveTaskRecordPath(tasksRoot, 'completed', taskId, 'taskId');

  let sourceTarget = activeTarget;
  let loaded = readTaskJsonRecord<Task>(username, tasksRoot, activeTarget, 'task');
  if (!loaded.found) {
    sourceTarget = completedTarget;
    loaded = readTaskJsonRecord<Task>(username, tasksRoot, completedTarget, 'task');
  }

  if (!loaded.found) {
    throw new Error(`Task not found: ${taskId}`);
  }

  const task = loaded.data;
  const deletedAt = timestamp();
  const safeStamp = deletedAt.replace(/[:.]/g, '-');
  const archiveTarget = resolveTaskSubdirPath(tasksRoot, 'deleted', `${taskId}-${safeStamp}.json`, 'taskId');
  const archivedPayload = {
    ...task,
    deleted: true,
    deletedAt,
  };

  const archivePath = writeTaskJsonRecord(username, tasksRoot, archiveTarget, archivedPayload, 'task');
  removeTaskJsonRecord(tasksRoot, sourceTarget, 'task');

  auditDataChange({
    type: 'delete',
    resource: 'task',
    path: archivePath,
    actor: username || 'operator',
    details: { id: taskId, deletedAt },
  });

  return archivePath;
}

export function listActiveTasks(): Task[] {
  const tasks = readTasksFromDirectory('active');
  tasks.sort((a, b) => {
    const priorityOrder = { P0: 0, P1: 1, P2: 2, P3: 3 };
    const aPri = priorityOrder[a.priority as keyof typeof priorityOrder] ?? 999;
    const bPri = priorityOrder[b.priority as keyof typeof priorityOrder] ?? 999;
    return aPri - bPri;
  });
  return tasks;
}

export function listCompletedTasks(): Task[] {
  const tasks = readTasksFromDirectory('completed');
  tasks.sort((a, b) => {
    const aUpdated = new Date(a.updated || a.completed || 0).getTime();
    const bUpdated = new Date(b.updated || b.completed || 0).getTime();
    return bUpdated - aUpdated;
  });
  return tasks;
}

// ============================================================================
// Project Management (Phase 4: Task Graph)
// ============================================================================

function readProjectsFromDirectory(): Project[] {
  return listLogicalJsonRecordsInTaskSubdir<Project>('projects', 'project');
}

/**
 * Create a new project.
 */
export function createProject(title: string, opts: Partial<Project> = {}): string {
  const ctx = getUserContext();
  const { username, tasksRoot } = resolveTasksStorage({ write: true });

  const now = timestamp();
  const project: Project = {
    id: generateId('proj'),
    title,
    description: opts.description || '',
    status: opts.status || 'active',
    priority: opts.priority || 'P2',
    targetDate: opts.targetDate,
    tags: opts.tags || [],
    userId: ctx?.userId,
    progress: 0,
    source: opts.source,
    sourceId: opts.sourceId,
    created: now,
    updated: now,
  };

  const target = resolveTaskRecordPath(tasksRoot, 'projects', project.id, 'projectId');
  writeTaskJsonRecord(username, tasksRoot, target, project, 'project');

  return project.id;
}

/**
 * Get a project by ID.
 */
export function getProject(projectId: string): Project | null {
  assertSafeRecordId(projectId, 'projectId');
  const { username, tasksRoot } = resolveTasksStorage({ write: false });
  const target = resolveTaskRecordPath(tasksRoot, 'projects', projectId, 'projectId');
  const loaded = readTaskJsonRecord<Project>(username, tasksRoot, target, 'project');
  return loaded.found ? loaded.data : null;
}

/**
 * Update a project.
 */
export function updateProject(projectId: string, updates: Partial<Project>): Project | null {
  assertSafeRecordId(projectId, 'projectId');
  const { username, tasksRoot } = resolveTasksStorage({ write: true });
  const target = resolveTaskRecordPath(tasksRoot, 'projects', projectId, 'projectId');
  const loaded = readTaskJsonRecord<Project>(username, tasksRoot, target, 'project');
  if (!loaded.found) return null;

  const project = loaded.data;

  // Update allowed fields
  if (updates.title !== undefined) project.title = updates.title;
  if (updates.description !== undefined) project.description = updates.description;
  if (updates.status !== undefined) project.status = updates.status;
  if (updates.priority !== undefined) project.priority = updates.priority;
  if (updates.targetDate !== undefined) project.targetDate = updates.targetDate;
  if (updates.tags !== undefined) project.tags = updates.tags;

  project.updated = timestamp();

  if (updates.status === 'completed' || updates.status === 'archived') {
    project.completed = timestamp();
  }

  writeTaskJsonRecord(username, tasksRoot, target, project, 'project');
  return project;
}

/**
 * List all active projects.
 */
export function listProjects(includeArchived = false): Project[] {
  const projects = readProjectsFromDirectory();

  // Calculate progress for each project
  const allTasks = [...listActiveTasks(), ...listCompletedTasks()];
  for (const project of projects) {
    const projectTasks = allTasks.filter(t => t.projectId === project.id);
    if (projectTasks.length > 0) {
      const completed = projectTasks.filter(t => t.status === 'done').length;
      project.progress = Math.round((completed / projectTasks.length) * 100);
    }
  }

  const filtered = includeArchived ? projects : projects.filter(p => p.status !== 'archived');

  return filtered.sort((a, b) => {
    const priorityOrder = { P0: 0, P1: 1, P2: 2, P3: 3 };
    const aPri = priorityOrder[a.priority as keyof typeof priorityOrder] ?? 999;
    const bPri = priorityOrder[b.priority as keyof typeof priorityOrder] ?? 999;
    return aPri - bPri;
  });
}

/**
 * Get tasks for a specific project.
 */
export function getProjectTasks(projectId: string): Task[] {
  assertSafeRecordId(projectId, 'projectId');
  const allTasks = [...listActiveTasks(), ...listCompletedTasks()];
  return allTasks.filter(t => t.projectId === projectId);
}

/**
 * Delete a project (archive it).
 */
export function deleteProject(projectId: string): boolean {
  assertSafeRecordId(projectId, 'projectId');
  return updateProject(projectId, { status: 'archived' }) !== null;
}

// ============================================================================
// Task Dependencies (Phase 4: Task Graph)
// ============================================================================

/**
 * Check if a task's dependencies are all completed.
 */
export function areDependenciesMet(task: Task): boolean {
  if (!task.dependencies || task.dependencies.length === 0) return true;

  const completedTasks = listCompletedTasks();
  const completedIds = new Set(completedTasks.filter(t => t.status === 'done').map(t => t.id));

  return task.dependencies.every(depId => completedIds.has(depId));
}

/**
 * Get blocking dependencies for a task (dependencies not yet completed).
 */
export function getBlockingDependencies(task: Task): Task[] {
  if (!task.dependencies || task.dependencies.length === 0) return [];

  const allTasks = [...listActiveTasks(), ...listCompletedTasks()];
  const taskMap = new Map(allTasks.map(t => [t.id, t]));

  return task.dependencies
    .map(depId => taskMap.get(depId))
    .filter((t): t is Task => t !== undefined && t.status !== 'done');
}

/**
 * Get tasks that depend on a given task.
 */
export function getDependentTasks(taskId: string): Task[] {
  assertSafeRecordId(taskId, 'taskId');
  const allTasks = listActiveTasks();
  return allTasks.filter(t => t.dependencies?.includes(taskId));
}

/**
 * Add a dependency to a task.
 */
export function addTaskDependency(taskId: string, dependsOnId: string): boolean {
  assertSafeRecordId(taskId, 'taskId');
  assertSafeRecordId(dependsOnId, 'dependsOnId');

  const { username, tasksRoot } = resolveTasksStorage({ write: true });
  const target = resolveTaskRecordPath(tasksRoot, 'active', taskId, 'taskId');
  const loaded = readTaskJsonRecord<Task>(username, tasksRoot, target, 'task');
  if (!loaded.found) return false;

  const task = loaded.data;

  // Prevent circular dependencies
  if (wouldCreateCycle(taskId, dependsOnId)) {
    console.warn(`${LOG_PREFIX} Cannot add dependency: would create circular reference`);
    return false;
  }

  task.dependencies = task.dependencies || [];
  if (!task.dependencies.includes(dependsOnId)) {
    task.dependencies.push(dependsOnId);
    task.updated = timestamp();
    writeTaskJsonRecord(username, tasksRoot, target, task, 'task');
  }

  return true;
}

/**
 * Remove a dependency from a task.
 */
export function removeTaskDependency(taskId: string, dependsOnId: string): boolean {
  assertSafeRecordId(taskId, 'taskId');
  assertSafeRecordId(dependsOnId, 'dependsOnId');

  const { username, tasksRoot } = resolveTasksStorage({ write: true });
  const target = resolveTaskRecordPath(tasksRoot, 'active', taskId, 'taskId');
  const loaded = readTaskJsonRecord<Task>(username, tasksRoot, target, 'task');
  if (!loaded.found) return false;

  const task = loaded.data;

  if (task.dependencies) {
    task.dependencies = task.dependencies.filter(id => id !== dependsOnId);
    task.updated = timestamp();
    writeTaskJsonRecord(username, tasksRoot, target, task, 'task');
  }

  return true;
}

/**
 * Check if adding a dependency would create a cycle.
 */
function wouldCreateCycle(taskId: string, dependsOnId: string): boolean {
  if (taskId === dependsOnId) return true;

  const allTasks = listActiveTasks();
  const taskMap = new Map(allTasks.map(t => [t.id, t]));

  const visited = new Set<string>();
  const stack = [dependsOnId];

  while (stack.length > 0) {
    const currentId = stack.pop()!;
    if (currentId === taskId) return true;
    if (visited.has(currentId)) continue;

    visited.add(currentId);
    const current = taskMap.get(currentId);
    if (current?.dependencies) {
      stack.push(...current.dependencies);
    }
  }

  return false;
}

/**
 * Assign a task to a project.
 */
export function assignTaskToProject(taskId: string, projectId: string | null): boolean {
  assertSafeRecordId(taskId, 'taskId');
  if (projectId !== null) {
    assertSafeRecordId(projectId, 'projectId');
  }

  const { username, tasksRoot } = resolveTasksStorage({ write: true });

  const activeTarget = resolveTaskRecordPath(tasksRoot, 'active', taskId, 'taskId');
  const completedTarget = resolveTaskRecordPath(tasksRoot, 'completed', taskId, 'taskId');

  let target = activeTarget;
  let loaded = readTaskJsonRecord<Task>(username, tasksRoot, activeTarget, 'task');
  if (!loaded.found) {
    target = completedTarget;
    loaded = readTaskJsonRecord<Task>(username, tasksRoot, completedTarget, 'task');
  }

  if (!loaded.found) return false;

  const task = loaded.data;
  task.projectId = projectId ?? undefined;
  task.updated = timestamp();
  writeTaskJsonRecord(username, tasksRoot, target, task, 'task');
  return true;
}

/**
 * Get next actionable tasks (no blocking dependencies).
 */
export function getActionableTasks(): Task[] {
  const activeTasks = listActiveTasks();
  return activeTasks.filter(t =>
    t.status === 'todo' && areDependenciesMet(t)
  );
}

/**
 * Get blocked tasks (have incomplete dependencies).
 */
export function getBlockedTasks(): Task[] {
  const activeTasks = listActiveTasks();
  return activeTasks.filter(t =>
    t.dependencies &&
    t.dependencies.length > 0 &&
    !areDependenciesMet(t)
  );
}

export function searchMemory(query: string, username?: string): string[] {
  const ctx = getUserContext();
  const resolvedUsername = username?.trim()
    || (ctx?.username && ctx.username !== 'anonymous' ? ctx.username : undefined);
  if (!resolvedUsername) {
    throw new Error('Memory search requires a profile username or user context');
  }

  const profileRootResult = storageClient.resolveProfileRoot(resolvedUsername);
  if (!profileRootResult.success || !profileRootResult.profileRoot) {
    throw new Error(profileRootResult.error || `Cannot resolve profile root for ${resolvedUsername}`);
  }
  const status = storageClient.status(resolvedUsername);
  if (!status.available && !profileRootResult.usingFallback) {
    throw new Error(status.error || 'Profile is locked. Please unlock with your encryption password.');
  }
  if (isProfileEncrypted(profileRootResult.profileRoot) && !isProfileUnlocked(profileRootResult.profileRoot)) {
    throw new Error('Profile is locked. Please unlock with your encryption password.');
  }

  const profileRoot = path.resolve(profileRootResult.profileRoot);
  const needle = query.toLowerCase();
  const results: string[] = [];

  // 1. Search episodic memories via the canonical encryption-aware scanner
  const episodicRoot = episodicRootFor(resolvedUsername);
  for (const outcome of scanEpisodicMemoryRecords(resolvedUsername)) {
    if (outcome.status === 'failed') {
      if (/locked/i.test(outcome.error)) {
        throw new Error(outcome.error);
      }
      continue;
    }
    if (JSON.stringify(outcome.record.event).toLowerCase().includes(needle)) {
      results.push(path.relative(profileRoot, path.join(episodicRoot, outcome.record.relativePath)));
    }
  }

  // 2. Search semantic and tasks storage via storageClient (supports .enc)
  const searchSubcategory = (subcategory: 'semantic' | 'tasks') => {
    const subResult = storageClient.resolvePath({
      username: resolvedUsername,
      category: 'memory',
      subcategory,
    });
    if (!subResult.success || !subResult.path) return;
    const baseDir = path.resolve(subResult.path);
    if (!fs.existsSync(baseDir)) return;
    assertNoEscapingSymlink(profileRoot, baseDir, `Memory ${subcategory} directory`);

    const walkLogical = (dir: string) => {
      const seenLogical = new Set<string>();
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walkLogical(fullPath);
          continue;
        }
        if (!entry.isFile()) continue;
        const logicalName = entry.name.endsWith(ENCRYPTED_EXTENSION)
          ? entry.name.slice(0, -ENCRYPTED_EXTENSION.length)
          : entry.name;
        const logicalFull = path.join(dir, logicalName);
        if (seenLogical.has(logicalFull)) continue;
        seenLogical.add(logicalFull);

        const relFromSub = path.relative(baseDir, logicalFull).replace(/\\/g, '/');
        const read = storageClient.readSync({
          username: resolvedUsername,
          category: 'memory',
          subcategory,
          relativePath: relFromSub,
          encoding: 'utf8',
        });
        if (!read.success || read.data === undefined) {
          if (/locked/i.test(read.error || '')) {
            throw new Error(read.error);
          }
          continue;
        }
        if (String(read.data).toLowerCase().includes(needle)) {
          results.push(path.relative(profileRoot, read.path || fullPath));
        }
      }
    };

    walkLogical(baseDir);
  };

  searchSubcategory('semantic');
  searchSubcategory('tasks');
  return results;
}

/**
 * Recursively collect all episodic memory files (JSON and encrypted JSON)
 * under the current user's profile through the canonical scanner.
 * Returns absolute paths sorted lexicographically for deterministic processing.
 */
export function listEpisodicFiles(username?: string): string[] {
  const ctx = getUserContext();
  const resolvedUsername = username?.trim()
    || (ctx?.username && ctx.username !== 'anonymous' ? ctx.username : undefined);
  if (!resolvedUsername) {
    throw new Error('Cannot list episodic files without a profile username or user context');
  }

  const root = episodicRootFor(resolvedUsername);
  const files: string[] = [];
  for (const outcome of scanEpisodicMemoryRecords(resolvedUsername)) {
    if (outcome.status === 'record') {
      files.push(path.join(root, outcome.record.relativePath));
    } else if (/locked/i.test(outcome.error)) {
      throw new Error(outcome.error);
    }
  }
  files.sort();
  return files;
}
