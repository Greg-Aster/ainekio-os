import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { audit } from '../system/audit.js';
import { ENCRYPTED_EXTENSION } from '../security/encryption.js';
import { getProfilePaths } from '../storage/path-builder.js';
import { storageClient } from '../storage/storage-client.js';
import { loadTrustLevel } from '../tools/skills.js';
import { detectTerminalOnlineExposure } from '../terminal/trust-policy.js';
import { loadBufferForUser, type CanonicalBufferMode } from '../buffers/conversation-buffer.js';
import {
  buildSystemErrorTicketId,
  getPendingTechnicalTickets,
  getTicket,
  recordSystemError,
  type HelpTicket,
  type SystemErrorEvidence,
  type TicketPriority,
} from './index.js';

const execFileAsync = promisify(execFile);

interface CachedBufferErrors {
  statTarget: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  candidates: SystemErrorEvidence[];
}

const bufferErrorCache = new Map<string, CachedBufferErrors>();

const PRIORITY_ORDER: Record<TicketPriority, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

function readBufferErrorCandidates(username: string, mode: CanonicalBufferMode): SystemErrorEvidence[] {
  const storageRequest = {
    username,
    category: 'state' as const,
    relativePath: `conversation-buffer-${mode}.json`,
  };
  const resolved = storageClient.resolvePath(storageRequest);
  if (!resolved.success || !resolved.path) {
    return [];
  }
  const cacheKey = `${username}:${mode}:${resolved.path}`;
  if (!storageClient.exists(storageRequest)) {
    bufferErrorCache.delete(cacheKey);
    return [];
  }
  const encryptedPath = `${resolved.path}${ENCRYPTED_EXTENSION}`;
  const statTarget = fs.existsSync(encryptedPath) ? encryptedPath : resolved.path;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(statTarget);
  } catch {
    bufferErrorCache.delete(cacheKey);
    return [];
  }
  const cached = bufferErrorCache.get(cacheKey);
  if (
    cached
    && cached.statTarget === statTarget
    && cached.mtimeMs === stat.mtimeMs
    && cached.ctimeMs === stat.ctimeMs
    && cached.size === stat.size
    && cached.ino === stat.ino
  ) {
    return cached.candidates;
  }
  const candidates: SystemErrorEvidence[] = [];
  let messages;
  try {
    messages = loadBufferForUser(username, mode).messages;
  } catch {
    bufferErrorCache.delete(cacheKey);
    return [];
  }
  for (const entry of messages) {
    const meta = entry.meta ?? {};
    if (typeof meta.ticketId === 'string') continue;
    if (entry.role === 'user' && meta.severity !== 'error' && meta.type !== 'work_failure') continue;
    if (meta.severity !== 'error' && meta.type !== 'work_failure' && meta.success !== false) continue;
    const message = typeof meta.error === 'string' && meta.error ? meta.error : entry.content;
    if (!message) continue;
    candidates.push({
      source: String(meta.source || mode),
      eventId: String(meta.submissionId || meta.idempotencyKey || meta.taskId || `${mode}:${entry.timestamp}:${entry.content}`),
      message,
      occurredAt: new Date(entry.timestamp ?? Date.now()).toISOString(),
      executionId: typeof meta.relatedExecutionId === 'string' ? meta.relatedExecutionId : meta.executionId,
      taskId: meta.taskId,
      requestId: meta.requestId,
      sessionId: meta.sessionId,
      nodeId: meta.nodeId,
    });
  }
  bufferErrorCache.set(cacheKey, {
    statTarget,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    ino: stat.ino,
    candidates,
  });
  return candidates;
}

/** The status widget's YOLO step retains adaptive_auto as its server trust level. */
export function systemCodeReviewAuthorization(username: string) {
  const trustLevel = loadTrustLevel({ strict: false, username });
  const exposure = detectTerminalOnlineExposure();
  const approval = trustLevel === 'observe'
    ? 'observe_only'
    : (trustLevel === 'adaptive_auto' && !exposure.exposed ? 'auto_approve' : 'require_approval');
  return {
    trustLevel,
    approval,
    canRepair: approval === 'auto_approve',
    access: approval === 'auto_approve' ? 'repair' as const : 'read-only' as const,
    ...(exposure.exposed ? { onlineExposed: true, exposureSource: exposure.source } : {}),
  };
}

export function collectSystemReviewIssues(username: string, options?: { persist?: boolean }): HelpTicket[] {
  const persist = options?.persist !== false;
  const allCandidates: SystemErrorEvidence[] = [];
  for (const mode of ['system', 'conversation', 'terminal'] as const) {
    allCandidates.push(...readBufferErrorCandidates(username, mode));
  }
  if (persist) {
    for (const evidence of allCandidates) {
      recordSystemError(username, evidence);
    }
    return getPendingTechnicalTickets(username);
  }
  const pending = getPendingTechnicalTickets(username);
  const seenIds = new Set(pending.map(ticket => ticket.id));
  for (const evidence of allCandidates) {
    if (!evidence.source?.trim() || !evidence.eventId?.trim() || !evidence.message?.trim()
      || !Number.isFinite(Date.parse(evidence.occurredAt))) {
      continue;
    }
    const id = buildSystemErrorTicketId(evidence);
    if (seenIds.has(id) || getTicket(username, id)) continue;
    seenIds.add(id);
    pending.push({
      id,
      origin: 'system',
      createdAt: evidence.occurredAt,
      updatedAt: evidence.occurredAt,
      status: 'new',
      feedbackTargetType: evidence.taskId ? 'task' : 'conversation',
      feedbackTargetId: evidence.taskId || evidence.requestId || evidence.eventId,
      category: 'system_error',
      priority: 'medium',
      errorEvidence: { ...evidence },
      history: [{ timestamp: evidence.occurredAt, action: 'system_error_recorded', actor: 'system', details: { evidence } }],
    });
  }
  return pending.sort((a, b) => {
    const priorityDiff = PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
    if (priorityDiff !== 0) return priorityDiff;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });
}

// ============================================================================
// Immutable Judge Boundary, Secret Verification & Disposable Worktree Sandbox
// (ROBOT_BIBLE.md Contract #7 — Darwin Gödel Machine Immutable Judge / Student)
// ============================================================================

export const IMMUTABLE_ORACLE_PATHS = [
  'tests/qualification/',
  'scripts/check-architecture.ts',
  'scripts/maintained-source-policy.ts',
  'docs/technical/architecture-guardrail-baseline.json',
  'docs/technical/qualification-lock.json',
  'brain/training/environment-action-selector/specialist-evaluation.jsonl',
  'eval_tasks.json',
] as const;

export interface ImmutableOracleViolation {
  path: string;
  rule: string;
}

export interface ImmutableOracleBoundaryResult {
  allowed: boolean;
  violations: ImmutableOracleViolation[];
}

function normalizeRepoRelativePath(rawPath: string): string {
  const unix = rawPath.replace(/\\/g, '/').trim();
  if (!unix) return '';
  const withoutLeadingDot = unix.replace(/^(?:\.\/)+/, '');
  return path.posix.normalize(withoutLeadingDot);
}

/**
 * Enforces the Darwin Gödel Machine Immutable Judge boundary:
 * autonomous self-repair is strictly forbidden from modifying, deleting,
 * renaming, or creating files matching qualification gates, architecture
 * guardrails, or frozen benchmark definitions.
 */
export function verifyImmutableOracleBoundary(changedPaths: readonly string[]): ImmutableOracleBoundaryResult {
  const violations: ImmutableOracleViolation[] = [];
  const seen = new Set<string>();

  for (const rawPath of changedPaths) {
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
    const normalized = normalizeRepoRelativePath(rawPath);
    if (
      !normalized
      || normalized === '.'
      || normalized === '..'
      || normalized.startsWith('../')
      || path.posix.isAbsolute(normalized)
    ) {
      const key = `${rawPath}\0path-traversal-outside-workspace`;
      if (!seen.has(key)) {
        seen.add(key);
        violations.push({ path: rawPath, rule: 'path-traversal-outside-workspace' });
      }
      continue;
    }

    for (const rule of IMMUTABLE_ORACLE_PATHS) {
      let matched = false;
      if (rule.endsWith('/')) {
        const bare = rule.slice(0, -1);
        matched = normalized === bare || normalized.startsWith(rule);
      } else if (rule === 'eval_tasks.json') {
        matched = normalized === rule || path.posix.basename(normalized) === rule;
      } else {
        matched = normalized === rule;
      }
      if (matched) {
        const key = `${normalized}\0${rule}`;
        if (!seen.has(key)) {
          seen.add(key);
          violations.push({ path: normalized, rule });
        }
      }
    }
  }

  return {
    allowed: violations.length === 0,
    violations,
  };
}

interface SecretRule {
  name: string;
  pattern: RegExp;
  placeholder: string;
}

const SECRET_RULES: readonly SecretRule[] = [
  {
    name: 'private_key_block',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    placeholder: '<REDACTED_PRIVATE_KEY>',
  },
  {
    name: 'google_api_key',
    pattern: /AIzaSy[A-Za-z0-9_-]{30,}/g,
    placeholder: '<REDACTED_GOOGLE_API_KEY>',
  },
  {
    name: 'anthropic_api_key',
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
    placeholder: '<REDACTED_ANTHROPIC_KEY>',
  },
  {
    name: 'sk_api_key',
    pattern: /\bsk-(?:sp-)?[A-Za-z0-9._-]{20,}\b/g,
    placeholder: '<REDACTED_SK_API_KEY>',
  },
  {
    name: 'runpod_api_key',
    pattern: /\brpa_[A-Za-z0-9]{20,}\b/g,
    placeholder: '<REDACTED_RUNPOD_KEY>',
  },
  {
    name: 'huggingface_token',
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/g,
    placeholder: '<REDACTED_HF_TOKEN>',
  },
  {
    name: 'github_token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{25,})\b/g,
    placeholder: '<REDACTED_GITHUB_TOKEN>',
  },
  {
    name: 'jwt_token',
    pattern: /\beyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g,
    placeholder: '<REDACTED_JWT_TOKEN>',
  },
];

const URL_TOKEN_PATTERN = /([?&](?:token|api_key|apikey|access_token|secret)=)([A-Za-z0-9._~-]{24,})/g;
const ENV_SECRET_ASSIGN_PATTERN = /\b((?:[A-Z0-9_]*?(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|CLIENT_SECRET|RUNPOD_KEY|PRIVATE_KEY|OPERATOR_PASSWORD))\s*=\s*)(['"]?)([A-Za-z0-9._/+=-]{20,})\2/g;

export interface SecretFinding {
  rule: string;
  count: number;
}

export interface SecretVerificationResult {
  clean: boolean;
  findings: SecretFinding[];
}

/** Deterministically redacts known credential patterns for training harvest records. */
export function scrubSecretsText(text: string): string {
  if (!text) return text;
  let output = text;
  for (const rule of SECRET_RULES) {
    output = output.replace(rule.pattern, rule.placeholder);
  }
  output = output.replace(URL_TOKEN_PATTERN, (full, prefix: string, value: string) => {
    if (value.startsWith('<REDACTED')) return full;
    return `${prefix}<REDACTED_URL_TOKEN>`;
  });
  output = output.replace(ENV_SECRET_ASSIGN_PATTERN, (full, prefix: string, quote: string, value: string) => {
    if (value.startsWith('<REDACTED') || (value.toUpperCase() === value && value.includes('_'))) {
      return full;
    }
    return `${prefix}${quote}<REDACTED_ENV_SECRET>${quote}`;
  });
  return output;
}

/**
 * Fail-closed verification gate checking whether a patch (or text payload)
 * introduces any recognizable credential or private key.
 * For unified diffs, scans added (`+`) lines so patches removing secrets remain allowed.
 */
export function verifyNoSecretsInPatch(patchText: string): SecretVerificationResult {
  if (!patchText) return { clean: true, findings: [] };

  const isUnifiedDiff = /^@@ /m.test(patchText) && /^\+\+\+ /m.test(patchText);
  const scanTarget = isUnifiedDiff
    ? patchText
        .split(/\r?\n/)
        .filter(line => line.startsWith('+') && !line.startsWith('+++'))
        .map(line => line.slice(1))
        .join('\n')
    : patchText;

  const findings: SecretFinding[] = [];
  for (const rule of SECRET_RULES) {
    const matches = scanTarget.match(rule.pattern);
    if (matches && matches.length > 0) {
      findings.push({ rule: rule.name, count: matches.length });
    }
  }
  const urlMatches = [...scanTarget.matchAll(URL_TOKEN_PATTERN)]
    .filter(match => !match[2].startsWith('<REDACTED'));
  if (urlMatches.length > 0) {
    findings.push({ rule: 'url_query_token', count: urlMatches.length });
  }

  return {
    clean: findings.length === 0,
    findings,
  };
}

const WORKSPACE_NODE_MODULES_PATHS = [
  'node_modules',
  'packages/core/node_modules',
  'packages/cli/node_modules',
  'packages/agent-runtime/node_modules',
  'brain/node_modules',
  'apps/site/node_modules',
  'apps/react-native/node_modules',
] as const;

const worktreeLinkedNodeModules = new Map<string, string[]>();

function sanitizeExecutionToken(executionId: string): string {
  const cleaned = executionId.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return cleaned || 'code-review';
}

function linkWorktreeNodeModules(repoRoot: string, worktreePath: string): string[] {
  const linkedRelPaths: string[] = [];
  const realRepoRoot = fs.realpathSync(repoRoot);

  for (const rel of WORKSPACE_NODE_MODULES_PATHS) {
    const srcDir = path.join(repoRoot, rel);
    const dstDir = path.join(worktreePath, rel);
    if (!fs.existsSync(srcDir) || fs.existsSync(dstDir) || !fs.existsSync(path.dirname(dstDir))) {
      continue;
    }

    const scopedSrc = path.join(srcDir, '@metahuman');
    if (!fs.existsSync(scopedSrc)) {
      fs.symlinkSync(srcDir, dstDir, 'dir');
      linkedRelPaths.push(rel);
      continue;
    }

    // Create a shallow directory of symlinks so `@metahuman/*` workspace packages
    // resolve inside the disposable worktree rather than back to the main repo.
    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir)) {
      if (entry === '@metahuman') continue;
      fs.symlinkSync(path.join(srcDir, entry), path.join(dstDir, entry));
    }
    const scopedDst = path.join(dstDir, '@metahuman');
    fs.mkdirSync(scopedDst, { recursive: true });
    for (const pkgName of fs.readdirSync(scopedSrc)) {
      const originalEntry = path.join(scopedSrc, pkgName);
      let targetPath = originalEntry;
      try {
        const realTarget = fs.realpathSync(originalEntry);
        const relFromRepo = path.relative(realRepoRoot, realTarget);
        if (relFromRepo && !relFromRepo.startsWith('..') && !path.isAbsolute(relFromRepo)) {
          const worktreeTarget = path.join(worktreePath, relFromRepo);
          if (fs.existsSync(worktreeTarget)) {
            targetPath = worktreeTarget;
          }
        }
      } catch {
        // Keep original target if realpath fails
      }
      fs.symlinkSync(targetPath, path.join(scopedDst, pkgName));
    }
    linkedRelPaths.push(rel);
  }

  worktreeLinkedNodeModules.set(worktreePath, linkedRelPaths);
  return linkedRelPaths;
}

function unlinkWorktreeNodeModules(worktreePath: string, linkedRelPaths: readonly string[]): void {
  for (const rel of linkedRelPaths) {
    const dstDir = path.join(worktreePath, rel);
    try {
      const stat = fs.lstatSync(dstDir);
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(dstDir);
      } else if (stat.isDirectory()) {
        fs.rmSync(dstDir, { recursive: true, force: true });
      }
    } catch {
      // Already removed
    }
  }
  worktreeLinkedNodeModules.delete(worktreePath);
}

async function runGit(repoOrWorktree: string, args: string[], signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync('git', ['-C', repoOrWorktree, ...args], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    signal,
  });
  return { stdout: result.stdout, stderr: result.stderr };
}

async function runGitWithStdin(
  repoOrWorktree: string,
  args: string[],
  stdinText: string,
  signal?: AbortSignal,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', repoOrWorktree, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      signal,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
    child.stdin.end(stdinText, 'utf8');
  });
}

/**
 * Executes `fn` inside a disposable detached-HEAD `git worktree` rooted under `os.tmpdir()`.
 * Symlinks workspace `node_modules` (with `@metahuman/*` pointed at the worktree) for fast
 * local verification, and guarantees full removal + `git worktree prune` in `finally`.
 */
export async function withDisposableCodeReviewWorktree<T>(
  repoRoot: string,
  executionId: string,
  fn: (worktreePath: string) => Promise<T>,
): Promise<T> {
  const resolvedRepo = path.resolve(repoRoot);
  await runGit(resolvedRepo, ['rev-parse', '--is-inside-work-tree']);

  const safeId = sanitizeExecutionToken(executionId);
  const tempParent = fs.mkdtempSync(path.join(os.tmpdir(), `mh-code-review-wt-${safeId}-`));
  fs.chmodSync(tempParent, 0o700);
  const worktreePath = path.join(tempParent, 'worktree');
  let createdWorktree = false;
  let linkedNodeModules: string[] = [];

  try {
    await runGit(resolvedRepo, ['worktree', 'add', '--detach', worktreePath, 'HEAD']);
    createdWorktree = true;
    linkedNodeModules = linkWorktreeNodeModules(resolvedRepo, worktreePath);
    return await fn(worktreePath);
  } finally {
    if (linkedNodeModules.length > 0) {
      unlinkWorktreeNodeModules(worktreePath, linkedNodeModules);
    } else {
      worktreeLinkedNodeModules.delete(worktreePath);
    }
    if (createdWorktree) {
      await runGit(resolvedRepo, ['worktree', 'remove', '--force', worktreePath]).catch(() => {});
    }
    try {
      fs.rmSync(tempParent, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best-effort cleanup
    }
    await runGit(resolvedRepo, ['worktree', 'prune']).catch(() => {});
  }
}

export interface CodeReviewVerificationGate {
  name: string;
  command: string;
  args: string[];
}

export interface CodeReviewGateResult {
  name: string;
  command: string;
  exitCode: number;
  passed: boolean;
  durationMs: number;
  outputTail: string;
}

export const DEFAULT_CODE_REVIEW_VERIFICATION_GATES: readonly CodeReviewVerificationGate[] = [
  { name: 'audit-check', command: './bin/audit', args: ['check'] },
  { name: 'validate-graphs', command: 'pnpm', args: ['validate:graphs'] },
  { name: 'test-qualification', command: 'pnpm', args: ['test:qualification'] },
];

export interface WorktreeRepairVerificationInput {
  repoRoot: string;
  worktreePath: string;
  executionId: string;
  username: string;
  issueIds?: string[];
  request?: string;
  agentOutput?: string;
  provider?: string;
  model?: string;
  verificationGates?: readonly CodeReviewVerificationGate[];
  signal?: AbortSignal;
}

export interface WorktreeRepairVerificationResult {
  hasChanges: boolean;
  allowed: boolean;
  rejected: boolean;
  rejectionStage?: 'immutable_oracle' | 'verification_gate' | 'secret_scan';
  rejectionReason?: string;
  changedFiles: string[];
  oracleViolations?: ImmutableOracleViolation[];
  secretFindings?: SecretFinding[];
  gateResults: CodeReviewGateResult[];
  applied: boolean;
  patchSavedForCleanApply: boolean;
  patchPath?: string;
  harvestedEpisodePath?: string;
}

function parseGitStatusPorcelainZ(raw: string, ignoredPrefixes: readonly string[]): string[] {
  if (!raw) return [];
  const tokens = raw.split('\0');
  const changed = new Set<string>();
  const isIgnoredNodeModule = (rel: string): boolean => {
    const clean = normalizeRepoRelativePath(rel).replace(/\/+$/, '');
    return ignoredPrefixes.some(prefix => clean === prefix || clean.startsWith(`${prefix}/`));
  };

  for (let index = 0; index < tokens.length; index++) {
    const entry = tokens[index];
    if (!entry || entry.length < 4) continue;
    const statusX = entry[0];
    const statusY = entry[1];
    const firstPath = entry.slice(3);
    const isRenameOrCopy = statusX === 'R' || statusX === 'C' || statusY === 'R' || statusY === 'C';

    if (firstPath && !isIgnoredNodeModule(firstPath)) {
      changed.add(firstPath);
    }
    if (isRenameOrCopy && index + 1 < tokens.length) {
      const secondPath = tokens[++index];
      if (secondPath && !isIgnoredNodeModule(secondPath)) {
        changed.add(secondPath);
      }
    }
  }

  return [...changed].sort();
}

async function runVerificationGate(
  worktreePath: string,
  gate: CodeReviewVerificationGate,
  signal?: AbortSignal,
): Promise<CodeReviewGateResult> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(gate.command, gate.args, {
      cwd: worktreePath,
      env: { ...process.env, METAHUMAN_ROOT: worktreePath },
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
    });
    let output = '';
    const append = (chunk: string) => {
      output = (output + chunk).slice(-8192);
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.once('error', error => {
      if (signal?.aborted) {
        reject(error);
        return;
      }
      resolve({
        name: gate.name,
        command: [gate.command, ...gate.args].join(' '),
        exitCode: 127,
        passed: false,
        durationMs: Date.now() - started,
        outputTail: error.message,
      });
    });
    child.once('close', code => {
      const exitCode = code ?? 1;
      resolve({
        name: gate.name,
        command: [gate.command, ...gate.args].join(' '),
        exitCode,
        passed: exitCode === 0,
        durationMs: Date.now() - started,
        outputTail: output.trim().slice(-2000),
      });
    });
  });
}

/**
 * Inspects edits produced inside a disposable code-review worktree, enforces the
 * Immutable Oracle Boundary, runs mandatory objective verification gates inside
 * the worktree, fails closed on introduced secrets, cleanly applies the verified
 * patch (or saves a clean patch artifact if `repoRoot` has conflicting dirty edits),
 * and harvests a secret-scrubbed verified coding episode to
 * `profiles/<username>/memory/training/coding/verified-episodes.jsonl`.
 */
export async function verifyAndHarvestWorktreeRepair(
  input: WorktreeRepairVerificationInput,
): Promise<WorktreeRepairVerificationResult> {
  const resolvedRepo = path.resolve(input.repoRoot);
  const resolvedWorktree = path.resolve(input.worktreePath);
  const linkedNodeModules = worktreeLinkedNodeModules.get(resolvedWorktree)
    ?? worktreeLinkedNodeModules.get(input.worktreePath)
    ?? [];

  const statusResult = await runGit(resolvedWorktree, ['status', '--porcelain=v1', '-z', '-uall'], input.signal);
  const changedFiles = parseGitStatusPorcelainZ(statusResult.stdout, linkedNodeModules);
  if (changedFiles.length === 0) {
    return {
      hasChanges: false,
      allowed: true,
      rejected: false,
      changedFiles: [],
      gateResults: [],
      applied: false,
      patchSavedForCleanApply: false,
    };
  }

  // (a) Immutable Judge Boundary check
  const boundary = verifyImmutableOracleBoundary(changedFiles);
  if (!boundary.allowed) {
    const summary = boundary.violations.map(v => `${v.path} (${v.rule})`).join(', ');
    const reason = `Immutable oracle boundary violation: ${summary}`;
    audit({
      level: 'error',
      category: 'security',
      event: 'code_review_immutable_oracle_violation',
      actor: input.username,
      details: {
        executionId: input.executionId,
        issueIds: input.issueIds ?? [],
        violations: boundary.violations,
      },
    });
    return {
      hasChanges: true,
      allowed: false,
      rejected: true,
      rejectionStage: 'immutable_oracle',
      rejectionReason: reason,
      changedFiles,
      oracleViolations: boundary.violations,
      gateResults: [],
      applied: false,
      patchSavedForCleanApply: false,
    };
  }

  // (b) Mandatory Objective Verification Gates inside the disposable worktree
  const gates = input.verificationGates ?? DEFAULT_CODE_REVIEW_VERIFICATION_GATES;
  const gateResults: CodeReviewGateResult[] = [];
  for (const gate of gates) {
    input.signal?.throwIfAborted();
    const gateResult = await runVerificationGate(resolvedWorktree, gate, input.signal);
    gateResults.push(gateResult);
    if (!gateResult.passed) {
      const reason = `Verification gate '${gateResult.name}' (${gateResult.command}) failed with exit code ${gateResult.exitCode}`;
      audit({
        level: 'warn',
        category: 'action',
        event: 'code_review_verification_gate_failed',
        actor: input.username,
        details: {
          executionId: input.executionId,
          issueIds: input.issueIds ?? [],
          gate: gateResult.name,
          exitCode: gateResult.exitCode,
          changedFiles,
        },
      });
      return {
        hasChanges: true,
        allowed: false,
        rejected: true,
        rejectionStage: 'verification_gate',
        rejectionReason: reason,
        changedFiles,
        gateResults,
        applied: false,
        patchSavedForCleanApply: false,
      };
    }
  }

  // Build unified patch from the disposable worktree (covers edits, deletions, renames, and new files)
  await runGit(resolvedWorktree, ['add', '--all', '--', ...changedFiles], input.signal);
  const diffResult = await runGit(resolvedWorktree, ['diff', '--cached', '--binary', 'HEAD'], input.signal);
  const patchText = diffResult.stdout;
  if (!patchText.trim()) {
    return {
      hasChanges: false,
      allowed: true,
      rejected: false,
      changedFiles: [],
      gateResults,
      applied: false,
      patchSavedForCleanApply: false,
    };
  }

  // (c) Deterministic fail-closed secret verification
  const secretCheck = verifyNoSecretsInPatch(patchText);
  if (!secretCheck.clean) {
    const summary = secretCheck.findings.map(f => `${f.rule} (${f.count})`).join(', ');
    const reason = `Secret leak detected in repair patch: ${summary}`;
    audit({
      level: 'error',
      category: 'security',
      event: 'code_review_secret_leak_rejected',
      actor: input.username,
      details: {
        executionId: input.executionId,
        issueIds: input.issueIds ?? [],
        findings: secretCheck.findings,
        changedFiles,
      },
    });
    return {
      hasChanges: true,
      allowed: false,
      rejected: true,
      rejectionStage: 'secret_scan',
      rejectionReason: reason,
      changedFiles,
      secretFindings: secretCheck.findings,
      gateResults,
      applied: false,
      patchSavedForCleanApply: false,
    };
  }

  // (d) Cleanly apply patch to repoRoot or save patch artifact if dirty working tree conflicts
  const profilePaths = getProfilePaths(input.username);
  const safeId = sanitizeExecutionToken(input.executionId);
  let applied = false;
  let patchSavedForCleanApply = false;
  let patchPath: string | undefined;

  const checkApply = await runGitWithStdin(resolvedRepo, ['apply', '--check', '-'], patchText, input.signal);
  if (checkApply.exitCode === 0) {
    const applyRes = await runGitWithStdin(resolvedRepo, ['apply', '-'], patchText, input.signal);
    if (applyRes.exitCode !== 0) {
      throw new Error(`git apply failed after passing --check: ${applyRes.stderr.trim()}`);
    }
    applied = true;
  } else {
    const patchesDir = path.join(profilePaths.out, 'code-review-patches');
    fs.mkdirSync(patchesDir, { recursive: true, mode: 0o700 });
    patchPath = path.join(patchesDir, `${safeId}.patch`);
    fs.writeFileSync(patchPath, patchText, { encoding: 'utf8', mode: 0o600 });
    patchSavedForCleanApply = true;
  }

  // Harvest secret-scrubbed verified episode for nightly Coding LoRA consolidation
  const episodeDir = path.join(profilePaths.memory, 'training', 'coding');
  const episodePath = path.join(episodeDir, 'verified-episodes.jsonl');
  const episodeRecord = {
    schemaVersion: 1,
    recordedAt: new Date().toISOString(),
    executionId: input.executionId,
    username: input.username,
    issueIds: input.issueIds ?? [],
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.model ? { model: input.model } : {}),
    changedFiles,
    applied,
    patchSavedForCleanApply,
    ...(patchPath ? { patchPath } : {}),
    gates: gateResults.map(g => ({
      name: g.name,
      command: g.command,
      passed: g.passed,
      durationMs: g.durationMs,
    })),
    request: scrubSecretsText(input.request ?? ''),
    report: scrubSecretsText(input.agentOutput ?? ''),
    patch: scrubSecretsText(patchText),
  };
  const serializedLine = `${JSON.stringify(episodeRecord)}\n`;
  const postScrubCheck = verifyNoSecretsInPatch(serializedLine);
  if (!postScrubCheck.clean) {
    throw new Error(`Post-scrub secret verification failed before episode harvest: ${postScrubCheck.findings.map(f => f.rule).join(', ')}`);
  }
  fs.mkdirSync(episodeDir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(episodePath, serializedLine, { encoding: 'utf8', mode: 0o600 });

  audit({
    level: 'info',
    category: 'action',
    event: 'code_review_repair_verified',
    actor: input.username,
    details: {
      executionId: input.executionId,
      issueIds: input.issueIds ?? [],
      changedFiles,
      applied,
      patchSavedForCleanApply,
      ...(patchPath ? { patchPath } : {}),
      harvestedEpisodePath: episodePath,
    },
  });

  return {
    hasChanges: true,
    allowed: true,
    rejected: false,
    changedFiles,
    gateResults,
    applied,
    patchSavedForCleanApply,
    ...(patchPath ? { patchPath } : {}),
    harvestedEpisodePath: episodePath,
  };
}
