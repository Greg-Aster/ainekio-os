import crypto from 'node:crypto';
import type { CognitiveModeId } from '../graph/cognitive-mode.js';
import type { EventType } from './memory-policy.js';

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

