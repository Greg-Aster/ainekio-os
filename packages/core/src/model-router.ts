/**
 * Model Router
 *
 * Unified interface for calling LLMs through role-based routing.
 * Handles provider dispatching, adapter loading, audit logging, and error handling.
 */

import { resolveModel, resolveModelById, resolveModelForCognitiveMode, type ModelRole, type ResolvedModel } from './model-resolver.js';
import { audit } from './audit.js';
import type { CognitiveModeId } from './cognitive-mode.js';
import { getUserContext } from './context.js';
import { getUser } from './users.js';
import { storageClient } from './storage-client.js';
import { callProvider, type ProviderOptions, type ProviderType, type ProviderProgressEvent } from './providers/bridge.js';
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
    minP?: number;
    repeatPenalty?: number;
    stream?: boolean;
    toolAccess?: 'read-only';
    reasoningEffort?: string;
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

const VALID_COGNITIVE_MODES = new Set<CognitiveModeId>(['dual', 'agent', 'emulation', 'environment']);

/**
 * Resolve the effective username for model routing.
 *
 * Explicit `userId` always takes precedence over ambient AsyncLocalStorage context so
 * cross-user calls never inherit another user's model registry or credentials.
 */
export function resolveModelUsername(userId?: string): string | undefined {
  const trimmed = typeof userId === 'string' ? userId.trim() : '';
  if (trimmed) {
    if (trimmed === 'anonymous') return undefined;
    return getUser(trimmed)?.username ?? trimmed;
  }

  const ctx = getUserContext();
  if (!ctx?.username || ctx.username === 'anonymous') {
    return undefined;
  }

  // Non-owner guest contexts may target the shared 'guest' profile,
  // but must never inherit another user's private profile via activeProfile.
  if (ctx.role === 'guest' && ctx.activeProfile === 'guest') {
    return 'guest';
  }
  return ctx.username;
}

/**
 * Resolve the effective cognitive mode for a target user without writing on read.
 */
export function getContextualCognitiveMode(
  explicitMode: string | undefined,
  username?: string,
): string | null {
  if (explicitMode !== undefined) {
    return explicitMode;
  }

  const targetUser = username ?? resolveModelUsername();
  if (!targetUser) {
    return null;
  }

  try {
    const readResult = storageClient.readSync({
      username: targetUser,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'cognitive-mode.json',
      encoding: 'utf8',
    });
    if (readResult.success && typeof readResult.data === 'string') {
      const parsed = JSON.parse(readResult.data) as { currentMode?: unknown };
      if (typeof parsed.currentMode === 'string' && VALID_COGNITIVE_MODES.has(parsed.currentMode as CognitiveModeId)) {
        return parsed.currentMode;
      }
      return null;
    }
    if (readResult.error && !readResult.error.startsWith('File not found:')) {
      throw new Error(readResult.error);
    }
    return null;
  } catch (error) {
    if (error instanceof Error && /locked|fallback|unavailable/i.test(error.message)) {
      throw error;
    }
    console.warn('[model-router] Failed to load cognitive mode for user:', error);
    return null;
  }
}

function applyResolvedOverrides(
  resolved: ResolvedModel,
  overrides?: Partial<ResolvedModel>,
): ResolvedModel {
  if (!overrides) return resolved;
  const clonedOverrides = structuredClone(overrides);
  return {
    ...resolved,
    ...clonedOverrides,
    adapters: clonedOverrides.adapters ? [...clonedOverrides.adapters] : [...resolved.adapters],
    roles: clonedOverrides.roles ? [...clonedOverrides.roles] : [...resolved.roles],
    capabilities: clonedOverrides.capabilities ? [...clonedOverrides.capabilities] : [...resolved.capabilities],
    options: clonedOverrides.options
      ? { ...resolved.options, ...clonedOverrides.options }
      : { ...resolved.options },
    metadata: clonedOverrides.metadata
      ? { ...resolved.metadata, ...clonedOverrides.metadata }
      : { ...resolved.metadata },
  };
}

function normalizeLoraOptions(rawLora: unknown): ProviderOptions['lora'] {
  if (rawLora === undefined) return undefined;
  if (!Array.isArray(rawLora)) {
    throw new Error('Invalid lora option: expected an array of adapter descriptors');
  }
  return rawLora.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid lora[${index}] entry: expected an object`);
    }
    const record = entry as { id?: unknown; path?: unknown; scale?: unknown };
    const scale = record.scale === undefined ? 1 : record.scale;
    if (typeof scale !== 'number' || !Number.isFinite(scale)) {
      throw new Error(`Invalid lora[${index}].scale: expected a finite number`);
    }
    if (record.id !== undefined && (typeof record.id !== 'number' || !Number.isInteger(record.id) || record.id < 0)) {
      throw new Error(`Invalid lora[${index}].id: expected a non-negative integer`);
    }
    if (record.path !== undefined && (typeof record.path !== 'string' || !record.path.trim())) {
      throw new Error(`Invalid lora[${index}].path: expected a non-empty string`);
    }
    return {
      ...(record.id !== undefined ? { id: record.id } : {}),
      ...(record.path !== undefined ? { path: record.path } : {}),
      scale,
    };
  });
}

// NOTE: buildPersonaContext() removed (2025-11-26)
// Persona injection now handled exclusively by persona_loader and persona_formatter graph nodes

/**
 * Call an LLM using role-based routing
 */
export async function callLLM(callOptions: RouterCallOptions): Promise<RouterResponse> {
  callOptions.signal?.throwIfAborted();
  const startTime = Date.now();

  // Resolve target user first so cognitive mode, model registry, and provider credentials all use the same identity.
  const username = resolveModelUsername(callOptions.userId);
  const effectiveCognitiveMode = getContextualCognitiveMode(callOptions.cognitiveMode, username);

  // Resolve the model for this role, then apply overrides uniformly regardless of resolution path.
  const baseResolved = callOptions.modelId
    ? resolveModelById(callOptions.modelId, username)
    : effectiveCognitiveMode
    ? resolveModelForCognitiveMode(effectiveCognitiveMode, callOptions.role, username)
    : resolveModel(callOptions.role, undefined, username);
  const resolved = applyResolvedOverrides(baseResolved, callOptions.overrides);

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

    const rawMaxTokens = (mergedOptions as Record<string, unknown>).max_tokens;
    const normalizedMaxTokens = mergedOptions.maxTokens
      ?? mergedOptions.num_predict
      ?? (typeof rawMaxTokens === 'number' ? rawMaxTokens : undefined);
    const rawRespFmt = (mergedOptions as Record<string, unknown>).responseFormat;
    const normalizedFormat = mergedOptions.format
      || ((mergedOptions as Record<string, unknown>).json === true
        || rawRespFmt === 'json'
        || (rawRespFmt && typeof rawRespFmt === 'object' && (rawRespFmt as Record<string, unknown>).type === 'json_object')
        ? 'json'
        : undefined);
    if (mergedOptions.toolAccess !== undefined && mergedOptions.toolAccess !== 'read-only') {
      throw new Error(`Unsupported toolAccess mode: ${String(mergedOptions.toolAccess)}`);
    }
    const hasNativeTools = Array.isArray(mergedOptions.tools) && mergedOptions.tools.length > 0;
    const rawNormalizedLora = normalizeLoraOptions(mergedOptions.lora);
    // A `tool-loop` specialist LoRA is trained exclusively for native tool-calling
    // turns (`EMBODIED_NATIVE_TOOLS`). When the same shared base deployment serves a
    // non-tool call (e.g., Active Operator JSON-schema assessment, wake-up greeting,
    // Big Brother result prose, or active-task target identification), zero its scale
    // per-request so the resident base model answers without out-of-distribution LoRA bleed.
    const normalizedLora = (
      resolved.metadata?.specialist === 'tool-loop'
      && !hasNativeTools
      && !callOptions.options?.lora
      && rawNormalizedLora
    )
      ? rawNormalizedLora.map(entry => ({ ...entry, scale: 0 }))
      : rawNormalizedLora;
    const rawReasoningEffort = mergedOptions.reasoningEffort ?? resolved.metadata?.reasoningEffort;
    const reasoningEffort = typeof rawReasoningEffort === 'string' && rawReasoningEffort.trim()
      ? rawReasoningEffort
      : undefined;

    const providerOptions: ProviderOptions = {
      username,
      model: resolved.model,
      endpoint: typeof mergedOptions.endpoint === 'string' ? mergedOptions.endpoint : undefined,
      lora: normalizedLora,
      toolAccess: mergedOptions.toolAccess,
      executionTarget: callOptions.executionTarget,
      signal: callOptions.signal,
      temperature: mergedOptions.temperature,
      maxTokens: normalizedMaxTokens,
      topP: mergedOptions.topP ?? mergedOptions.top_p,
      topK: mergedOptions.topK,
      minP: mergedOptions.minP ?? mergedOptions.min_p,
      seed: mergedOptions.seed,
      repeatPenalty: mergedOptions.repeatPenalty ?? mergedOptions.repeat_penalty,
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
      reasoningEffort,
    };

    // Call unified provider bridge
    const providerResponse = await callProvider(
      resolved.provider as ProviderType,
      messages,
      providerOptions,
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
  /** Cancellation signal forwarded to the embedding provider */
  signal?: AbortSignal;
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
  options.signal?.throwIfAborted();
  const startTime = Date.now();

  // Resolve target user first, then cognitive mode, then apply overrides uniformly.
  const username = resolveModelUsername(options.userId);
  const cognitiveMode = getContextualCognitiveMode(options.cognitiveMode, username);
  const baseResolved = cognitiveMode
    ? resolveModelForCognitiveMode(cognitiveMode, 'embedder', username)
    : resolveModel('embedder', undefined, username);
  const resolved = applyResolvedOverrides(baseResolved, options.overrides);

  try {
    let embeddings: number[];

    if (resolved.provider === 'llama-cpp') {
      // The selected deployment retains its configured host.
      const backendConfig = loadBackendConfig();
      const endpoint = typeof resolved.options.endpoint === 'string' ? resolved.options.endpoint : backendConfig.llamaCpp.endpoint;

      // The operation itself reports availability and inference failures. A
      // separate short health probe can time out while the service is healthy.
      embeddings = await embedWithLlamaCpp(options.text, {
        model: resolved.model,
        endpoint,
      }, options.signal);
    } else if (resolved.provider === 'ollama') {
      // Fallback to Ollama embeddings if configured
      const result = await ollama.embeddings(
        resolved.model,
        options.text,
        options.signal ? { signal: options.signal } : undefined,
      );
      embeddings = result.embedding;
    } else {
      throw new Error(`Unsupported embedding provider: ${resolved.provider}`);
    }

    if (!Array.isArray(embeddings) || embeddings.length === 0 || !embeddings.every(Number.isFinite)) {
      throw new Error(`Invalid embedding vector returned by ${resolved.provider} (${resolved.model}): expected a non-empty finite numeric array`);
    }

    const configuredDimensions = resolved.options?.dimensions;
    if (configuredDimensions !== undefined) {
      if (typeof configuredDimensions !== 'number' || !Number.isInteger(configuredDimensions) || configuredDimensions <= 0) {
        throw new Error(`Invalid configured embedding dimensions for ${resolved.id}: ${String(configuredDimensions)}`);
      }
      if (embeddings.length !== configuredDimensions) {
        throw new Error(`Embedding dimension mismatch for ${resolved.id}: configured ${configuredDimensions}, got ${embeddings.length}`);
      }
    }

    const dimensions = embeddings.length;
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
export async function isEmbeddingServiceAvailable(
  userId?: string,
  cognitiveMode?: CognitiveModeId | string,
): Promise<boolean> {
  try {
    const username = resolveModelUsername(userId);
    const effectiveCognitiveMode = getContextualCognitiveMode(cognitiveMode, username);
    const resolved = effectiveCognitiveMode
      ? resolveModelForCognitiveMode(effectiveCognitiveMode, 'embedder', username)
      : resolveModel('embedder', undefined, username);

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
