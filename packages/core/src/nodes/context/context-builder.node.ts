/**
 * Context Builder Node
 *
 * Combines multiple context sources into unified context package.
 * Supports iterative refinement via scratchpad mode.
 *
 * Key capabilities:
 * - Aggregates memories, conversation history, and system context
 * - Tracks iteration state for feedback loops
 * - Passes through unknownSignal from search interpreter
 * - Accumulates rejected interpretations for context
 */

import { defineNode, type NodeDefinition } from '../types.js';

interface ScratchpadState {
  iteration: number;
  previousAttempts: Array<{
    response?: string;
    qualityScore?: number;
    issues?: string[];
  }>;
  rejectedMemories: Array<{
    content: string;
    reason: string;
  }>;
}

export const ContextBuilderNode: NodeDefinition = defineNode({
  id: 'context_builder',
  name: 'Context Builder',
  category: 'context',
  inputs: [
    { name: 'query', type: 'string', description: 'User query/message' },
    { name: 'mode', type: 'cognitiveMode', optional: true, description: 'Cognitive mode' },
    { name: 'memories', type: 'array', optional: true, description: 'Relevant memories' },
    { name: 'conversationHistory', type: 'array', optional: true, description: 'Conversation history' },
    { name: 'searchInterpretation', type: 'object', optional: true, description: 'Search interpreter result (unknownSignal, interpretation)' },
    { name: 'feedbackContext', type: 'object', optional: true, description: 'Feedback from previous iteration' },
    { name: 'persona', type: 'object', optional: true, description: 'Persona data (identity, personality, values, goals)' },
    { name: 'personaText', type: 'string', optional: true, description: 'Formatted persona prompt text' },
    { name: 'analysis', type: 'object', optional: true, description: 'Orchestrator routing analysis' },
    { name: 'toolWork', type: 'object', optional: true, description: 'Delegated tool-work admission receipt, when triggered' },
  ],
  outputs: [
    { name: 'context', type: 'context', description: 'Unified context package (includes persona)' },
    { name: 'messages', type: 'array', description: 'Provider message array ready for Model Router' },
    { name: 'unknownSignal', type: 'boolean', description: 'Whether to respond "I don\'t know"' },
    { name: 'iteration', type: 'number', description: 'Current iteration number' },
    { name: 'persona', type: 'object', description: 'Passthrough persona for downstream nodes (Quality Scorer)' },
    { name: 'memories', type: 'array', description: 'Resolved relevant memories' },
  ],
  properties: {
    scratchpadMode: false,
    maxRejectedMemories: 5,
  },
  propertySchemas: {
    scratchpadMode: {
      type: 'toggle',
      default: false,
      label: 'Scratchpad Mode',
    },
    maxRejectedMemories: {
      type: 'slider',
      default: 5,
      label: 'Max Rejected Memories',
      min: 0,
      max: 10,
      step: 1,
    },
  },
  description: 'Combines multiple context sources into unified context with iteration tracking',

  execute: async (inputs, context, properties) => {
    // Named inputs from graph edges (with array index fallbacks for backwards compatibility)
    // Expected inputs: conversationHistory, cognitiveMode, memories, searchInterpretation
    const queryInput = inputs.query || inputs[0] || context.userMessage || '';
    const modeInput = inputs.cognitiveMode || inputs.mode || inputs[1] || context.cognitiveMode || 'dual';
    const memoriesInput = inputs.memories || inputs[2];
    const conversationHistoryInput = inputs.conversationHistory || inputs[3];
    const searchInterpretation = inputs.searchInterpretation || inputs[4] || null;
    const feedbackContext = inputs.feedbackContext || inputs[5] || null;
    const personaInput = inputs.persona || inputs[6] || null;
    const personaTextInput = typeof inputs.personaText === 'string' ? inputs.personaText.trim() : '';
    const analysis = inputs.analysis || inputs[7] || null;
    const toolWork = inputs.toolWork && typeof inputs.toolWork === 'object' ? inputs.toolWork : null;

    // Handle query - might be a string or object
    const query = typeof queryInput === 'string' ? queryInput : (queryInput?.message || context.userMessage || '');
    const mode = typeof modeInput === 'string' ? modeInput : 'dual';

    // Extract unknownSignal from search interpretation
    const unknownSignal = searchInterpretation?.unknownSignal ?? false;
    const interpretation = searchInterpretation?.interpretation ?? '';
    const rejectedCount = searchInterpretation?.rejectedCount ?? 0;

    const cachedContextPackage = context.contextPackage
      && typeof context.contextPackage === 'object'
      && !Array.isArray(context.contextPackage)
      && Object.keys(context.contextPackage).length > 0
      ? context.contextPackage
      : null;

    // Extract memories - prefer relevantMemories from search interpreter, fall back to direct memories input
    const interpretedMemories = searchInterpretation?.relevantMemories || [];
    const directMemories = Array.isArray(memoriesInput) ? memoriesInput : (memoriesInput?.memories || memoriesInput?.relevantMemories || []);
    const fallbackMemories = interpretedMemories.length > 0 ? interpretedMemories : directMemories;
    const memories = cachedContextPackage?.memories || fallbackMemories;

    // Conversation history - from input or context
    const conversationHistory = cachedContextPackage?.conversationHistory ||
      (Array.isArray(conversationHistoryInput) ? conversationHistoryInput : conversationHistoryInput?.messages) ||
      context.conversationHistory || [];

    // Scratchpad state for iterative refinement
    const scratchpadMode = properties?.scratchpadMode ?? false;
    const maxRejectedMemories = properties?.maxRejectedMemories ?? 5;
    const currentIteration = feedbackContext?.iteration ?? 1;

    let scratchpad: ScratchpadState | null = null;
    if (scratchpadMode || feedbackContext) {
      scratchpad = {
        iteration: currentIteration,
        previousAttempts: feedbackContext?.previousAttempts ?? [],
        rejectedMemories: [],
      };

      // Track rejected memories for context if search interpreter provided them
      if (searchInterpretation && rejectedCount > 0) {
        // Note: We don't have the full rejected list, but we track the count
        scratchpad.rejectedMemories = [];
      }
    }

    // Extract persona data if provided
    const persona = personaInput || context.persona || null;

    // Build context payload
    const contextPayload: Record<string, any> = cachedContextPackage
      ? { ...cachedContextPackage, query, mode, memories, persona, analysis }
      : {
          query,
          mode,
          memories,
          conversationHistory,
          persona,
          analysis,
          timestamp: new Date().toISOString(),
        };

    // Add iterative refinement context
    contextPayload.unknownSignal = unknownSignal;
    contextPayload.interpretation = interpretation;
    contextPayload.iteration = currentIteration;

    if (scratchpad) {
      contextPayload.scratchpad = scratchpad;
    }

    // Pass through feedback from previous iteration (if any)
    // This tells Response Synthesizer what was wrong with the previous attempt
    if (feedbackContext) {
      contextPayload.feedbackContext = {
        iteration: feedbackContext.iteration,
        feedbackType: feedbackContext.feedbackType,
        specificFeedback: feedbackContext.specificFeedback,
        previousAttempts: feedbackContext.previousAttempts,
      };
    }

    if (context.contextInfo) {
      contextPayload.contextText = context.contextInfo;
    }
    if (toolWork) {
      contextPayload.toolWork = toolWork;
    }

    const basePersonaSystemPrompt = personaTextInput
      ? `${personaTextInput}\n\nRespond naturally as yourself, maintaining your personality and perspective.`
      : 'Respond naturally and helpfully.';

    const memoryLines = Array.isArray(memories) && memories.length > 0
      ? memories
          .map((mem: any, idx: number) => {
            const content = mem?.content || mem?.text || mem?.message || '';
            const timestamp = mem?.timestamp ? new Date(mem.timestamp).toLocaleDateString() : '';
            return content ? `${idx + 1}. ${timestamp ? `[${timestamp}] ` : ''}${content}` : '';
          })
          .filter(Boolean)
      : [];

    const innerThoughtLines = Array.isArray(conversationHistory)
      ? conversationHistory
          .filter((msg: any) => (
            msg?.meta?.isInnerDialogue === true
            && typeof (msg?.content ?? msg?.message) === 'string'
          ))
          .map((msg: any) => {
            const rawText = String(msg.content ?? msg.message)
              .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
              .replace(/<\/?think>/gi, ' ')
              .replace(/^\[Inner thought(?:\s*-\s*[^\]]+)?\]:\s*/i, '')
              .replace(/\s+/g, ' ')
              .trim();
            if (!rawText) return '';
            const roleLabel = typeof msg.meta?.originalRole === 'string' && msg.meta.originalRole.trim()
              ? msg.meta.originalRole.trim()
              : 'thought';
            const compact = rawText.length > 240 ? `${rawText.slice(0, 237).trimEnd()}...` : rawText;
            return `- (${roleLabel}) ${compact}`;
          })
          .filter(Boolean)
          .slice(-6)
      : [];

    const userSections: string[] = [];
    if (memoryLines.length > 0) {
      userSections.push(`Relevant memories:\n${memoryLines.join('\n')}`);
    }
    if (innerThoughtLines.length > 0) {
      userSections.push(`Recent inner thoughts:\n${innerThoughtLines.join('\n')}`);
    }
    if (toolWork) {
      const workState = typeof toolWork.state === 'string' ? toolWork.state : 'submitted';
      const workId = typeof toolWork.effectId === 'string' ? toolWork.effectId : '';
      userSections.push(`[Delegated tool work ${workState}${workId ? ` (${workId})` : ''}]`);
    }
    if (query.trim()) {
      userSections.push(query);
    }

    const historyEntries = Array.isArray(conversationHistory)
      ? conversationHistory
          .filter((msg: any) => (
            (msg?.role === 'user' || msg?.role === 'assistant')
            && typeof (msg?.content ?? msg?.message) === 'string'
            && String(msg?.content ?? msg?.message).trim().length > 0
          ))
      : [];

    // user-input may already flush the current user message into the rolling
    // conversation buffer before conversation-history loads it. Pop a matching
    // trailing user turn so messages alternate user/assistant and include the
    // active query only once.
    const activeIdempotencyKeys = new Set<string>();
    const explicitUserEntryKey = typeof context.userMessageEntry?.meta?.idempotencyKey === 'string'
      ? context.userMessageEntry.meta.idempotencyKey.trim()
      : '';
    if (explicitUserEntryKey) activeIdempotencyKeys.add(explicitUserEntryKey);
    const inputQueryKey = typeof queryInput === 'object' && queryInput && typeof queryInput.meta?.idempotencyKey === 'string'
      ? queryInput.meta.idempotencyKey.trim()
      : '';
    if (inputQueryKey) activeIdempotencyKeys.add(inputQueryKey);
    const callerKey = typeof context.idempotencyKey === 'string' ? context.idempotencyKey.trim() : '';
    if (callerKey) {
      activeIdempotencyKeys.add(callerKey);
      activeIdempotencyKeys.add(`${callerKey}:user`);
    }
    const occurrenceKey = typeof context.graphExecution?.occurrenceId === 'string'
      ? context.graphExecution.occurrenceId.trim()
      : '';
    if (occurrenceKey) {
      activeIdempotencyKeys.add(occurrenceKey);
      activeIdempotencyKeys.add(`${occurrenceKey}:user`);
    }

    const trimmedQuery = query.trim();
    const lastHistoryEntry = historyEntries.at(-1);
    if (lastHistoryEntry?.role === 'user' && userSections.length > 0) {
      const lastContent = String(lastHistoryEntry.content ?? lastHistoryEntry.message).trim();
      const lastKey = typeof lastHistoryEntry.meta?.idempotencyKey === 'string'
        ? lastHistoryEntry.meta.idempotencyKey.trim()
        : '';
      const matchesIdempotencyKey = Boolean(lastKey) && (
        activeIdempotencyKeys.has(lastKey)
        || (Boolean(callerKey) && lastKey.startsWith(`${callerKey}:user:`))
        || (Boolean(occurrenceKey) && lastKey.startsWith(`${occurrenceKey}:user:`))
      );
      const matchesQuery = Boolean(trimmedQuery) && lastContent === trimmedQuery;
      if (matchesIdempotencyKey || matchesQuery) {
        historyEntries.pop();
      }
    }

    const historyMessages = historyEntries.map((msg: any) => ({
      role: msg.role as 'user' | 'assistant',
      content: String(msg.content ?? msg.message),
    }));

    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: basePersonaSystemPrompt },
      ...historyMessages,
      ...(userSections.length > 0
        ? [{ role: 'user' as const, content: userSections.join('\n\n') }]
        : []),
    ];

    return {
      context: contextPayload,
      messages,
      unknownSignal,
      iteration: currentIteration,
      persona, // Passthrough for Quality Scorer
      memories,
    };
  },
});
