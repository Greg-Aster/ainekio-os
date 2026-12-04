/**
 * Proxy remote-client chat requests to the local LLM backend.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { ProviderInputError, type ProviderMessage } from '../../providers/types.js';

const VALID_MESSAGE_ROLES = new Set(['system', 'user', 'assistant', 'tool']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// Dynamic imports for LLM functions
let callProvider: any;
let getBackendStatus: any;

async function ensureLlmFunctions(): Promise<boolean> {
  try {
    const bridge = await import('../../providers/bridge.js');
    const backend = await import('../../llm-backend.js');
    callProvider = bridge.callProvider;
    getBackendStatus = backend.getBackendStatus;
    return !!(callProvider && getBackendStatus);
  } catch (err) {
    console.error('[llm-proxy] Failed to load LLM functions:', err);
    return false;
  }
}

/**
 * POST /api/llm/chat - Proxy chat to local LLM backend
 */
export async function handleLlmChat(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    if (!req?.user?.isAuthenticated) {
      return { status: 401, error: 'Authentication required' };
    }
    if (req.user.role !== 'owner') {
      return { status: 403, error: 'Owner role required' };
    }

    const body = req.body;
    if (!isPlainObject(body)) {
      return { status: 400, error: 'Request body must be a JSON object' };
    }

    const { model, messages, options } = body;

    if (model !== undefined && (typeof model !== 'string' || !model.trim())) {
      return { status: 400, error: 'model must be a non-empty string' };
    }

    if (!Array.isArray(messages) || messages.length === 0) {
      return { status: 400, error: 'messages array is required' };
    }

    const normalizedMessages: ProviderMessage[] = [];
    for (const rawMessage of messages) {
      if (!isPlainObject(rawMessage)) {
        return { status: 400, error: 'Each message must be an object' };
      }
      if (typeof rawMessage.role !== 'string' || !VALID_MESSAGE_ROLES.has(rawMessage.role)) {
        return { status: 400, error: 'Each message must specify a valid role (system, user, assistant, or tool)' };
      }
      const role = rawMessage.role as ProviderMessage['role'];
      const hasToolCalls = Array.isArray(rawMessage.tool_calls) && rawMessage.tool_calls.length > 0;
      const normalized: ProviderMessage = {
        role,
        content: rawMessage.content === undefined
          ? (role === 'assistant' && hasToolCalls ? null : '')
          : (rawMessage.content as ProviderMessage['content']),
      };
      if (rawMessage.tool_calls !== undefined) {
        normalized.tool_calls = rawMessage.tool_calls as ProviderMessage['tool_calls'];
      }
      if (rawMessage.tool_call_id !== undefined) {
        normalized.tool_call_id = rawMessage.tool_call_id as string;
      }
      if (rawMessage.name !== undefined) {
        normalized.name = rawMessage.name as string;
      }
      if (rawMessage.reasoning_content !== undefined) {
        normalized.reasoning_content = rawMessage.reasoning_content as string;
      }
      normalizedMessages.push(normalized);
    }

    if (options !== undefined && !isPlainObject(options)) {
      return { status: 400, error: 'options must be a JSON object' };
    }
    const opts = (options ?? {}) as Record<string, unknown>;

    let validatedLora: Array<{ path: string; scale: number }> | undefined;
    if (opts.lora !== undefined) {
      if (!Array.isArray(opts.lora)) {
        return { status: 400, error: 'options.lora must be an array' };
      }
      validatedLora = [];
      for (const entry of opts.lora) {
        if (!isPlainObject(entry)) {
          return { status: 400, error: 'Each options.lora entry must be an object with a verified adapter path' };
        }
        if (typeof entry.path !== 'string' || !entry.path.trim()) {
          return { status: 400, error: 'Each options.lora entry must specify a non-empty adapter path' };
        }
        if (entry.scale !== undefined && (typeof entry.scale !== 'number' || !Number.isFinite(entry.scale))) {
          return { status: 400, error: 'Each options.lora scale must be a finite number' };
        }
        validatedLora.push({
          path: entry.path.trim(),
          scale: (entry.scale as number | undefined) ?? 1,
        });
      }
    }

    const available = await ensureLlmFunctions();
    if (!available) {
      return { status: 501, error: 'LLM functions not available' };
    }

    // Get backend status to determine which provider to use
    const backendStatus = await getBackendStatus();
    const provider = backendStatus?.resolvedBackend;

    // Only local inference backends may be served through /api/llm/chat
    if (provider !== 'llama-cpp' && provider !== 'ollama') {
      return { status: 503, error: 'Remote server has no configured and available inference backend or model' };
    }

    // Determine model to use
    const trimmedModel = typeof model === 'string' ? model.trim() : undefined;
    const modelToUse = trimmedModel && trimmedModel !== 'default' ? trimmedModel : backendStatus.model;
    if (!modelToUse) {
      return { status: 503, error: 'Remote server has no configured and available inference backend or model' };
    }

    console.log(`[llm-proxy] Chat request: provider=${provider}, model=${modelToUse}, messages=${normalizedMessages.length}`);

    const tools = opts.tools ?? body.tools;
    const toolChoice = opts.toolChoice ?? opts.tool_choice ?? body.toolChoice ?? body.tool_choice;
    const parallelToolCalls = opts.parallelToolCalls ?? opts.parallel_tool_calls ?? body.parallelToolCalls ?? body.parallel_tool_calls;

    // Call the provider
    const response = await callProvider(
      provider,
      normalizedMessages,
      {
        signal: req.signal,
        username: req.user.username,
        model: modelToUse,
        temperature: opts.temperature,
        maxTokens: opts.num_predict ?? opts.max_tokens ?? opts.maxTokens,
        topP: opts.top_p ?? opts.topP,
        topK: opts.top_k ?? opts.topK,
        minP: opts.min_p ?? opts.minP,
        repeatPenalty: opts.repeat_penalty ?? opts.repeatPenalty,
        seed: opts.seed,
        lora: validatedLora,
        format: typeof opts.format === 'string' ? opts.format : undefined,
        jsonSchema: isPlainObject(opts.format) ? opts.format : undefined,
        contextWindow: opts.num_ctx ?? opts.contextWindow,
        enableThinking: opts.think ?? opts.enableThinking,
        reasoningEffort: opts.reasoningEffort ?? opts.reasoning_effort,
        maxImageBytes: opts.maxImageBytes,
        allowedImageMimeTypes: opts.allowedImageMimeTypes,
        tools,
        toolChoice,
        parallelToolCalls,
        cachePrompt: opts.cachePrompt ?? opts.cache_prompt,
        idSlot: opts.idSlot ?? opts.id_slot,
      }
    );

    // Return Ollama/remote-server compatible response format
    return successResponse({
      message: {
        role: 'assistant',
        content: response.content,
        ...(response.thinking !== undefined ? { reasoning_content: response.thinking } : {}),
        ...(response.toolCalls?.length ? { tool_calls: response.toolCalls } : {}),
      },
      model: response.model || modelToUse,
      done: true,
      provider: response.provider,
      usage: response.usage,
      ...(response.thinking !== undefined ? { thinking: response.thinking } : {}),
      ...(response.toolCalls !== undefined ? { toolCalls: response.toolCalls } : {}),
      ...(response.finishReason !== undefined ? { finishReason: response.finishReason } : {}),
      ...(response.timings !== undefined ? { timings: response.timings } : {}),
    });
  } catch (error) {
    console.error('[llm-proxy] Chat failed:', error);
    if (error instanceof ProviderInputError) {
      return { status: 400, error: error.message };
    }
    return { status: 500, error: 'LLM chat request failed' };
  }
}
