/**
 * Canonical Buffer History Node
 *
 * Retrieves recent entries from a selected persisted canonical buffer.
 * Supports unified consciousness mode - merges inner dialogue into context
 */

import { suppliedContextSource } from '../environment/context-routing.js';
import { defineNode, type NodeDefinition } from '../types.js';
import { loadChatSettingsForUser } from '../../chat-settings.js';
import { loadBufferForUser } from '../../conversation-buffer.js';
import {
  DAYDREAM_RESIDUE_MS,
  OVERNIGHT_DREAM_RESIDUE_MS,
} from '../../subconscious-governor/foreground-mind.js';

export function isMeaningfulInnerThought(msg: any): boolean {
  if (!msg || typeof msg.content !== 'string') return false;
  if (msg.role === 'reasoning') return false;
  const text = msg.content.trim();
  if (!text || text.startsWith('[Observed]')) return false;
  const meta = msg.meta && typeof msg.meta === 'object' ? msg.meta : {};
  if (meta.dialogueSource === 'robot-autonomy-controller' || meta.dialogueSource === 'agency-system') return false;
  if (Array.isArray(meta.tags) && meta.tags.includes('autonomy-intention')) return false;
  return true;
}

export function isFreshInnerThoughtForContext(msg: any, nowMs = Date.now()): boolean {
  if (!isMeaningfulInnerThought(msg)) return false;
  const rawRole = typeof msg.role === 'string' ? msg.role.trim().toLowerCase() : '';
  const meta = msg.meta && typeof msg.meta === 'object' ? msg.meta : {};
  const rawSource = typeof meta.dialogueSource === 'string'
    ? meta.dialogueSource.trim().toLowerCase()
    : (typeof meta.source === 'string' ? meta.source.trim().toLowerCase() : '');
  const tags = Array.isArray(meta.tags) ? meta.tags : [];
  const isDaydream = rawRole === 'daydream' || rawSource === 'daydreamer' || tags.includes('daydream');
  const isDream = !isDaydream && (
    rawRole === 'dream'
    || rawSource === 'dreamer'
    || rawSource === 'dreamer-continuation'
    || tags.includes('dream')
  );
  const maxAgeMs = isDaydream
    ? DAYDREAM_RESIDUE_MS
    : isDream
      ? OVERNIGHT_DREAM_RESIDUE_MS
      : null;
  if (maxAgeMs === null) return true;
  const rawTs = msg.timestamp;
  const tsMs = typeof rawTs === 'number'
    ? rawTs
    : typeof rawTs === 'string'
      ? Date.parse(rawTs)
      : NaN;
  if (!Number.isFinite(tsMs) || !Number.isFinite(nowMs)) return true;
  return nowMs - tsMs <= maxAgeMs;
}

export function selectBlockAnchoredConversationWindow<T extends { role?: string; meta?: any }>(
  conversationMessages: readonly T[],
  maxMessages: number,
  blockStride = 0,
  preserveLatestUser = false,
): { messages: T[]; pruned: boolean } {
  if (maxMessages <= 0) {
    return { messages: [...conversationMessages], pruned: false };
  }
  const stride = Number.isInteger(blockStride) && blockStride > 0
    ? Math.min(maxMessages, Math.floor(blockStride))
    : 0;

  if (stride <= 0) {
    if (conversationMessages.length <= maxMessages) {
      return { messages: [...conversationMessages], pruned: false };
    }
    const recentConversation = conversationMessages.slice(-maxMessages);
    if (preserveLatestUser) {
      const latestUser = [...conversationMessages].reverse().find(msg => msg?.role === 'user');
      if (latestUser && !recentConversation.includes(latestUser)) {
        recentConversation[0] = latestUser;
      }
    }
    return { messages: recentConversation, pruned: true };
  }

  if (conversationMessages.length === 0) {
    return { messages: [], pruned: false };
  }

  const firstStampedIdx = conversationMessages.findIndex(
    msg => Number.isInteger(msg?.meta?.bufferSeq) && Number(msg.meta.bufferSeq) >= 0,
  );
  const seqs: number[] = new Array(conversationMessages.length);
  if (firstStampedIdx < 0) {
    for (let i = 0; i < conversationMessages.length; i += 1) {
      seqs[i] = i;
    }
  } else {
    const firstSeq = Number(conversationMessages[firstStampedIdx]!.meta.bufferSeq);
    for (let i = firstStampedIdx - 1; i >= 0; i -= 1) {
      seqs[i] = Math.max(0, firstSeq - (firstStampedIdx - i));
    }
    let prevSeq = firstSeq;
    seqs[firstStampedIdx] = firstSeq;
    for (let i = firstStampedIdx + 1; i < conversationMessages.length; i += 1) {
      const raw = conversationMessages[i]?.meta?.bufferSeq;
      const resolved = Number.isInteger(raw) && Number(raw) >= 0 ? Number(raw) : prevSeq + 1;
      seqs[i] = resolved;
      prevSeq = resolved;
    }
  }
  const seqAt = (idx: number): number => seqs[idx]!;
  const latestSeq = seqAt(conversationMessages.length - 1);
  if (latestSeq < maxMessages && conversationMessages.length <= maxMessages) {
    return { messages: [...conversationMessages], pruned: false };
  }

  const minWindow = Math.max(1, maxMessages - stride);
  const anchorSeq = latestSeq < maxMessages
    ? 0
    : Math.floor((latestSeq - minWindow) / stride) * stride;

  let startIdx = conversationMessages.findIndex((_, idx) => seqAt(idx) >= anchorSeq);
  if (startIdx < 0) {
    startIdx = Math.max(0, conversationMessages.length - maxMessages);
  }
  if (preserveLatestUser && conversationMessages[startIdx]?.role === 'assistant') {
    const nextUserIdx = conversationMessages.findIndex((msg, idx) => idx >= startIdx && msg?.role === 'user');
    if (nextUserIdx >= 0) {
      startIdx = nextUserIdx;
    }
  }

  let recentConversation = conversationMessages.slice(startIdx);
  if (recentConversation.length > maxMessages) {
    recentConversation = recentConversation.slice(-maxMessages);
  }
  if (preserveLatestUser) {
    const latestUser = [...conversationMessages].reverse().find(msg => msg?.role === 'user');
    if (latestUser && !recentConversation.includes(latestUser)) {
      recentConversation[0] = latestUser;
    }
  }

  return {
    messages: recentConversation,
    pruned: recentConversation.length < conversationMessages.length,
  };
}

export const ConversationHistoryNode: NodeDefinition = defineNode({
  id: 'conversation_history',
  name: 'Buffer History',
  category: 'context',
  inputs: [
    { name: 'selectedContext', type: 'object', optional: true, description: 'Attributed context already selected and read for the originating assessment.' },
    { name: 'includeInnerDialogue', type: 'boolean', optional: true, description: 'Input-specific selection of inner dialogue alongside conversation.' },
    { name: 'mode', type: 'string', optional: true, description: 'Canonical buffer mode: conversation, inner, or robot' },
  ],
  outputs: [
    { name: 'selectedContext', type: 'object', description: 'Attributed context already selected and read for the originating assessment.' },
    { name: 'history', type: 'array', description: 'Selected canonical buffer entries' },
  ],
  properties: {
    mode: 'conversation',
    limit: 20,
    blockStride: 0,
    includeInnerDialogue: true,
  },
  propertySchemas: {
    includeInnerDialogue: {
      type: 'boolean',
      default: true,
      label: 'Include Inner Dialogue',
      description: 'Include the inner buffer when Unified Consciousness is enabled.',
    },
    mode: {
      type: 'select',
      default: 'conversation',
      label: 'Buffer Mode',
      description: 'Canonical per-user buffer to read',
      options: ['conversation', 'inner', 'robot'],
    },
    limit: {
      type: 'number',
      default: 20,
      label: 'Entry Limit',
      description: 'Maximum recent entries; conversation windows retain the latest user turn. 0 uses canonical buffer retention without another cutoff.',
      min: 0,
      step: 1,
    },
    blockStride: {
      type: 'number',
      default: 0,
      label: 'Prefix Block Stride',
      description: 'When > 0, anchors the start of the conversation window to fixed bufferSeq blocks so consecutive turns share an immutable KV-cacheable prefix.',
      min: 0,
      step: 1,
    },
  },
  description: 'Retrieves recent entries from one canonical per-user conversation, inner, or robot buffer.',

  execute: async (inputs, context, properties) => {
    const startTime = Date.now();
    const configuredLimit = properties?.limit ?? properties?.maxMessages;
    const limit = Number.isInteger(configuredLimit)
      ? Math.max(0, Number(configuredLimit))
      : 20;
    const configuredBlockStride = properties?.blockStride;
    const blockStride = Number.isInteger(configuredBlockStride)
      ? Math.max(0, Number(configuredBlockStride))
      : 0;
    const requestedMode = inputs.mode
      ?? properties?.mode
      ?? context.dialogueType
      ?? context.mode
      ?? 'conversation';
    const mode = requestedMode === 'inner' || requestedMode === 'robot'
      ? requestedMode
      : 'conversation';
    const username = typeof context.username === 'string' && context.username.trim() && context.username.trim() !== 'anonymous'
      ? context.username.trim()
      : '';
    const source = mode === 'inner' ? 'innerDialogue' : mode === 'robot' ? 'robotActions' : 'conversationHistory';
    const scope = {
      mode,
      limit,
      ...(blockStride > 0 ? { blockStride } : {}),
      includeInnerDialogue: (inputs.includeInnerDialogue ?? properties?.includeInnerDialogue) !== false,
    };
    const reused = suppliedContextSource(inputs.selectedContext, source, scope);
    if (reused !== undefined) return { ...reused, selectedContext: inputs.selectedContext };

    let messages = mode === 'conversation' ? context.conversationHistory || [] : [];
    let loadedFromBuffer = false;
    let innerDialogueCount = 0;

    if (username) {
      const parsed = loadBufferForUser(username, mode);
      messages = parsed.messages;
      loadedFromBuffer = true;

      // Unified Consciousness: Load inner dialogue buffer and merge if enabled
      if (mode === 'conversation' && (inputs.includeInnerDialogue ?? properties?.includeInnerDialogue) !== false) {
        const unifiedConsciousness = loadChatSettingsForUser(username).unifiedConsciousness;

        if (unifiedConsciousness) {
          const innerParsed = loadBufferForUser(username, 'inner');
          const innerLimit = 6;
          const referenceNowMs = typeof context.currentTime === 'string' && Number.isFinite(Date.parse(context.currentTime))
            ? Date.parse(context.currentTime)
            : Date.now();
          const innerMessages = innerParsed.messages
            .filter(msg => isFreshInnerThoughtForContext(msg, referenceNowMs))
            .slice(-innerLimit)
            .map((msg: any) => ({
              ...msg,
              role: 'system',
              content: `[Inner thought - ${msg.role}]: ${msg.content}`,
              meta: { ...msg.meta, isInnerDialogue: true, originalRole: msg.role },
            }));

          messages = [...innerMessages, ...messages];
          innerDialogueCount = innerMessages.length;
        }
      }
    } else {
      console.warn('[ConversationHistory] No username in context');
    }

    // Operational Agency reviews and raw per-step <think> scratchpads ('reasoning') remain available
    // in the inner buffer for UI inspection and dev TTS, without replaying as prompt instructions.
    // Direct Terminal coding sessions remain isolated from conversational prompt history.
    messages = messages.filter((message: any) => {
      if (message.role === 'reasoning') return false
      const meta = message.meta
      if (mode === 'conversation' && meta && typeof meta === 'object') {
        if (meta.directTerminal === true || meta.channel === 'terminal') return false
        const idempotencyKey = typeof meta.idempotencyKey === 'string' ? meta.idempotencyKey : ''
        if (idempotencyKey.startsWith('terminal-direct:')) return false
        const inReplyTo = typeof meta.inReplyTo === 'string' ? meta.inReplyTo : ''
        if (inReplyTo.startsWith('terminal-direct:')) return false
      }
      if (message.role === 'user' || meta?.source === 'user') return true
      if (meta?.dialogueSource === 'desire-thought') return true
      return !(typeof meta?.type === 'string' && meta.type.startsWith('desire_'))
        && !(Array.isArray(meta?.tags) && meta.tags.includes('agency'))
    })

    // Auto-prune (exact slice when blockStride === 0; block-anchored KV prefix window when blockStride > 0)
    const maxMessages = limit;
    let pruned = false;

    if (maxMessages > 0 && (blockStride > 0 || messages.length > maxMessages)) {
      const systemAndMarkers = messages.filter(
        (msg: any) => msg.role === 'system' || msg.meta?.summaryMarker
      );
      const conversationMessages = messages.filter(
        (msg: any) => msg.role !== 'system' && !msg.meta?.summaryMarker
      );

      const windowed = selectBlockAnchoredConversationWindow(
        conversationMessages,
        maxMessages,
        mode === 'conversation' ? blockStride : 0,
        mode === 'conversation',
      );
      if (windowed.pruned) {
        messages = [...systemAndMarkers, ...windowed.messages];
        pruned = true;
      }
    }

    const totalChars = messages.reduce((sum: number, msg: any) => sum + (msg.content?.length || 0), 0);
    const estimatedTokens = Math.ceil(totalChars / 4);

    const totalTime = Date.now() - startTime;
    if (totalTime > 100) {
      console.log(`[ConversationHistory] Slow execution: ${totalTime}ms`);
    }

    const result = {
      history: messages,
      messages,
      count: messages.length,
      pruned,
      loadedFromBuffer,
      estimatedTokens,
      mode,
      innerDialogueCount,
      unifiedConsciousness: innerDialogueCount > 0,
    };
    return { ...result, selectedContext: { sources: { [source]: { value: result, scope } } } };
  },
});
