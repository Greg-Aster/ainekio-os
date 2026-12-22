/**
 * Model Router Node
 *
 * Routes request to appropriate model
 */

import { defineNode, type NodeDefinition } from '../types.js';
import { modelRouterDefinition } from './model-router.schema.js';
import { callLLM } from '../../model-router.js';
import { normalizeModelRole, resolveModelForCognitiveMode } from '../../model-resolver.js';
import { isLocalModelProvider } from '../../environment-interface/session-presence.js';
import { getQueueManager } from '../../queue/unified-queue-manager.js';
import { ENVIRONMENT_SELECTOR_JSON_SCHEMA } from '../../environment-interface/task-selection.js';

export const ModelRouterNode: NodeDefinition = defineNode({
  ...modelRouterDefinition,
  execute: async (inputs, context, properties) => {
    context.abortSignal?.throwIfAborted();
    const precomputedResponse = typeof inputs.precomputedResponse === 'string'
      ? inputs.precomputedResponse.trim()
      : '';
    if (precomputedResponse) {
      if (context.modelOutputFeedback) throw new Error('A precomputed response cannot be corrected by model inference');
      return { response: precomputedResponse, precomputed: true };
    }
    const suppliedMessages = inputs.messages ?? inputs[0] ?? [];
    const role = inputs.role || inputs[1] || properties?.role || 'persona';
    const jsonSchema = inputs.jsonSchema
      && typeof inputs.jsonSchema === 'object'
      && !Array.isArray(inputs.jsonSchema)
      ? inputs.jsonSchema as Record<string, unknown>
      : null;
    const username = context.username || context.userId;

    if (!Array.isArray(suppliedMessages) || suppliedMessages.length === 0) {
      return { response: '', skipped: true };
    }

    const feedback = context.modelOutputFeedback;
    const messages = feedback ? [
      ...suppliedMessages,
      { role: 'assistant' as const, content: feedback.response },
      { role: 'user' as const, content: `Output validation failed: ${feedback.error}\nReturn a corrected response to the original input using the supplied output contract.` },
    ] : suppliedMessages;

    const rawTools = inputs.tools ?? properties?.tools;
    const tools = Array.isArray(rawTools) && rawTools.length > 0 ? rawTools : undefined;
    const toolChoice = inputs.toolChoice !== undefined
      ? inputs.toolChoice
      : (tools && properties?.toolChoice !== undefined ? properties.toolChoice : undefined);
    const parallelToolCalls = typeof inputs.parallelToolCalls === 'boolean'
      ? inputs.parallelToolCalls
      : (tools && typeof properties?.parallelToolCalls === 'boolean' ? properties.parallelToolCalls : undefined);
    const cachePrompt = typeof inputs.cachePrompt === 'boolean'
      ? inputs.cachePrompt
      : (typeof properties?.cachePrompt === 'boolean' ? properties.cachePrompt : undefined);
    const enableThinking = typeof inputs.enableThinking === 'boolean'
      ? inputs.enableThinking
      : properties?.enableThinking === true;
    const reasoningEffort = typeof inputs.reasoningEffort === 'string' && inputs.reasoningEffort.trim()
      ? inputs.reasoningEffort.trim()
      : (typeof properties?.reasoningEffort === 'string' && properties.reasoningEffort.trim()
        ? properties.reasoningEffort.trim()
        : undefined);
    const zeroThinkingPrefill = typeof inputs.zeroThinkingPrefill === 'boolean'
      ? inputs.zeroThinkingPrefill
      : (typeof properties?.zeroThinkingPrefill === 'boolean' ? properties.zeroThinkingPrefill : undefined);

    const invokeModel = () => callLLM({
      role,
      messages,
      userId: username,
      cognitiveMode: context.cognitiveMode,
      options: {
        ...(inputs.toolAccess === 'read-only' ? { toolAccess: 'read-only' } : {}),
        ...(tools ? { tools } : {}),
        ...(toolChoice !== undefined ? { toolChoice } : {}),
        ...(parallelToolCalls !== undefined ? { parallelToolCalls } : {}),
        ...(cachePrompt !== undefined ? { cachePrompt } : {}),
        enableThinking,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(zeroThinkingPrefill !== undefined ? { zeroThinkingPrefill } : {}),
        maxTokens: properties?.maxTokens ?? 2048,
        repeatPenalty: properties?.repeatPenalty ?? 1.15,
        temperature: properties?.temperature ?? 0.7,
        ...(typeof properties?.topK === 'number' && Number.isFinite(properties.topK)
          ? { topK: Math.max(0, Math.trunc(properties.topK)) }
          : {}),
        format: !tools && properties?.format === 'json' ? 'json' : undefined,
        jsonSchema: !tools && properties?.format === 'json'
          ? jsonSchema ?? (role === 'environmentActionSelector'
            ? ENVIRONMENT_SELECTOR_JSON_SCHEMA
            : undefined)
          : undefined,
      },
      onProgress: context.emitProgress,
      signal: context.abortSignal,
    });

    let reserveLocalSlot = false;
    if ((context as Record<string, unknown>).serializeLocalLlmSlot === true) {
      try {
        const normalizedRole = normalizeModelRole(role, 'persona');
        const resolved = resolveModelForCognitiveMode(context.cognitiveMode || 'dual', normalizedRole, username);
        reserveLocalSlot = isLocalModelProvider(resolved.provider, resolved.id);
      } catch {
        reserveLocalSlot = true;
      }
    }

    const response = reserveLocalSlot
      ? await getQueueManager().withLocalLlmCapacity(invokeModel, {
          signal: context.abortSignal,
          priority: 'high',
        })
      : await invokeModel();

    return {
      response: response.content,
      thinking: response.thinking ?? null,
      toolCalls: response.toolCalls ?? [],
      finishReason: response.finishReason ?? null,
      timings: response.timings ?? null,
    };
  },
});
