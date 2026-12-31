import { createHash } from 'node:crypto';

import { audit } from '../../system/audit.js';
import { loadCuriosityConfig, type CuriosityConfig } from '../../settings/config.js';
import {
  curiosityQuestionStore,
  evaluateQuestionAdmission,
  type CuriosityQuestionRecord,
} from '../../curiosity/curiosity-questions.js';
import type { CuriosityMemorySample } from '../../curiosity/curiosity-memory-sampling.js';
import { loadTrustLevel } from '../../tools/skills.js';
import { storageClient } from '../../storage/storage-client.js';
import { defineNode, type NodeDefinition, type NodeExecutionContext } from '../types.js';
import { sanitizeCompanionThoughtOutput } from './inner-curiosity-memory-context.js';
import { throwIfNodeAborted } from '../execution-helpers.js';

const RECEIPT_SCHEMA_VERSION = 1;
const MAX_RECEIPTS = 768;
const MAX_EXECUTION_ID_CHARS = 400;

type InnerCuriositySkipReason = 'disabled' | 'no-memories' | 'invalid-output';

type InnerCuriosityOutcome =
  | {
    status: 'generated';
    username: string;
    executionId: string;
    deduplicated: boolean;
    memoriesConsidered: number;
    searchResults: number;
    followOn?: InnerCuriosityFollowOnReceipt;
  }
  | {
    status: 'skipped';
    username: string;
    executionId: string;
    reason: InnerCuriositySkipReason;
  };

interface InnerCuriosityExecutionIdentity {
  username: string;
  executionId: string;
  idempotencyKey: string;
  timestamp: string;
}

interface InnerCuriosityFollowOnReceipt {
  admitted: boolean;
  skipped: boolean;
  reason?: string;
  taskId?: string;
  probability?: number;
  roll?: number;
}

interface InnerCuriosityReceiptBase extends InnerCuriosityExecutionIdentity {
  schemaVersion: typeof RECEIPT_SCHEMA_VERSION;
  kind: 'inner-curiosity-execution';
  question: string;
  answer: string;
  innerDialogue: string;
  sourceMemoryIds: string[];
  searchResultIds: string[];
  sampling: CuriosityMemorySample['diagnostics'];
  preparedAt: string;
}

interface PreparedInnerCuriosityReceipt extends InnerCuriosityReceiptBase {
  status: 'prepared';
}

interface CompletedInnerCuriosityReceipt extends InnerCuriosityReceiptBase {
  status: 'completed';
  completedAt: string;
  /** Absent only on receipts written before graph-owned follow-on observability. */
  followOn?: InnerCuriosityFollowOnReceipt;
}

export type InnerCuriosityReceipt = PreparedInnerCuriosityReceipt | CompletedInnerCuriosityReceipt;

export interface InnerCuriosityStateDependencies {
  loadConfig: (username: string) => CuriosityConfig;
  loadReceipt: (username: string, idempotencyKey: string) => InnerCuriosityReceipt | null;
  getQuestion?: (username: string, id: string) => Promise<CuriosityQuestionRecord | null>;
  countPendingQuestions?: (username: string) => Promise<number>;
  loadTrust?: () => string;
}

export interface InnerCuriosityPrepareDependencies {
  saveReceipt: (receipt: InnerCuriosityReceipt) => void | Promise<void>;
  now: () => Date;
}

export interface InnerCuriosityCompleteDependencies extends InnerCuriosityPrepareDependencies {
  auditGenerated: (receipt: CompletedInnerCuriosityReceipt, deduplicated: boolean) => void;
}
function requiredString(value: unknown, label: string, maximum = Number.POSITIVE_INFINITY): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must not be empty`);
  const text = value.trim();
  if (text.length > maximum) throw new Error(`${label} must not exceed ${maximum} characters`);
  return text;
}

function validTimestamp(value: unknown, label: string): string {
  const text = requiredString(value, label);
  if (Number.isNaN(Date.parse(text))) throw new Error(`${label} must be a valid date`);
  return new Date(text).toISOString();
}

function usernameFromContext(context: NodeExecutionContext): string {
  const username = typeof context.username === 'string'
    ? context.username.trim()
    : typeof context.userId === 'string'
      ? context.userId.trim()
      : '';
  if (!username || username === 'anonymous') {
    throw new Error('Inner Curiosity graph requires an authenticated username');
  }
  return username;
}

function executionIdentity(context: NodeExecutionContext): InnerCuriosityExecutionIdentity {
  const username = usernameFromContext(context);
  const executionId = requiredString(
    context.executionId,
    'Inner Curiosity executionId',
    MAX_EXECUTION_ID_CHARS,
  );
  const idempotencyKey = `inner-curiosity:${username}:${executionId}`;
  if (context.idempotencyKey !== undefined && context.idempotencyKey !== idempotencyKey) {
    throw new Error('Inner Curiosity graph idempotency identity does not match its execution');
  }
  return {
    username,
    executionId,
    idempotencyKey,
    timestamp: validTimestamp(context.executionTimestamp, 'Inner Curiosity executionTimestamp'),
  };
}

function receiptRelativePath(idempotencyKey: string): string {
  const digest = createHash('sha256').update(idempotencyKey).digest('hex');
  return `${digest}.json`;
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`Invalid Inner Curiosity receipt ${field}`);
  }
  return value.map(item => String(item).trim());
}

function parseSamplingDiagnostics(value: unknown): CuriosityMemorySample['diagnostics'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid Inner Curiosity receipt sampling diagnostics');
  }
  const record = value as Record<string, unknown>;
  const fields = [
    'filesConsidered',
    'filesRead',
    'skippedMalformed',
    'skippedOversize',
    'skippedGenerated',
    'skippedEmpty',
  ] as const;
  for (const field of fields) {
    if (!Number.isSafeInteger(record[field]) || Number(record[field]) < 0) {
      throw new Error(`Invalid Inner Curiosity receipt sampling.${field}`);
    }
  }
  return {
    filesConsidered: Number(record.filesConsidered),
    filesRead: Number(record.filesRead),
    skippedMalformed: Number(record.skippedMalformed),
    skippedOversize: Number(record.skippedOversize),
    skippedGenerated: Number(record.skippedGenerated),
    skippedEmpty: Number(record.skippedEmpty),
  };
}

function parseFollowOn(value: unknown): InnerCuriosityFollowOnReceipt | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid Inner Curiosity receipt followOn');
  }
  const record = value as Record<string, unknown>;
  if (typeof record.admitted !== 'boolean' || typeof record.skipped !== 'boolean') {
    throw new Error('Invalid Inner Curiosity receipt followOn decision');
  }
  if (record.admitted === record.skipped) {
    throw new Error('Invalid Inner Curiosity receipt followOn state');
  }
  const optionalNumber = (field: 'probability' | 'roll'): number | undefined => {
    if (record[field] === undefined) return undefined;
    if (typeof record[field] !== 'number' || !Number.isFinite(record[field])) {
      throw new Error(`Invalid Inner Curiosity receipt followOn.${field}`);
    }
    return record[field];
  };
  const probability = optionalNumber('probability');
  const roll = optionalNumber('roll');
  return {
    admitted: record.admitted,
    skipped: record.skipped,
    ...(typeof record.reason === 'string' && record.reason.trim() ? { reason: record.reason.trim() } : {}),
    ...(typeof record.taskId === 'string' && record.taskId.trim() ? { taskId: record.taskId.trim() } : {}),
    ...(probability !== undefined ? { probability } : {}),
    ...(roll !== undefined ? { roll } : {}),
  };
}

function parseReceipt(value: unknown): InnerCuriosityReceipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid Inner Curiosity receipt object');
  }
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== RECEIPT_SCHEMA_VERSION || record.kind !== 'inner-curiosity-execution') {
    throw new Error('Unsupported Inner Curiosity receipt schema');
  }
  if (record.status !== 'prepared' && record.status !== 'completed') {
    throw new Error('Invalid Inner Curiosity receipt status');
  }
  const common = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    kind: 'inner-curiosity-execution',
    executionId: requiredString(record.executionId, 'Invalid Inner Curiosity receipt executionId'),
    idempotencyKey: requiredString(record.idempotencyKey, 'Invalid Inner Curiosity receipt idempotencyKey'),
    username: requiredString(record.username, 'Invalid Inner Curiosity receipt username'),
    timestamp: validTimestamp(record.timestamp, 'Invalid Inner Curiosity receipt timestamp'),
    question: requiredString(record.question, 'Invalid Inner Curiosity receipt question'),
    answer: requiredString(record.answer, 'Invalid Inner Curiosity receipt answer'),
    innerDialogue: requiredString(record.innerDialogue, 'Invalid Inner Curiosity receipt innerDialogue'),
    sourceMemoryIds: requireStringArray(record.sourceMemoryIds, 'sourceMemoryIds'),
    searchResultIds: requireStringArray(record.searchResultIds, 'searchResultIds'),
    sampling: parseSamplingDiagnostics(record.sampling),
    preparedAt: validTimestamp(record.preparedAt, 'Invalid Inner Curiosity receipt preparedAt'),
  } satisfies InnerCuriosityReceiptBase;
  if (record.status === 'prepared') return { ...common, status: 'prepared' };
  const followOn = parseFollowOn(record.followOn);
  return {
    ...common,
    status: 'completed',
    completedAt: validTimestamp(record.completedAt, 'Invalid Inner Curiosity receipt completedAt'),
    ...(followOn ? { followOn } : {}),
  };
}

function loadReceipt(username: string, idempotencyKey: string): InnerCuriosityReceipt | null {
  const read = storageClient.readSync({
    username,
    category: 'state',
    subcategory: 'inner-curiosity',
    relativePath: receiptRelativePath(idempotencyKey),
    encoding: 'utf8',
  });
  if (!read.success) {
    if (read.error?.startsWith('File not found:')) return null;
    throw new Error(read.error || 'Cannot read Inner Curiosity receipt');
  }
  const raw = typeof read.data === 'string' ? read.data : read.data?.toString('utf8') ?? '';
  const receipt = parseReceipt(JSON.parse(raw));
  if (receipt.username !== username || receipt.idempotencyKey !== idempotencyKey) {
    throw new Error('Inner Curiosity receipt identity does not match the requested execution');
  }
  return receipt;
}

async function pruneReceipts(username: string): Promise<void> {
  const listed = await storageClient.list({
    username,
    category: 'state',
    subcategory: 'inner-curiosity',
  });
  if (!listed.success) return;
  const filenames = (listed.files ?? []).filter(name => name.endsWith('.json'));
  if (filenames.length <= MAX_RECEIPTS) return;

  const entries: Array<{ name: string; sortMs: number; completed: boolean }> = [];
  for (const name of filenames) {
    const read = storageClient.readSync({
      username,
      category: 'state',
      subcategory: 'inner-curiosity',
      relativePath: name,
      encoding: 'utf8',
    });
    if (!read.success) continue;
    try {
      const raw = typeof read.data === 'string' ? read.data : read.data?.toString('utf8') ?? '';
      const parsed = parseReceipt(JSON.parse(raw));
      const timestamp = parsed.status === 'completed' ? parsed.completedAt : parsed.preparedAt;
      const sortMs = Date.parse(timestamp);
      entries.push({
        name,
        sortMs: Number.isFinite(sortMs) ? sortMs : (read.mtimeMs ?? 0),
        completed: parsed.status === 'completed',
      });
    } catch {
      continue;
    }
  }
  entries.sort((left, right) => left.sortMs - right.sortMs);
  let excess = entries.length - MAX_RECEIPTS;
  for (const entry of entries) {
    if (excess <= 0) break;
    if (!entry.completed) continue;
    const deleted = await storageClient.delete({
      username,
      category: 'state',
      subcategory: 'inner-curiosity',
      relativePath: entry.name,
    });
    if (deleted.success) {
      excess -= 1;
    }
  }
}

async function saveReceipt(receipt: InnerCuriosityReceipt): Promise<void> {
  const write = storageClient.writeSync({
    username: receipt.username,
    category: 'state',
    subcategory: 'inner-curiosity',
    relativePath: receiptRelativePath(receipt.idempotencyKey),
    data: `${JSON.stringify(receipt, null, 2)}\n`,
    encoding: 'utf8',
    mode: 0o600,
  });
  if (!write.success) {
    throw new Error(write.error || 'Failed to persist Inner Curiosity receipt');
  }
  if (receipt.status === 'completed') await pruneReceipts(receipt.username);
}

function auditGenerated(receipt: CompletedInnerCuriosityReceipt, deduplicated: boolean): void {
  audit({
    category: 'action',
    level: 'info',
    event: 'inner_question_generated',
    actor: 'inner-curiosity',
    details: {
      questionLength: receipt.question.length,
      answerLength: receipt.answer.length,
      sourceMemoryCount: receipt.sourceMemoryIds.length,
      searchResultCount: receipt.searchResultIds.length,
      executionId: receipt.executionId,
      deduplicated,
      username: receipt.username,
      followOn: receipt.followOn,
    },
  });
}

const DEFAULT_STATE_DEPENDENCIES: InnerCuriosityStateDependencies = {
  loadConfig: loadCuriosityConfig,
  loadReceipt,
};

const DEFAULT_PREPARE_DEPENDENCIES: InnerCuriosityPrepareDependencies = {
  saveReceipt,
  now: () => new Date(),
};

const DEFAULT_COMPLETE_DEPENDENCIES: InnerCuriosityCompleteDependencies = {
  ...DEFAULT_PREPARE_DEPENDENCIES,
  auditGenerated,
};

type CuriosityGraphMode = 'outward' | 'inner' | 'research';

function resolveCuriosityMode(context: NodeExecutionContext): CuriosityGraphMode {
  if (
    context.curiosityMode === 'outward'
    || context.curiosityMode === 'inner'
    || context.curiosityMode === 'research'
  ) {
    return context.curiosityMode;
  }
  if (context.curiosityResearchInput !== undefined) return 'research';
  if (
    context.executionId !== undefined
    || context.executionTimestamp !== undefined
    || (typeof context.idempotencyKey === 'string' && context.idempotencyKey.startsWith('inner-curiosity:'))
  ) {
    return 'inner';
  }
  return 'outward';
}

export async function executeInnerCuriosityState(
  _inputs: Record<string, unknown>,
  context: NodeExecutionContext,
  _properties: Record<string, unknown> = {},
  dependencies: InnerCuriosityStateDependencies = DEFAULT_STATE_DEPENDENCIES,
): Promise<Record<string, unknown>> {
  throwIfNodeAborted(context, 'Inner Curiosity execution cancelled');
  const mode = resolveCuriosityMode(context);
  if (mode === 'outward') {
    const username = usernameFromContext(context);
    const stableQuestionId = typeof context.curiosityQuestionId === 'string' && context.curiosityQuestionId.trim()
      ? context.curiosityQuestionId.trim()
      : undefined;
    const getQuestion = dependencies.getQuestion ?? ((u, id) => curiosityQuestionStore.get(u, id));
    const countPending = dependencies.countPendingQuestions ?? (u => curiosityQuestionStore.countPending(u));
    const readTrust = dependencies.loadTrust ?? (() => loadTrustLevel({ strict: true, username }));

    const existingQuestion = stableQuestionId
      ? await getQuestion(username, stableQuestionId)
      : null;
    if (!dependencies.countPendingQuestions) {
      await curiosityQuestionStore.expireAgeStalePendingQuestions(username);
    }
    const openQuestions = await countPending(username);
    if (existingQuestion && existingQuestion.status !== 'pending') {
      return {
        mode,
        status: 'completed',
        outcome: {
          status: 'generated',
          questionId: existingQuestion.id,
          memoriesConsidered: existingQuestion.seedMemories.length,
          openQuestionsBefore: openQuestions,
        },
        shouldSample: false,
        shouldGenerate: false,
        shouldGenerateOutward: false,
        shouldResearch: false,
        deduplicated: true,
      };
    }

    const config = dependencies.loadConfig(username);
    if (config.maxOpenQuestions === 0) {
      return {
        mode,
        status: 'skipped',
        reason: 'disabled',
        outcome: { status: 'skipped', reason: 'disabled', openQuestionsBefore: openQuestions },
        shouldSample: false,
        shouldGenerate: false,
        shouldGenerateOutward: false,
        shouldResearch: false,
        deduplicated: false,
      };
    }

    const trust = readTrust();
    const skipReason = evaluateQuestionAdmission({
      maxOpenQuestions: config.maxOpenQuestions,
      openQuestions: existingQuestion?.status === 'pending'
        ? Math.max(0, openQuestions - 1)
        : openQuestions,
      currentTrust: trust,
      requiredTrust: config.minTrustLevel,
    });
    if (skipReason) {
      return {
        mode,
        status: 'skipped',
        reason: skipReason,
        outcome: { status: 'skipped', reason: skipReason, openQuestionsBefore: openQuestions },
        shouldSample: false,
        shouldGenerate: false,
        shouldGenerateOutward: false,
        shouldResearch: false,
        deduplicated: false,
      };
    }

    return {
      mode,
      status: 'outward',
      outcome: {
        openQuestionsBefore: openQuestions,
        existingSeedCount: existingQuestion?.seedMemories.length ?? 0,
        trust,
      },
      shouldSample: true,
      shouldGenerate: false,
      shouldGenerateOutward: true,
      shouldResearch: false,
      deduplicated: false,
    };
  }
  if (mode === 'research') {
    usernameFromContext(context);
    return {
      mode,
      status: 'research',
      shouldSample: false,
      shouldGenerate: false,
      shouldGenerateOutward: false,
      shouldResearch: true,
      deduplicated: false,
    };
  }

  const execution = executionIdentity(context);
  const existing = dependencies.loadReceipt(execution.username, execution.idempotencyKey);
  if (existing) {
    const requestedTimestamp = context.requestedExecutionTimestamp === undefined
      ? undefined
      : validTimestamp(
        context.requestedExecutionTimestamp,
        'Inner Curiosity requestedExecutionTimestamp',
      );
    if (
      existing.executionId !== execution.executionId
      || (requestedTimestamp !== undefined && existing.timestamp !== requestedTimestamp)
    ) {
      throw new Error('Inner Curiosity execution identity conflicts with its durable receipt');
    }
    if (existing.status === 'completed') {
      const outcome: InnerCuriosityOutcome = {
        status: 'generated',
        username: execution.username,
        executionId: execution.executionId,
        deduplicated: true,
        memoriesConsidered: existing.sourceMemoryIds.length,
        searchResults: existing.searchResultIds.length,
        ...(existing.followOn ? { followOn: existing.followOn } : {}),
      };
      return {
        mode,
        status: 'completed',
        execution,
        outcome,
        shouldSample: false,
        shouldGenerate: false,
        shouldGenerateOutward: false,
        shouldResearch: false,
      };
    }
    return {
      mode,
      status: 'prepared',
      execution,
      prepared: existing,
      shouldSample: false,
      shouldGenerate: false,
      shouldGenerateOutward: false,
      shouldResearch: false,
      deduplicated: true,
    };
  }

  const config = dependencies.loadConfig(execution.username);
  if (config.innerQuestionMode === 'off') {
    const outcome: InnerCuriosityOutcome = {
      status: 'skipped',
      username: execution.username,
      executionId: execution.executionId,
      reason: 'disabled',
    };
    return {
      mode,
      status: 'skipped',
      execution,
      outcome,
      reason: 'disabled',
      shouldSample: false,
      shouldGenerate: false,
      shouldGenerateOutward: false,
      shouldResearch: false,
    };
  }
  if (config.innerQuestionMode !== 'local') {
    throw new Error(`Unsupported Inner Curiosity mode: ${String(config.innerQuestionMode)}`);
  }
  return {
    mode,
    status: 'new',
    execution,
    shouldSample: true,
    shouldGenerate: true,
    shouldGenerateOutward: false,
    shouldResearch: false,
    deduplicated: false,
  };
}

function requiredExecution(value: unknown): InnerCuriosityExecutionIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Inner Curiosity preparation requires execution identity');
  }
  const record = value as Record<string, unknown>;
  return {
    username: requiredString(record.username, 'Inner Curiosity execution username'),
    executionId: requiredString(record.executionId, 'Inner Curiosity executionId', MAX_EXECUTION_ID_CHARS),
    idempotencyKey: requiredString(record.idempotencyKey, 'Inner Curiosity idempotencyKey'),
    timestamp: validTimestamp(record.timestamp, 'Inner Curiosity execution timestamp'),
  };
}

function idsFromRecords(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${label} item ${index + 1} must be an object`);
    }
    const record = item as Record<string, unknown>;
    return requiredString(record.id ?? record.__memoryId, `${label} item ${index + 1} id`);
  });
}

function buildInnerCuriosityEntry(prepared: PreparedInnerCuriosityReceipt): Record<string, unknown> {
  return {
    role: 'reflection',
    content: prepared.innerDialogue,
    timestamp: prepared.timestamp,
    meta: {
      type: 'inner_question',
      source: 'agent',
      dialogueSource: 'inner-curiosity',
      displayColor: '#8b5cf6',
      tags: ['inner-curiosity', 'self-directed-question', 'inner'],
      idempotencyKey: prepared.idempotencyKey,
      skipDedup: true,
      innerCuriosity: {
        question: prepared.question,
        answer: prepared.answer,
        sourceMemoryIds: prepared.sourceMemoryIds,
        searchResultIds: prepared.searchResultIds,
      },
    },
  };
}

export async function executeInnerCuriosityPrepare(
  inputs: Record<string, unknown>,
  context: NodeExecutionContext,
  _properties: Record<string, unknown> = {},
  dependencies: InnerCuriosityPrepareDependencies = DEFAULT_PREPARE_DEPENDENCIES,
): Promise<Record<string, unknown>> {
  throwIfNodeAborted(context, 'Inner Curiosity execution cancelled');
  if (inputs.prepared !== undefined) {
    const prepared = requiredPreparedReceipt(inputs.prepared);
    return {
      prepared,
      text: prepared.innerDialogue,
      entry: buildInnerCuriosityEntry(prepared),
      deduplicated: true,
    };
  }
  const execution = inputs.execution !== undefined
    ? requiredExecution(inputs.execution)
    : executionIdentity(context);
  const rawQuestion = requiredString(inputs.question, 'Inner Curiosity question', 1_500);
  const rawAnswer = requiredString(inputs.answer, 'Inner Curiosity answer', 10_000);
  const cleanQuestion = sanitizeCompanionThoughtOutput(rawQuestion);
  const cleanAnswer = sanitizeCompanionThoughtOutput(rawAnswer);
  if (!cleanQuestion.valid) {
    throw new Error(`Inner Curiosity question failed output hygiene (${cleanQuestion.flag}): ${cleanQuestion.reason}`);
  }
  if (!cleanAnswer.valid) {
    throw new Error(`Inner Curiosity answer failed output hygiene (${cleanAnswer.flag}): ${cleanAnswer.reason}`);
  }
  const question = cleanQuestion.text;
  const answer = cleanAnswer.text;
  const prepared: PreparedInnerCuriosityReceipt = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    kind: 'inner-curiosity-execution',
    status: 'prepared',
    ...execution,
    question,
    answer,
    innerDialogue: `🤔 ${question}\n\n💭 ${answer}`,
    sourceMemoryIds: idsFromRecords(inputs.memories, 'Inner Curiosity memories'),
    searchResultIds: idsFromRecords(inputs.searchResults, 'Inner Curiosity search results'),
    sampling: parseSamplingDiagnostics(inputs.sampling),
    preparedAt: dependencies.now().toISOString(),
  };
  await dependencies.saveReceipt(prepared);
  throwIfNodeAborted(context, 'Inner Curiosity execution cancelled');
  return {
    prepared,
    text: prepared.innerDialogue,
    entry: buildInnerCuriosityEntry(prepared),
    deduplicated: false,
  };
}

function requiredPreparedReceipt(value: unknown): PreparedInnerCuriosityReceipt {
  const parsed = parseReceipt(value);
  if (parsed.status !== 'prepared') throw new Error('Inner Curiosity requires a prepared receipt');
  return parsed;
}

export async function executeInnerCuriosityNoMemories(
  inputs: Record<string, unknown>,
  context: NodeExecutionContext,
): Promise<Record<string, unknown>> {
  throwIfNodeAborted(context, 'Inner Curiosity execution cancelled');
  const execution = requiredExecution(inputs.execution);
  if (inputs.memoryCount !== 0) {
    throw new Error('Inner Curiosity no-memory branch requires an exact zero memory count');
  }
  const outcome: InnerCuriosityOutcome = {
    status: 'skipped',
    username: execution.username,
    executionId: execution.executionId,
    reason: 'no-memories',
  };
  return { ...outcome, outcome };
}

function optionalFiniteNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} must be finite`);
  return value;
}

export async function executeInnerCuriosityComplete(
  inputs: Record<string, unknown>,
  context: NodeExecutionContext,
  _properties: Record<string, unknown> = {},
  dependencies: InnerCuriosityCompleteDependencies = DEFAULT_COMPLETE_DEPENDENCIES,
): Promise<Record<string, unknown>> {
  throwIfNodeAborted(context, 'Inner Curiosity execution cancelled');
  if (inputs.prepared === undefined && inputs.skipReason === 'invalid-output') {
    const execution = inputs.execution !== undefined
      ? requiredExecution(inputs.execution)
      : executionIdentity(context);
    const outcome: InnerCuriosityOutcome = {
      status: 'skipped',
      username: execution.username,
      executionId: execution.executionId,
      reason: 'invalid-output',
    };
    return { ...outcome, outcome };
  }
  if (inputs.prepared === undefined && inputs.memoryCount === 0) {
    const execution = inputs.execution !== undefined
      ? requiredExecution(inputs.execution)
      : executionIdentity(context);
    return executeInnerCuriosityNoMemories({ execution, memoryCount: 0 }, context);
  }
  const prepared = requiredPreparedReceipt(inputs.prepared);
  if (inputs.bufferPersisted !== true || inputs.bufferSavedCount !== 1) {
    throw new Error('Inner Curiosity buffer did not durably admit exactly one result');
  }
  if (inputs.memorySaved !== true || inputs.memorySavedCount !== 1) {
    throw new Error('Inner Curiosity memory saver did not durably capture exactly one result');
  }
  const followOnInput = inputs.followOn && typeof inputs.followOn === 'object' && !Array.isArray(inputs.followOn)
    ? inputs.followOn as Record<string, unknown>
    : null;
  const admitted = (followOnInput ? followOnInput.admitted : inputs.followOnAdmitted) === true;
  const skipped = (followOnInput ? followOnInput.skipped : inputs.followOnSkipped) === true;
  if (admitted === skipped) throw new Error('Inner Curiosity follow-on returned an invalid admission state');
  const rawReason = followOnInput ? followOnInput.reason : inputs.followOnReason;
  const rawTaskId = followOnInput ? followOnInput.taskId : inputs.followOnTaskId;
  const rawProbability = followOnInput ? followOnInput.probability : inputs.followOnProbability;
  const rawRoll = followOnInput ? followOnInput.roll : inputs.followOnRoll;
  const probability = optionalFiniteNumber(rawProbability, 'Inner Curiosity follow-on probability');
  const roll = optionalFiniteNumber(rawRoll, 'Inner Curiosity follow-on roll');
  const followOn: InnerCuriosityFollowOnReceipt = {
    admitted,
    skipped,
    ...(typeof rawReason === 'string' && rawReason.trim()
      ? { reason: rawReason.trim() }
      : {}),
    ...(typeof rawTaskId === 'string' && rawTaskId.trim()
      ? { taskId: rawTaskId.trim() }
      : {}),
    ...(probability !== undefined ? { probability } : {}),
    ...(roll !== undefined ? { roll } : {}),
  };
  const completed: CompletedInnerCuriosityReceipt = {
    ...prepared,
    status: 'completed',
    completedAt: dependencies.now().toISOString(),
    followOn,
  };
  await dependencies.saveReceipt(completed);
  const deduplicated = inputs.deduplicated === true;
  dependencies.auditGenerated(completed, deduplicated);
  const outcome: InnerCuriosityOutcome = {
    status: 'generated',
    username: completed.username,
    executionId: completed.executionId,
    deduplicated,
    memoriesConsidered: completed.sourceMemoryIds.length,
    searchResults: completed.searchResultIds.length,
    followOn,
  };
  return { ...outcome, outcome, receipt: completed };
}

export const InnerCuriosityStateNode: NodeDefinition = defineNode({
  id: 'inner_curiosity_state',
  name: 'Curiosity Mode & Retry State',
  category: 'curiosity',
  inputs: [],
  outputs: [
    { name: 'mode', type: 'string' },
    { name: 'status', type: 'string' },
    { name: 'execution', type: 'object', optional: true },
    { name: 'outcome', type: 'object', optional: true },
    { name: 'prepared', type: 'object', optional: true },
    { name: 'shouldSample', type: 'boolean' },
    { name: 'shouldGenerate', type: 'boolean' },
    { name: 'shouldGenerateOutward', type: 'boolean' },
    { name: 'shouldResearch', type: 'boolean' },
    { name: 'deduplicated', type: 'boolean', optional: true },
    { name: 'reason', type: 'string', optional: true },
  ],
  properties: {},
  description: 'Resolves curiosity mode (outward, inner, or research), execution identity, configuration, and durable retry state.',
  execute: executeInnerCuriosityState,
});

export const InnerCuriosityPrepareNode: NodeDefinition = defineNode({
  id: 'inner_curiosity_prepare',
  name: 'Prepare Inner Curiosity Result',
  category: 'curiosity',
  inputs: [
    { name: 'execution', type: 'object', optional: true },
    { name: 'prepared', type: 'object', optional: true },
    { name: 'question', type: 'string', optional: true },
    { name: 'answer', type: 'string', optional: true },
    { name: 'memories', type: 'array', optional: true },
    { name: 'searchResults', type: 'array', optional: true },
    { name: 'sampling', type: 'object', optional: true },
  ],
  outputs: [
    { name: 'prepared', type: 'object' },
    { name: 'text', type: 'string' },
    { name: 'entry', type: 'message' },
    { name: 'deduplicated', type: 'boolean' },
  ],
  properties: {},
  description: 'Durably checkpoints the exact generated question and answer (or reuses a prepared retry) and builds its private inner-dialogue entry.',
  execute: executeInnerCuriosityPrepare,
});

export const InnerCuriosityCompleteNode: NodeDefinition = defineNode({
  id: 'inner_curiosity_complete',
  name: 'Complete Inner Curiosity',
  category: 'curiosity',
  inputs: [
    { name: 'execution', type: 'object', optional: true },
    { name: 'memoryCount', type: 'number', optional: true },
    { name: 'skipReason', type: 'string', optional: true, description: 'Upstream output-hygiene skip reason when generation was blocked' },
    { name: 'prepared', type: 'object', optional: true },
    { name: 'deduplicated', type: 'boolean', optional: true },
    { name: 'bufferPersisted', type: 'boolean', optional: true },
    { name: 'bufferSavedCount', type: 'number', optional: true },
    { name: 'memorySaved', type: 'boolean', optional: true },
    { name: 'memorySavedCount', type: 'number', optional: true },
    { name: 'followOn', type: 'object', optional: true },
    { name: 'followOnAdmitted', type: 'boolean', optional: true },
    { name: 'followOnSkipped', type: 'boolean', optional: true },
    { name: 'followOnReason', type: 'string', optional: true },
    { name: 'followOnTaskId', type: 'string', optional: true },
    { name: 'followOnProbability', type: 'number', optional: true },
    { name: 'followOnRoll', type: 'number', optional: true },
  ],
  outputs: [
    { name: 'status', type: 'string' },
    { name: 'username', type: 'string' },
    { name: 'executionId', type: 'string' },
    { name: 'deduplicated', type: 'boolean' },
    { name: 'memoriesConsidered', type: 'number' },
    { name: 'searchResults', type: 'number' },
    { name: 'followOn', type: 'object' },
    { name: 'outcome', type: 'object' },
    { name: 'receipt', type: 'object' },
  ],
  properties: {},
  description: 'Validates buffer, memory, and follow-on results before marking the execution durably complete.',
  execute: executeInnerCuriosityComplete,
});
