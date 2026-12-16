import type { ResponseEntryReference } from '@metahuman/core/cognitive-graph-contract';

export type BufferSource = 'conversation' | 'inner' | 'system' | 'robot' | 'terminal';
export type BufferView = 'conversation' | 'inner' | 'system' | 'terminal';

export const MAX_LIVE_CONVERSATION_MESSAGES = 200;
const MAX_SEEN_CANONICAL_IDS_PER_SOURCE = 2000;

export interface FeedMessage {
  timestamp?: number;
  meta?: Record<string, any> | null;
  responseEntry?: ResponseEntryReference;
  taskId?: string;
}

interface BufferFeedState {
  seenCanonicalIds: Map<BufferSource, Set<string>>;
  clearedEpoch: Map<BufferSource, number>;
}

let feedEpoch = 0;
const feedStates = new WeakMap<readonly FeedMessage[], BufferFeedState>();
const presentationEpochs = new WeakMap<FeedMessage, number>();

function deliveryIdentity(message: FeedMessage): string | undefined {
  if (message.responseEntry) return JSON.stringify([message.responseEntry.mode, message.responseEntry.id]);
  const source = message.meta?.bufferSource || (message.meta?.liveConversation ? 'conversation' : undefined);
  const id = message.meta?.idempotencyKey;
  if (source && id) return JSON.stringify([source, id]);
  return message.taskId ? JSON.stringify(['task', message.taskId]) : undefined;
}

function presentationSource(message: FeedMessage): BufferSource | undefined {
  if (message.responseEntry?.mode) return message.responseEntry.mode;
  if (message.meta?.liveConversation === true) return 'conversation';
  return message.meta?.bufferSource;
}

function recordSeenCanonicalId(
  seenBySource: Map<BufferSource, Set<string>>,
  source: BufferSource,
  id: string,
): void {
  let seen = seenBySource.get(source);
  if (!seen) {
    seen = new Set<string>();
    seenBySource.set(source, seen);
  }
  if (seen.has(id)) {
    seen.delete(id);
  }
  seen.add(id);
  while (seen.size > MAX_SEEN_CANONICAL_IDS_PER_SOURCE) {
    const oldest = seen.values().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
}

function cloneFeedState(previous?: BufferFeedState): BufferFeedState {
  const seenCanonicalIds = new Map<BufferSource, Set<string>>();
  if (previous) {
    for (const [source, ids] of previous.seenCanonicalIds.entries()) {
      seenCanonicalIds.set(source, new Set(ids));
    }
  }
  return {
    seenCanonicalIds,
    clearedEpoch: new Map(previous?.clearedEpoch ?? []),
  };
}

function shouldDropPresentation(
  presentation: FeedMessage,
  canonicalIds: ReadonlySet<string>,
  state?: BufferFeedState,
  onlySource?: BufferSource,
): boolean {
  const source = presentationSource(presentation);
  if (onlySource && source !== onlySource) return false;

  const id = deliveryIdentity(presentation);
  if (id && canonicalIds.has(id)) return false;

  if (state && source) {
    if (id && state.seenCanonicalIds.get(source)?.has(id)) {
      return true;
    }
    const clearedAt = state.clearedEpoch.get(source);
    if (clearedAt !== undefined) {
      const receivedAt = presentationEpochs.get(presentation) ?? 0;
      if (receivedAt < clearedAt) {
        return true;
      }
    }
  }

  return false;
}

export function stampBufferSource<T extends FeedMessage>(
  message: T,
  source: BufferSource,
): T {
  return {
    ...message,
    meta: { ...(message.meta || {}), bufferSource: source },
  };
}

export function replaceBufferSlice<T extends FeedMessage>(
  current: T[],
  source: BufferSource,
  replacement: T[],
): T[] {
  const epoch = ++feedEpoch;
  const nextState = cloneFeedState(feedStates.get(current));

  for (const message of current) {
    const existingSource = message.meta?.bufferSource as BufferSource | undefined;
    if (!existingSource) continue;
    const id = deliveryIdentity(message);
    if (id) recordSeenCanonicalId(nextState.seenCanonicalIds, existingSource, id);
  }

  const stampedReplacement = replacement.map(message => stampBufferSource(message, source));
  for (const message of stampedReplacement) {
    const id = deliveryIdentity(message);
    if (id) recordSeenCanonicalId(nextState.seenCanonicalIds, source, id);
  }

  if (stampedReplacement.length === 0) {
    nextState.clearedEpoch.set(source, epoch);
  }

  const next = [
    ...current.filter(message => message.meta?.bufferSource !== source),
    ...stampedReplacement,
  ].sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));

  feedStates.set(next, nextState);
  return next;
}

/** Preserve authoritative feed eviction/clear tracking across local array updates. */
export function transferBufferFeedState<T extends FeedMessage>(
  previous: readonly FeedMessage[],
  next: T[],
): T[] {
  const previousState = feedStates.get(previous);
  if (previousState) {
    feedStates.set(next, cloneFeedState(previousState));
  }
  return next;
}

/** Append a local message while preserving authoritative eviction/clear tracking. */
export function appendBufferMessage<T extends FeedMessage>(
  current: T[],
  message: T,
): T[] {
  return transferBufferFeedState(current, [...current, message]);
}

/**
 * Remove matching messages while preserving eviction/clear tracking and recording
 * deleted canonical identities so stale live presentations cannot resurrect them.
 */
export function removeBufferMessages<T extends FeedMessage>(
  current: T[],
  predicate: (message: T) => boolean,
): T[] {
  const previousState = feedStates.get(current);
  const next: T[] = [];
  const removed: T[] = [];
  for (const message of current) {
    if (predicate(message)) {
      removed.push(message);
    } else {
      next.push(message);
    }
  }
  let nextState = previousState ? cloneFeedState(previousState) : undefined;
  for (const message of removed) {
    const source = presentationSource(message);
    const id = deliveryIdentity(message);
    if (source && id) {
      if (!nextState) nextState = cloneFeedState();
      recordSeenCanonicalId(nextState.seenCanonicalIds, source, id);
    }
  }
  if (nextState) {
    feedStates.set(next, nextState);
  }
  return next;
}

/** Project replayed delivery identities once, while retaining distinct equal-text reactions. */
export function receiveLiveConversation<T extends FeedMessage>(
  current: T[],
  message: T,
  maxEntries = MAX_LIVE_CONVERSATION_MESSAGES,
): T[] {
  const id = deliveryIdentity(message);
  const existing = current.find(entry => (message.taskId && entry.taskId === message.taskId)
    || Boolean(id && deliveryIdentity(entry) === id));
  const merged: T = existing
    ? {
        ...existing,
        ...message,
        ...(((message as Record<string, any>).content || (existing as Record<string, any>).content)
          ? { content: (message as Record<string, any>).content || (existing as Record<string, any>).content }
          : {}),
        timestamp: existing.timestamp ?? message.timestamp,
        meta: { ...(existing.meta || {}), ...(message.meta || {}) },
      }
    : message;
  presentationEpochs.set(merged, ++feedEpoch);
  const next = [
    ...current.filter(entry => !(message.taskId && entry.taskId === message.taskId)
      && (!id || deliveryIdentity(entry) !== id)),
    merged,
  ];
  const limit = Math.max(1, Math.floor(maxEntries));
  return next.length > limit ? next.slice(next.length - limit) : next;
}

/**
 * Reconcile live presentations against an authoritative canonical buffer snapshot.
 * Drops presentations whose canonical records were subsequently evicted or whose
 * source buffer was authoritatively cleared, while bounding retained entries.
 */
export function reconcileLivePresentations<T extends FeedMessage>(
  presentations: T[],
  canonicalMessages: readonly FeedMessage[],
  source?: BufferSource,
  maxEntries = MAX_LIVE_CONVERSATION_MESSAGES,
): T[] {
  const state = feedStates.get(canonicalMessages);
  const limit = Math.max(1, Math.floor(maxEntries));
  if (!state) {
    return presentations.length > limit ? presentations.slice(presentations.length - limit) : presentations;
  }

  const canonicalIds = new Set<string>();
  for (const message of canonicalMessages) {
    const id = deliveryIdentity(message);
    if (id) canonicalIds.add(id);
  }

  const reconciled = presentations.filter(
    presentation => !shouldDropPresentation(presentation, canonicalIds, state, source),
  );
  return reconciled.length > limit ? reconciled.slice(reconciled.length - limit) : reconciled;
}

/**
 * Project canonical buffer records and live replies into the selectable chat views.
 * Selection controls reads only; it has no relationship to compose target.
 */
export function projectBufferFeed<T extends FeedMessage>(
  messages: T[],
  selectedViews: ReadonlySet<BufferView>,
  presentations: T[],
): T[] {
  const projected = [...messages];
  const positions = new Map<string, number>();
  const canonicalIds = new Set<string>();
  projected.forEach((message, index) => {
    const id = deliveryIdentity(message);
    if (id) {
      positions.set(id, index);
      canonicalIds.add(id);
    }
  });
  const state = feedStates.get(messages);
  for (const presentation of presentations) {
    if (shouldDropPresentation(presentation, canonicalIds, state)) {
      continue;
    }
    const id = deliveryIdentity(presentation);
    const index = id ? positions.get(id) : undefined;
    if (index !== undefined) {
      const saved = projected[index];
      const savedContent = (saved as Record<string, any>).content;
      const liveContent = (presentation as Record<string, any>).content;
      projected[index] = {
        ...saved,
        ...presentation,
        ...((liveContent || savedContent) ? { content: liveContent || savedContent } : {}),
        timestamp: saved.timestamp ?? presentation.timestamp,
        meta: { ...saved.meta, ...presentation.meta },
      };
    } else {
      if (typeof (presentation as Record<string, any>).content === 'string' && !(presentation as Record<string, any>).content.trim()) {
        continue;
      }
      if (!('content' in (presentation as Record<string, any>))) {
        continue;
      }
      if (id) positions.set(id, projected.length);
      projected.push(presentation);
    }
  }
  return projected
    .filter(message => {
      const isBigBrother = message.meta?.source === 'big-brother-tools' || message.meta?.source === 'big-brother';
      if (message.meta?.liveConversation === true) {
        return selectedViews.has('conversation') || (selectedViews.has('terminal') && isBigBrother);
      }
      const source = message.meta?.bufferSource;
      if (source === 'terminal') return selectedViews.has('terminal');
      if (source === 'conversation') {
        return selectedViews.has('conversation') || (selectedViews.has('terminal') && isBigBrother);
      }
      if (source === 'inner') return selectedViews.has('inner');
      if (source === 'system' || source === 'robot') return selectedViews.has('system');
      return false;
    })
    .sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));
}
