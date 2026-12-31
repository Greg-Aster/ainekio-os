import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { storageClient } from '../storage/storage-client.js';

export type CuriosityQuestionResolution = 'answered' | 'skipped';
export type CuriosityQuestionStatus = 'pending' | CuriosityQuestionResolution;

export interface CuriosityQuestionRecord {
  version: 1;
  id: string;
  question: string;
  askedAt: string;
  seedMemories: string[];
  status: CuriosityQuestionStatus;
  username: string;
  resolvedAt?: string;
  answeredAt?: string;
  skippedAt?: string;
}

export interface CreateCuriosityQuestionInput {
  question: string;
  seedMemories?: string[];
  id?: string;
  askedAt?: string;
}

export interface ResolveCuriosityQuestionResult {
  changed: boolean;
  record: CuriosityQuestionRecord;
}

export interface CreateOrGetCuriosityQuestionResult {
  created: boolean;
  record: CuriosityQuestionRecord;
}

export interface ExpireStaleCuriosityQuestionsOptions {
  maxPending?: number;
  maxAgeMs?: number;
  nowMs?: number;
  excludeId?: string;
  onlyWhenOverCapacity?: boolean;
}

export const DEFAULT_MAX_PENDING_CURIOSITY_QUESTIONS = 8;
export const DEFAULT_MAX_CURIOSITY_QUESTION_AGE_MS = 7 * 24 * 3600 * 1000;

type StateRootResolver = (username: string) => string;

export class CuriosityQuestionNotFoundError extends Error {
  constructor(readonly questionId: string) {
    super(`Curiosity question not found: ${questionId}`);
    this.name = 'CuriosityQuestionNotFoundError';
  }
}

export class CuriosityQuestionResolutionConflictError extends Error {
  constructor(
    readonly questionId: string,
    readonly existingResolution: CuriosityQuestionResolution,
    readonly requestedResolution: CuriosityQuestionResolution,
  ) {
    super(`Curiosity question ${questionId} is already ${existingResolution}`);
    this.name = 'CuriosityQuestionResolutionConflictError';
  }
}

function questionId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/.test(value)) {
    throw new Error('Curiosity question id must be a path-safe identifier');
  }
  return value;
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function boundedString(value: unknown, field: string, maxLength: number): string {
  const normalized = nonEmptyString(value, field);
  if (normalized.length > maxLength) throw new Error(`${field} exceeds ${maxLength} characters`);
  return normalized;
}

function profileUsername(value: unknown): string {
  const normalized = nonEmptyString(value, 'username');
  if (!/^[a-zA-Z0-9_-]{1,50}$/.test(normalized)) {
    throw new Error('username must be a path-safe profile identifier');
  }
  return normalized;
}

function timestamp(value: unknown, field: string): string {
  const normalized = nonEmptyString(value, field);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(normalized)
    || Number.isNaN(Date.parse(normalized))) {
    throw new Error(`${field} must be an ISO timestamp`);
  }
  return normalized;
}

function stringArray(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  if (value.length > 1_000) throw new Error(`${field} exceeds 1000 items`);
  return [...new Set(value.map((item, index) => boundedString(item, `${field}[${index}]`, 256)))];
}

function isStorageNotFoundError(error?: string): boolean {
  return typeof error === 'string' && error.startsWith('File not found:');
}

function createEexistError(id: string): NodeJS.ErrnoException {
  const error = new Error(`Curiosity question already exists: ${id}`) as NodeJS.ErrnoException;
  error.code = 'EEXIST';
  return error;
}

function parseRecord(
  value: unknown,
  expectedId: string,
  username: string,
  directoryStatus: CuriosityQuestionStatus,
): CuriosityQuestionRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Curiosity question ${expectedId} must contain an object`);
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== undefined && raw.version !== 1) {
    throw new Error(`Curiosity question ${expectedId} has an unsupported version`);
  }
  const id = questionId(raw.id);
  if (id !== expectedId) throw new Error(`Curiosity question filename and id disagree: ${expectedId}`);
  const recordUsername = nonEmptyString(raw.username, `Curiosity question ${id} username`);
  if (recordUsername !== username) throw new Error(`Curiosity question ${id} belongs to another profile`);

  const rawStatus = raw.status;
  let status: CuriosityQuestionStatus;
  if (directoryStatus === 'pending') {
    if (rawStatus !== undefined && rawStatus !== 'pending') {
      throw new Error(`Curiosity question ${id} has invalid pending status`);
    }
    status = 'pending';
  } else {
    if (rawStatus !== undefined && rawStatus !== 'answered' && rawStatus !== 'skipped') {
      throw new Error(`Curiosity question ${id} has invalid resolved status`);
    }
    status = rawStatus === 'skipped' ? 'skipped' : 'answered';
  }
  const resolvedAt = status === 'pending'
    ? undefined
    : timestamp(raw.resolvedAt ?? raw.answeredAt ?? raw.skippedAt, `Curiosity question ${id} resolvedAt`);

  return {
    version: 1,
    id,
    question: boundedString(raw.question, `Curiosity question ${id} question`, 10_000),
    askedAt: timestamp(raw.askedAt, `Curiosity question ${id} askedAt`),
    seedMemories: stringArray(raw.seedMemories, `Curiosity question ${id} seedMemories`),
    status,
    username,
    ...(resolvedAt ? { resolvedAt } : {}),
    ...(status === 'answered' && resolvedAt ? { answeredAt: resolvedAt } : {}),
    ...(status === 'skipped' && resolvedAt ? { skippedAt: resolvedAt } : {}),
  };
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function writeJsonExclusively(filePath: string, value: unknown): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    const serialized = `${JSON.stringify(value, null, 2)}\n`;
    await fs.writeFile(temporary, serialized, { encoding: 'utf-8', flag: 'wx', mode: 0o600 });
    try { await fs.chmod(temporary, 0o600); } catch {}
    JSON.parse(await fs.readFile(temporary, 'utf-8'));
    // Linking a complete same-directory temp file publishes it atomically and
    // fails with EEXIST instead of overwriting a competing lifecycle result.
    await fs.link(temporary, filePath);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export class CuriosityQuestionStore {
  constructor(
    private readonly resolveStateRoot?: StateRootResolver,
  ) {}

  private usesStorageClient(normalizedUsername: string): boolean {
    if (!this.resolveStateRoot) {
      return true;
    }
    const customRoot = path.resolve(this.resolveStateRoot(normalizedUsername));
    const resolved = storageClient.resolvePath({
      username: normalizedUsername,
      category: 'state',
    });
    return Boolean(resolved.success && resolved.path && path.resolve(resolved.path) === customRoot);
  }

  private storageRequest(
    normalizedUsername: string,
    bucket: 'pending' | 'answered',
    filename?: string,
  ) {
    return {
      username: normalizedUsername,
      category: 'state' as const,
      subcategory: 'curiosity',
      relativePath: filename ? `questions/${bucket}/${filename}` : `questions/${bucket}`,
    };
  }

  private questionsRoot(normalizedUsername: string): string {
    return path.join(this.resolveStateRoot!(normalizedUsername), 'curiosity', 'questions');
  }

  private pendingDirectory(normalizedUsername: string): string {
    return path.join(this.questionsRoot(normalizedUsername), 'pending');
  }

  private answeredDirectory(normalizedUsername: string): string {
    return path.join(this.questionsRoot(normalizedUsername), 'answered');
  }

  private readStorageRecord(
    normalizedUsername: string,
    bucket: 'pending' | 'answered',
    id: string,
    status: CuriosityQuestionStatus,
  ): CuriosityQuestionRecord | null {
    const read = storageClient.readSync({
      ...this.storageRequest(normalizedUsername, bucket, `${id}.json`),
      encoding: 'utf8',
    });
    if (!read.success) {
      if (isStorageNotFoundError(read.error)) {
        return null;
      }
      throw new Error(read.error || `Could not read curiosity question ${id}`);
    }
    let value: unknown;
    try {
      const raw = typeof read.data === 'string' ? read.data : read.data?.toString('utf8') ?? '';
      value = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Could not read curiosity question ${id}: ${(error as Error).message}`);
    }
    return parseRecord(value, id, normalizedUsername, status);
  }

  private writeStorageExclusively(
    normalizedUsername: string,
    bucket: 'pending' | 'answered',
    id: string,
    value: CuriosityQuestionRecord,
  ): void {
    const request = this.storageRequest(normalizedUsername, bucket, `${id}.json`);
    const existing = storageClient.readSync({
      ...request,
      encoding: 'utf8',
    });
    if (existing.success) {
      throw createEexistError(id);
    }
    if (!isStorageNotFoundError(existing.error)) {
      throw new Error(existing.error || `Failed to inspect curiosity question ${id}`);
    }

    const serialized = `${JSON.stringify(value, null, 2)}\n`;
    const written = storageClient.writeSync({
      ...request,
      data: serialized,
      encoding: 'utf8',
      mode: 0o600,
    });
    if (!written.success) {
      throw new Error(written.error || `Failed to persist curiosity question ${id}`);
    }
  }

  private async listStorageBucket(
    normalizedUsername: string,
    bucket: 'pending' | 'answered',
  ): Promise<string[]> {
    const listed = await storageClient.list(this.storageRequest(normalizedUsername, bucket));
    if (!listed.success) {
      throw new Error(listed.error || `Failed to list ${bucket} curiosity questions`);
    }
    return (listed.files ?? []).filter(name => name.endsWith('.json')).sort();
  }

  private async readRecord(
    filePath: string,
    username: string,
    status: CuriosityQuestionStatus,
  ): Promise<CuriosityQuestionRecord> {
    const id = path.basename(filePath, '.json');
    let value: unknown;
    try {
      value = JSON.parse(await fs.readFile(filePath, 'utf-8'));
    } catch (error) {
      throw new Error(`Could not read curiosity question ${id}: ${(error as Error).message}`);
    }
    return parseRecord(value, id, username, status);
  }

  async create(username: string, input: CreateCuriosityQuestionInput): Promise<CuriosityQuestionRecord> {
    const normalized = profileUsername(username);
    const id = input.id ? questionId(input.id) : `cur-q-${Date.now()}-${randomUUID()}`;
    const askedAt = timestamp(input.askedAt ?? new Date().toISOString(), 'askedAt');
    const record: CuriosityQuestionRecord = {
      version: 1,
      id,
      question: boundedString(input.question, 'question', 10_000),
      askedAt,
      seedMemories: stringArray(input.seedMemories, 'seedMemories'),
      status: 'pending',
      username: normalized,
    };

    try {
      if (this.usesStorageClient(normalized)) {
        this.writeStorageExclusively(normalized, 'pending', id, record);
      } else {
        const destination = path.join(this.pendingDirectory(normalized), `${id}.json`);
        await writeJsonExclusively(destination, record);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(`Curiosity question already exists: ${id}`);
      }
      throw error;
    }
    return record;
  }

  /**
   * Publish one stable question for a coordinator execution. Concurrent or
   * retried calls with the same explicit ID reuse the durable first result.
   */
  async createOrGet(
    username: string,
    input: CreateCuriosityQuestionInput,
  ): Promise<CreateOrGetCuriosityQuestionResult> {
    const runHygiene = async (record: CuriosityQuestionRecord): Promise<void> => {
      try {
        const parsedAskedAt = input.askedAt ? Date.parse(record.askedAt) : NaN;
        const refNowMs = Number.isFinite(parsedAskedAt) ? parsedAskedAt : Date.now();
        await this.expireStalePendingQuestions(username, {
          nowMs: refNowMs,
          excludeId: record.id,
          onlyWhenOverCapacity: true,
        });
      } catch {
        // Best-effort stale/overflow question hygiene; never fail newly published question.
      }
    };

    if (!input.id) {
      const record = await this.create(username, input);
      await runHygiene(record);
      return { created: true, record };
    }
    const id = questionId(input.id);
    const existing = await this.get(username, id);
    if (existing) return { created: false, record: existing };

    try {
      const record = await this.create(username, { ...input, id });
      await runHygiene(record);
      return { created: true, record };
    } catch (error) {
      const raced = await this.get(username, id);
      if (raced) return { created: false, record: raced };
      throw error;
    }
  }

  async expireAgeStalePendingQuestions(
    username: string,
    nowMs?: number,
  ): Promise<string[]> {
    return this.expireStalePendingQuestions(username, {
      maxPending: -1,
      ...(nowMs !== undefined ? { nowMs } : {}),
    });
  }

  async expireStalePendingQuestions(
    username: string,
    options?: ExpireStaleCuriosityQuestionsOptions,
  ): Promise<string[]> {
    const normalized = profileUsername(username);
    const maxPending = options?.maxPending ?? DEFAULT_MAX_PENDING_CURIOSITY_QUESTIONS;
    const maxAgeMs = options?.maxAgeMs ?? DEFAULT_MAX_CURIOSITY_QUESTION_AGE_MS;
    const nowMs = options?.nowMs ?? Date.now();
    const resolvedAtIso = new Date(nowMs).toISOString();
    const excludeId = options?.excludeId;

    const pending = await this.listPending(normalized);
    if (pending.length === 0) return [];
    if (options?.onlyWhenOverCapacity === true && maxPending >= 0 && pending.length <= maxPending) {
      return [];
    }

    const toExpire = new Set<string>();
    for (const rec of pending) {
      if (rec.id === excludeId) continue;
      const askedMs = Date.parse(rec.askedAt);
      if (Number.isFinite(askedMs) && maxAgeMs >= 0 && nowMs - askedMs > maxAgeMs) {
        toExpire.add(rec.id);
      }
    }

    let remainingCount = pending.length - toExpire.size;
    if (maxPending >= 0 && remainingCount > maxPending) {
      for (const rec of pending) {
        if (remainingCount <= maxPending) break;
        if (rec.id === excludeId || toExpire.has(rec.id)) continue;
        toExpire.add(rec.id);
        remainingCount -= 1;
      }
    }

    if (toExpire.size === 0) return [];

    const expiredIds: string[] = [];
    for (const rec of pending) {
      if (!toExpire.has(rec.id)) continue;
      try {
        const res = await this.resolve(normalized, rec.id, 'skipped', resolvedAtIso);
        if (res.changed || res.record.status === 'skipped') {
          expiredIds.push(rec.id);
        }
      } catch (error) {
        if (
          error instanceof CuriosityQuestionNotFoundError
          || error instanceof CuriosityQuestionResolutionConflictError
        ) {
          continue;
        }
        throw error;
      }
    }
    return expiredIds;
  }

  async listPending(username: string): Promise<CuriosityQuestionRecord[]> {
    const normalized = profileUsername(username);
    if (this.usesStorageClient(normalized)) {
      const pendingEntries = await this.listStorageBucket(normalized, 'pending');
      const answeredEntries = await this.listStorageBucket(normalized, 'answered');
      const resolvedIds = new Set(answeredEntries.map(name => name.slice(0, -5)));
      const records: CuriosityQuestionRecord[] = [];
      for (const filename of pendingEntries) {
        const id = filename.slice(0, -5);
        if (resolvedIds.has(id)) continue;
        const record = this.readStorageRecord(normalized, 'pending', id, 'pending');
        if (record) records.push(record);
      }
      return records.sort((left, right) => Date.parse(left.askedAt) - Date.parse(right.askedAt));
    }

    const pendingDirectory = this.pendingDirectory(normalized);
    const answeredDirectory = this.answeredDirectory(normalized);
    let pendingEntries: string[];
    let answeredEntries: string[];
    try {
      pendingEntries = await fs.readdir(pendingDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    try {
      answeredEntries = await fs.readdir(answeredDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') answeredEntries = [];
      else throw error;
    }
    const resolvedIds = new Set(
      answeredEntries.filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)),
    );
    const records: CuriosityQuestionRecord[] = [];
    for (const filename of pendingEntries.filter(name => name.endsWith('.json')).sort()) {
      const id = filename.slice(0, -5);
      if (resolvedIds.has(id)) continue;
      records.push(await this.readRecord(path.join(pendingDirectory, filename), normalized, 'pending'));
    }
    return records.sort((left, right) => Date.parse(left.askedAt) - Date.parse(right.askedAt));
  }

  async countPending(username: string): Promise<number> {
    return (await this.listPending(username)).length;
  }

  async listResolved(username: string): Promise<CuriosityQuestionRecord[]> {
    const normalized = profileUsername(username);
    if (this.usesStorageClient(normalized)) {
      const entries = await this.listStorageBucket(normalized, 'answered');
      const records: CuriosityQuestionRecord[] = [];
      for (const filename of entries) {
        const id = filename.slice(0, -5);
        const record = this.readStorageRecord(normalized, 'answered', id, 'answered');
        if (record) records.push(record);
      }
      return records.sort((left, right) => Date.parse(left.askedAt) - Date.parse(right.askedAt));
    }

    const answeredDirectory = this.answeredDirectory(normalized);
    let entries: string[];
    try {
      entries = await fs.readdir(answeredDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const records: CuriosityQuestionRecord[] = [];
    for (const filename of entries.filter(name => name.endsWith('.json')).sort()) {
      records.push(await this.readRecord(path.join(answeredDirectory, filename), normalized, 'answered'));
    }
    return records.sort((left, right) => Date.parse(left.askedAt) - Date.parse(right.askedAt));
  }

  async listAll(username: string): Promise<CuriosityQuestionRecord[]> {
    const records = [...await this.listPending(username), ...await this.listResolved(username)];
    return records.sort((left, right) => Date.parse(right.askedAt) - Date.parse(left.askedAt));
  }

  async get(username: string, idValue: string): Promise<CuriosityQuestionRecord | null> {
    const normalized = profileUsername(username);
    const id = questionId(idValue);
    if (this.usesStorageClient(normalized)) {
      const answered = this.readStorageRecord(normalized, 'answered', id, 'answered');
      if (answered) return answered;
      return this.readStorageRecord(normalized, 'pending', id, 'pending');
    }

    const answeredPath = path.join(this.answeredDirectory(normalized), `${id}.json`);
    if (await exists(answeredPath)) return this.readRecord(answeredPath, normalized, 'answered');
    const pendingPath = path.join(this.pendingDirectory(normalized), `${id}.json`);
    if (await exists(pendingPath)) return this.readRecord(pendingPath, normalized, 'pending');
    return null;
  }

  async resolve(
    username: string,
    idValue: string,
    resolution: CuriosityQuestionResolution,
    resolvedAtValue = new Date().toISOString(),
  ): Promise<ResolveCuriosityQuestionResult> {
    const normalized = profileUsername(username);
    const id = questionId(idValue);
    const resolvedAt = timestamp(resolvedAtValue, 'resolvedAt');

    if (this.usesStorageClient(normalized)) {
      const existingAnswered = this.readStorageRecord(normalized, 'answered', id, resolution);
      if (existingAnswered) {
        const deleted = await storageClient.delete(this.storageRequest(normalized, 'pending', `${id}.json`));
        if (!deleted.success) {
          throw new Error(deleted.error || `Failed to remove pending curiosity question ${id}`);
        }
        if (existingAnswered.status === 'pending') throw new Error(`Resolved curiosity question ${id} is pending`);
        if (existingAnswered.status !== resolution) {
          throw new CuriosityQuestionResolutionConflictError(id, existingAnswered.status, resolution);
        }
        return { changed: false, record: existingAnswered };
      }

      const pending = this.readStorageRecord(normalized, 'pending', id, 'pending');
      if (!pending) throw new CuriosityQuestionNotFoundError(id);

      const record: CuriosityQuestionRecord = {
        ...pending,
        status: resolution,
        resolvedAt,
        ...(resolution === 'answered' ? { answeredAt: resolvedAt } : { skippedAt: resolvedAt }),
      };

      try {
        this.writeStorageExclusively(normalized, 'answered', id, record);
        const deleted = await storageClient.delete(this.storageRequest(normalized, 'pending', `${id}.json`));
        if (!deleted.success) {
          throw new Error(deleted.error || `Failed to remove pending curiosity question ${id}`);
        }
        return { changed: true, record };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const existing = this.readStorageRecord(normalized, 'answered', id, resolution);
        if (!existing) throw error;
        await storageClient.delete(this.storageRequest(normalized, 'pending', `${id}.json`));
        if (existing.status === 'pending') throw new Error(`Resolved curiosity question ${id} is pending`);
        if (existing.status !== resolution) {
          throw new CuriosityQuestionResolutionConflictError(id, existing.status, resolution);
        }
        return { changed: false, record: existing };
      }
    }

    const pendingPath = path.join(this.pendingDirectory(normalized), `${id}.json`);
    const answeredPath = path.join(this.answeredDirectory(normalized), `${id}.json`);

    if (await exists(answeredPath)) {
      const record = await this.readRecord(answeredPath, normalized, resolution);
      await fs.rm(pendingPath, { force: true });
      if (record.status === 'pending') throw new Error(`Resolved curiosity question ${id} is pending`);
      if (record.status !== resolution) {
        throw new CuriosityQuestionResolutionConflictError(id, record.status, resolution);
      }
      return { changed: false, record };
    }
    if (!(await exists(pendingPath))) throw new CuriosityQuestionNotFoundError(id);

    const pending = await this.readRecord(pendingPath, normalized, 'pending');
    const record: CuriosityQuestionRecord = {
      ...pending,
      status: resolution,
      resolvedAt,
      ...(resolution === 'answered' ? { answeredAt: resolvedAt } : { skippedAt: resolvedAt }),
    };
    try {
      await writeJsonExclusively(answeredPath, record);
      await fs.rm(pendingPath, { force: true });
      return { changed: true, record };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = await this.readRecord(answeredPath, normalized, resolution);
      await fs.rm(pendingPath, { force: true });
      if (existing.status === 'pending') throw new Error(`Resolved curiosity question ${id} is pending`);
      if (existing.status !== resolution) {
        throw new CuriosityQuestionResolutionConflictError(id, existing.status, resolution);
      }
      return { changed: false, record: existing };
    }
  }
}

export const curiosityQuestionStore = new CuriosityQuestionStore();

export async function expireStalePendingQuestions(
  username: string,
  options?: { maxPending?: number; maxAgeMs?: number; nowMs?: number },
): Promise<string[]> {
  return curiosityQuestionStore.expireStalePendingQuestions(username, options);
}

export type CuriosityQuestionSkipReason = 'disabled' | 'trust' | 'max-open' | 'no-memories';

const CURIOSITY_TRUST_LEVELS = [
  'observe',
  'suggest',
  'supervised_auto',
  'bounded_auto',
  'adaptive_auto',
] as const;

export function evaluateQuestionAdmission(input: {
  maxOpenQuestions: number;
  openQuestions: number;
  currentTrust: string;
  requiredTrust: string;
}): CuriosityQuestionSkipReason | null {
  if (!Number.isInteger(input.maxOpenQuestions) || input.maxOpenQuestions < 0) {
    throw new Error('maxOpenQuestions must be a non-negative integer');
  }
  if (!Number.isInteger(input.openQuestions) || input.openQuestions < 0) {
    throw new Error('openQuestions must be a non-negative integer');
  }
  if (input.maxOpenQuestions === 0) return 'disabled';
  const currentTrustIdx = CURIOSITY_TRUST_LEVELS.indexOf(
    input.currentTrust as typeof CURIOSITY_TRUST_LEVELS[number],
  );
  const requiredTrustIdx = CURIOSITY_TRUST_LEVELS.indexOf(
    input.requiredTrust as typeof CURIOSITY_TRUST_LEVELS[number],
  );
  if (currentTrustIdx < 0) throw new Error(`Unknown current trust level: ${input.currentTrust}`);
  if (requiredTrustIdx < 0) {
    throw new Error(`Unknown minimum curiosity trust level: ${input.requiredTrust}`);
  }
  if (currentTrustIdx < requiredTrustIdx) return 'trust';
  if (input.openQuestions >= input.maxOpenQuestions) return 'max-open';
  return null;
}
