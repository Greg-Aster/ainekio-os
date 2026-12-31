import fs from 'node:fs';
import path from 'node:path';
import { timestamp } from '../storage/paths.js';
import { systemPaths } from '../storage/path-builder.js';
import { getUserContext } from '../storage/context.js';
import { eventBus } from '../infrastructure/event-bus/index.js';
import { readLoggingConfig, updateLoggingConfig } from './logger.js';

const LOG_PREFIX = '[audit]';
const AUDIT_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const REDACTED_VALUE = '[REDACTED]';
const SENSITIVE_KEY_EXACT = /^(?:password|passwd|secret|apikey|api_key|api-key|token|accesstoken|access_token|access-token|refreshtoken|refresh_token|refresh-token|authtoken|auth_token|auth-token|idtoken|id_token|id-token|bearertoken|bearer_token|bearer-token|sessiontoken|session_token|session-token|servicetoken|service_token|service-token|adaptertoken|adapter_token|adapter-token|clientsecret|client_secret|client-secret|privatekey|private_key|private-key|authorization|cookie|set-cookie|set_cookie|mh_session|mh-session|x-api-key|x-auth-token|x-event-bus-token|x-terminal-token)$/i;

function isSensitiveAuditKey(key: string): boolean {
  if (SENSITIVE_KEY_EXACT.test(key)) return true;
  const lower = key.toLowerCase();
  if (
    lower.endsWith('password')
    || lower.endsWith('passwd')
    || lower.endsWith('secret')
    || lower.endsWith('apikey')
    || lower.endsWith('api_key')
    || lower.endsWith('api-key')
  ) {
    return true;
  }
  if (
    (lower.endsWith('token') || lower.endsWith('_token') || lower.endsWith('-token'))
    && !lower.includes('count')
    && !lower.includes('limit')
    && !lower.includes('max')
    && !lower.includes('budget')
  ) {
    return true;
  }
  return false;
}

function redactSensitiveValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map(item => redactSensitiveValue(item, seen));
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return { name: value.name, message: value.message };
  const result: Record<string, unknown> = {};
  for (const [key, entryVal] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveAuditKey(key)) {
      if (entryVal === undefined || entryVal === null) {
        result[key] = entryVal;
      } else if (typeof entryVal === 'string' && entryVal.startsWith(REDACTED_VALUE)) {
        result[key] = entryVal;
      } else {
        result[key] = REDACTED_VALUE;
      }
    } else {
      result[key] = redactSensitiveValue(entryVal, seen);
    }
  }
  return result;
}

function ensureAuditDirectory(): string {
  const auditDir = path.join(systemPaths.logs, 'audit');
  fs.mkdirSync(auditDir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(auditDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Audit directory is not a regular directory: ${auditDir}`);
  }
  fs.chmodSync(auditDir, 0o700);
  return auditDir;
}

function resolveAuditLogPath(date: string): string {
  if (typeof date !== 'string' || !AUDIT_DATE_PATTERN.test(date)) {
    throw new Error(`Invalid audit date: ${String(date)}`);
  }
  const auditDir = path.resolve(systemPaths.logs, 'audit');
  const filename = path.resolve(auditDir, `${date}.ndjson`);
  if (!filename.startsWith(auditDir + path.sep)) {
    throw new Error(`Invalid audit date path: ${date}`);
  }
  return filename;
}

/** Durable structured activity history. The event bus transports live copies. */
// Existing isolated owner tests can disable their own process without changing installation settings.
let enabledOverride: boolean | undefined;
export function setAuditEnabled(enabled: boolean): void { enabledOverride = enabled; }
export function isAuditEnabled(): boolean { return enabledOverride ?? getAuditSettings().enabled; }
export function getAuditSettings() { return readLoggingConfig().audit; }
export function configureAudit(settings: Partial<ReturnType<typeof getAuditSettings>>): void {
  updateLoggingConfig({ audit: { ...getAuditSettings(), ...settings } });
  enabledOverride = undefined;
}

/**
 * Purge audit logs older than retention period
 */
export function purgeOldAuditLogs(dryRun = false): { removed: number; spaceReclaimed: number } {
  const auditDir = path.join(systemPaths.logs, 'audit');
  const result = { removed: 0, spaceReclaimed: 0 };
  if (!fs.existsSync(auditDir)) return result;
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - getAuditSettings().retentionDays);
  const cutoffDate = cutoff.toISOString().slice(0, 10);
  for (const file of fs.readdirSync(auditDir)) {
    const dated = /^(\d{4}-\d{2}-\d{2})\.ndjson(?:\.gz)?$/.exec(file);
    if (!dated || dated[1] >= cutoffDate) continue;
    const filename = path.join(auditDir, file);
    try {
      const stat = fs.lstatSync(filename);
      if (!stat.isFile()) continue;
      if (!dryRun) fs.unlinkSync(filename);
      result.removed++;
      result.spaceReclaimed += stat.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return result;
}

export interface AuditEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'critical' | 'debug';
  category: 'system' | 'decision' | 'action' | 'security' | 'data' | 'agent' | 'data_change';
  event?: string; // Event type/name (optional - can use message or action instead)
  details?: any;
  actor?: string; // 'human' | 'system' | 'agent' or specific agent/service name or username
  userId?: string; // Track which user performed the action
  action?: string; // Action being performed (for detailed audit trails)
  message?: string; // Human-readable message
  metadata?: Record<string, any>; // Additional metadata
}

/**
 * Write an audit entry to the audit log
 *
 * Automatically includes userId from current context if available.
 * One installation log retains the attributed records from every process.
 */
export function audit(entry: Omit<AuditEntry, 'timestamp'>): void {
  try {
    if (!isAuditEnabled()) return;
    // Get current user context (if any)
    const ctx = getUserContext();

    const sanitizedDetails = entry.details !== undefined
      ? redactSensitiveValue(entry.details)
      : undefined;
    const sanitizedMetadata = entry.metadata !== undefined
      ? redactSensitiveValue(entry.metadata) as Record<string, any>
      : undefined;

    const fullEntry: AuditEntry = {
      timestamp: timestamp(),
      ...entry,
      ...(sanitizedDetails !== undefined ? { details: sanitizedDetails } : {}),
      ...(sanitizedMetadata !== undefined ? { metadata: sanitizedMetadata } : {}),
      // Auto-include userId if not explicitly provided and context exists
      userId: entry.userId ?? ctx?.userId,
    };

    const date = new Date().toISOString().slice(0, 10);
    // Use system-level audit logs for comprehensive tracking
    const auditDir = ensureAuditDirectory();
    const logFile = path.join(auditDir, `${date}.ndjson`);

    try {
      const existingStat = fs.lstatSync(logFile);
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        throw new Error(`Refusing to append to non-regular audit file: ${logFile}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const fd = fs.openSync(logFile, 'a', 0o600);
    try {
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, JSON.stringify(fullEntry) + '\n', 'utf8');
    } finally {
      fs.closeSync(fd);
    }

    // Publish to event bus for unified debugging
    eventBus.emit('audit', `audit.${entry.category}`, {
      ...fullEntry,
    }, {
      level: fullEntry.level === 'critical' ? 'error' : fullEntry.level,
      userId: fullEntry.userId,
      sessionId: ctx?.activeProfile,
    });
  } catch (error) {
    // Log to console but don't throw - audit failures shouldn't break operations
    // Console capture can itself call audit; report write failure directly without recursing.
    process.stderr.write(`${LOG_PREFIX} Failed to write audit entry: ${String(error)}\n`);
  }
}

interface AuditSummary {
  total: number;
  byLevel: Record<string, number>;
  byCategory: Record<string, number>;
}

export interface AuditQuery {
  date: string;
  limit?: number;
  before?: number;
  category?: string;
  level?: string;
  match?: (entry: AuditEntry) => boolean;
  summary?: boolean;
  signal?: AbortSignal;
}

function parseAuditLine(lineBuffer: Buffer, date: string, offset: number): AuditEntry | null {
  const text = lineBuffer.toString('utf8').trim();
  if (!text) return null;
  try {
    return JSON.parse(text) as AuditEntry;
  } catch (error) {
    process.stderr.write(
      `${LOG_PREFIX} Skipping corrupt audit line in ${date}.ndjson at offset ${offset}: ${(error as Error).message}\n`,
    );
    return null;
  }
}

/** Reverse byte traversal keeps complete records and stable page cursors across appends. */
function* auditRecords(date: string, before?: number): Generator<{ entry: AuditEntry; offset: number }> {
  const filename = resolveAuditLogPath(date);
  let fd: number;
  try { fd = fs.openSync(filename, 'r'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  let validLines = 0;
  let corruptLines = 0;
  try {
    let position = Math.min(before ?? Infinity, fs.fstatSync(fd).size);
    let remainderChunks: Buffer[] = [];
    while (position > 0) {
      const start = Math.max(0, position - 64 * 1024);
      const chunk = Buffer.allocUnsafe(position - start);
      const read = fs.readSync(fd, chunk, 0, chunk.length, start);
      if (read !== chunk.length) throw new Error('Audit file changed while reading');
      let end = chunk.length;
      for (let i = chunk.length - 1; i >= 0; i--) {
        if (chunk[i] !== 10) continue;
        const hasSegment = i + 1 < end || remainderChunks.length > 0;
        if (hasSegment) {
          const lineBuffer = remainderChunks.length === 0
            ? chunk.subarray(i + 1, end)
            : Buffer.concat(
                i + 1 < end
                  ? [chunk.subarray(i + 1, end), ...remainderChunks.reverse()]
                  : remainderChunks.reverse(),
              );
          remainderChunks = [];
          const offset = start + i + 1;
          const rawText = lineBuffer.toString('utf8').trim();
          if (rawText) {
            const parsed = parseAuditLine(lineBuffer, date, offset);
            if (parsed) {
              validLines++;
              yield { entry: parsed, offset };
            } else {
              corruptLines++;
            }
          }
        }
        end = i;
      }
      if (end > 0) {
        remainderChunks.push(chunk.subarray(0, end));
      }
      position = start;
    }
    if (remainderChunks.length > 0) {
      const lineBuffer = remainderChunks.length === 1
        ? remainderChunks[0]
        : Buffer.concat(remainderChunks.reverse());
      const rawText = lineBuffer.toString('utf8').trim();
      if (rawText) {
        const parsed = parseAuditLine(lineBuffer, date, 0);
        if (parsed) {
          validLines++;
          yield { entry: parsed, offset: 0 };
        } else {
          corruptLines++;
        }
      }
    }
    if (validLines === 0 && corruptLines > 0) {
      throw new Error(`Audit log ${date}.ndjson is damaged and contains no valid entries`);
    }
  } finally { fs.closeSync(fd); }
}

/** One reader for viewer, agent diagnostics, training events and security summaries. */
export function queryAuditLog(query: AuditQuery) {
  query.signal?.throwIfAborted();
  resolveAuditLogPath(query.date);
  const entries: AuditEntry[] = [];
  const summary: AuditSummary = { total: 0, byLevel: {}, byCategory: {} };
  let matched = 0;
  let nextCursor: number | null | undefined = query.limit === 0 ? undefined : null;
  let lastOffset = 0;
  if (query.limit === 0 && !query.summary) {
    return { date: query.date, entries, nextCursor: undefined };
  }
  for (const { entry, offset } of auditRecords(query.date, query.before)) {
    query.signal?.throwIfAborted();
    summary.total++;
    summary.byLevel[entry.level] = (summary.byLevel[entry.level] || 0) + 1;
    summary.byCategory[entry.category] = (summary.byCategory[entry.category] || 0) + 1;
    if (query.category && entry.category !== query.category || query.level && entry.level !== query.level
      || query.match && !query.match(entry)) continue;
    matched++;
    if (query.limit === undefined || entries.length < query.limit) {
      entries.push(entry);
      lastOffset = offset;
    } else {
      if (entries.length > 0 && nextCursor === null) {
        nextCursor = lastOffset;
      }
      if (!query.summary) break;
    }
  }
  return { date: query.date, entries, nextCursor, ...(query.summary ? { summary, matched } : {}) };
}

/**
 * Helper: Log an action execution
 */
export function auditAction(action: {
  skill: string;
  inputs: any;
  success: boolean;
  output?: any;
  error?: string;
}): void {
  audit({
    level: action.success ? 'info' : 'warn',
    category: 'action',
    event: 'skill_executed',
    details: action,
    actor: 'system',
  });
}

/**
 * Helper: Log a security event
 */
export function auditSecurity(event: {
  type: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  description: string;
  details?: any;
}): void {
  const levelMap = {
    low: 'info' as const,
    medium: 'warn' as const,
    high: 'error' as const,
    critical: 'critical' as const,
  };

  audit({
    level: levelMap[event.severity],
    category: 'security',
    event: event.type,
    details: { description: event.description, ...event.details },
    actor: 'system',
  });
}

/**
 * Helper: Log data changes
 */
export function auditDataChange(change: {
  type: 'create' | 'update' | 'delete';
  resource: string;
  path: string;
  actor: string; // 'human' | 'system' | 'agent' or specific agent/service name
  details?: any;
}): void {
  audit({
    level: 'info',
    category: 'data',
    event: `data_${change.type}`,
    details: {
      resource: change.resource,
      path: change.path,
      ...change.details,
    },
    actor: change.actor,
  });
}
