/**
 * Persona Interview Session Manager
 *
 * Manages CRUD operations for persona generation interview sessions.
 * Each session stores questions asked, answers received, and progress tracking.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  deleteProfileData,
  storageClient,
  validateProfileDeletion,
} from '../storage/storage-client.js';
import { audit } from '../system/audit.js';
import { getUserContext } from '../storage/context.js';
import { acquireLock, type LockHandle } from '../system/locks.js';

/**
 * Interview question with category tagging
 */
export const PERSONA_INTERVIEW_CATEGORIES = [
  'values', 'goals', 'style', 'biography', 'current_focus',
] as const;
export type PersonaCategory = typeof PERSONA_INTERVIEW_CATEGORIES[number];

export interface Question {
  id: string;
  prompt: string;
  category: PersonaCategory;
  generatedAt?: string;
}

/**
 * User answer to a question
 */
export interface Answer {
  questionId: string;
  content: string;
  capturedAt: string;
  editedAt?: string;
}

/**
 * Session status
 */
export type SessionStatus = 'active' | 'completed' | 'finalized' | 'applied' | 'aborted';

export function isCompletedPersonaSession(status: SessionStatus): boolean {
  return status === 'completed' || status === 'finalized' || status === 'applied';
}

/**
 * Category coverage tracking
 */
export interface CategoryCoverage {
  values: number;       // 0-100
  goals: number;        // 0-100
  style: number;        // 0-100
  biography: number;    // 0-100
  current_focus: number; // 0-100
}

export interface PersonaCoveragePolicy {
  categories: PersonaCategory[];
  sessionDefaults: {
    targetCategoryCompletionPercentage: number;
  };
}

/**
 * Interview session
 */
export interface Session {
  sessionId: string;
  userId: string;
  username: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  finalizedAt?: string;
  appliedAt?: string;
  appliedStrategy?: 'replace' | 'merge' | 'append';
  questions: Question[];
  answers: Answer[];
  categoryCoverage: CategoryCoverage;
}

export interface PersonaSessionSummary {
  sessionId?: string;
  userId?: string;
  username?: string;
  finalizedAt?: string;
  extracted: unknown;
  diff: {
    changes: unknown[];
    summary: Record<string, number>;
  };
  diffText: string;
  strategy?: 'replace' | 'merge' | 'append';
  previewPersona?: unknown;
  [key: string]: unknown;
}

/**
 * Session metadata for index
 */
export interface SessionMetadata {
  sessionId: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  finalizedAt?: string;
  appliedAt?: string;
  questionCount: number;
  answerCount: number;
}

/**
 * Session index
 */
export interface SessionIndex {
  latestSessionId: string | null;
  totalSessions: number;
  completedCount: number;
  sessions: SessionMetadata[];
}

export function findPendingPersonaQuestion(session: Session): Question | undefined {
  return session.questions.find(question => (
    !session.answers.some(answer => answer.questionId === question.id)
  ));
}

export function getPersonaInterviewCategoryGaps(
  session: Session,
  policy: PersonaCoveragePolicy,
): PersonaCategory[] {
  return policy.categories.filter(category => (
    session.categoryCoverage[category] < policy.sessionDefaults.targetCategoryCompletionPercentage
  ));
}

export function selectPersonaInterviewCategory(
  session: Session,
  policy: PersonaCoveragePolicy,
): PersonaCategory {
  const gaps = getPersonaInterviewCategoryGaps(session, policy);
  const selectable = gaps.length > 0 ? gaps : policy.categories;
  const selected = [...selectable].sort((left, right) => (
    session.categoryCoverage[left] - session.categoryCoverage[right]
    || policy.categories.indexOf(left) - policy.categories.indexOf(right)
  ))[0];
  if (!selected) throw new Error('Persona interview policy has no selectable category');
  return selected;
}

const SAFE_SESSION_ID_PATTERN = /^session-[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
const SESSION_LOCK_MAX_WAIT_MS = 10_000;
const SESSION_LOCK_INITIAL_DELAY_MS = 10;
const SESSION_LOCK_MAX_DELAY_MS = 100;

const heldSessionLocks = new AsyncLocalStorage<Set<string>>();

function isGuestUsername(username: string): boolean {
  return username.trim().toLowerCase() === 'guest';
}

function assertPersonaSessionAccess(username: string): void {
  if (!username || !username.trim()) {
    throw new Error('Persona interview session requires a username');
  }
  if (isGuestUsername(username)) {
    throw new Error('Guest users cannot access persona interview sessions');
  }
  const ctx = getUserContext();
  if (ctx) {
    if (ctx.role === 'guest' || isGuestUsername(ctx.username)) {
      throw new Error('Guest users cannot access persona interview sessions');
    }
    if (ctx.username !== username) {
      throw new Error('User context mismatch');
    }
  }
}

function assertPersonaStorageWritable(username: string): { interviewsPath: string; profileRoot: string } {
  assertPersonaSessionAccess(username);
  const status = storageClient.status(username);
  if (!status.available) {
    throw new Error(`Persona interview storage is unavailable: ${status.error || 'profile locked or unavailable'}`);
  }
  const result = storageClient.resolvePath({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'therapy',
  });
  if (!result.success || !result.path || !result.profileRoot) {
    throw new Error(`Cannot resolve persona interview storage: ${result.error || 'unknown error'}`);
  }
  if (result.usingFallback) {
    throw new Error(`Persona interview storage is in read-only fallback mode: ${result.error || 'primary storage unavailable'}`);
  }
  return { interviewsPath: result.path, profileRoot: result.profileRoot };
}

export function assertValidPersonaSessionId(sessionId: string): string {
  if (typeof sessionId !== 'string'
    || sessionId.includes('\0')
    || sessionId.includes('/')
    || sessionId.includes('\\')
    || sessionId.includes('..')
    || !SAFE_SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error('Invalid persona interview session ID');
  }
  return sessionId;
}

function personaSessionLockName(username: string): string {
  if (!username || !username.trim()) {
    throw new Error('Persona session lock requires a username');
  }
  return `persona-session-${createHash('sha256').update(username).digest('hex')}`;
}

/**
 * Serialize persona session and index mutations per user across concurrent
 * async requests and processes. Re-entrant within the same async call chain.
 */
export async function withPersonaSessionLock<T>(
  username: string,
  fn: () => Promise<T> | T,
  options: { maxWaitMs?: number } = {},
): Promise<T> {
  assertPersonaSessionAccess(username);
  const lockName = personaSessionLockName(username);
  const currentHeld = heldSessionLocks.getStore();
  if (currentHeld?.has(lockName)) {
    return await fn();
  }

  const maxWaitMs = options.maxWaitMs ?? SESSION_LOCK_MAX_WAIT_MS;
  const deadline = Date.now() + maxWaitMs;
  let delayMs = SESSION_LOCK_INITIAL_DELAY_MS;
  let handle: LockHandle | undefined;

  while (true) {
    try {
      handle = acquireLock(lockName, { exitOnSignal: false });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Could not acquire persona session lock for ${username}: lock held`);
      }
      const sleepMs = Math.min(delayMs, remaining);
      await new Promise<void>(resolve => setTimeout(resolve, sleepMs));
      delayMs = Math.min(delayMs * 2, SESSION_LOCK_MAX_DELAY_MS);
    }
  }

  const nextHeld = new Set(currentHeld);
  nextHeld.add(lockName);
  try {
    return await heldSessionLocks.run(nextHeld, () => fn());
  } finally {
    handle.release();
  }
}

export function getPersonaSessionStoragePaths(interviewsDir: string, sessionId: string) {
  assertValidPersonaSessionId(sessionId);
  return {
    session: path.join(interviewsDir, `${sessionId}.json`),
    artifacts: path.join(interviewsDir, sessionId),
  };
}

function sessionRequest(username: string, sessionId: string) {
  assertValidPersonaSessionId(sessionId);
  return {
    username,
    category: 'config' as const,
    subcategory: 'persona',
    relativePath: `therapy/${sessionId}.json`,
  };
}

function sessionSummaryRequest(username: string, sessionId: string) {
  assertValidPersonaSessionId(sessionId);
  return {
    username,
    category: 'config' as const,
    subcategory: 'persona',
    relativePath: `therapy/${sessionId}/summary.json`,
  };
}

function archivedSessionRequest(username: string, sessionId: string) {
  assertValidPersonaSessionId(sessionId);
  return {
    username,
    category: 'config' as const,
    subcategory: 'persona',
    relativePath: `therapy/_archive/${sessionId}/session.json`,
  };
}

function indexRequest(username: string) {
  return {
    username,
    category: 'config' as const,
    subcategory: 'persona',
    relativePath: 'therapy/index.json',
  };
}

type StoredJsonRequest =
  | ReturnType<typeof sessionRequest>
  | ReturnType<typeof sessionSummaryRequest>
  | ReturnType<typeof indexRequest>
  | ReturnType<typeof archivedSessionRequest>;

async function readStoredJson<T>(request: StoredJsonRequest): Promise<T | null> {
  const result = await storageClient.read({ ...request, encoding: 'utf8' });
  if (!result.success) {
    if (result.error?.startsWith('File not found:')) return null;
    throw new Error(`Cannot read persona interview data: ${result.error || 'unknown error'}`);
  }
  try {
    return JSON.parse(String(result.data)) as T;
  } catch (error) {
    throw new Error(`Persona interview data is not valid JSON: ${(error as Error).message}`);
  }
}

async function writeStoredJson(request: StoredJsonRequest, value: unknown): Promise<void> {
  const result = await storageClient.write({
    ...request,
    data: JSON.stringify(value, null, 2),
    encoding: 'utf8',
  });
  if (!result.success) {
    throw new Error(`Cannot write persona interview data: ${result.error || 'unknown error'}`);
  }
}

function lstatIfExists(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function assertNoSymlinksInTree(targetPath: string): void {
  const stat = lstatIfExists(targetPath);
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to follow symbolic link in persona interview storage: ${path.basename(targetPath)}`);
  }
  if (!stat.isDirectory()) return;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const childPath = path.join(targetPath, entry.name);
    const childStat = fs.lstatSync(childPath);
    if (childStat.isSymbolicLink()) {
      throw new Error(`Refusing to follow symbolic link in persona interview storage: ${entry.name}`);
    }
    if (childStat.isDirectory()) {
      assertNoSymlinksInTree(childPath);
    }
  }
}

async function collectArtifactRelativeFiles(
  username: string,
  baseRelativePath: string,
  baseAbsPath: string,
  subPath = '',
): Promise<string[]> {
  const relDir = subPath ? `${baseRelativePath}/${subPath}` : baseRelativePath;
  const absDir = subPath ? path.join(baseAbsPath, subPath) : baseAbsPath;
  const listed = await storageClient.list({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: relDir,
  });
  if (!listed.success) {
    throw new Error(`Cannot list persona interview artifacts: ${listed.error || 'unknown error'}`);
  }
  const results: string[] = [];
  for (const name of listed.files ?? []) {
    const childRel = subPath ? `${subPath}/${name}` : name;
    const childAbs = path.join(absDir, name);
    let isDir = false;
    const directStat = lstatIfExists(childAbs);
    if (directStat) {
      if (directStat.isSymbolicLink()) {
        throw new Error(`Refusing to follow symbolic link in persona interview storage: ${childRel}`);
      }
      isDir = directStat.isDirectory();
    } else {
      const encStat = lstatIfExists(`${childAbs}.enc`);
      if (encStat?.isSymbolicLink()) {
        throw new Error(`Refusing to follow symbolic link in persona interview storage: ${childRel}`);
      }
    }
    if (isDir) {
      results.push(...await collectArtifactRelativeFiles(username, baseRelativePath, baseAbsPath, childRel));
    } else {
      results.push(childRel);
    }
  }
  return results;
}

async function removeSessionArtifacts(
  username: string,
  sessionId: string,
  archiveBeforeDelete: boolean,
): Promise<void> {
  const artifactsRelative = `persona/therapy/${sessionId}`;
  const [validatedArtifactsPath] = validateProfileDeletion(username, [artifactsRelative]);
  assertNoSymlinksInTree(validatedArtifactsPath);

  const stat = lstatIfExists(validatedArtifactsPath);
  if (!stat) return;
  if (!stat.isDirectory()) {
    throw new Error(`Persona interview artifact path is not a directory: ${sessionId}`);
  }

  const relativeFiles = await collectArtifactRelativeFiles(
    username,
    `therapy/${sessionId}`,
    validatedArtifactsPath,
  );

  if (archiveBeforeDelete) {
    for (const rel of relativeFiles) {
      const read = await storageClient.read({
        username,
        category: 'config',
        subcategory: 'persona',
        relativePath: `therapy/${sessionId}/${rel}`,
      });
      if (!read.success || read.data === undefined) {
        throw new Error(`Cannot read persona interview artifact ${rel}: ${read.error || 'unknown error'}`);
      }
      const write = await storageClient.write({
        username,
        category: 'config',
        subcategory: 'persona',
        relativePath: `therapy/_archive/${sessionId}/artifacts/${rel}`,
        data: read.data,
      });
      if (!write.success) {
        throw new Error(`Cannot archive persona interview artifact ${rel}: ${write.error || 'unknown error'}`);
      }
    }
  }

  for (const rel of relativeFiles) {
    const removed = await storageClient.delete({
      username,
      category: 'config',
      subcategory: 'persona',
      relativePath: `therapy/${sessionId}/${rel}`,
    });
    if (!removed.success) {
      throw new Error(`Cannot delete persona interview artifact ${rel}: ${removed.error || 'unknown error'}`);
    }
  }

  await deleteProfileData(username, [artifactsRelative], [validatedArtifactsPath]);
}

function compareSessionsNewestFirst(a: SessionMetadata, b: SessionMetadata): number {
  const aTime = Date.parse(a.createdAt);
  const bTime = Date.parse(b.createdAt);
  const aValid = Number.isFinite(aTime);
  const bValid = Number.isFinite(bTime);
  if (aValid && bValid) return bTime - aTime;
  if (bValid) return 1;
  if (aValid) return -1;
  return 0;
}

export function applySessionLifecycleTimestamps(session: Session, now: string): void {
  session.updatedAt = now;
  if (session.status === 'completed' && !session.completedAt) session.completedAt = now;
  if (session.status === 'finalized' && !session.finalizedAt) session.finalizedAt = now;
  if (session.status === 'applied' && !session.appliedAt) session.appliedAt = now;
}

export function resolvePersonaInterviewsPath(username: string): string {
  return assertPersonaStorageWritable(username).interviewsPath;
}

/**
 * Read a finalized session summary through storageClient so encrypted profiles decrypt cleanly.
 */
export async function readSessionSummary<T = PersonaSessionSummary>(
  username: string,
  sessionId: string,
): Promise<T | null> {
  assertPersonaSessionAccess(username);
  return readStoredJson<T>(sessionSummaryRequest(username, sessionId));
}

/**
 * Write a finalized session summary through storageClient so AES-256 profiles stay encrypted.
 */
export async function writeSessionSummary(
  username: string,
  sessionId: string,
  summary: unknown,
): Promise<void> {
  assertPersonaStorageWritable(username);
  const request = sessionSummaryRequest(username, sessionId);
  await withPersonaSessionLock(username, async () => {
    assertPersonaStorageWritable(username);
    await writeStoredJson(request, summary);
  });
}

/**
 * Start a new persona interview session
 */
export async function startSession(userId: string, username: string): Promise<Session> {
  assertPersonaStorageWritable(username);
  const ctx = getUserContext();
  if (!ctx || ctx.userId !== userId || ctx.username !== username) {
    throw new Error('User context mismatch');
  }

  const session = await withPersonaSessionLock(username, async () => {
    assertPersonaStorageWritable(username);

    // Generate collision-resistant session ID
    const sessionId = `session-${Date.now()}-${randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();

    const created: Session = {
      sessionId,
      userId,
      username,
      status: 'active',
      createdAt: now,
      updatedAt: now,
      questions: [],
      answers: [],
      categoryCoverage: {
        values: 0,
        goals: 0,
        style: 0,
        biography: 0,
        current_focus: 0,
      },
    };

    await writeStoredJson(sessionRequest(username, sessionId), created);
    await updateSessionIndex(username, created);
    return created;
  });

  await audit({
    category: 'action',
    level: 'info',
    event: 'session_started',
    details: {
      sessionId: session.sessionId,
      userId,
      username,
    },
  });

  return session;
}

/**
 * Load an existing session by ID
 */
export async function loadSession(username: string, sessionId: string): Promise<Session | null> {
  assertPersonaSessionAccess(username);
  const session = await readStoredJson<Session>(sessionRequest(username, sessionId));
  if (!session) return null;

  // Verify ownership
  if (session.username !== username) {
    throw new Error('Session does not belong to this user');
  }

  return session;
}

/**
 * Save updated session
 */
export async function saveSession(username: string, session: Session): Promise<void> {
  assertPersonaStorageWritable(username);
  // Verify ownership
  if (session.username !== username) {
    throw new Error('Session does not belong to this user');
  }
  assertValidPersonaSessionId(session.sessionId);

  await withPersonaSessionLock(username, async () => {
    assertPersonaStorageWritable(username);

    // Update lifecycle timestamps at the canonical persistence boundary.
    const now = new Date().toISOString();
    applySessionLifecycleTimestamps(session, now);

    await writeStoredJson(sessionRequest(username, session.sessionId), session);
    await updateSessionIndex(username, session);
  });
}

/**
 * List all sessions for a user
 */
export async function listSessions(username: string): Promise<SessionMetadata[]> {
  assertPersonaSessionAccess(username);
  const index = await readStoredJson<SessionIndex>(indexRequest(username));
  return index?.sessions || [];
}

/**
 * Discard (abort) a session
 */
export async function discardSession(username: string, sessionId: string): Promise<void> {
  assertPersonaStorageWritable(username);
  assertValidPersonaSessionId(sessionId);

  const summary = await withPersonaSessionLock(username, async () => {
    assertPersonaStorageWritable(username);
    const session = await loadSession(username, sessionId);
    if (!session) {
      throw new Error('Session not found');
    }

    session.status = 'aborted';
    await saveSession(username, session);
    return {
      questionCount: session.questions.length,
      answerCount: session.answers.length,
    };
  });

  await audit({
    category: 'action',
    level: 'info',
    event: 'session_aborted',
    details: {
      sessionId,
      username,
      questionCount: summary.questionCount,
      answerCount: summary.answerCount,
    },
  });
}

export async function removeSessionRecord(
  username: string,
  sessionId: string,
  archiveBeforeDelete: boolean,
): Promise<void> {
  assertValidPersonaSessionId(sessionId);
  assertPersonaStorageWritable(username);

  await withPersonaSessionLock(username, async () => {
    const { interviewsPath } = assertPersonaStorageWritable(username);
    const session = await loadSession(username, sessionId);
    if (!session) throw new Error('Session not found');

    const artifactsRelative = `persona/therapy/${sessionId}`;
    const artifactsPath = path.join(interviewsPath, sessionId);
    const hasArtifacts = lstatIfExists(artifactsPath) !== null;

    // Validate symlink safety before mutating session records or archive state.
    if (hasArtifacts) {
      validateProfileDeletion(username, [artifactsRelative]);
      assertNoSymlinksInTree(artifactsPath);
    }
    if (archiveBeforeDelete) {
      const archiveRootPath = path.join(interviewsPath, '_archive');
      if (lstatIfExists(archiveRootPath) !== null) {
        validateProfileDeletion(username, ['persona/therapy/_archive']);
      }
      const sessionArchivePath = path.join(archiveRootPath, sessionId);
      if (lstatIfExists(sessionArchivePath) !== null) {
        validateProfileDeletion(username, [`persona/therapy/_archive/${sessionId}`]);
        assertNoSymlinksInTree(sessionArchivePath);
      }
    }

    if (archiveBeforeDelete) {
      await writeStoredJson(archivedSessionRequest(username, sessionId), session);
    }
    const deleted = await storageClient.delete(sessionRequest(username, sessionId));
    if (!deleted.success) {
      throw new Error(`Cannot delete persona interview session: ${deleted.error || 'unknown error'}`);
    }
    const index = await readStoredJson<SessionIndex>(indexRequest(username));
    if (index) {
      index.sessions = index.sessions
        .filter(item => item.sessionId !== sessionId)
        .sort(compareSessionsNewestFirst);
      index.totalSessions = index.sessions.length;
      index.completedCount = index.sessions.filter(item => isCompletedPersonaSession(item.status)).length;
      index.latestSessionId = index.sessions[0]?.sessionId || null;
      await writeStoredJson(indexRequest(username), index);
    }

    // Archive/delete <sessionId>/ artifacts strictly AFTER session record archival/removal succeeds.
    if (hasArtifacts) {
      await removeSessionArtifacts(username, sessionId, archiveBeforeDelete);
    }
  });
}

export async function archiveSession(username: string, sessionId: string): Promise<void> {
  return removeSessionRecord(username, sessionId, true);
}

/**
 * Purge all persona interview sessions, index, artifact directories, and archives for a user.
 * Returns the true count of deleted session records (excluding index.json).
 */
export async function purgeAllSessions(username: string): Promise<number> {
  assertPersonaStorageWritable(username);

  return withPersonaSessionLock(username, async () => {
    const { interviewsPath } = assertPersonaStorageWritable(username);
    const dirStat = lstatIfExists(interviewsPath);
    if (!dirStat) return 0;
    if (dirStat.isSymbolicLink()) {
      throw new Error('Refusing to follow symbolic link in persona interview storage: therapy');
    }
    if (!dirStat.isDirectory()) {
      throw new Error('Persona interview storage path is not a directory');
    }

    const [validatedInterviewsPath] = validateProfileDeletion(username, ['persona/therapy']);
    const entries = fs.readdirSync(validatedInterviewsPath, { withFileTypes: true });
    const sessionFileLogicalNames = new Set<string>();
    const rawFileNamesToDelete: string[] = [];
    const dirsToDelete: Array<{ relative: string; validatedPath: string }> = [];

    // Validate all entries and check for symlinks before deleting anything.
    for (const entry of entries) {
      const entryPath = path.join(validatedInterviewsPath, entry.name);
      const entryStat = fs.lstatSync(entryPath);
      if (entryStat.isSymbolicLink()) {
        throw new Error(`Refusing to follow symbolic link in persona interview storage: ${entry.name}`);
      }

      if (entryStat.isDirectory()) {
        if (entry.name === '_archive' || SAFE_SESSION_ID_PATTERN.test(entry.name)) {
          const relative = `persona/therapy/${entry.name}`;
          const [validatedDirPath] = validateProfileDeletion(username, [relative]);
          assertNoSymlinksInTree(validatedDirPath);
          dirsToDelete.push({ relative, validatedPath: validatedDirPath });
        }
        continue;
      }

      if (!entryStat.isFile()) continue;

      const logicalName = entry.name.endsWith('.enc')
        ? entry.name.slice(0, -'.enc'.length)
        : entry.name;

      if (logicalName === 'index.json') {
        rawFileNamesToDelete.push(entry.name);
        continue;
      }

      if (logicalName.endsWith('.json')) {
        const candidateId = logicalName.slice(0, -'.json'.length);
        if (SAFE_SESSION_ID_PATTERN.test(candidateId)) {
          sessionFileLogicalNames.add(logicalName);
          rawFileNamesToDelete.push(entry.name);
        }
      }
    }

    const deletedLogicalFiles = new Set<string>();
    for (const rawName of rawFileNamesToDelete) {
      const logicalName = rawName.endsWith('.enc')
        ? rawName.slice(0, -'.enc'.length)
        : rawName;
      if (!deletedLogicalFiles.has(logicalName)) {
        const removed = await storageClient.delete({
          username,
          category: 'config',
          subcategory: 'persona',
          relativePath: `therapy/${logicalName}`,
        });
        if (!removed.success) {
          throw new Error(`Cannot delete persona interview file ${logicalName}: ${removed.error || 'unknown error'}`);
        }
        deletedLogicalFiles.add(logicalName);
      }
      if (rawName !== logicalName && lstatIfExists(path.join(validatedInterviewsPath, rawName)) !== null) {
        const removed = await storageClient.delete({
          username,
          category: 'config',
          subcategory: 'persona',
          relativePath: `therapy/${rawName}`,
        });
        if (!removed.success) {
          throw new Error(`Cannot delete persona interview file ${rawName}: ${removed.error || 'unknown error'}`);
        }
      }
    }

    if (dirsToDelete.length > 0) {
      await deleteProfileData(
        username,
        dirsToDelete.map(item => item.relative),
        dirsToDelete.map(item => item.validatedPath),
      );
    }

    return sessionFileLogicalNames.size;
  });
}

/**
 * Add a question to a session
 */
export function applyQuestionToSession(
  session: Session,
  question: Question,
): { question: Question; created: boolean } {
  if (session.status !== 'active') {
    throw new Error('Session is not active');
  }
  if (!question.id.trim() || !question.prompt.trim() || question.prompt.length > 2_000
    || !PERSONA_INTERVIEW_CATEGORIES.includes(question.category)) {
    throw new Error('Question is invalid');
  }
  const existing = session.questions.find(item => item.id === question.id);
  if (existing) {
    if (existing.prompt.trim() !== question.prompt.trim() || existing.category !== question.category) {
      throw new Error('Question ID conflicts with an existing question');
    }
    return { question: existing, created: false };
  }
  const unanswered = findPendingPersonaQuestion(session);
  if (unanswered) return { question: unanswered, created: false };

  const storedQuestion = { ...question, id: question.id.trim(), prompt: question.prompt.trim() };
  session.questions.push(storedQuestion);
  return { question: storedQuestion, created: true };
}

export async function addQuestion(
  username: string,
  sessionId: string,
  question: Question
): Promise<Question> {
  assertPersonaStorageWritable(username);
  assertValidPersonaSessionId(sessionId);

  const result = await withPersonaSessionLock(username, async () => {
    assertPersonaStorageWritable(username);
    const session = await loadSession(username, sessionId);
    if (!session) {
      throw new Error('Session not found');
    }

    const applied = applyQuestionToSession(session, question);
    if (applied.created) {
      await saveSession(username, session);
    }
    return applied;
  });

  if (!result.created) return result.question;

  await audit({
    category: 'action',
    level: 'info',
    event: 'question_asked',
    details: {
      sessionId,
      questionId: result.question.id,
      category: result.question.category,
    },
  });
  return result.question;
}

export interface PersonaAnswerLimits {
  minLength: number;
  maxLength: number;
}

function validatedAnswerContent(content: string, limits: PersonaAnswerLimits): string {
  const normalized = content.trim();
  if (!Number.isInteger(limits.minLength) || !Number.isInteger(limits.maxLength)
    || limits.minLength < 1 || limits.maxLength < limits.minLength) {
    throw new Error('Persona answer limits are invalid');
  }
  if (normalized.length < limits.minLength || normalized.length > limits.maxLength) {
    throw new Error(`Answer must be between ${limits.minLength} and ${limits.maxLength} characters`);
  }
  return normalized;
}

export function applyAnswerToSession(
  session: Session,
  questionId: string,
  content: string,
  limits: PersonaAnswerLimits,
  now: string,
): { answer: Answer; created: boolean } {
  if (!session.questions.some(question => question.id === questionId)) {
    throw new Error('Question not found in session');
  }
  const normalized = validatedAnswerContent(content, limits);
  const existing = session.answers.find(answer => answer.questionId === questionId);
  if (existing) {
    if (existing.content.trim() === normalized) return { answer: existing, created: false };
    throw new Error('An answer has already been recorded for this question');
  }
  if (session.status !== 'active') throw new Error('Session is not active');
  const answer: Answer = { questionId, content: normalized, capturedAt: now };
  session.answers.push(answer);
  updateCategoryCoverage(session);
  return { answer, created: true };
}

/**
 * Record an answer to a question
 */
export async function recordAnswer(
  username: string,
  sessionId: string,
  questionId: string,
  content: string,
  limits: PersonaAnswerLimits,
): Promise<Answer> {
  assertPersonaStorageWritable(username);
  assertValidPersonaSessionId(sessionId);

  const outcome = await withPersonaSessionLock(username, async () => {
    assertPersonaStorageWritable(username);
    const session = await loadSession(username, sessionId);
    if (!session) {
      throw new Error('Session not found');
    }

    const question = session.questions.find((q) => q.id === questionId);
    const applied = applyAnswerToSession(session, questionId, content, limits, new Date().toISOString());
    if (applied.created) {
      await saveSession(username, session);
    }
    return { applied, category: question?.category };
  });

  if (!outcome.applied.created) return outcome.applied.answer;

  await audit({
    category: 'action',
    level: 'info',
    event: 'answer_recorded',
    details: {
      sessionId,
      questionId,
      category: outcome.category!,
      answerLength: outcome.applied.answer.content.length,
    },
  });
  return outcome.applied.answer;
}

export async function updateAnswer(
  username: string,
  sessionId: string,
  questionId: string,
  content: string,
  limits: PersonaAnswerLimits,
): Promise<Answer> {
  assertPersonaStorageWritable(username);
  assertValidPersonaSessionId(sessionId);

  const outcome = await withPersonaSessionLock(username, async () => {
    assertPersonaStorageWritable(username);
    const session = await loadSession(username, sessionId);
    if (!session) throw new Error('Session not found');
    if (session.status !== 'active' && session.status !== 'completed') {
      throw new Error('Session answers can no longer be edited');
    }
    const answer = session.answers.find(item => item.questionId === questionId);
    if (!answer) throw new Error('Answer not found');
    const normalized = validatedAnswerContent(content, limits);
    if (answer.content === normalized) return { answer, changed: false };
    answer.content = normalized;
    answer.editedAt = new Date().toISOString();
    await saveSession(username, session);
    return { answer, changed: true };
  });

  if (outcome.changed) {
    await audit({
      category: 'action',
      level: 'info',
      event: 'answer_updated',
      details: { sessionId, questionId, answerLength: outcome.answer.content.length },
    });
  }
  return outcome.answer;
}

/**
 * Update category coverage based on answers
 */
function updateCategoryCoverage(session: Session): void {
  const categoryCounts: Record<string, number> = {
    values: 0,
    goals: 0,
    style: 0,
    biography: 0,
    current_focus: 0,
  };

  // Count answered questions per category
  for (const answer of session.answers) {
    const question = session.questions.find((q) => q.id === answer.questionId);
    if (question) {
      categoryCounts[question.category]++;
    }
  }

  // Calculate coverage percentage (2 answers = 100%, 1 answer = 50%)
  for (const category of Object.keys(categoryCounts)) {
    const count = categoryCounts[category];
    session.categoryCoverage[category as keyof CategoryCoverage] = Math.min(100, count * 50);
  }
}

/**
 * Update session index
 */
async function updateSessionIndex(username: string, session: Session): Promise<void> {
  await withPersonaSessionLock(username, async () => {
    assertPersonaStorageWritable(username);
    let index = await readStoredJson<SessionIndex>(indexRequest(username));
    if (!index) {
      index = {
        latestSessionId: null,
        totalSessions: 0,
        completedCount: 0,
        sessions: [],
      };
    }

    const existingIndex = index.sessions.findIndex((s) => s.sessionId === session.sessionId);
    const metadata: SessionMetadata = {
      sessionId: session.sessionId,
      status: session.status,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      completedAt: session.completedAt,
      finalizedAt: session.finalizedAt,
      appliedAt: session.appliedAt,
      questionCount: session.questions.length,
      answerCount: session.answers.length,
    };

    if (existingIndex >= 0) {
      index.sessions[existingIndex] = metadata;
    } else {
      index.sessions.unshift(metadata);
    }

    // Sort by createdAt descending (newest first) BEFORE selecting latestSessionId
    index.sessions.sort(compareSessionsNewestFirst);

    index.totalSessions = index.sessions.length;
    index.completedCount = index.sessions.filter((item) => isCompletedPersonaSession(item.status)).length;
    index.latestSessionId = index.sessions[0]?.sessionId || null;

    await writeStoredJson(indexRequest(username), index);
  });
}
