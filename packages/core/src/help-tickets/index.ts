/**
 * Help Ticket System
 *
 * Manages help tickets created from negative user feedback.
 * Integrates with Lizard Brain for periodic review.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { ENCRYPTED_EXTENSION, isProfileEncrypted, isProfileUnlocked } from '../encryption.js';
import { isProfileLockedError } from '../profile-sync.js';
import { storageClient } from '../storage-client.js';
import { generateId } from '../paths.js';
import { audit } from '../audit.js';
import type {
  HelpTicket,
  TicketStatus,
  TicketCategory,
  TicketPriority,
  TicketSummary,
  TicketHistoryEntry,
  HelpTicketTriggerResult,
  SystemErrorEvidence,
} from './types.js';

export * from './types.js';

const TICKETS_DIR = 'help-tickets';
const TICKET_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_CACHED_TICKET_DIRS = 32;
const MAX_CACHED_TICKETS_PER_DIR = 500;

interface CachedTicketFile {
  statPath: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  ticket: HelpTicket | null;
}

interface CachedTicketDir {
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  filenames: string[];
  files: Map<string, CachedTicketFile>;
}

const ticketDirCache = new Map<string, CachedTicketDir>();

function validateTicketId(ticketId: string): string {
  if (typeof ticketId !== 'string' || !TICKET_ID_PATTERN.test(ticketId)) {
    throw new Error('Invalid ticket ID');
  }
  return ticketId;
}

function ticketStorageRequest(username: string, relativePath?: string) {
  return {
    username,
    category: 'state' as const,
    subcategory: TICKETS_DIR,
    ...(relativePath ? { relativePath } : {}),
  };
}

function getProfileLockReason(username: string): string | null {
  const status = storageClient.status(username);
  if (!status.available && status.error && isProfileLockedError(new Error(status.error))) {
    return status.error;
  }
  const resolved = storageClient.resolveProfileRoot(username);
  if (!resolved.success && resolved.error && isProfileLockedError(new Error(resolved.error))) {
    return resolved.error;
  }
  if (
    resolved.success
    && resolved.profileRoot
    && isProfileEncrypted(resolved.profileRoot)
    && !isProfileUnlocked(resolved.profileRoot)
  ) {
    return 'Profile is locked. Please unlock with your encryption password.';
  }
  return null;
}

function setBoundedFileCache(
  entry: CachedTicketDir,
  filename: string,
  value: CachedTicketFile,
): void {
  if (entry.files.has(filename)) {
    entry.files.delete(filename);
  }
  entry.files.set(filename, value);
  while (entry.files.size > MAX_CACHED_TICKETS_PER_DIR) {
    const oldest = entry.files.keys().next().value;
    if (oldest === undefined) break;
    entry.files.delete(oldest);
  }
}

function getOrCreateDirCache(dir: string): CachedTicketDir {
  let entry = ticketDirCache.get(dir);
  if (entry) {
    ticketDirCache.delete(dir);
    ticketDirCache.set(dir, entry);
    return entry;
  }
  entry = { mtimeMs: -1, ctimeMs: -1, ino: -1, filenames: [], files: new Map() };
  ticketDirCache.set(dir, entry);
  while (ticketDirCache.size > MAX_CACHED_TICKET_DIRS) {
    const oldest = ticketDirCache.keys().next().value;
    if (oldest === undefined) break;
    ticketDirCache.delete(oldest);
  }
  return entry;
}

function resolveStatPath(dir: string, filename: string): string {
  const plainPath = path.join(dir, filename);
  const encryptedPath = `${plainPath}${ENCRYPTED_EXTENSION}`;
  return fs.existsSync(encryptedPath) ? encryptedPath : plainPath;
}

function cacheWrittenTicket(dir: string, filename: string, writtenPath: string, ticket: HelpTicket): void {
  try {
    const fileStat = fs.statSync(writtenPath);
    const entry = getOrCreateDirCache(dir);
    setBoundedFileCache(entry, filename, {
      statPath: writtenPath,
      mtimeMs: fileStat.mtimeMs,
      ctimeMs: fileStat.ctimeMs,
      size: fileStat.size,
      ino: fileStat.ino,
      ticket: structuredClone(ticket),
    });
    if (!entry.filenames.includes(filename)) {
      entry.mtimeMs = -1;
    }
  } catch {
    ticketDirCache.delete(dir);
  }
}

function readCachedTicketFile(
  username: string,
  dir: string,
  filename: string,
  entry: CachedTicketDir,
): HelpTicket | null {
  const statPath = resolveStatPath(dir, filename);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(statPath);
  } catch {
    entry.files.delete(filename);
    return null;
  }
  const cached = entry.files.get(filename);
  if (
    cached
    && cached.statPath === statPath
    && cached.mtimeMs === stat.mtimeMs
    && cached.ctimeMs === stat.ctimeMs
    && cached.size === stat.size
    && cached.ino === stat.ino
  ) {
    return cached.ticket;
  }

  const read = storageClient.readSync({
    ...ticketStorageRequest(username, filename),
    encoding: 'utf8',
  });
  if (!read.success) {
    if (read.error && isProfileLockedError(new Error(read.error))) {
      ticketDirCache.delete(dir);
      throw new Error(read.error);
    }
    entry.files.delete(filename);
    return null;
  }

  let parsed: HelpTicket | null = null;
  try {
    const raw = typeof read.data === 'string' ? read.data : read.data?.toString('utf8');
    parsed = raw ? JSON.parse(raw) as HelpTicket : null;
  } catch {
    parsed = null;
  }

  setBoundedFileCache(entry, filename, {
    statPath,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    ino: stat.ino,
    ticket: parsed,
  });
  return parsed;
}

function writeTicketRecord(username: string, ticket: HelpTicket): void {
  const id = validateTicketId(ticket.id);
  const filename = `${id}.json`;
  const written = storageClient.writeSync({
    ...ticketStorageRequest(username, filename),
    data: JSON.stringify(ticket, null, 2),
    encoding: 'utf8',
    mode: 0o600,
  });
  if (!written.success || !written.path) {
    throw new Error(written.error || `Failed to save help ticket ${id}`);
  }
  const dir = path.dirname(written.path);
  cacheWrittenTicket(dir, filename, written.path, ticket);
}

export function buildSystemErrorTicketId(evidence: Pick<SystemErrorEvidence, 'source' | 'eventId'>): string {
  return `ticket-${createHash('sha256').update(JSON.stringify([evidence.source, evidence.eventId])).digest('hex')}`;
}

/**
 * Create a new help ticket from negative feedback
 */
export function createHelpTicket(
  username: string,
  feedbackComment: string | undefined,
  feedbackTargetType: 'conversation' | 'task' | 'memory',
  feedbackTargetId?: string,
): HelpTicket {
  const id = validateTicketId(generateId('ticket'));
  const now = new Date().toISOString();

  const ticket: HelpTicket = {
    id,
    createdAt: now,
    updatedAt: now,
    status: 'new',
    origin: 'feedback',
    feedbackRating: -1,
    feedbackComment,
    feedbackTargetType,
    feedbackTargetId,
    priority: 'medium',  // Default, may be updated during analysis
    history: [{
      timestamp: now,
      action: 'created',
      actor: 'user',
      details: {
        comment: feedbackComment,
        targetType: feedbackTargetType,
        targetId: feedbackTargetId,
      },
    }],
  };

  writeTicketRecord(username, ticket);

  audit({
    category: 'action',
    level: 'info',
    event: 'help_ticket_created',
    actor: username,
    details: {
      ticketId: id,
      targetType: feedbackTargetType,
      hasComment: !!feedbackComment,
    },
  });

  return ticket;
}

/** A source event is one issue occurrence; delivery replay preserves its identity. */
export function recordSystemError(username: string, evidence: SystemErrorEvidence): HelpTicket {
  if (!evidence.source?.trim() || !evidence.eventId?.trim() || !evidence.message?.trim()
    || !Number.isFinite(Date.parse(evidence.occurredAt))) {
    throw new Error('System error evidence requires a source, event identity, message and timestamp');
  }
  const id = validateTicketId(buildSystemErrorTicketId(evidence));
  const previous = getTicket(username, id);
  if (previous) return previous;
  const now = new Date().toISOString();
  const ticket: HelpTicket = {
    id, origin: 'system', createdAt: now, updatedAt: now, status: 'new',
    feedbackTargetType: evidence.taskId ? 'task' : 'conversation',
    feedbackTargetId: evidence.taskId || evidence.requestId || evidence.eventId,
    category: 'system_error', priority: 'medium', errorEvidence: { ...evidence },
    history: [{ timestamp: now, action: 'system_error_recorded', actor: 'system', details: { evidence } }],
  };
  writeTicketRecord(username, ticket);
  return ticket;
}

export function getPendingTechnicalTickets(username: string): HelpTicket[] {
  return getPendingTickets(username).filter(ticket => ticket.category === 'system_error'
    || ticket.category === 'task_failure' || ticket.category === 'performance');
}

/**
 * Load a specific ticket
 */
export function getTicket(username: string, ticketId: string): HelpTicket | null {
  const id = validateTicketId(ticketId);
  const lockReason = getProfileLockReason(username);
  if (lockReason) {
    const resolved = storageClient.resolvePath(ticketStorageRequest(username));
    if (resolved.success && resolved.path) ticketDirCache.delete(resolved.path);
    throw new Error(lockReason);
  }

  const resolved = storageClient.resolvePath(ticketStorageRequest(username));
  if (!resolved.success || !resolved.path) {
    throw new Error(resolved.error || 'Failed to resolve help tickets storage');
  }

  if (!fs.existsSync(resolved.path)) {
    ticketDirCache.delete(resolved.path);
    return null;
  }

  const filename = `${id}.json`;
  const entry = getOrCreateDirCache(resolved.path);
  const cached = readCachedTicketFile(username, resolved.path, filename, entry);
  return cached ? structuredClone(cached) : null;
}

/**
 * Update a ticket
 */
export function updateTicket(
  username: string,
  ticketId: string,
  updates: Partial<HelpTicket>,
  actor: TicketHistoryEntry['actor'] = 'system',
  actionDescription?: string,
): HelpTicket | null {
  const id = validateTicketId(ticketId);
  const ticket = getTicket(username, id);
  if (!ticket) return null;

  const now = new Date().toISOString();

  // Apply updates
  const updated: HelpTicket = {
    ...ticket,
    ...updates,
    id: ticket.id,  // Never change ID
    createdAt: ticket.createdAt,  // Never change created date
    updatedAt: now,
    history: [
      ...ticket.history,
      {
        timestamp: now,
        action: actionDescription || `updated: ${Object.keys(updates).join(', ')}`,
        actor,
        details: updates,
      },
    ],
  };

  writeTicketRecord(username, updated);
  return updated;
}

/**
 * List all tickets for a user
 */
export function listTickets(
  username: string,
  filter?: {
    status?: TicketStatus | TicketStatus[];
    category?: TicketCategory;
    priority?: TicketPriority;
  },
): HelpTicket[] {
  const resolved = storageClient.resolvePath(ticketStorageRequest(username));
  if (!resolved.success || !resolved.path) {
    return [];
  }
  const dir = resolved.path;

  if (getProfileLockReason(username)) {
    ticketDirCache.delete(dir);
    return [];
  }

  let dirStat: fs.Stats;
  try {
    dirStat = fs.statSync(dir);
  } catch {
    ticketDirCache.delete(dir);
    return [];
  }

  const entry = getOrCreateDirCache(dir);
  if (
    entry.mtimeMs !== dirStat.mtimeMs
    || entry.ctimeMs !== dirStat.ctimeMs
    || entry.ino !== dirStat.ino
  ) {
    const rawNames = fs.readdirSync(dir);
    const seen = new Set<string>();
    const filenames: string[] = [];
    for (const rawName of rawNames) {
      const logical = rawName.endsWith(ENCRYPTED_EXTENSION)
        ? rawName.slice(0, -ENCRYPTED_EXTENSION.length)
        : rawName;
      if (!logical.endsWith('.json')) continue;
      const candidateId = logical.slice(0, -5);
      if (!TICKET_ID_PATTERN.test(candidateId)) continue;
      if (!seen.has(logical)) {
        seen.add(logical);
        filenames.push(logical);
      }
    }
    const present = new Set(filenames);
    for (const existing of entry.files.keys()) {
      if (!present.has(existing)) entry.files.delete(existing);
    }
    entry.filenames = filenames;
    entry.mtimeMs = dirStat.mtimeMs;
    entry.ctimeMs = dirStat.ctimeMs;
    entry.ino = dirStat.ino;
  }

  const statuses = filter?.status
    ? (Array.isArray(filter.status) ? filter.status : [filter.status])
    : null;
  const tickets: HelpTicket[] = [];

  for (const file of entry.filenames) {
    let ticket: HelpTicket | null;
    try {
      ticket = readCachedTicketFile(username, dir, file, entry);
    } catch (error) {
      if (isProfileLockedError(error)) {
        ticketDirCache.delete(dir);
        return [];
      }
      continue;
    }
    if (!ticket) continue;
    if (statuses && !statuses.includes(ticket.status)) continue;
    if (filter?.category && ticket.category !== filter.category) continue;
    if (filter?.priority && ticket.priority !== filter.priority) continue;
    tickets.push(structuredClone(ticket));
  }

  // Sort by priority (critical > high > medium > low) then by date
  const priorityOrder: Record<TicketPriority, number> = {
    critical: 0,
    high: 1,
    medium: 2,
    low: 3,
  };

  return tickets.sort((a, b) => {
    const priorityDiff = priorityOrder[a.priority] - priorityOrder[b.priority];
    if (priorityDiff !== 0) return priorityDiff;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });
}

/**
 * Get tickets that need attention (for Lizard Brain trigger)
 */
export function getPendingTickets(username: string): HelpTicket[] {
  return listTickets(username, {
    status: ['new', 'reviewing', 'needs_fix', 'investigating'],
  });
}

/**
 * Get summary statistics for tickets
 */
export function getTicketSummary(username: string): TicketSummary {
  const tickets = listTickets(username);

  const byStatus: Record<TicketStatus, number> = {
    new: 0,
    reviewing: 0,
    needs_fix: 0,
    needs_training: 0,
    investigating: 0,
    resolved: 0,
    wont_fix: 0,
    duplicate: 0,
  };

  const byCategory: Record<TicketCategory, number> = {
    response_quality: 0,
    memory_issue: 0,
    personality_drift: 0,
    task_failure: 0,
    system_error: 0,
    performance: 0,
    other: 0,
  };

  const byPriority: Record<TicketPriority, number> = {
    low: 0,
    medium: 0,
    high: 0,
    critical: 0,
  };

  for (const ticket of tickets) {
    byStatus[ticket.status]++;
    byPriority[ticket.priority]++;
    if (ticket.category) {
      byCategory[ticket.category]++;
    }
  }

  const needsAttention = byStatus.new + byStatus.reviewing + byStatus.needs_fix + byStatus.investigating;

  return {
    total: tickets.length,
    byStatus,
    byCategory,
    byPriority,
    newCount: byStatus.new,
    needsAttention,
  };
}

/**
 * Check if help ticket review should run (for Lizard Brain trigger)
 */
export function shouldReviewTickets(username: string): HelpTicketTriggerResult {
  const pending = getPendingTickets(username);
  const newTickets = pending.filter(t => t.status === 'new');
  const urgentTickets = pending.filter(t =>
    t.priority === 'critical' || t.priority === 'high'
  );

  // Run if:
  // 1. Any urgent tickets exist
  // 2. More than 3 new tickets
  // 3. Any tickets older than 24 hours in 'new' status
  const oldTickets = newTickets.filter(t => {
    const age = Date.now() - new Date(t.createdAt).getTime();
    return age > 24 * 60 * 60 * 1000;  // 24 hours
  });

  const shouldRun = urgentTickets.length > 0 ||
                    newTickets.length > 3 ||
                    oldTickets.length > 0;

  let reason = 'No urgent tickets';
  if (urgentTickets.length > 0) {
    reason = `${urgentTickets.length} urgent ticket(s) need attention`;
  } else if (newTickets.length > 3) {
    reason = `${newTickets.length} new tickets accumulated`;
  } else if (oldTickets.length > 0) {
    reason = `${oldTickets.length} ticket(s) older than 24 hours`;
  }

  return {
    shouldRun,
    reason,
    ticketCount: pending.length,
    urgentCount: urgentTickets.length,
  };
}

/**
 * Mark a ticket as being reviewed
 */
export function startTicketReview(username: string, ticketId: string): HelpTicket | null {
  return updateTicket(
    username,
    validateTicketId(ticketId),
    { status: 'reviewing' },
    'system',
    'started review'
  );
}

/**
 * Save LLM analysis results to a ticket
 */
export function saveTicketAnalysis(
  username: string,
  ticketId: string,
  analysis: HelpTicket['llmAnalysis'],
): HelpTicket | null {
  const updates: Partial<HelpTicket> = {
    llmAnalysis: analysis,
    category: analysis?.suggestedCategory,
    priority: analysis?.suggestedPriority || 'medium',
    status: analysis?.requiresCodeChange ? 'needs_fix' :
            analysis?.requiresTrainingChange ? 'needs_training' : 'investigating',
  };

  return updateTicket(
    username,
    validateTicketId(ticketId),
    updates,
    'system',
    'completed analysis'
  );
}

/**
 * Resolve a ticket
 */
export function resolveTicket(
  username: string,
  ticketId: string,
  resolution: HelpTicket['resolution'],
): HelpTicket | null {
  return updateTicket(
    username,
    validateTicketId(ticketId),
    {
      status: 'resolved',
      resolution,
    },
    'system',
    'resolved'
  );
}

/**
 * Mark a ticket as won't fix
 */
export function wontFixTicket(
  username: string,
  ticketId: string,
  reason: string,
): HelpTicket | null {
  return updateTicket(
    username,
    validateTicketId(ticketId),
    {
      status: 'wont_fix',
      resolution: {
        resolvedAt: new Date().toISOString(),
        resolvedBy: 'wont_fix',
        summary: reason,
      },
    },
    'system',
    `marked as won't fix: ${reason}`
  );
}
