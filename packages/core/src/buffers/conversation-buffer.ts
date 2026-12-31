import fs from 'node:fs';
import path from 'node:path';
import { systemPaths } from '../storage/path-builder.js';
import { withBufferLock } from './buffer-locks.js';
import { assertProfileMemoryAvailable } from '../system/locks.js';
import { eventBus } from '../infrastructure/event-bus/client.js';
import { loadChatSettingsForUser } from '../settings/chat-settings.js';
import { storageClient } from '../storage/storage-client.js';
import { getUser, getUserByUsername } from '../auth/users.js';
import type { GraphNodeExecution } from '../durable-execution/graph-contract.js';

export type CanonicalBufferMode = 'inner' | 'conversation' | 'system' | 'robot' | 'terminal';

export interface CameraObservationDetection {
  label: string;
  score: number;
  box: { x: number; y: number; width: number; height: number };
  trackId?: string;
  status?: 'candidate' | 'confirmed' | 'detected';
  identity?: {
    state: 'face_match' | 'tracked';
    name: string;
    similarity?: number;
  };
}

export interface CameraObservationDepthOverlay {
  rows: number;
  columns: number;
  values: number[];
  valid: boolean[];
  clearanceM?: number;
  rangeMetres?: number;
  groundContact?: { x: number; y: number };
}

export interface CameraObservationAttachment {
  executionId: string;
  frameId: string;
  timestamp: string;
  mimeType?: string;
  detections?: CameraObservationDetection[];
  depth?: CameraObservationDepthOverlay;
}

export type ConversationMessage = {
  role: 'system' | 'user' | 'assistant' | 'robot' | 'thought' | 'reflection' | 'dream' | 'daydream' | 'reasoning';
  content: string;
  meta?: any;
  timestamp?: number;
};

export type ConversationBuffer = {
  messages: ConversationMessage[];
  lastUpdated: string;
  userMessageCount?: number;
  /** Monotonic sequence counter assigned to appended entries (`meta.bufferSeq`) for block-anchored prefix caching. */
  nextMessageSeq?: number;
  /** Admission receipts outlive the visible window until every referencing execution retires. */
  executionAdmissions?: Record<string, { executionIds: string[] }>;
  /** Bounded staging map when Image Output executes ahead of Conversation Buffer for the same idempotencyKey. */
  pendingCameraObservations?: Record<string, CameraObservationAttachment[]>;
};

function bufferRelativePath(mode: CanonicalBufferMode): string {
  return `conversation-buffer-${mode}.json`;
}

function bufferStorageRequest(username: string, mode: CanonicalBufferMode) {
  return {
    username,
    category: 'state' as const,
    relativePath: bufferRelativePath(mode),
  };
}

function isNotFoundError(error?: string): boolean {
  return typeof error === 'string' && error.startsWith('File not found:');
}

function resolveBufferIdentity(usernameOrId: string): { username: string; userId: string } {
  const trimmed = typeof usernameOrId === 'string' ? usernameOrId.trim() : '';
  if (!trimmed) {
    return { username: '', userId: '' };
  }
  const byId = getUser(trimmed);
  if (byId) {
    return { username: byId.username, userId: byId.id };
  }
  const byName = getUserByUsername(trimmed);
  if (byName) {
    return { username: byName.username, userId: byName.id };
  }
  return { username: trimmed, userId: trimmed };
}

/**
 * Canonical username resolver for buffer operations.
 * Accepts either a user UUID or username and maps consistently to the profile username.
 */
export function resolveBufferUsername(usernameOrId: string): string {
  return resolveBufferIdentity(usernameOrId).username;
}

function assertSafeNotificationSegment(segment: string): string {
  if (!segment || segment.includes('\0') || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\')) {
    throw new Error(`Invalid buffer notification username: ${String(segment)}`);
  }
  return segment;
}

/**
 * Touch a notification file on LOCAL disk to signal buffer updates.
 * This allows fs.watch() to work reliably even when buffer is on LUKS/NFS/FUSE.
 * The notification file is tiny and just triggers re-reads of the actual buffer.
 */
export function touchBufferNotification(username: string, mode: CanonicalBufferMode): void {
  try {
    const resolvedUsername = assertSafeNotificationSegment(resolveBufferUsername(username));
    const notifyDir = path.join(systemPaths.run, 'buffer-notifications');
    fs.mkdirSync(notifyDir, { recursive: true });
    const notifyFile = path.join(notifyDir, `${resolvedUsername}-${mode}.notify`);
    const now = new Date().toISOString();
    fs.writeFileSync(notifyFile, now);
  } catch {
    // Non-critical - buffer still works, just won't get instant SSE updates
  }
}

/**
 * Get the path to the notification file for a user's buffer
 */
export function getBufferNotificationPath(username: string, mode: CanonicalBufferMode): string {
  const resolvedUsername = assertSafeNotificationSegment(resolveBufferUsername(username));
  return path.join(systemPaths.run, 'buffer-notifications', `${resolvedUsername}-${mode}.notify`);
}

function normalizeExecutionAdmissions(admissions: ConversationBuffer['executionAdmissions']): ConversationBuffer['executionAdmissions'] {
  if (!admissions) return admissions;
  return Object.fromEntries(Object.entries(admissions).map(([key, receipt]) => {
    if (Array.isArray(receipt.executionIds)) return [key, { executionIds: receipt.executionIds }];
    // Migrate existing persisted single-execution receipts at their storage owner.
    const executionId = (receipt as unknown as { executionId?: unknown }).executionId;
    if (typeof executionId !== 'string') throw new Error('Invalid buffer execution admission receipt');
    return [key, { executionIds: [executionId] }];
  }));
}

/**
 * Create an empty valid buffer structure
 */
function createEmptyBuffer(): ConversationBuffer {
  return {
    messages: [],
    lastUpdated: new Date().toISOString(),
    userMessageCount: 0,
    nextMessageSeq: 0,
  };
}

function resolveNextMessageSeq(value: unknown, messages: ConversationMessage[]): number {
  let maxExistingSeq = -1;
  for (const message of messages) {
    const seq = message?.meta?.bufferSeq;
    if (Number.isInteger(seq) && Number(seq) > maxExistingSeq) {
      maxExistingSeq = Number(seq);
    }
  }
  const minRequired = maxExistingSeq >= 0 ? maxExistingSeq + 1 : messages.length;
  if (Number.isInteger(value) && Number(value) >= minRequired) {
    return Number(value);
  }
  return minRequired;
}

function parseBufferDocument(raw: string): ConversationBuffer {
  if (!raw.trim()) {
    throw new SyntaxError('Empty buffer file');
  }
  const parsed = JSON.parse(raw) as Partial<ConversationBuffer> | null;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError('Buffer payload is not a JSON object');
  }
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  return {
    messages,
    lastUpdated: typeof parsed.lastUpdated === 'string' ? parsed.lastUpdated : new Date().toISOString(),
    userMessageCount: resolveUserMessageCount(parsed.userMessageCount, messages),
    nextMessageSeq: resolveNextMessageSeq(parsed.nextMessageSeq, messages),
    executionAdmissions: normalizeExecutionAdmissions(parsed.executionAdmissions),
    ...(parsed.pendingCameraObservations && typeof parsed.pendingCameraObservations === 'object' && !Array.isArray(parsed.pendingCameraObservations)
      ? { pendingCameraObservations: parsed.pendingCameraObservations }
      : {}),
  };
}

function sanitizeCameraObservationList(
  items: readonly CameraObservationAttachment[],
  fallbackExecutionId: string,
): CameraObservationAttachment[] {
  const seen = new Set<string>();
  const out: CameraObservationAttachment[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const executionId = (typeof raw.executionId === 'string' && raw.executionId.trim()) || fallbackExecutionId;
    const frameId = typeof raw.frameId === 'string' ? raw.frameId.trim() : '';
    const timestamp = typeof raw.timestamp === 'string' && raw.timestamp.trim() ? raw.timestamp.trim() : new Date().toISOString();
    if (!executionId || !frameId) continue;
    const key = `${executionId}:${frameId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      executionId,
      frameId,
      timestamp,
      ...(typeof raw.mimeType === 'string' && raw.mimeType ? { mimeType: raw.mimeType } : {}),
      ...(Array.isArray(raw.detections) && raw.detections.length > 0 ? { detections: raw.detections } : {}),
      ...(raw.depth && typeof raw.depth === 'object' ? { depth: raw.depth } : {}),
    });
  }
  return out;
}

function mergeCameraObservations(
  existing: readonly CameraObservationAttachment[] | undefined,
  incoming: readonly CameraObservationAttachment[],
  fallbackExecutionId: string,
): CameraObservationAttachment[] {
  return sanitizeCameraObservationList([...(Array.isArray(existing) ? existing : []), ...incoming], fallbackExecutionId);
}

function writeBufferAtomically(username: string, mode: CanonicalBufferMode, buffer: ConversationBuffer): void {
  const writeResult = storageClient.writeSync({
    ...bufferStorageRequest(username, mode),
    data: JSON.stringify(buffer, null, 2),
    encoding: 'utf8',
  });
  if (!writeResult.success) {
    throw new Error(writeResult.error || `Failed to write ${mode} buffer for ${username}`);
  }
}

/**
 * Recover a confirmed-corrupted buffer while holding its buffer lock.
 * Writes both the backup (when non-empty) and reset buffer through storageClient
 * so AES-256 encryption, read-only fallback blocking, and atomic persistence apply.
 */
function recoverCorruptedBufferLocked(
  username: string,
  mode: CanonicalBufferMode,
  rawCorruptContent: string,
  error: Error,
): ConversationBuffer {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  if (rawCorruptContent.length > 0) {
    const backupRelativePath = `${bufferRelativePath(mode)}.corrupted-${timestamp}`;
    const backupResult = storageClient.writeSync({
      username,
      category: 'state',
      relativePath: backupRelativePath,
      data: rawCorruptContent,
      encoding: 'utf8',
    });
    if (!backupResult.success) {
      throw new Error(backupResult.error || `Failed to back up corrupted ${mode} buffer for ${username}`);
    }
    console.warn(`[conversation-buffer] ⚠️ Backed up corrupted ${mode} buffer for ${username} to: ${backupResult.path}`);
  } else {
    console.warn(`[conversation-buffer] ⚠️ ${mode} buffer for ${username} was empty (0 bytes) - resetting`);
  }

  const emptyBuffer = createEmptyBuffer();
  writeBufferAtomically(username, mode, emptyBuffer);
  console.warn(`[conversation-buffer] ✅ Recovered ${mode} buffer for ${username} - reset to empty state (${error.message})`);
  touchBufferNotification(username, mode);
  return emptyBuffer;
}

/**
 * Read a buffer inside an active write lock.
 * Propagates locked-profile and I/O errors; recovers ONLY confirmed JSON corruption.
 */
function readBufferForWriteLocked(username: string, mode: CanonicalBufferMode): ConversationBuffer {
  const readResult = storageClient.readSync({
    ...bufferStorageRequest(username, mode),
    encoding: 'utf8',
  });
  if (!readResult.success) {
    if (isNotFoundError(readResult.error)) {
      return createEmptyBuffer();
    }
    throw new Error(readResult.error || `Failed to read ${mode} buffer for ${username}`);
  }

  const raw = String(readResult.data ?? '');
  try {
    return parseBufferDocument(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return recoverCorruptedBufferLocked(username, mode, raw, error);
    }
    throw error;
  }
}

/** One admission path for node outputs: commit intent before publishing the entry. */
export async function admitBufferEntry(username: string, mode: CanonicalBufferMode, message: ConversationMessage,
  execution?: GraphNodeExecution, index = 0): Promise<ConversationMessage> {
  const resolvedUsername = resolveBufferUsername(username);
  if (execution) {
    const entry = { ...message, timestamp: message.timestamp ?? Date.now(), meta: { ...message.meta,
      executionId: execution.executionId,
      idempotencyKey: message.meta?.idempotencyKey || `${execution.occurrenceId}:${mode}:${message.role}:${index}` } };
    execution.dispatch({ kind: 'buffer_entry', payload: { mode, message: entry } });
    return entry;
  }
  if (!await writeBufferEntry(resolvedUsername, mode, message)) throw new Error('Buffer rejected the entry');
  const key = message.meta?.idempotencyKey;
  return key ? loadBufferForUser(resolvedUsername, mode).messages.find(entry => entry.meta?.idempotencyKey === key) ?? message : message;
}

/** Called only after the canonical execution has been retired. */
export async function retireBufferAdmissions(username: string, executionId: string | readonly string[]): Promise<void> {
  const resolvedUsername = resolveBufferUsername(username);
  const retiredIds = new Set(typeof executionId === 'string' ? [executionId] : executionId);
  if (!retiredIds.size) return;
  for (const mode of ['conversation', 'inner', 'robot', 'system', 'terminal'] as const) {
    await withBufferLock(resolvedUsername, mode, 'retire_execution', async () => {
      const readResult = storageClient.readSync({
        ...bufferStorageRequest(resolvedUsername, mode),
        encoding: 'utf8',
      });
      if (!readResult.success) {
        if (isNotFoundError(readResult.error)) return;
        throw new Error(readResult.error || `Failed to read ${mode} buffer for ${resolvedUsername}`);
      }
      const buffer = parseBufferDocument(String(readResult.data ?? ''));
      const admissions = normalizeExecutionAdmissions(buffer.executionAdmissions) ?? {};
      if (!Object.values(admissions).some(receipt => receipt.executionIds.some(id => retiredIds.has(id)))) return;
      buffer.executionAdmissions = Object.fromEntries(Object.entries(admissions).flatMap(([key, receipt]) => {
        const executionIds = receipt.executionIds.filter(id => !retiredIds.has(id));
        return executionIds.length ? [[key, { ...receipt, executionIds }]] : [];
      }));
      writeBufferAtomically(resolvedUsername, mode, buffer);
    });
  }
}

function resolveUserMessageCount(value: unknown, messages: ConversationMessage[]): number {
  return Number.isInteger(value) && Number(value) >= 0
    ? Number(value)
    : messages.filter(message => message.role === 'user').length;
}

function getConversationBufferLimit(username: string, mode: CanonicalBufferMode): number {
  const settings = loadChatSettingsForUser(username);
  const limits: Record<CanonicalBufferMode, { value: number; fallback: number; minimum: number }> = {
    conversation: { value: settings.conversationBufferLimit, fallback: 30, minimum: 5 },
    terminal: { value: settings.conversationBufferLimit, fallback: 30, minimum: 5 },
    inner: { value: settings.innerBufferLimit, fallback: 80, minimum: 20 },
    system: { value: settings.systemBufferLimit, fallback: 100, minimum: 20 },
    robot: { value: settings.robotBufferLimit, fallback: 100, minimum: 20 },
  };
  const limit = limits[mode];
  const configured = Number(limit.value);
  if (!Number.isFinite(configured)) return limit.fallback;
  return Math.max(limit.minimum, Math.min(500, Math.floor(configured)));
}

/**
 * Get canonical buffer path for a specific user without filesystem side effects.
 */
export function getBufferPathForUser(username: string, mode: CanonicalBufferMode): string {
  const resolvedUsername = resolveBufferUsername(username);
  const resolved = storageClient.resolvePath(bufferStorageRequest(resolvedUsername, mode));
  if (!resolved.success || !resolved.path) {
    throw new Error(resolved.error || `Cannot resolve ${mode} buffer path for ${resolvedUsername}`);
  }
  return resolved.path;
}

/**
 * Read one canonical per-profile buffer through storageClient without mutating disk.
 * Propagates locked-profile and I/O errors; returns empty only on ENOENT or corrupt JSON.
 */
export function loadBufferForUser(username: string, mode: CanonicalBufferMode): ConversationBuffer {
  const resolvedUsername = resolveBufferUsername(username);
  const readResult = storageClient.readSync({
    ...bufferStorageRequest(resolvedUsername, mode),
    encoding: 'utf8',
  });
  if (!readResult.success) {
    if (isNotFoundError(readResult.error)) {
      return createEmptyBuffer();
    }
    throw new Error(readResult.error || `Failed to read ${mode} buffer for ${resolvedUsername}`);
  }

  try {
    return parseBufferDocument(String(readResult.data ?? ''));
  } catch (error) {
    if (error instanceof SyntaxError) {
      console.warn(`[conversation-buffer] ⚠️ ${mode} buffer for ${resolvedUsername} has corrupt JSON (${error.message}); returning empty without mutating disk`);
      return createEmptyBuffer();
    }
    throw error;
  }
}

/** Clear one canonical buffer through the storage owner and notify subscribers. */
export async function clearBufferForUser(username: string, mode: CanonicalBufferMode): Promise<boolean> {
  const resolvedUsername = resolveBufferUsername(username);
  const result = await withBufferLock(resolvedUsername, mode, 'clear_buffer', async () => {
    const emptyBuffer = createEmptyBuffer();
    const current = readBufferForWriteLocked(resolvedUsername, mode);
    emptyBuffer.executionAdmissions = current.executionAdmissions;
    emptyBuffer.nextMessageSeq = resolveNextMessageSeq(current.nextMessageSeq, current.messages);
    if (mode === 'conversation') {
      emptyBuffer.userMessageCount = resolveUserMessageCount(current.userMessageCount, current.messages);
    }
    writeBufferAtomically(resolvedUsername, mode, emptyBuffer);
    touchBufferNotification(resolvedUsername, mode);
    return true;
  });
  return result === true;
}

function pruneCanonicalBufferMessages(
  mode: CanonicalBufferMode,
  messages: ConversationMessage[],
  maxMessages: number,
): ConversationMessage[] {
  let retained = messages;
  if (mode === 'inner') {
    const hardCap = Math.min(16, Math.floor(maxMessages * 0.25));
    let reasoningTotal = 0;
    for (const msg of retained) {
      if (msg.role === 'reasoning') reasoningTotal += 1;
    }
    if (reasoningTotal > hardCap) {
      let dropRemaining = reasoningTotal - hardCap;
      retained = retained.filter(msg => {
        if (msg.role !== 'reasoning' || dropRemaining <= 0) return true;
        dropRemaining -= 1;
        return false;
      });
      reasoningTotal = hardCap;
    }
    if (retained.length > maxMessages) {
      retained = retained.slice(-maxMessages);
      reasoningTotal = 0;
      for (const msg of retained) {
        if (msg.role === 'reasoning') reasoningTotal += 1;
      }
    }
    while (retained.length >= 12 && reasoningTotal > Math.floor(retained.length * 0.25)) {
      const oldestReasoningIdx = retained.findIndex(msg => msg.role === 'reasoning');
      if (oldestReasoningIdx < 0) break;
      retained = [...retained.slice(0, oldestReasoningIdx), ...retained.slice(oldestReasoningIdx + 1)];
      reasoningTotal -= 1;
    }
    return retained;
  }
  if (retained.length > maxMessages) {
    retained = retained.slice(-maxMessages);
  }
  return retained;
}

/**
 * Append a message to a user's conversation buffer with locking
 * Can be called from agents without web request context
 *
 * @param userIdOrUsername - User UUID or username (both supported for agent compatibility)
 * @param mode - Canonical buffer mode
 * @param message - Message to append
 * @param windowId - Optional window ID that is performing the append
 * @returns Promise<true> if successful
 */
export async function writeBufferEntry(
  userIdOrUsername: string,
  mode: CanonicalBufferMode,
  message: { role: string; content: string; meta?: Record<string, unknown>; timestamp?: number },
  windowId?: string
): Promise<boolean> {
  const { username: usernameForBuffer, userId: resolvedUserId } = resolveBufferIdentity(userIdOrUsername);
  if (!usernameForBuffer || usernameForBuffer === 'anonymous') {
    console.warn(`[conversation-buffer] Cannot append: no valid username (got: ${userIdOrUsername})`);
    return false;
  }

  let appendedUserMessageCount: number | undefined;
  const result = await withBufferLock(usernameForBuffer, mode, 'append_message', async () => {
    assertProfileMemoryAvailable(usernameForBuffer);

    try {
      const buffer = readBufferForWriteLocked(usernameForBuffer, mode);

      const idempotencyKey = typeof message.meta?.idempotencyKey === 'string'
        ? message.meta.idempotencyKey.trim()
        : '';
      const executionId = typeof message.meta?.executionId === 'string' ? message.meta.executionId : '';
      buffer.executionAdmissions = normalizeExecutionAdmissions(buffer.executionAdmissions);
      const receipt = idempotencyKey ? buffer.executionAdmissions?.[idempotencyKey] : undefined;
      const existing = idempotencyKey ? buffer.messages.find(entry => entry.meta?.idempotencyKey === idempotencyKey) : undefined;
      if (receipt || existing) {
        if (executionId && (!receipt || !receipt.executionIds.includes(executionId))) {
          buffer.executionAdmissions = { ...buffer.executionAdmissions,
            [idempotencyKey]: { executionIds: [...(receipt ? receipt.executionIds : []), executionId] } };
          writeBufferAtomically(usernameForBuffer, mode, buffer);
        }
        console.log(`[conversation-buffer] Skipped duplicate ${mode} entry for ${usernameForBuffer}: ${idempotencyKey}`);
        return true;
      }

      // Add message with timestamp and monotonic bufferSeq
      const bufferSeq = resolveNextMessageSeq(buffer.nextMessageSeq, buffer.messages);
      buffer.nextMessageSeq = bufferSeq + 1;
      let mergedMeta: Record<string, unknown> = {
        ...(message.meta ? message.meta : {}),
        bufferSeq,
      };
      if (idempotencyKey && message.role === 'assistant' && buffer.pendingCameraObservations?.[idempotencyKey]) {
        const staged = buffer.pendingCameraObservations[idempotencyKey]!;
        const restPending = { ...buffer.pendingCameraObservations };
        delete restPending[idempotencyKey];
        buffer.pendingCameraObservations = Object.keys(restPending).length > 0 ? restPending : undefined;
        mergedMeta = {
          ...mergedMeta,
          cameraObservations: mergeCameraObservations(
            mergedMeta.cameraObservations as CameraObservationAttachment[] | undefined,
            staged,
            executionId,
          ),
        };
      }
      const newMessage: ConversationMessage = {
        role: message.role as ConversationMessage['role'],
        content: message.content,
        meta: mergedMeta,
        timestamp: typeof message.timestamp === 'number' && Number.isFinite(message.timestamp)
          ? message.timestamp
          : Date.now(),
      };

      buffer.messages.push(newMessage);
      if (idempotencyKey && executionId) {
        buffer.executionAdmissions = { ...buffer.executionAdmissions,
          [idempotencyKey]: { executionIds: [executionId] } };
      }
      const existingUserCount = resolveUserMessageCount(buffer.userMessageCount, buffer.messages.slice(0, -1));
      if (mode === 'conversation' && message.role === 'user') {
        buffer.userMessageCount = existingUserCount + 1;
        appendedUserMessageCount = buffer.userMessageCount;
      } else if (buffer.userMessageCount === undefined) {
        buffer.userMessageCount = existingUserCount;
      }

      // Keep pruning policy in the canonical buffer owner so graph nodes and
      // API handlers cannot drift into competing limits or settings paths.
      const maxMessages = getConversationBufferLimit(usernameForBuffer, mode);
      buffer.messages = pruneCanonicalBufferMessages(mode, buffer.messages, maxMessages);

      // Save atomically via storageClient
      buffer.lastUpdated = new Date().toISOString();
      writeBufferAtomically(usernameForBuffer, mode, buffer);

      // Touch notification file on local disk to trigger SSE updates
      touchBufferNotification(usernameForBuffer, mode);

      console.log(`[conversation-buffer] ✅ Appended ${message.role} to ${mode} buffer for ${usernameForBuffer}`);
      return true;
    } catch (error) {
      console.error(`[conversation-buffer] Failed to append to ${mode} buffer:`, error);
      throw error;
    }
  }, windowId);

  if (result !== null && appendedUserMessageCount !== undefined) {
    eventBus.emit('core', 'conversation.user-message.appended', {
      username: usernameForBuffer,
      mode,
      userMessageCount: appendedUserMessageCount,
    }, { userId: resolvedUserId });
  }
  return result !== null;
}

/**
 * Attach compact frame-reference metadata (zero image bytes) to an assistant
 * buffer entry identified by idempotencyKey. Order-independent with writeBufferEntry.
 */
export async function attachConversationBufferImages(
  userIdOrUsername: string,
  mode: CanonicalBufferMode,
  idempotencyKey: string,
  executionId: string,
  cameraObservations: readonly CameraObservationAttachment[],
): Promise<boolean> {
  const { username: usernameForBuffer } = resolveBufferIdentity(userIdOrUsername);
  const trimmedKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (!usernameForBuffer || usernameForBuffer === 'anonymous' || !trimmedKey) {
    return false;
  }
  const sanitized = sanitizeCameraObservationList(cameraObservations, executionId);
  if (sanitized.length === 0) return true;

  const result = await withBufferLock(usernameForBuffer, mode, 'attach_images', async () => {
    assertProfileMemoryAvailable(usernameForBuffer);
    const buffer = readBufferForWriteLocked(usernameForBuffer, mode);
    const target = buffer.messages.find(
      entry => entry.role === 'assistant' && entry.meta?.idempotencyKey === trimmedKey,
    );
    if (target) {
      target.meta = {
        ...(target.meta && typeof target.meta === 'object' ? target.meta : {}),
        cameraObservations: mergeCameraObservations(
          target.meta?.cameraObservations as CameraObservationAttachment[] | undefined,
          sanitized,
          executionId,
        ),
      };
    } else {
      const nextPending: Record<string, CameraObservationAttachment[]> = {
        ...(buffer.pendingCameraObservations ?? {}),
      };
      nextPending[trimmedKey] = mergeCameraObservations(nextPending[trimmedKey], sanitized, executionId);
      const keys = Object.keys(nextPending);
      if (keys.length > 32) {
        for (const staleKey of keys.slice(0, keys.length - 32)) {
          delete nextPending[staleKey];
        }
      }
      buffer.pendingCameraObservations = nextPending;
    }
    buffer.lastUpdated = new Date().toISOString();
    writeBufferAtomically(usernameForBuffer, mode, buffer);
    touchBufferNotification(usernameForBuffer, mode);
    return true;
  });
  return result === true;
}
