/**
 * Provider Types
 *
 * Unified interface for ALL LLM providers (local and cloud).
 * Core owns the contracts and implementations for local and cloud inference.
 */

export interface ProviderTextContentPart {
  type: 'text';
  text: string;
}

export interface ProviderImageContentPart {
  type: 'image_url';
  image_url: {
    url: string;
    detail?: 'auto' | 'low' | 'high';
  };
}

export type ProviderContentPart = ProviderTextContentPart | ProviderImageContentPart;
export type ProviderMessageContent = string | ProviderContentPart[];

export interface ProviderToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface ProviderToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export type ProviderToolChoice =
  | 'auto'
  | 'required'
  | 'none'
  | { type: 'function'; function: { name: string } };

export interface ProviderTimings {
  cacheN?: number;
  promptN?: number;
  promptMs?: number;
  predictedN?: number;
  predictedMs?: number;
}

export interface ProviderMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: ProviderMessageContent | null;
  tool_call_id?: string;
  name?: string;
  reasoning_content?: string;
  tool_calls?: ProviderToolCall[];
}

export interface ProviderImagePolicy {
  maxImageBytes: number;
  allowedMimeTypes: string[];
}

export interface ParsedProviderImage {
  mimeType: string;
  base64: string;
  bytes: number;
}

export interface ProviderMessageInspection {
  imageCount: number;
  totalImageBytes: number;
  mimeTypes: string[];
}

export const DEFAULT_PROVIDER_IMAGE_POLICY: ProviderImagePolicy = {
  maxImageBytes: 5 * 1024 * 1024,
  allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
}

const MAX_PROVIDER_IMAGE_BYTES = 20 * 1024 * 1024

export class ProviderInputError extends Error {
  readonly code = 'invalid_provider_input'

  constructor(message: string) {
    super(message)
    this.name = 'ProviderInputError'
  }
}

function normalizeMimeType(value: string): string {
  const normalized = value.toLowerCase()
  return normalized === 'image/jpg' ? 'image/jpeg' : normalized
}

export function providerImagePolicyFromOptions(options: ProviderOptions): ProviderImagePolicy {
  const maxImageBytes = options.maxImageBytes ?? DEFAULT_PROVIDER_IMAGE_POLICY.maxImageBytes
  const allowedMimeTypes = options.allowedImageMimeTypes ?? DEFAULT_PROVIDER_IMAGE_POLICY.allowedMimeTypes

  if (!Number.isInteger(maxImageBytes) || maxImageBytes < 1 || maxImageBytes > MAX_PROVIDER_IMAGE_BYTES) {
    throw new ProviderInputError(`maxImageBytes must be an integer between 1 and ${MAX_PROVIDER_IMAGE_BYTES}.`)
  }
  if (!Array.isArray(allowedMimeTypes) || allowedMimeTypes.length === 0
    || allowedMimeTypes.some(value => typeof value !== 'string' || !value.startsWith('image/'))) {
    throw new ProviderInputError('allowedImageMimeTypes must contain one or more image MIME types.')
  }

  return {
    maxImageBytes,
    allowedMimeTypes: allowedMimeTypes.map(normalizeMimeType),
  }
}

export function parseProviderImageDataUrl(
  value: unknown,
  policy: ProviderImagePolicy
): ParsedProviderImage {
  if (typeof value !== 'string') {
    throw new ProviderInputError('Image content must use a base64 data URL.')
  }

  const match = /^data:([^;,]+);base64,([a-zA-Z0-9+/]*={0,2})$/.exec(value)
  if (!match) {
    throw new ProviderInputError('Image content must be a valid base64 data URL; remote image URLs are not accepted.')
  }

  const mimeType = normalizeMimeType(match[1])
  const allowedMimeTypes = policy.allowedMimeTypes.map(normalizeMimeType)
  if (!allowedMimeTypes.includes(mimeType)) {
    throw new ProviderInputError(`Unsupported image type ${mimeType}. Allowed types: ${allowedMimeTypes.join(', ')}.`)
  }

  const base64 = match[2]
  if (!base64 || base64.length % 4 !== 0) {
    throw new ProviderInputError('Image content contains invalid base64 data.')
  }

  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  const bytes = Math.floor((base64.length * 3) / 4) - padding
  if (bytes <= 0) {
    throw new ProviderInputError('Image content is empty.')
  }
  if (bytes > policy.maxImageBytes) {
    throw new ProviderInputError(`Image exceeds the selected model's ${policy.maxImageBytes}-byte limit.`)
  }

  return { mimeType, base64, bytes }
}

export function providerMessagesContainImages(messages: ProviderMessage[]): boolean {
  return messages.some(message => Array.isArray(message.content)
    && message.content.some(part => part?.type === 'image_url'))
}

export function inspectProviderMessages(
  messages: ProviderMessage[],
  policy: ProviderImagePolicy
): ProviderMessageInspection {
  let imageCount = 0
  let totalImageBytes = 0
  const mimeTypes = new Set<string>()

  for (const message of messages) {
    if (message.role === 'tool') {
      if (typeof message.tool_call_id !== 'string' || !message.tool_call_id.trim()) {
        throw new ProviderInputError('Tool messages must include a non-empty tool_call_id.')
      }
    }
    if (message.tool_calls !== undefined) {
      if (!Array.isArray(message.tool_calls)) {
        throw new ProviderInputError('Message tool_calls must be an array of function tool calls.')
      }
      for (const toolCall of message.tool_calls) {
        if (!toolCall || typeof toolCall !== 'object'
          || typeof toolCall.id !== 'string' || !toolCall.id.trim()
          || toolCall.type !== 'function'
          || !toolCall.function || typeof toolCall.function !== 'object'
          || typeof toolCall.function.name !== 'string' || !toolCall.function.name.trim()
          || typeof toolCall.function.arguments !== 'string') {
          throw new ProviderInputError('Each tool call must define id, type "function", function.name, and string function.arguments.')
        }
      }
    }
    if (message.content === null || message.content === undefined) {
      if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
        continue
      }
      throw new ProviderInputError('Message content must be text or an array of supported content parts.')
    }
    if (typeof message.content === 'string') continue
    if (!Array.isArray(message.content)) {
      throw new ProviderInputError('Message content must be text or an array of supported content parts.')
    }

    for (const part of message.content) {
      if (!part || typeof part !== 'object') {
        throw new ProviderInputError('Message content contains an invalid part.')
      }
      if (part.type === 'text') {
        if (typeof part.text !== 'string') {
          throw new ProviderInputError('Text content parts must contain text.')
        }
        continue
      }
      if (part.type !== 'image_url') {
        throw new ProviderInputError(`Unsupported message content part: ${String((part as { type?: unknown }).type)}.`)
      }

      imageCount += 1
      const parsed = parseProviderImageDataUrl(part.image_url?.url, policy)
      totalImageBytes += parsed.bytes
      mimeTypes.add(parsed.mimeType)
    }
  }

  return {
    imageCount,
    totalImageBytes,
    mimeTypes: [...mimeTypes],
  }
}

export interface ProviderOptions {
  /** Explicit username for credential/policy resolution (takes precedence over AsyncLocalStorage context). */
  username?: string;
  toolAccess?: 'read-only';
  signal?: AbortSignal;
  executionTarget?: 'remote';
  model?: string;
  /** Serving endpoint for the selected deployment. */
  endpoint?: string;
  /** Preloaded llama.cpp adapters and scales, scoped to this request. */
  lora?: Array<{ id?: number; path?: string; scale: number }>;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  repeatPenalty?: number;
  seed?: number;
  format?: 'text' | 'json';
  /** Provider-native structured-output schema. JSON mode remains the fallback. */
  jsonSchema?: Record<string, unknown>;
  /** Select JSON-object output for a llama.cpp model whose server cannot apply the supplied schema. */
  jsonSchemaMode?: 'json-schema' | 'json-object';
  keepAlive?: string;
  /** Normal model options, applied regardless of input modality. */
  contextWindow?: number;
  enableThinking?: boolean;
  maxImageBytes?: number;
  allowedImageMimeTypes?: string[];
  /** Capabilities declared/discovered for the already-selected model. */
  modelCapabilities?: string[];
  /** Native OpenAI-compatible tool definitions exposed to the model. */
  tools?: ProviderToolDefinition[];
  /** Native OpenAI-compatible tool selection directive. */
  toolChoice?: ProviderToolChoice;
  /** Whether the model may emit multiple tool calls in one turn. */
  parallelToolCalls?: boolean;
  /** Whether llama.cpp should retain/reuse KV prompt prefix cache across turns. */
  cachePrompt?: boolean;
  /** Explicit llama.cpp server slot pin for KV prefix reuse. */
  idSlot?: number;
  // Cloud-specific
  endpointTier?: string;
  // Big Brother hybrid mode - request Big Brother for this specific call
  useBigBrother?: boolean;
  cliProvider?: 'claude-code' | 'codex' | 'gemini' | 'qwen-code';
  reasoningEffort?: string;
  /** Close `<think></think>\n` via llama.cpp `--prefill-assistant` while keeping system `reasoning_effort` token 0 intact. */
  zeroThinkingPrefill?: boolean;
}

export interface ProviderResponse {
  content: string;
  /** Provider-native reasoning channel, separate from user-visible content. */
  thinking?: string | null;
  /** Native OpenAI-compatible tool calls emitted by the assistant. */
  toolCalls?: ProviderToolCall[];
  /** Provider stop/finish reason (e.g. "stop", "tool_calls", "length"). */
  finishReason?: string;
  /** Provider prompt/cache/decode timing telemetry when reported. */
  timings?: ProviderTimings;
  /** Exact wire-bound LoRA adapter descriptors (IDs, paths, scales) dispatched to the provider. */
  wireLora?: Array<{ id?: number; path?: string; scale: number }>;
  model: string;
  provider: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export interface ProviderProgressEvent {
  phase: 'queued' | 'loading' | 'running' | 'completed' | 'failed';
  message: string;
  elapsedMs?: number;
}

export type ProviderProgressCallback = (event: ProviderProgressEvent) => void;

/**
 * Provider configuration passed to the bridge
 */
export interface ProviderConfig {
  // Cloud config
  runpod?: {
    apiKey: string;
    endpoints: Record<string, string | undefined>;
    endpointTiers?: Record<string, any>;
  };
}

/**
 * Provider type - determines where requests are routed
 *
 * Local providers: llama-cpp, ollama, mock (handled by core bridge)
 * Cloud providers: runpod_serverless
 */
export type ProviderType = 'big-brother' | 'llama-cpp' | 'ollama' | 'mock' | 'runpod_serverless' | 'openai' | 'openrouter' | 'claude' | 'gemini' | 'local' | 'remote-server';

/**
 * Check if a provider is a cloud provider.
 */
export function isCloudProvider(
  provider: ProviderType,
): provider is Extract<ProviderType, 'runpod_serverless'> {
  return provider === 'runpod_serverless';
}

/**
 * Check if a provider is a remote server provider (proxies to another MetaHuman server)
 */
export function isRemoteServerProvider(provider: ProviderType): boolean {
  return provider === 'remote-server';
}
