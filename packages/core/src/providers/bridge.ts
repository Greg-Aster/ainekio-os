/**
 * Provider Bridge (Core)
 *
 * Unified entry point for ALL LLM providers.
 * - Local providers (llama-cpp, ollama, mock) are handled here
 * - Cloud providers (RunPod) are owned by the Core provider layer
 *
 * model-router.ts calls this ONE function - it knows nothing about specific providers.
 *
 * Explicit assignments retain their provider; only the generic local slot uses backend selection.
 *
 * Web and mobile use the same provider implementations.
 */

import {
  ollama,
  isRunning as isOllamaRunning,
  buildOllamaChatMessages,
  normalizeOllamaChatResponse,
  resolveOllamaThinkingMode,
} from '../models/ollama.js';
import { callLlamaCpp } from './llama-cpp.js';
import { loadBackendConfig, getBackendStatus } from '../models/llm-backend.js';
import { loadDeploymentConfig } from '../system/deployment.js';
import { callCloudProvider } from './cloud.js';
import {
  callRemoteProvider as callDirectRemoteProvider,
  type RemoteProviderCredentials,
  type RemoteProviderName,
} from './remote.js';
import { getUserContext } from '../storage/context.js';
import { loadProviderPolicy, resolveProviderCredentials } from '../models/llm-config.js';
import { loadFreshOperatorConfig } from '../settings/config.js';
import { assertResolvedRemoteHostSafe, isValidRemoteSessionId } from '../security/network-url-guard.js';
import { getUserByUsername } from '../auth/users.js';

// Track if we've already logged the active backend
let backendLoggedOnce = false;
import {
  type ProviderMessage,
  type ProviderOptions,
  type ProviderResponse,
  type ProviderProgressCallback,
  type ProviderConfig,
  type ProviderTimings,
  type ProviderToolCall,
  type ProviderType,
  ProviderInputError,
  inspectProviderMessages,
  providerImagePolicyFromOptions,
  isCloudProvider,
  isRemoteServerProvider,
} from './types.js';

function messageText(message: ProviderMessage): string {
  if (message.content == null) return '';
  if (typeof message.content === 'string') return message.content;
  return message.content
    .filter(part => part.type === 'text')
    .map(part => part.text)
    .join('\n');
}

function normalizeRemoteToolCalls(raw: unknown): ProviderToolCall[] {
  if (!Array.isArray(raw)) return [];
  const normalized: ProviderToolCall[] = [];
  for (let index = 0; index < raw.length; index++) {
    const entry = raw[index] as Record<string, unknown> | null | undefined;
    const fn = entry?.function as Record<string, unknown> | null | undefined;
    const name = typeof fn?.name === 'string' ? fn.name.trim() : '';
    if (!name) continue;
    const id = typeof entry?.id === 'string' && entry.id.trim() ? entry.id : `call_${index}`;
    const args = typeof fn?.arguments === 'string'
      ? fn.arguments
      : fn?.arguments !== undefined
        ? JSON.stringify(fn.arguments)
        : '{}';
    normalized.push({ id, type: 'function', function: { name, arguments: args } });
  }
  return normalized;
}

function normalizeRemoteTimings(raw: unknown): ProviderTimings | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const source = raw as Record<string, unknown>;
  const timings: ProviderTimings = {};
  const readFinite = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  const cacheN = readFinite(source.cacheN ?? source.cache_n);
  const promptN = readFinite(source.promptN ?? source.prompt_n);
  const promptMs = readFinite(source.promptMs ?? source.prompt_ms);
  const predictedN = readFinite(source.predictedN ?? source.predicted_n);
  const predictedMs = readFinite(source.predictedMs ?? source.predicted_ms);
  if (cacheN !== undefined) timings.cacheN = cacheN;
  if (promptN !== undefined) timings.promptN = promptN;
  if (promptMs !== undefined) timings.promptMs = promptMs;
  if (predictedN !== undefined) timings.predictedN = predictedN;
  if (predictedMs !== undefined) timings.predictedMs = predictedMs;
  return Object.keys(timings).length > 0 ? timings : undefined;
}

export function assertAdapterPreservesImageInput(provider: string, imageCount: number): void {
  if (imageCount > 0) {
    throw new ProviderInputError(`${provider} does not preserve image content in its current MetaHuman adapter.`)
  }
}

// Re-export types for convenience
export * from './types.js';

function isAuthorizedForDeploymentFallback(username: string | undefined): boolean {
  if (!loadProviderPolicy().allowSystemFallback) return false;
  if (!username || !username.trim()) return false;
  const trimmed = username.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'guest' || lower === 'anonymous') return false;
  const ctx = getUserContext();
  if (ctx && ctx.username === trimmed && ctx.role === 'guest') return false;
  const user = getUserByUsername(trimmed);
  if (user && user.role === 'guest') return false;
  return true;
}

function loadCloudProviderConfig(username: string | undefined): ProviderConfig {
  const deploymentConfig = loadDeploymentConfig();
  const userCreds = resolveProviderCredentials(username, 'runpod');
  if (userCreds?.apiKey) {
    return {
      runpod: {
        apiKey: userCreds.apiKey,
        endpoints: {
          ...(deploymentConfig.server?.runpod?.endpoints ?? {}),
          ...(userCreds.endpoint ? { default: userCreds.endpoint } : {}),
        },
        endpointTiers: deploymentConfig.server?.runpod?.endpointTiers,
      },
    };
  }
  return {
    runpod: isAuthorizedForDeploymentFallback(username)
      ? deploymentConfig.server?.runpod
      : undefined,
  };
}

/**
 * Call an LLM provider
 *
 * This is the ONLY function model-router needs to call.
 * Routes to local or cloud provider based on provider type.
 *
 * For generic 'local' calls, routes to the active backend
 * (Ollama, llama.cpp, or remote) based on etc/llm-backend.json configuration.
 */
export async function callProvider(
  providerName: ProviderType,
  messages: ProviderMessage[],
  options: ProviderOptions,
  onProgress?: ProviderProgressCallback
): Promise<ProviderResponse> {
  const imagePolicy = providerImagePolicyFromOptions(options)
  const contentInspection = inspectProviderMessages(messages, imagePolicy)
  const hasImages = contentInspection.imageCount > 0
  const declaredCapabilities = options.modelCapabilities || []
  // Explicit placement replaces a local role with the configured remote model.
  // Its image capability is checked by that server/provider, not the local role.
  const configuredRemote = options.executionTarget === 'remote'
    && !isRemoteServerProvider(providerName) && !isCloudProvider(providerName)
  if (hasImages && !configuredRemote && declaredCapabilities.length > 0
    && !declaredCapabilities.some(capability => capability === 'image' || capability === 'vision')) {
    throw new ProviderInputError(`The selected model ${options.model || 'unknown'} is not configured for image input.`)
  }

  const username = options?.username ?? getUserContext()?.username;

  // Explicit remote placement and remote role assignments must not probe,
  // start, or depend on a local model (including local Big Brother execution).
  if (isRemoteServerProvider(providerName)) {
    return callRemoteServerProvider(messages, options, username, onProgress);
  }
  if (providerName === 'gemini' || providerName === 'openai' || providerName === 'openrouter' || providerName === 'claude') {
    if (providerName !== 'gemini') {
      assertAdapterPreservesImageInput(providerName, contentInspection.imageCount);
    }
    const resolved = resolveProviderCredentials(username, providerName);
    if (!resolved?.apiKey) {
      throw new Error(`No API key found for ${providerName}. Configure credentials in profiles/${username || '<user>'}/etc/llm-credentials.json or enable system fallback policy.`);
    }
    onProgress?.({ phase: 'running', message: `Calling ${providerName} (${options.model || 'default'})...` });
    const response = await callDirectRemoteProvider(
      { provider: providerName, apiKey: resolved.apiKey, endpoint: resolved.endpoint || options.endpoint, model: options.model },
      messages,
      options,
    );
    onProgress?.({ phase: 'completed', message: `${providerName} response received` });
    return response;
  }
  if (options.executionTarget === 'remote') {
    if (isCloudProvider(providerName)) {
      assertAdapterPreservesImageInput(providerName, contentInspection.imageCount)
      return callCloudProvider(providerName, messages, options, loadCloudProviderConfig(username), onProgress);
    }
    const backend = loadBackendConfig();
    return callRemoteProvider(messages, { ...options, model: backend.remote?.model || 'default' }, backend, username, onProgress);
  }

  // =========================================================================
  // BACKEND AVAILABILITY CHECK: Fail fast if no LLM backend is available
  // NO FALLBACKS - if the configured backend isn't working, STOP and notify user
  // =========================================================================
  const shouldUseBigBrother = providerName === 'big-brother' || options.useBigBrother === true;

  if (shouldUseBigBrother) {
    const operatorConfig = username ? loadFreshOperatorConfig(username) : null;
    // Use the provider-agnostic escalation system
    const {
      ensureBackendsInitialized,
      escalate,
      getActiveBackend,
      getBackend,
    } = await import('../models/escalation-backend.js');

    // Get configured backend from operator.json or explicit role metadata
    const preferredBackend = options.cliProvider || operatorConfig?.bigBrotherMode?.provider;
    await ensureBackendsInitialized();
    const backend = preferredBackend
      ? getBackend(preferredBackend)
      : getActiveBackend(username);
    const backendName = preferredBackend || backend?.name || 'Big Brother';
    const resolvedBackendId = backend?.id || preferredBackend
    const preservesImages = resolvedBackendId === 'codex' || resolvedBackendId === 'gemini'
    if (!preservesImages) {
      assertAdapterPreservesImageInput(backendName, contentInspection.imageCount)
    }

    console.log('[provider-bridge] Big Brother routing enabled', {
      preferredBackend,
      resolvedBackend: backend?.id || backend?.name || 'unknown',
    });

    onProgress?.({ phase: 'loading', message: `${backendName}: Starting...` });

    // CLI providers receive their response contract as instructions. Their native
    // strict-schema modes cannot represent all workflow schemas (optional fields
    // and open objects); the calling workflow retains response validation.
    let responseInstructions: string | undefined;
    if (options.jsonSchema || options.format === 'json') {
      responseInstructions = 'Return only the final JSON value, without Markdown fences or surrounding commentary.';
      if (options.jsonSchema) {
        responseInstructions += `\nThe final response must conform to this JSON Schema:\n${JSON.stringify(options.jsonSchema)}`;
      }
    }
    const nativeMessages = resolvedBackendId === 'codex' || resolvedBackendId === 'gemini';
    if (options.toolAccess === 'read-only' && !nativeMessages) {
      throw new Error('This model backend does not provide the requested read-only terminal tool access');
    }
    const prompt = nativeMessages ? '' : messages.map(m =>
      `[${m.role === 'system' ? 'System' : m.role === 'user' ? 'User' : m.role === 'tool' ? 'Tool' : 'Assistant'}]: ${messageText(m)}`
    ).join('\n\n') + (responseInstructions ? `\n\n[System]: ${responseInstructions}` : '');

    onProgress?.({ phase: 'running', message: `${backendName}: Processing...` });

    // Execute through the configured backend (provider-agnostic)
    const result = await escalate(prompt, {
      signal: options.signal,
      enableThinking: options.enableThinking,
      toolAccess: options.toolAccess,
      username,
      preferredBackend,
      ...(options.cliProvider && options.model ? { model: options.model } : {}),
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
      ...(nativeMessages ? { modelRequest: { messages, ...(responseInstructions ? { responseInstructions } : {}),
        ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}) } } : {}),
    });

    // NO FALLBACK - if Big Brother fails, throw and stop
    if (!result.success) {
      const errorMsg = `Big Brother (${backendName}) failed: ${result.error || 'Unknown error'}. Check Big Brother terminal status.`;
      console.error(`[provider-bridge] ${errorMsg}`);
      throw new Error(errorMsg);
    }

    onProgress?.({ phase: 'completed', message: `${backendName}: Response received` });

    return {
      content: result.output,
      model: (options.cliProvider && options.model) || operatorConfig?.bigBrotherMode?.model || preferredBackend || 'big-brother',
      provider: 'big-brother',
    };
  }

  // A registered llama.cpp role retains its serving endpoint and request adapters.
  // Role assignment retains its selected provider.
  if (providerName === 'llama-cpp') {
    return callLlamaCppProvider(messages, options, username, onProgress);
  }
  if (isCloudProvider(providerName)) {
    assertAdapterPreservesImageInput(providerName, contentInspection.imageCount);
    return callCloudProvider(providerName, messages, options, loadCloudProviderConfig(username), onProgress);
  }

  switch (providerName) {
    case 'ollama':
      return callOllamaProvider(messages, options, username, onProgress);
    case 'local': {
      // Only the explicitly selected generic local slot follows deployment settings.
      const backend = loadBackendConfig();
      const status = await getBackendStatus();
      switch (status.resolvedBackend) {
        case 'llama-cpp': return callLlamaCppProvider(messages, options, username, onProgress);
        case 'ollama': return callOllamaProvider(messages, options, username, onProgress);
        case 'remote': return callRemoteProvider(messages, options, backend, username, onProgress);
        default: throw new Error(`No local backend available: ${status.reason || status.health}`);
      }
    }

    case 'mock':
      assertAdapterPreservesImageInput('Mock provider', contentInspection.imageCount)
      return callMockProvider(messages, options);

    default:
      throw new Error(`Unknown provider: ${providerName}`);
  }
}

/**
 * Call a remote provider (Claude, RunPod, OpenRouter, OpenAI, Gemini)
 */
async function callRemoteProvider(
  messages: ProviderMessage[],
  options: ProviderOptions,
  backendConfig: any,
  username: string | undefined,
  onProgress?: ProviderProgressCallback
): Promise<ProviderResponse> {
  if (backendConfig.remote?.provider === 'server') {
    return callRemoteServerProvider(messages, options, username, onProgress);
  }
  const remoteConfig = backendConfig.remote;
  if (!remoteConfig?.provider) {
    throw new Error('No remote provider configured');
  }
  if (remoteConfig.provider !== 'gemini') {
    const inspection = inspectProviderMessages(messages, providerImagePolicyFromOptions(options))
    assertAdapterPreservesImageInput('Remote provider', inspection.imageCount)
  }

  onProgress?.({ phase: 'running', message: `Using remote provider: ${remoteConfig.provider}` });

  const supportedProviders: RemoteProviderName[] = ['runpod', 'claude', 'openrouter', 'openai', 'gemini'];
  if (!supportedProviders.includes(remoteConfig.provider as RemoteProviderName)) {
    throw new Error(`Unsupported remote provider: ${remoteConfig.provider}`);
  }

  const provider = remoteConfig.provider as RemoteProviderName;
  const resolved = resolveProviderCredentials(username, provider);
  if (!resolved?.apiKey) {
    throw new Error(`No API key found for ${provider}. Configure credentials in profiles/${username || '<user>'}/etc/llm-credentials.json or enable system fallback policy.`);
  }

  const credentials: RemoteProviderCredentials = {
    provider,
    apiKey: resolved.apiKey,
    endpoint: resolved.endpoint || options.endpoint,
    model: remoteConfig.model || options.model,
  };

  const response = await callDirectRemoteProvider(credentials, messages, {
    ...options,
    model: options.model || remoteConfig.model,
  });

  onProgress?.({ phase: 'completed', message: 'Remote response received' });

  return response;
}

/**
 * Call a remote MetaHuman server provider
 * Proxies LLM requests to a connected remote server (e.g., desktop via Cloudflare tunnel)
 */
async function callRemoteServerProvider(
  messages: ProviderMessage[],
  options: ProviderOptions,
  username: string | undefined,
  onProgress?: ProviderProgressCallback
): Promise<ProviderResponse> {
  const credentials = resolveProviderCredentials(username, 'server');
  if (!credentials?.endpoint || !credentials.apiKey) {
    throw new Error('Remote server login is unavailable. Connect in Settings → Backend → Remote Server.');
  }
  if (!isValidRemoteSessionId(credentials.apiKey)) {
    throw new Error('Remote server session ID is invalid. Reconnect in Settings → Backend → Remote Server.');
  }
  const serverUrl = await assertResolvedRemoteHostSafe(credentials.endpoint, undefined, {
    label: 'Remote server URL',
  });
  const model = options.model || 'default';

  onProgress?.({ phase: 'loading', message: `Connecting to remote server...` });

  // Build headers with session cookie for authentication
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
  };

  // Use session cookie - obtained via /api/auth/login on connect
  headers['Cookie'] = `mh_session=${credentials.apiKey}`;

  onProgress?.({ phase: 'running', message: `Generating with remote server (${model})...` });

  try {
    // Proxy to the remote server's LLM chat endpoint
    // This routes to whatever backend is active on the remote server (Ollama or llama.cpp)
    const llmUrl = `${serverUrl}/api/llm/chat`;

    const response = await fetch(llmUrl, {
      signal: options.signal,
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify({
        model,
        messages,
        options: {
          temperature: options.temperature,
          num_predict: options.maxTokens,
          top_p: options.topP,
          top_k: options.topK,
          min_p: options.minP,
          repeat_penalty: options.repeatPenalty,
          lora: options.lora,
          format: options.jsonSchema || options.format,
          num_ctx: options.contextWindow,
          think: options.enableThinking,
          maxImageBytes: options.maxImageBytes,
          allowedImageMimeTypes: options.allowedImageMimeTypes,
          ...(options.tools?.length ? { tools: options.tools } : {}),
          ...(options.toolChoice !== undefined ? { toolChoice: options.toolChoice } : {}),
          ...(options.parallelToolCalls !== undefined ? { parallelToolCalls: options.parallelToolCalls } : {}),
          ...(options.cachePrompt !== undefined ? { cachePrompt: options.cachePrompt } : {}),
          ...(options.idSlot !== undefined ? { idSlot: options.idSlot } : {}),
        },
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Remote server error (${response.status}): ${errorText}`);
    }

    const data = await response.json();

    onProgress?.({ phase: 'completed', message: `Remote server response received` });

    // Handle response from /api/llm/chat endpoint
    // Format: { message: { role, content, reasoning_content?, tool_calls? }, model, done, provider, usage, timings? }
    const rawMessage = data.message ?? data.choices?.[0]?.message;
    const toolCalls = normalizeRemoteToolCalls(rawMessage?.tool_calls ?? data.toolCalls ?? data.tool_calls);
    const rawContent = rawMessage?.content ?? data.content;
    const content = typeof rawContent === 'string' ? rawContent : '';
    if (!content.trim() && toolCalls.length === 0) throw new Error('Remote server returned no model content');

    const thinking = typeof data.thinking === 'string'
      ? data.thinking
      : typeof rawMessage?.reasoning_content === 'string'
        ? rawMessage.reasoning_content
        : typeof rawMessage?.thinking === 'string'
          ? rawMessage.thinking
          : undefined;
    const finishReason = typeof data.finishReason === 'string'
      ? data.finishReason
      : typeof data.finish_reason === 'string'
        ? data.finish_reason
        : typeof data.choices?.[0]?.finish_reason === 'string'
          ? data.choices[0].finish_reason
          : undefined;
    const timings = normalizeRemoteTimings(data.timings);

    return {
      content,
      ...(thinking !== undefined ? { thinking } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(finishReason !== undefined ? { finishReason } : {}),
      ...(timings ? { timings } : {}),
      model: data.model || model,
      provider: 'remote-server',
      usage: data.usage ? {
        promptTokens: data.usage.promptTokens || data.usage.prompt_tokens || 0,
        completionTokens: data.usage.completionTokens || data.usage.completion_tokens || 0,
        totalTokens: data.usage.totalTokens || data.usage.total_tokens || 0,
      } : undefined,
    };
  } catch (error) {
    onProgress?.({ phase: 'failed', message: `Remote server failed: ${(error as Error).message}` });
    throw error;
  }
}

async function callLlamaCppProvider(
  messages: ProviderMessage[],
  options: ProviderOptions,
  username: string | undefined,
  onProgress?: ProviderProgressCallback
): Promise<ProviderResponse> {
  const backend = loadBackendConfig();
  const config = { ...backend.llamaCpp,
    endpoint: options.endpoint ?? backend.llamaCpp.endpoint,
    model: options.model ?? backend.llamaCpp.model,
    contextWindow: options.contextWindow ?? backend.llamaCpp.contextWindow,
    capabilities: (options.modelCapabilities?.length ? options.modelCapabilities : backend.llamaCpp.capabilities) as Array<'text' | 'image'>,
  };
  const { assertTrainingModelApproved } = await import('../training/adapters.js');
  await assertTrainingModelApproved(username, 'llama-cpp', config.model, { ...options, endpoint: config.endpoint });
  return callLlamaCpp(config, messages, options, onProgress);
}

/** Ollama provider implementation. */
async function callOllamaProvider(
  messages: ProviderMessage[],
  options: ProviderOptions,
  username: string | undefined,
  onProgress?: ProviderProgressCallback
): Promise<ProviderResponse> {
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    throw new ProviderInputError('Ollama adapter does not support native OpenAI tool definitions.');
  }
  if (messages.some(message => message.role === 'tool' || (Array.isArray(message.tool_calls) && message.tool_calls.length > 0))) {
    throw new ProviderInputError('Ollama adapter does not support tool role messages or tool calls.');
  }
  options.signal?.throwIfAborted();

  const backendConfig = loadBackendConfig();
  const ollamaConfig = backendConfig.ollama;
  const model = options.model || ollamaConfig.defaultModel;
  const { assertTrainingModelApproved } = await import('../training/adapters.js');
  await assertTrainingModelApproved(username, 'ollama', model);
  ollama.setEndpoint(ollamaConfig.endpoint);
  const imagePolicy = providerImagePolicyFromOptions(options)
  const contentInspection = inspectProviderMessages(messages, imagePolicy)

  // Log active backend once
  if (!backendLoggedOnce) {
    console.log(`[provider-bridge] Active backend: Ollama (${model})`);
    backendLoggedOnce = true;
  }

  // Check if Ollama is running
  const running = await isOllamaRunning(options.signal);
  if (!running) {
    onProgress?.({
      phase: 'failed',
      message: 'Ollama is not running. Start it with: ollama serve',
    });
    throw new Error('Ollama is not running. Start it with: ollama serve');
  }

  if (contentInspection.imageCount > 0) {
    let details: { capabilities?: string[] }
    try {
      details = await ollama.showModel(model, options.signal) as { capabilities?: string[] }
    } catch (error) {
      options.signal?.throwIfAborted();
      throw new ProviderInputError(`The selected Ollama model ${model} is not installed or could not be inspected.`)
    }
    const capabilities = Array.isArray(details.capabilities)
      ? details.capabilities.map(capability => capability.toLowerCase())
      : []
    if (capabilities.length > 0 && !capabilities.includes('vision') && !capabilities.includes('image')) {
      throw new ProviderInputError(`The selected Ollama model ${model} does not support image input.`)
    }
  }

  const isLoaded = await ollama.isModelLoaded(model, options.signal);
  if (!isLoaded) {
    onProgress?.({
      phase: 'loading',
      message: `Loading ${model}...`,
    });
  }

  // Build Ollama options
  const ollamaOptions = {
    temperature: options.temperature ?? ollamaConfig.temperature,
    top_p: options.topP ?? ollamaConfig.topP,
    top_k: options.topK ?? ollamaConfig.topK,
    min_p: options.minP ?? ollamaConfig.minP,
    repeat_penalty: options.repeatPenalty ?? ollamaConfig.repeatPenalty,
    seed: options.seed ?? ollamaConfig.seed ?? undefined,
    num_predict: options.maxTokens ?? ollamaConfig.maxTokens,
  };

  onProgress?.({
    phase: 'running',
    message: `Generating with ${model}...`,
  });

  let response;
  try {
    const ollamaMessages = buildOllamaChatMessages(messages, imagePolicy)
    response = await ollama.chat(model, ollamaMessages, {
      signal: options.signal,
      ...ollamaOptions,
      num_ctx: options.contextWindow ?? ollamaConfig.contextWindow,
      think: resolveOllamaThinkingMode(options.enableThinking ?? ollamaConfig.enableThinking),
      format: options.jsonSchema ?? (options.format === 'json' ? 'json' : undefined),
      keep_alive: options.keepAlive ?? ollamaConfig.keepAlive,
    });
  } catch (error) {
    onProgress?.({
      phase: 'failed',
      message: `Ollama request for ${model} failed: ${(error as Error).message}`,
    });
    throw error;
  }

  onProgress?.({
    phase: 'completed',
    message: `${model} ready`,
  });

  const normalizedResponse = normalizeOllamaChatResponse(response)

  return {
    content: normalizedResponse.content,
    thinking: normalizedResponse.thinking,
    model,
    provider: 'ollama',
    usage: response.prompt_eval_count || response.eval_count ? {
      promptTokens: response.prompt_eval_count || 0,
      completionTokens: response.eval_count || 0,
      totalTokens: (response.prompt_eval_count || 0) + (response.eval_count || 0),
    } : undefined,
  };
}

/**
 * Mock provider for testing
 */
async function callMockProvider(
  messages: ProviderMessage[],
  options: ProviderOptions
): Promise<ProviderResponse> {
  const lastMessage = messages[messages.length - 1];
  return {
    content: `[MOCK] Echoing: ${lastMessage?.content || 'empty'}`,
    model: options.model || 'mock',
    provider: 'mock',
  };
}
