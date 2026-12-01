/**
 * Model Router
 *
 * Unified interface for calling LLMs through role-based routing.
 * Handles provider dispatching, adapter loading, audit logging, and error handling.
 */

import { resolveModel, resolveModelById, resolveModelForCognitiveMode, type ModelRole, type ResolvedModel } from './model-resolver.js';
import { audit } from './audit.js';
import { loadCognitiveMode } from './cognitive-mode.js';
import { getUserContext } from './context.js';
import { getUser } from './users.js';
import { callProvider, type ProviderType, type ProviderProgressEvent } from './providers/bridge.js';
import { ollama } from './ollama.js';
import { embedWithLlamaCpp, getLlamaCppStatus } from './providers/llama-cpp.js';
import { loadBackendConfig } from './llm-backend.js';
import { parseThinkingBlocks } from './nodes/output/thinking-stripper.node.js';
import {
  providerMessagesContainImages,
  type ProviderMessageContent,
  type ProviderResponse,
  type ProviderTimings,
  type ProviderToolCall,
  type ProviderToolChoice,
  type ProviderToolDefinition,
} from './providers/types.js';

// Re-export ModelRole and native tool-calling types for convenience
export type { ModelRole } from './model-resolver.js';
export { normalizeModelRole } from './model-resolver.js';
export type {
  ProviderTimings,
  ProviderToolCall,
  ProviderToolChoice,
  ProviderToolDefinition,
} from './providers/types.js';

export interface RouterMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: ProviderMessageContent | null;
  tool_call_id?: string;
  name?: string;
  reasoning_content?: string;
  tool_calls?: ProviderToolCall[];
}

export interface RouterCallOptions {
  signal?: AbortSignal;
  /** Placement required by an asynchronous task; never permits local inference. */
  executionTarget?: 'remote';
  role: ModelRole;
  /** Explicit registry selection; absent means follow the configured role/backend. */
  modelId?: string;
  messages: RouterMessage[];
  cognitiveMode?: string;
  /** User ID for context tracking */
  userId?: string;
  options?: {
    temperature?: number;
    maxTokens?: number;
    topP?: number;
    repeatPenalty?: number;
    stream?: boolean;
    tools?: ProviderToolDefinition[];
    toolChoice?: ProviderToolChoice;
    parallelToolCalls?: boolean;
    cachePrompt?: boolean;
    idSlot?: number;
    /**
     * Request Big Brother for this specific call (hybrid mode).
     * Explicit CLI delegation for callers that select tool execution.
     * Ordinary inference follows its assigned model role.
     */
    useBigBrother?: boolean;
    [key: string]: any;
  };
  overrides?: Partial<ResolvedModel>;
  /**
   * Callback for progress notifications (model loading, waiting, etc.)
   * Used to show status messages in the chat stream
   */
  onProgress?: (event: ModelProgressEvent) => void;
  /**
   * How long to keep the model loaded in VRAM after the request.
   * Use "0" to unload immediately (good for background agents).
   * Use "5m" for 5 minutes, etc. Default is Ollama's default (5 minutes).
   */
  keepAlive?: string | number;
}

export interface ModelProgressEvent {
  type: 'model_loading' | 'model_waiting' | 'model_ready' | 'model_switch';
  message: string;
  model?: string;
  currentModel?: string;
  elapsedMs?: number;
}

export interface RouterResponse {
  content: string;
  model: string;
  modelId: string;
  role: ModelRole;
  provider: string;
  tokens?: {
    prompt: number;
    completion: number;
    total: number;
  };
  latencyMs?: number;
  cached?: boolean;
  /** Extracted thinking/reasoning from <think> blocks or native reasoning_content (null if none) */
  thinking?: string | null;
  /** Structured native tool calls emitted by the model, if any */
  toolCalls?: ProviderToolCall[];
  /** Provider stop/finish reason (e.g. "stop", "tool_calls", "length") */
  finishReason?: string;
  /** Provider prompt/cache/decode timing telemetry when reported */
  timings?: ProviderTimings;
}

export function normalizeProviderReasoningResponse(
  providerResponse: Pick<ProviderResponse, 'content' | 'thinking' | 'toolCalls'>
): { thinking: string | null; stripped: string } {
  const parsed = parseThinkingBlocks(providerResponse.content || '')
  const nativeThinking = providerResponse.thinking?.trim() || null
  const thinkingParts = [nativeThinking, parsed.thinking]
    .filter((value): value is string => Boolean(value))
  const thinking = thinkingParts.length > 0
    ? Array.from(new Set(thinkingParts)).join('\n\n')
    : null
  const hasToolCalls = Array.isArray(providerResponse.toolCalls) && providerResponse.toolCalls.length > 0

  return {
    thinking,
    stripped: parsed.stripped || (!hasToolCalls && thinking
      ? '[Response incomplete - thinking exceeded token limit]'
      : ''),
  }
}

function getContextualCognitiveMode(explicitMode: string | undefined): string | null {
  if (explicitMode !== undefined) {
    return explicitMode;
  }

  const ctx = getUserContext();
  if (!ctx) {
    return null;
  }

  try {
    const modeConfig = loadCognitiveMode();
    return modeConfig.currentMode ?? null;
  } catch (error) {
    console.warn('[model-router] Failed to load cognitive mode from user context:', error);
    return null;
  }
}

// NOTE: buildPersonaContext() removed (2025-11-26)
// Persona injection now handled exclusively by persona_loader and persona_formatter graph nodes

function resolveModelUsername(userId?: string): string | undefined {
  const ctx = getUserContext();
  if (ctx?.username) return ctx.username;
  if (!userId) return undefined;
  return getUser(userId)?.username ?? userId;
}

/**
 * Call an LLM using role-based routing
 */
export async function callLLM(callOptions: RouterCallOptions): Promise<RouterResponse> {
  callOptions.signal?.throwIfAborted();
  const startTime = Date.now();

  const effectiveCognitiveMode = getContextualCognitiveMode(callOptions.cognitiveMode);

  // Get username from context for user-specific model config (profiles/{username}/etc/models.json)
  // Resolve UUID userId to username when AsyncLocalStorage context is absent
  const username = resolveModelUsername(callOptions.userId);

  // Resolve the model for this role (using user-specific models.json if available)
  const resolved = callOptions.modelId
    ? resolveModelById(callOptions.modelId, username)
    : effectiveCognitiveMode
    ? resolveModelForCognitiveMode(effectiveCognitiveMode, callOptions.role, username)
    : resolveModel(callOptions.role, callOptions.overrides, username);

  // NOTE: Legacy persona injection removed (2025-11-26)
  // Persona is now explicitly injected via persona_loader and persona_formatter nodes
  // in the cognitive graphs. This makes persona flow visible and editable in the graph editor.
  // Response Synthesizer applies persona voice to final output only.
  const messages = callOptions.messages;
  const hasImages = providerMessagesContainImages(messages);

  // Merge options: model defaults + call-specific options
  const mergedOptions = {
    ...resolved.options,
    ...callOptions.options,
  };

  // Dispatch to provider via unified bridge
  let response: RouterResponse;

  try {
    // Convert progress callback
    const bridgeProgress = callOptions.onProgress
      ? (event: ProviderProgressEvent) => {
          const typeMap: Record<string, ModelProgressEvent['type']> = {
            'queued': 'model_waiting',
            'loading': 'model_loading',
            'running': 'model_loading',
            'completed': 'model_ready',
            'failed': 'model_loading',
          };
          callOptions.onProgress!({
            type: typeMap[event.phase] || 'model_loading',
            message: event.message,
            model: resolved.model,
            elapsedMs: event.elapsedMs,
          });
        }
      : undefined;

    const normalizedMaxTokens = mergedOptions.maxTokens
      || mergedOptions.num_predict
      || (typeof (mergedOptions as Record<string, unknown>).max_tokens === 'number'
        ? (mergedOptions as Record<string, unknown>).max_tokens as number
        : undefined);
    const rawRespFmt = (mergedOptions as Record<string, unknown>).responseFormat;
    const normalizedFormat = mergedOptions.format
      || ((mergedOptions as Record<string, unknown>).json === true
        || rawRespFmt === 'json'
        || (rawRespFmt && typeof rawRespFmt === 'object' && (rawRespFmt as Record<string, unknown>).type === 'json_object')
        ? 'json'
        : undefined);

    // Call unified provider bridge
    const providerResponse = await callProvider(
      resolved.provider as ProviderType,
      messages,
      {
        model: resolved.model,
        endpoint: typeof mergedOptions.endpoint === 'string' ? mergedOptions.endpoint : undefined,
        lora: mergedOptions.lora,
        executionTarget: callOptions.executionTarget,
        signal: callOptions.signal,
        temperature: mergedOptions.temperature,
        maxTokens: normalizedMaxTokens,
        topP: mergedOptions.topP || mergedOptions.top_p,
        topK: mergedOptions.topK,
        seed: mergedOptions.seed,
        repeatPenalty: mergedOptions.repeatPenalty || mergedOptions.repeat_penalty,
        format: normalizedFormat,
        jsonSchema: mergedOptions.jsonSchema,
        jsonSchemaMode: mergedOptions.jsonSchemaMode,
        keepAlive: (callOptions.keepAlive ?? mergedOptions.keepAlive) as string | undefined,
        contextWindow: mergedOptions.contextWindow,
        enableThinking: mergedOptions.enableThinking,
        maxImageBytes: mergedOptions.maxImageBytes,
        allowedImageMimeTypes: mergedOptions.allowedImageMimeTypes,
        modelCapabilities: resolved.capabilities,
        tools: mergedOptions.tools,
        toolChoice: mergedOptions.toolChoice,
        parallelToolCalls: mergedOptions.parallelToolCalls,
        cachePrompt: mergedOptions.cachePrompt,
        idSlot: mergedOptions.idSlot,
        endpointTier: typeof resolved.metadata?.endpointTier === 'string'
          ? resolved.metadata.endpointTier
          : undefined,
        useBigBrother: mergedOptions.useBigBrother,
        cliProvider: (resolved.metadata?.cliProvider === 'claude-code'
          || resolved.metadata?.cliProvider === 'codex'
          || resolved.metadata?.cliProvider === 'gemini')
          ? resolved.metadata.cliProvider
          : undefined,
        reasoningEffort: typeof resolved.metadata?.reasoningEffort === 'string'
          ? resolved.metadata.reasoningEffort
          : undefined,
      },
      bridgeProgress
    );

    // Normalize both legacy inline <think> blocks and provider-native reasoning
    // fields without leaking reasoning into user-visible response content.
    const { thinking, stripped } = normalizeProviderReasoningResponse(providerResponse);
    const cached = Boolean((providerResponse.timings?.cacheN ?? 0) > 0);

    // Convert to RouterResponse
    response = {
      content: stripped, // Use stripped content (without <think> blocks)
      model: providerResponse.model,
      modelId: resolved.id,
      role: callOptions.role,
      provider: providerResponse.provider,
      tokens: providerResponse.usage ? {
        prompt: providerResponse.usage.promptTokens,
        completion: providerResponse.usage.completionTokens,
        total: providerResponse.usage.totalTokens,
      } : undefined,
      cached,
      thinking, // Include extracted thinking/reasoning
      ...(providerResponse.toolCalls?.length ? { toolCalls: providerResponse.toolCalls } : {}),
      ...(providerResponse.finishReason !== undefined ? { finishReason: providerResponse.finishReason } : {}),
      ...(providerResponse.timings ? { timings: providerResponse.timings } : {}),
    };

    // Add metadata to response
    response.modelId = resolved.id;
    response.role = callOptions.role;
    response.latencyMs = Date.now() - startTime;

    // Audit the LLM call
    audit({
      level: 'info',
      category: 'system',
      event: 'llm_call',
      actor: 'model_router',
      details: {
        role: callOptions.role,
        modelId: response.modelId,
        provider: providerResponse.provider,
        model: providerResponse.model,
        adapters: resolved.adapters,
        cognitiveMode: effectiveCognitiveMode,
        latencyMs: response.latencyMs,
        tokens: response.tokens,
        cached: response.cached || false,
        ...(providerResponse.timings?.cacheN !== undefined ? { cacheN: providerResponse.timings.cacheN } : {}),
        ...(providerResponse.timings?.promptMs !== undefined ? { promptMs: providerResponse.timings.promptMs } : {}),
        ...(providerResponse.toolCalls?.length ? { toolCallCount: providerResponse.toolCalls.length } : {}),
        ...(providerResponse.finishReason !== undefined ? { finishReason: providerResponse.finishReason } : {}),
        hadThinking: !!thinking,
        thinkingLength: thinking?.length || 0,
        imageInput: hasImages,
      },
    });

    return response;

  } catch (error) {
    const latencyMs = Date.now() - startTime;

    // Audit the error
    audit({
      level: 'error',
      category: 'system',
      event: 'llm_call_error',
      actor: 'model_router',
      details: {
        role: callOptions.role,
        modelId: resolved.id,
        provider: resolved.provider,
        model: resolved.model,
        cognitiveMode: effectiveCognitiveMode,
        error: (error as Error).message,
        latencyMs,
        imageInput: hasImages,
      },
    });

    throw error;
  }
}

/**
 * Helper: Call LLM and return just the text content
 */
export async function callLLMText(callOptions: RouterCallOptions): Promise<string> {
  const response = await callLLM(callOptions);
  return response.content;
}

/**
 * Helper: Call LLM with a simple prompt (single user message)
 */
export async function callLLMPrompt(
  role: ModelRole,
  prompt: string,
  options?: RouterCallOptions['options']
): Promise<string> {
  const response = await callLLM({
    role,
    messages: [{ role: 'user', content: prompt }],
    options,
  });
  return response.content;
}

/**
 * Helper: Call LLM and return parsed JSON response
 * Uses Ollama's JSON mode to ensure structured output
 */
export async function callLLMJSON<T = any>(
  role: ModelRole,
  messages: RouterMessage[],
  options?: RouterCallOptions['options']
): Promise<T> {
  const response = await callLLM({
    role,
    messages,
    options: {
      ...options,
      format: 'json' // Enable Ollama JSON mode
    }
  });

  try {
    return JSON.parse(response.content) as T;
  } catch (error) {
    console.error('[callLLMJSON] Failed to parse JSON response:', response.content);
    throw new Error(`LLM returned invalid JSON: ${(error as Error).message}`);
  }
}

/**
 * Helper: Check if a model is available for a role
 */
export async function isModelAvailable(role: ModelRole, userId?: string): Promise<boolean> {
  try {
    // Get username from context for user-specific model config
    const username = resolveModelUsername(userId);

    const resolved = resolveModel(role, undefined, username);

    // For Ollama, check if the model is loaded
    if (resolved.provider === 'ollama') {
      const models = await ollama.listModels();
      return models.some(m => m.name === resolved.model || m.name.startsWith(resolved.model + ':'));
    }

    // For other providers, assume available if resolved
    return true;
  } catch {
    return false;
  }
}

// ============================================================================
// Embedding Support
// ============================================================================

export interface EmbeddingCallOptions {
  /** Saved role assignment for this cognitive mode. */
  cognitiveMode?: string;
  /** Text to embed */
  text: string;
  /** User ID for context tracking */
  userId?: string;
  /** Override model options */
  overrides?: Partial<ResolvedModel>;
}

export interface EmbeddingResponse {
  /** The embedding vector */
  embeddings: number[];
  /** Model used for embedding */
  model: string;
  /** Model ID from registry */
  modelId: string;
  /** Provider used */
  provider: string;
  /** Vector dimensions */
  dimensions: number;
  /** Latency in ms */
  latencyMs?: number;
}

/**
 * Generate embeddings using role-based routing
 *
 * Routes to the configured embedder model (the shared native llama.cpp host by default).
 * Embedding CPU/GPU placement belongs to its native model preset.
 */
export async function callEmbeddings(options: EmbeddingCallOptions): Promise<EmbeddingResponse> {
  const startTime = Date.now();

  // Get username from context for user-specific model config
  const username = resolveModelUsername(options.userId);

  // Resolve the embedder model
  const cognitiveMode = getContextualCognitiveMode(options.cognitiveMode);
  const resolved = cognitiveMode && !options.overrides
    ? resolveModelForCognitiveMode(cognitiveMode, 'embedder', username)
    : resolveModel('embedder', options.overrides, username);

  try {
    let embeddings: number[];
    let dimensions: number;

    if (resolved.provider === 'llama-cpp') {
      // The selected deployment retains its configured host.
      const backendConfig = loadBackendConfig();
      const endpoint = typeof resolved.options.endpoint === 'string' ? resolved.options.endpoint : backendConfig.llamaCpp.endpoint;

      // The operation itself reports availability and inference failures. A
      // separate short health probe can time out while the service is healthy.
      embeddings = await embedWithLlamaCpp(options.text, {
        model: resolved.model,
        endpoint,
      });

      dimensions = typeof resolved.options?.dimensions === 'number'
        ? resolved.options.dimensions
        : embeddings.length;
    } else if (resolved.provider === 'ollama') {
      // Fallback to Ollama embeddings if configured
      const result = await ollama.embeddings(resolved.model, options.text);
      embeddings = result.embedding;
      dimensions = embeddings.length;
    } else {
      throw new Error(`Unsupported embedding provider: ${resolved.provider}`);
    }

    const latencyMs = Date.now() - startTime;

    // Audit the embedding call
    audit({
      level: 'info',
      category: 'system',
      event: 'embedding_call',
      actor: 'model_router',
      details: {
        modelId: resolved.id,
        provider: resolved.provider,
        model: resolved.model,
        textLength: options.text.length,
        dimensions,
        latencyMs,
      },
    });

    return {
      embeddings,
      model: resolved.model,
      modelId: resolved.id,
      provider: resolved.provider,
      dimensions,
      latencyMs,
    };

  } catch (error) {
    const latencyMs = Date.now() - startTime;

    // Audit the error
    audit({
      level: 'error',
      category: 'system',
      event: 'embedding_call_error',
      actor: 'model_router',
      details: {
        modelId: resolved.id,
        provider: resolved.provider,
        model: resolved.model,
        error: (error as Error).message,
        latencyMs,
      },
    });

    throw error;
  }
}

/**
 * Check if the embedding service is available
 */
export async function isEmbeddingServiceAvailable(userId?: string): Promise<boolean> {
  try {
    const username = resolveModelUsername(userId);

    const resolved = resolveModel('embedder', undefined, username);

    if (resolved.provider === 'llama-cpp') {
      const backendConfig = loadBackendConfig();
      const endpoint = typeof resolved.options.endpoint === 'string' ? resolved.options.endpoint : backendConfig.llamaCpp.endpoint;
      return (await getLlamaCppStatus({ ...backendConfig.llamaCpp, model: resolved.model, endpoint })).running;
    }

    if (resolved.provider === 'ollama') {
      const models = await ollama.listModels();
      return models.some(m => m.name === resolved.model || m.name.startsWith(resolved.model + ':'));
    }

    return false;
  } catch {
    return false;
  }
}
