/**
 * Memories All Handler
 *
 * Returns the profile's persisted memory inventory for the Persona Memory UI.
 * The filesystem is authoritative; the vector index is only a search
 * accelerator and must never decide which memories are visible here.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { errorResponse, forbiddenResponse, successResponse, unauthorizedResponse } from '../types.js';
import { withUserContext } from '../../storage/context.js';
import { CuriosityQuestionStore } from '../../curiosity/curiosity-questions.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../security/encryption.js';
import { listActiveTasks as listCanonicalActiveTasks, scanEpisodicMemoryRecords } from '../../memory/memory.js';
import { scanCuratedMemories } from '../../nodes/curator/curated-store.js';
import { isProfileLockedError } from '../../profiles/profile-sync.js';
import { getSecurityPolicy } from '../../security/security-policy.js';
import { storageClient } from '../../storage/storage-client.js';

export interface EpisodicItem {
  id: string;
  timestamp: string;
  content: string;
  type?: string;
  tags?: string[];
  entities?: string[];
  links?: Array<{ type: string; target: string }>;
  relPath: string;
  validation?: { status?: 'correct' | 'incorrect'; by?: string; timestamp?: string };
  metadata?: Record<string, any>;
}

interface TaskItem {
  id: string;
  title: string;
  status: string;
  priority?: string;
  updated?: string;
  relPath: string;
}

export interface CuratedItem {
  name: string;
  relPath: string;
  timestamp?: string;
}

export interface CuriosityQuestion {
  id: string;
  question: string;
  askedAt: string;
  status: 'pending' | 'answered' | 'skipped' | 'recorded';
  relPath: string;
  seedMemories?: string[];
  resolvedAt?: string;
  answeredAt?: string;
  skippedAt?: string;
}

export interface EpisodicInventory {
  episodic: EpisodicItem[];
  reflections: EpisodicItem[];
  dreams: EpisodicItem[];
  curiosity: EpisodicItem[];
  aiIngestor: EpisodicItem[];
  audio: EpisodicItem[];
  activeTotal: number;
}

const REFLECTION_TYPES = new Set(['reflection', 'reflection_summary']);
const DREAM_TYPES = new Set(['dream', 'daydream']);
const CURIOSITY_TYPES = new Set(['curiosity', 'curiosity_question']);

function normalizedType(item: EpisodicItem): string {
  return (item.type || '').trim().toLowerCase();
}

function normalizedTags(item: EpisodicItem): Set<string> {
  return new Set((item.tags || []).map(tag => tag.trim().toLowerCase()));
}

function normalizedDialogueSource(item: EpisodicItem): string {
  const source = item.metadata?.dialogueSource;
  return typeof source === 'string' ? source.trim().toLowerCase() : '';
}

function isReflectionMemory(item: EpisodicItem): boolean {
  const type = normalizedType(item);
  if (REFLECTION_TYPES.has(type)) return true;
  if (type !== 'inner_dialogue') return false;

  const tags = normalizedTags(item);
  const source = normalizedDialogueSource(item);
  return source === 'reflector'
    || source === 'reflection'
    || tags.has('reflection')
    || tags.has('self-reflection');
}

function isCuriosityMemory(item: EpisodicItem): boolean {
  const type = normalizedType(item);
  if (CURIOSITY_TYPES.has(type)) return true;
  if (type !== 'inner_dialogue') return false;

  const tags = normalizedTags(item);
  const source = normalizedDialogueSource(item);
  return source === 'curiosity'
    || source === 'inner-curiosity'
    || tags.has('curiosity')
    || tags.has('inner-curiosity')
    || tags.has('self-directed-question');
}

function isAiIngestorMemory(item: EpisodicItem): boolean {
  const tags = normalizedTags(item);
  return tags.has('ingested')
    || tags.has('ai')
    || (item.links || []).some(link => link.type === 'source');
}

function isAudioMemory(item: EpisodicItem): boolean {
  const type = normalizedType(item);
  const tags = normalizedTags(item);
  return type === 'audio' || tags.has('audio') || tags.has('transcript');
}

function sortNewestFirst<T extends { timestamp?: string }>(items: T[]): T[] {
  return items.sort((a, b) => (a.timestamp || '') < (b.timestamp || '') ? 1 : -1);
}

function limited<T>(items: T[], limit?: number): T[] {
  return limit ? items.slice(0, limit) : items;
}

function episodicItemFromFile(profileRoot: string, fullPath: string): EpisodicItem | null {
  try {
    const obj = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    if (!obj?.id || !obj?.timestamp || typeof obj.content !== 'string') return null;

    return {
      id: obj.id,
      timestamp: obj.timestamp,
      content: obj.content,
      type: obj.type,
      tags: Array.isArray(obj.tags) ? obj.tags : [],
      entities: Array.isArray(obj.entities) ? obj.entities : [],
      links: Array.isArray(obj.links) ? obj.links : [],
      relPath: 'profile:' + path.relative(profileRoot, fullPath),
      validation: obj.validation || undefined,
      metadata: obj.metadata || undefined,
    };
  } catch {
    return null;
  }
}

function isLockedError(error: unknown): boolean {
  return isProfileLockedError(error)
    || (error instanceof Error && /encryption key is unavailable|while the profile is locked/i.test(error.message));
}

function isLockedMessage(message?: string): boolean {
  return Boolean(message && isLockedError(new Error(message)));
}

function partitionEpisodicItems(active: EpisodicItem[], limit?: number): EpisodicInventory {
  sortNewestFirst(active);

  const activeWindow = limited(active, limit);
  const reflections = activeWindow.filter(item => isReflectionMemory(item) && !isCuriosityMemory(item));
  const dreams = activeWindow.filter(item => DREAM_TYPES.has(normalizedType(item)));
  const curiosity = activeWindow.filter(isCuriosityMemory);
  const aiIngestor = activeWindow.filter(isAiIngestorMemory);
  const audio = activeWindow.filter(isAudioMemory);
  const episodic = activeWindow.filter(item => {
    const type = normalizedType(item);
    return !isReflectionMemory(item)
      && !DREAM_TYPES.has(type)
      && !isCuriosityMemory(item)
      && !isAiIngestorMemory(item)
      && !isAudioMemory(item);
  });

  return {
    episodic,
    reflections,
    dreams,
    curiosity,
    aiIngestor,
    audio,
    activeTotal: active.length,
  };
}

/**
 * Scan every persisted episodic category once, then partition records by
 * stored type and tags.
 */
export function scanEpisodicInventory(
  profileRoot: string,
  episodicRoot: string,
  limit?: number,
): EpisodicInventory {
  const active: EpisodicItem[] = [];
  const seenIds = new Set<string>();

  const walk = (directory: string): void => {
    if (!fs.existsSync(directory)) return;

    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;

      const item = episodicItemFromFile(profileRoot, fullPath);
      if (!item || seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      active.push(item);
    }
  };

  walk(episodicRoot);
  return partitionEpisodicItems(active, limit);
}

function scanEpisodicInventoryForUser(username: string, limit?: number): EpisodicInventory {
  const active: EpisodicItem[] = [];
  const seenIds = new Set<string>();

  for (const outcome of scanEpisodicMemoryRecords(username)) {
    if (outcome.status === 'failed') {
      if (isLockedMessage(outcome.error)) {
        throw new Error(outcome.error);
      }
      continue;
    }

    const obj = outcome.record.event;
    if (!obj?.id || !obj?.timestamp || typeof obj.content !== 'string') continue;
    if (seenIds.has(obj.id)) continue;
    seenIds.add(obj.id);

    const logicalRelative = outcome.record.relativePath
      .replace(/\\/g, '/')
      .replace(/\.enc$/, '');

    active.push({
      id: obj.id,
      timestamp: obj.timestamp,
      content: obj.content,
      type: obj.type,
      tags: Array.isArray(obj.tags) ? obj.tags : [],
      entities: Array.isArray(obj.entities) ? obj.entities : [],
      links: Array.isArray(obj.links) ? obj.links : [],
      relPath: `profile:memory/episodic/${logicalRelative}`,
      validation: obj.validation || undefined,
      metadata: obj.metadata || undefined,
    });
  }

  return partitionEpisodicItems(active, limit);
}

function listCuratedConversationsForUser(username: string): CuratedItem[] {
  const items: CuratedItem[] = [];
  for (const outcome of scanCuratedMemories(username)) {
    if (outcome.status === 'failed') {
      if (isLockedMessage(outcome.error)) {
        throw new Error(outcome.error);
      }
      continue;
    }
    const memory = outcome.memory;
    items.push({
      name: memory.conversationalEssence || memory.userMessage || outcome.filename,
      relPath: `profile:memory/curated/conversations/${outcome.filename}`,
      timestamp: memory.curatedAt || memory.originalTimestamp,
    });
  }
  return sortNewestFirst(items);
}

/** Load the JSON records written by curated_memory_saver. */
export function listCuratedConversations(profileRoot: string, memoryRoot: string): CuratedItem[] {
  const directory = path.join(memoryRoot, 'curated', 'conversations');
  if (!fs.existsSync(directory)) return [];

  const items: CuratedItem[] = [];
  for (const filename of fs.readdirSync(directory)) {
    if (!filename.endsWith('.json')) continue;
    try {
      const fullPath = path.join(directory, filename);
      const obj = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      const name = obj.conversationalEssence || obj.userMessage || filename;
      items.push({
        name,
        relPath: 'profile:' + path.relative(profileRoot, fullPath),
        timestamp: obj.curatedAt || obj.originalTimestamp,
      });
    } catch {}
  }

  return sortNewestFirst(items);
}

export async function listCuriosityQuestions(
  profileRoot: string,
  stateRoot: string,
  username: string,
): Promise<CuriosityQuestion[]> {
  const store = new CuriosityQuestionStore(() => stateRoot);
  const records = await store.listAll(username);
  return records.map(record => {
    const directory = record.status === 'pending' ? 'pending' : 'answered';
    const fullPath = path.join(stateRoot, 'curiosity', 'questions', directory, `${record.id}.json`);
    return {
      id: record.id,
      question: record.question,
      askedAt: record.askedAt,
      status: record.status,
      relPath: 'profile:' + path.relative(profileRoot, fullPath),
      seedMemories: record.seedMemories,
      ...(record.resolvedAt ? { resolvedAt: record.resolvedAt } : {}),
      ...(record.answeredAt ? { answeredAt: record.answeredAt } : {}),
      ...(record.skippedAt ? { skippedAt: record.skippedAt } : {}),
    };
  });
}

export function mergeCuriosityQuestions(
  persistedQuestions: CuriosityQuestion[],
  curiosityMemories: EpisodicItem[],
): CuriosityQuestion[] {
  const questions = [...persistedQuestions];
  const seenText = new Set(
    persistedQuestions.map(item => item.question.trim().toLowerCase()).filter(Boolean),
  );

  for (const memory of curiosityMemories) {
    const normalizedQuestion = memory.content.trim().toLowerCase();
    if (!normalizedQuestion || seenText.has(normalizedQuestion)) continue;
    seenText.add(normalizedQuestion);
    questions.push({
      id: memory.id,
      question: memory.content,
      askedAt: memory.timestamp,
      status: 'recorded',
      relPath: memory.relPath,
    });
  }

  return questions.sort((a, b) => new Date(b.askedAt).getTime() - new Date(a.askedAt).getTime());
}

/** GET /api/memories_all - Get all memory types for the Persona Memory browser. */
export async function handleGetAllMemories(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return unauthorizedResponse('Authentication required. Please log in to view memories.');
  }

  if (req.user.role === 'guest') {
    return forbiddenResponse('Access not permitted. Please log in to view memories.');
  }

  try {
    const profileRootResult = storageClient.resolveProfileRoot(req.user.username);
    if (!profileRootResult.success || !profileRootResult.profileRoot) {
      const msg = profileRootResult.error || 'Profile storage is unavailable';
      return errorResponse(msg, isLockedMessage(msg) ? 423 : 500);
    }

    const storageStatus = storageClient.status(req.user.username);
    if (!storageStatus.available && !profileRootResult.usingFallback) {
      const msg = storageStatus.error || 'Profile is locked. Please unlock with your encryption password.';
      return errorResponse(msg, isLockedMessage(msg) ? 423 : 500);
    }

    if (isProfileEncrypted(profileRootResult.profileRoot) && !isProfileUnlocked(profileRootResult.profileRoot)) {
      return errorResponse('Profile is locked. Please unlock with your encryption password.', 423);
    }

    const policy = getSecurityPolicy({
      username: req.user.username,
      userId: req.user.userId,
      role: req.user.role,
    });
    if (!policy.canReadMemory) {
      return forbiddenResponse('Access not permitted. Please log in to view memories.');
    }

    const requestedLimit = Number.parseInt(req.query?.limit || '500', 10);
    const limit = requestedLimit === 0
      ? undefined
      : Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, 10_000)
        : 500;

    const inventory = scanEpisodicInventoryForUser(req.user.username, limit);
    const activeTasks = await withUserContext(
      { userId: req.user.userId, username: req.user.username, role: req.user.role },
      () => listCanonicalActiveTasks(),
    );
    const tasks: TaskItem[] = activeTasks
      .map(task => ({
        id: task.id,
        title: task.title,
        status: task.status,
        priority: task.priority,
        updated: task.updated,
        relPath: `profile:memory/tasks/active/${task.id}.json`,
      }))
      .sort((a, b) => (a.updated || '') < (b.updated || '') ? 1 : -1);

    const curated = listCuratedConversationsForUser(req.user.username);
    const stateResult = storageClient.resolvePath({ username: req.user.username, category: 'state' });
    const stateRoot = stateResult.success && stateResult.path
      ? stateResult.path
      : path.join(profileRootResult.profileRoot, 'state');

    return successResponse({
      episodic: inventory.episodic,
      reflections: inventory.reflections,
      dreams: inventory.dreams,
      aiIngestor: inventory.aiIngestor,
      audio: inventory.audio,
      tasks,
      curated,
      curiosityQuestions: mergeCuriosityQuestions(
        await listCuriosityQuestions(profileRootResult.profileRoot, stateRoot, req.user.username),
        inventory.curiosity,
      ),
      pagination: {
        limit,
        returned: limit ? Math.min(inventory.activeTotal, limit) : inventory.activeTotal,
        hasMore: Boolean(limit && inventory.activeTotal > limit),
      },
    });
  } catch (error) {
    if (isLockedError(error)) {
      return errorResponse((error as Error).message, 423);
    }
    return errorResponse((error as Error).message, 500);
  }
}
