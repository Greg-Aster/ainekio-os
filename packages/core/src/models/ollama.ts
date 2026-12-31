/**
 * Ollama Integration - Direct access to Ollama API
 * Provides commands for model management, chat, and status
 */

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { eventBus, EventTypes, generateRequestId } from '../infrastructure/event-bus/index.js';
import { validateRemoteServerUrl } from '../security/network-url-guard.js';
import { systemPaths } from '../storage/path-builder.js';
import {
  parseProviderImageDataUrl,
  type ProviderImagePolicy,
  type ProviderMessage,
} from '../providers/types.js';

const execFileAsync = promisify(execFile);

function validateOllamaEndpoint(endpoint: string): string {
  const validated = validateRemoteServerUrl(endpoint, { allowPath: false, label: 'Ollama endpoint' });
  if (!validated.ok) {
    throw new Error(validated.error);
  }
  return validated.normalizedUrl;
}

function isLoopbackEndpoint(endpoint: string): boolean {
  try {
    const hostname = new URL(endpoint).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  } catch {
    return false;
  }
}

function findOllamaBinary(): string | null {
  const searchDirs = [
    ...(process.env.PATH || '').split(path.delimiter).filter(Boolean),
    '/usr/local/bin',
    '/usr/bin',
  ];
  for (const dir of searchDirs) {
    const candidate = path.join(dir, 'ollama');
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // Continue searching
    }
  }
  return null;
}

const directServicePidFile = path.join(systemPaths.run, 'ollama-direct.pid');

function readOwnedDirectServicePid(): number | null {
  if (!fs.existsSync(directServicePidFile)) return null;

  const pid = Number.parseInt(fs.readFileSync(directServicePidFile, 'utf8').trim(), 10);
  if (!Number.isInteger(pid) || pid <= 1) {
    fs.rmSync(directServicePidFile, { force: true });
    return null;
  }

  try {
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    if (path.basename(argv[0] || '') !== 'ollama' || argv[1] !== 'serve') {
      fs.rmSync(directServicePidFile, { force: true });
      return null;
    }
    process.kill(pid, 0);
    return pid;
  } catch {
    fs.rmSync(directServicePidFile, { force: true });
    return null;
  }
}

async function stopOwnedDirectService(pid: number): Promise<boolean> {
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      fs.rmSync(directServicePidFile, { force: true });
      return true;
    }
  }

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise(resolve => setTimeout(resolve, 100));
    } catch {
      fs.rmSync(directServicePidFile, { force: true });
      return true;
    }
  }

  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  fs.rmSync(directServicePidFile, { force: true });
  return false;
}

export interface OllamaModel {
  name: string;
  model: string;
  size: number;
  digest: string;
  details?: {
    format: string;
    family: string;
    families: string[];
    parameter_size: string;
    quantization_level: string;
  };
  modified_at: string;
}

export interface OllamaVersion {
  version: string;
}

export interface OllamaGenerateResponse {
  model: string;
  created_at: string;
  response: string;
  done: boolean;
  context?: number[];
  total_duration?: number;
  load_duration?: number;
  prompt_eval_count?: number;
  prompt_eval_duration?: number;
  eval_count?: number;
  eval_duration?: number;
}

export interface OllamaChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** Native Ollama vision payload: raw base64 without a data URL prefix. */
  images?: string[];
}

export function buildOllamaChatMessages(
  messages: ProviderMessage[],
  policy: ProviderImagePolicy
): OllamaChatMessage[] {
  return messages.map(message => {
    if (message.content == null) {
      return { role: message.role, content: '' }
    }
    if (typeof message.content === 'string') {
      return { role: message.role, content: message.content }
    }

    const text: string[] = []
    const images: string[] = []
    for (const part of message.content) {
      if (part.type === 'text') {
        text.push(part.text)
      } else {
        images.push(parseProviderImageDataUrl(part.image_url.url, policy).base64)
      }
    }

    return {
      role: message.role,
      content: text.join('\n'),
      ...(images.length ? { images } : {}),
    }
  })
}

export interface OllamaChatResponse {
  model: string;
  created_at: string;
  message: {
    role: string;
    content: string;
    /** Native Ollama reasoning channel used by thinking-capable models. */
    thinking?: string;
  };
  done: boolean;
  done_reason?: string;
  total_duration?: number;
  load_duration?: number;
  prompt_eval_count?: number;
  prompt_eval_duration?: number;
  eval_count?: number;
  eval_duration?: number;
}

export interface OllamaChatOptions {
  signal?: AbortSignal;
  temperature?: number
  stream?: boolean
  top_p?: number
  top_k?: number
  min_p?: number
  seed?: number
  repeat_penalty?: number
  repeat_last_n?: number
  num_ctx?: number
  num_predict?: number
  mirostat?: number
  mirostat_eta?: number
  mirostat_tau?: number
  format?: string | Record<string, unknown>
  keep_alive?: string | number
  think?: boolean
}

export function resolveOllamaThinkingMode(enableThinking: boolean | undefined): boolean {
  // Model-level MetaHuman settings are authoritative. Ollama models may enable
  // thinking by default, which can consume the full output budget before a
  // user-visible answer is produced.
  return enableThinking === true
}

export function normalizeOllamaChatResponse(response: OllamaChatResponse): {
  content: string;
  thinking: string | null;
} {
  return {
    content: typeof response.message?.content === 'string' ? response.message.content : '',
    thinking: typeof response.message?.thinking === 'string' && response.message.thinking.trim()
      ? response.message.thinking.trim()
      : null,
  }
}

export function buildOllamaChatRequest(
  model: string,
  messages: OllamaChatMessage[],
  options: OllamaChatOptions = {}
): Record<string, unknown> {
  return {
    model,
    messages,
    stream: options.stream || false,
    options: Object.fromEntries(
      Object.entries({
        temperature: options.temperature ?? 0.7,
        top_p: options.top_p,
        top_k: options.top_k,
        min_p: options.min_p,
        seed: options.seed,
        repeat_penalty: options.repeat_penalty,
        repeat_last_n: options.repeat_last_n,
        num_ctx: options.num_ctx,
        num_predict: options.num_predict,
        mirostat: options.mirostat,
        mirostat_eta: options.mirostat_eta,
        mirostat_tau: options.mirostat_tau,
      }).filter(([, value]) => value !== undefined)
    ),
    ...(options.format ? { format: options.format } : {}),
    ...(options.keep_alive !== undefined ? { keep_alive: options.keep_alive } : {}),
    ...(options.think !== undefined ? { think: options.think } : {}),
  }
}

export interface OllamaEmbeddingsResponse {
  model: string;
  embedding: number[];
}

/**
 * Ollama API Client
 */
export class OllamaClient {
  private endpoint: string;
  private startServicePromise: Promise<{ success: boolean; error?: string }> | null = null;

  constructor(endpoint = 'http://localhost:11434') {
    this.endpoint = validateOllamaEndpoint(endpoint);
  }

  setEndpoint(endpoint: string): void {
    this.endpoint = validateOllamaEndpoint(endpoint);
  }

  /**
   * Check if Ollama is running
   */
  async isRunning(signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(2000);
    const combinedSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const response = await fetch(`${this.endpoint}/api/version`, {
        redirect: 'error',
        signal: combinedSignal,
      });
      await response.body?.cancel().catch(() => {});
      return response.ok;
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  }

  /**
   * Get Ollama version
   */
  async version(signal?: AbortSignal): Promise<OllamaVersion> {
    const response = await fetch(`${this.endpoint}/api/version`, {
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Failed to get version: ${response.status}`);
    }
    return response.json();
  }

  /**
   * List installed models
   */
  async listModels(signal?: AbortSignal): Promise<OllamaModel[]> {
    const response = await fetch(`${this.endpoint}/api/tags`, {
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Failed to list models: ${response.status}`);
    }
    const data = await response.json();
    return data.models || [];
  }

  /**
   * Pull a model from Ollama library
   */
  async pullModel(
    modelName: string,
    onProgress?: (progress: string) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const response = await fetch(`${this.endpoint}/api/pull`, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: modelName, stream: true }),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`Failed to pull model: ${response.status}${errorText ? ` - ${errorText}` : ''}`);
    }

    if (!response.body) {
      throw new Error('No response body');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        throw new Error(`Invalid NDJSON frame while pulling model ${modelName}`);
      }
      if (typeof data.error === 'string' && data.error.trim()) {
        throw new Error(`Failed to pull model ${modelName}: ${data.error}`);
      }
      if (onProgress && typeof data.status === 'string') {
        onProgress(data.status);
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          processLine(line);
        }
      }

      buffer += decoder.decode();
      if (buffer.trim()) {
        processLine(buffer);
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancellation errors on already-closed streams
      }
      reader.releaseLock();
    }
  }

  /**
   * Delete a model
   */
  async deleteModel(modelName: string, signal?: AbortSignal): Promise<void> {
    const response = await fetch(`${this.endpoint}/api/delete`, {
      method: 'DELETE',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: modelName }),
    });

    await response.body?.cancel().catch(() => {});
    if (!response.ok) {
      throw new Error(`Failed to delete model: ${response.status}`);
    }
  }

  /**
   * Show model info
   */
  async showModel(modelName: string, signal?: AbortSignal): Promise<any> {
    const response = await fetch(`${this.endpoint}/api/show`, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: modelName }),
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Failed to show model: ${response.status}`);
    }

    return response.json();
  }

  /**
   * Chat with a model
   */
  async chat(
    model: string,
    messages: OllamaChatMessage[],
    options?: OllamaChatOptions
  ): Promise<OllamaChatResponse> {
    if (options?.stream === true) {
      throw new Error('Streaming responses are not supported by OllamaClient.chat()');
    }
    options?.signal?.throwIfAborted();

    const requestId = generateRequestId();
    const startTime = Date.now();

    // Publish chat started event
    eventBus.emit('ollama', EventTypes.OLLAMA_CHAT_STARTED, {
      model,
      messageCount: messages.length,
      temperature: options?.temperature ?? 0.7,
      format: options?.format,
    }, { requestId });

    const requestBody = buildOllamaChatRequest(model, messages, options);

    // Inference lifetime belongs to the caller's AbortSignal; no hardcoded wall-clock cutoff.
    const response = await fetch(`${this.endpoint}/api/chat`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
      signal: options?.signal,
    });

    if (!response.ok) {
      let errorMsg = `Chat request failed: ${response.status}`;
      const errorText = await response.text().catch(() => '');
      if (errorText) {
        try {
          const errorData = JSON.parse(errorText) as { error?: unknown };
          if (typeof errorData?.error === 'string' && errorData.error.trim()) {
            errorMsg += ` - ${errorData.error}`;
          } else {
            errorMsg += ` - ${errorText}`;
          }
          console.error('[Ollama] Chat error response:', errorData);
        } catch {
          errorMsg += ` - ${errorText}`;
          console.error('[Ollama] Chat error text:', errorText);
        }
      }

      // Publish chat failed event
      eventBus.emit('ollama', EventTypes.OLLAMA_CHAT_FAILED, {
        model,
        error: errorMsg,
      }, { requestId, level: 'error', durationMs: Date.now() - startTime });

      throw new Error(errorMsg);
    }

    const result = await response.json();

    // Publish chat completed event
    eventBus.emit('ollama', EventTypes.OLLAMA_CHAT_COMPLETED, {
      model,
      responseLength: result.message?.content?.length || 0,
      promptTokens: result.prompt_eval_count,
      completionTokens: result.eval_count,
      totalDuration: result.total_duration,
    }, { requestId, durationMs: Date.now() - startTime });

    return result;
  }

  /**
   * Generate a completion
   */
  async generate(
    model: string,
    prompt: string,
    options?: { temperature?: number; signal?: AbortSignal }
  ): Promise<OllamaGenerateResponse> {
    options?.signal?.throwIfAborted();
    const requestId = generateRequestId();
    const startTime = Date.now();

    // Publish generate started event
    eventBus.emit('ollama', EventTypes.OLLAMA_GENERATE_STARTED, {
      model,
      promptLength: prompt.length,
      temperature: options?.temperature ?? 0.7,
    }, { requestId });

    // Inference lifetime belongs to the caller's AbortSignal; no hardcoded wall-clock cutoff.
    const response = await fetch(`${this.endpoint}/api/generate`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        prompt,
        stream: false,
        options: {
          temperature: options?.temperature ?? 0.7,
        },
      }),
      signal: options?.signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      const error = `Generate request failed: ${response.status}${errorText ? ` - ${errorText}` : ''}`;
      eventBus.emit('ollama', EventTypes.OLLAMA_CHAT_FAILED, {
        model,
        error,
      }, { requestId, level: 'error', durationMs: Date.now() - startTime });
      throw new Error(error);
    }

    const result = await response.json();

    // Publish generate completed event
    eventBus.emit('ollama', EventTypes.OLLAMA_GENERATE_COMPLETED, {
      model,
      responseLength: result.response?.length || 0,
      promptTokens: result.prompt_eval_count,
      completionTokens: result.eval_count,
      totalDuration: result.total_duration,
    }, { requestId, durationMs: Date.now() - startTime });

    return result;
  }

  /**
   * Generate embeddings for text
   * @param model - Ollama model name
   * @param prompt - Text to embed
   * @param options - Optional settings (num_gpu: 0 forces CPU-only inference)
   */
  async embeddings(
    model: string,
    prompt: string,
    options?: { num_gpu?: number; signal?: AbortSignal }
  ): Promise<OllamaEmbeddingsResponse> {
    options?.signal?.throwIfAborted();
    const requestId = generateRequestId();
    const startTime = Date.now();

    // Publish embeddings started event
    eventBus.emit('ollama', EventTypes.OLLAMA_EMBEDDINGS_STARTED, {
      model,
      promptLength: prompt.length,
      cpuOnly: options?.num_gpu === 0,
    }, { requestId });

    const body: Record<string, unknown> = { model, prompt };

    // num_gpu: 0 forces CPU inference (leaves GPU free for the selected chat model)
    if (options?.num_gpu !== undefined) {
      body.options = { num_gpu: options.num_gpu };
    }

    // Inference lifetime belongs to the caller's AbortSignal; no hardcoded wall-clock cutoff.
    const response = await fetch(`${this.endpoint}/api/embeddings`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: options?.signal,
    });

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      const error = `Embeddings request failed: ${response.status}${bodyText ? ` - ${bodyText}` : ''}`;
      eventBus.emit('ollama', EventTypes.OLLAMA_CHAT_FAILED, {
        model,
        error,
      }, { requestId, level: 'error', durationMs: Date.now() - startTime });
      throw new Error(error);
    }

    const result = await response.json();

    // Publish embeddings completed event
    eventBus.emit('ollama', EventTypes.OLLAMA_EMBEDDINGS_COMPLETED, {
      model,
      embeddingDimension: result.embedding?.length || 0,
    }, { requestId, durationMs: Date.now() - startTime });

    return result;
  }

  /**
   * Get currently running/loaded models (equivalent to `ollama ps`)
   * Returns list of models currently loaded in memory with GPU usage info
   */
  async getRunningModels(signal?: AbortSignal): Promise<{
    models: Array<{
      name: string;
      model: string;
      size: number;
      sizeVram: number;
      digest: string;
      expiresAt: string;
    }>;
  }> {
    signal?.throwIfAborted();
    const deadline = AbortSignal.timeout(3000);
    const combinedSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const response = await fetch(`${this.endpoint}/api/ps`, {
      redirect: 'error',
      signal: combinedSignal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Failed to get running models: ${response.status}`);
    }
    const raw = await response.json() as { models?: Array<Record<string, unknown>> };
    const models = Array.isArray(raw?.models)
      ? raw.models.map(entry => ({
          name: typeof entry?.name === 'string' ? entry.name : '',
          model: typeof entry?.model === 'string'
            ? entry.model
            : (typeof entry?.name === 'string' ? entry.name : ''),
          size: typeof entry?.size === 'number' && Number.isFinite(entry.size) ? entry.size : 0,
          sizeVram: typeof entry?.sizeVram === 'number' && Number.isFinite(entry.sizeVram)
            ? entry.sizeVram
            : (typeof entry?.size_vram === 'number' && Number.isFinite(entry.size_vram) ? entry.size_vram : 0),
          digest: typeof entry?.digest === 'string' ? entry.digest : '',
          expiresAt: typeof entry?.expiresAt === 'string'
            ? entry.expiresAt
            : (typeof entry?.expires_at === 'string' ? entry.expires_at : ''),
        }))
      : [];
    return { models };
  }

  /**
   * Unload all models from GPU memory
   * Sends a generate request with keep_alive: 0 for each loaded model
   */
  async unloadAllModels(signal?: AbortSignal): Promise<{ unloaded: string[]; errors: string[] }> {
    const unloaded: string[] = [];
    const errors: string[] = [];

    try {
      const running = await this.getRunningModels(signal);

      for (const model of running.models) {
        try {
          console.log(`[ollama] Unloading model: ${model.name}`);
          const response = await fetch(`${this.endpoint}/api/generate`, {
            method: 'POST',
            redirect: 'error',
            signal,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: model.name,
              prompt: '',
              keep_alive: 0,
            }),
          });

          await response.body?.cancel().catch(() => {});
          if (response.ok) {
            unloaded.push(model.name);
            console.log(`[ollama] Unloaded: ${model.name}`);
          } else {
            errors.push(`${model.name}: ${response.status}`);
          }
        } catch (err) {
          errors.push(`${model.name}: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      errors.push(`Failed to get running models: ${(err as Error).message}`);
    }

    return { unloaded, errors };
  }

  /** Stop the system service or the exact direct process started by this owner. */
  async stopService(): Promise<{ success: boolean; error?: string }> {
    if (!isLoopbackEndpoint(this.endpoint)) {
      return {
        success: false,
        error: `Refusing to control local Ollama service for non-loopback endpoint: ${this.endpoint}`,
      };
    }

    // First, unload all models to free VRAM
    console.log('[ollama] Unloading models first...');
    try {
      await this.unloadAllModels();
    } catch {
      // Continue even if unload fails
    }

    // Try systemctl without sudo first (works on many systems)
    console.log('[ollama] Attempting to stop Ollama service...');
    const tryStopSystemctl = async (cmd: string, args: string[]): Promise<boolean> => {
      try {
        await execFileAsync(cmd, args, { timeout: 5000 });
        await delay(1000);
        // Verify Ollama actually stopped before assuming systemctl owned the running instance
        return !(await this.isRunning());
      } catch {
        return false;
      }
    };

    if (await tryStopSystemctl('systemctl', ['stop', 'ollama'])) {
      console.log('[ollama] Service stopped via systemctl');
      fs.rmSync(directServicePidFile, { force: true });
      eventBus.emit('ollama', EventTypes.OLLAMA_SERVICE_STOPPED, { method: 'systemctl' });
      return { success: true };
    }

    if (await tryStopSystemctl('sudo', ['-n', 'systemctl', 'stop', 'ollama'])) {
      console.log('[ollama] Service stopped via sudo systemctl');
      fs.rmSync(directServicePidFile, { force: true });
      eventBus.emit('ollama', EventTypes.OLLAMA_SERVICE_STOPPED, { method: 'sudo-systemctl' });
      return { success: true };
    }

    console.log('[ollama] systemctl did not stop Ollama; checking direct-process ownership...');

    const ownedPid = readOwnedDirectServicePid();
    if (!ownedPid) {
      return {
        success: false,
        error: 'Ollama is not owned by MetaHuman. Stop it with its service manager.',
      };
    }

    const stoppedGracefully = await stopOwnedDirectService(ownedPid);
    const stillRunning = await this.isRunning();
    if (stillRunning) {
      return { success: false, error: 'The owned Ollama process stopped, but another Ollama service is still running.' };
    }

    console.log('[ollama] Direct service stopped');
    eventBus.emit('ollama', EventTypes.OLLAMA_SERVICE_STOPPED, {
      method: stoppedGracefully ? 'direct-sigterm' : 'direct-sigkill',
      pid: ownedPid,
    });
    return { success: true };
  }

  /**
   * Start the Ollama service (serialized behind an in-flight mutex).
   * Falls back to direct binary execution if systemctl requires password.
   */
  async startService(): Promise<{ success: boolean; error?: string }> {
    if (this.startServicePromise) {
      return this.startServicePromise;
    }
    const run = this.startServiceImpl();
    this.startServicePromise = run;
    try {
      return await run;
    } finally {
      if (this.startServicePromise === run) {
        this.startServicePromise = null;
      }
    }
  }

  private async startServiceImpl(): Promise<{ success: boolean; error?: string }> {
    if (!isLoopbackEndpoint(this.endpoint)) {
      return {
        success: false,
        error: `Refusing to control local Ollama service for non-loopback endpoint: ${this.endpoint}`,
      };
    }

    if (await this.isRunning()) {
      return { success: true };
    }

    // Try systemctl without sudo first (works on many systems)
    console.log('[ollama] Attempting to start Ollama service...');
    const trySystemctl = async (cmd: string, args: string[]): Promise<boolean> => {
      try {
        await execFileAsync(cmd, args, { timeout: 5000 });
        const maxWait = 10000;
        const start = Date.now();
        while (Date.now() - start < maxWait) {
          if (await this.isRunning()) {
            return true;
          }
          await delay(500);
        }
      } catch {
        // Fall through to next startup strategy
      }
      return false;
    };

    if (await trySystemctl('systemctl', ['start', 'ollama'])) {
      fs.rmSync(directServicePidFile, { force: true });
      console.log('[ollama] Service started via systemctl');
      eventBus.emit('ollama', EventTypes.OLLAMA_SERVICE_STARTED, { method: 'systemctl' });
      return { success: true };
    }

    if (await trySystemctl('sudo', ['-n', 'systemctl', 'start', 'ollama'])) {
      fs.rmSync(directServicePidFile, { force: true });
      console.log('[ollama] Service started via sudo systemctl');
      eventBus.emit('ollama', EventTypes.OLLAMA_SERVICE_STARTED, { method: 'sudo-systemctl' });
      return { success: true };
    }

    console.log('[ollama] systemctl failed, starting ollama directly...');

    // Fallback: start ollama serve directly
    try {
      const ollamaPath = findOllamaBinary();
      if (!ollamaPath) {
        throw new Error('Ollama executable not found');
      }

      // Spawn ollama serve in background
      const child = spawn(ollamaPath, ['serve'], {
        detached: true,
        stdio: 'ignore',
      });
      if (!child.pid) {
        throw new Error('Ollama did not return a process identifier');
      }
      fs.mkdirSync(path.dirname(directServicePidFile), { recursive: true });
      fs.writeFileSync(directServicePidFile, String(child.pid), 'utf8');
      child.unref();

      // Wait for it to start
      const maxWait = 10000;
      const start = Date.now();
      while (Date.now() - start < maxWait) {
        if (await this.isRunning()) {
          console.log('[ollama] Service started directly');
          eventBus.emit('ollama', EventTypes.OLLAMA_SERVICE_STARTED, { method: 'direct' });
          return { success: true };
        }
        await delay(500);
      }

      await stopOwnedDirectService(child.pid);
      return { success: false, error: 'Timeout waiting for ollama serve to start' };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      console.error('[ollama] Failed to start service:', error);
      return { success: false, error };
    }
  }

  /**
   * Check if a specific model is currently loaded in memory
   */
  async isModelLoaded(modelName: string, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted();
    try {
      const running = await this.getRunningModels(signal);
      return running.models.some(m =>
        m.name === modelName ||
        m.name.startsWith(modelName + ':') ||
        m.model === modelName
      );
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  }

  /**
   * Wait for a model to become available (GPU not busy with different model)
   * Returns true if model is ready, false if timed out
   */
  async waitForModelAvailability(
    modelName: string,
    options?: {
      timeoutMs?: number;
      pollIntervalMs?: number;
      signal?: AbortSignal;
      onWaiting?: (currentModel: string, elapsedMs: number) => void;
    }
  ): Promise<{ ready: boolean; currentModel?: string; waitedMs: number }> {
    const timeoutMs = options?.timeoutMs ?? 30000; // 30 second default
    const pollIntervalMs = options?.pollIntervalMs ?? 1000;
    const signal = options?.signal;
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      signal?.throwIfAborted();
      try {
        const running = await this.getRunningModels(signal);

        // No models running - GPU is free
        if (running.models.length === 0) {
          return { ready: true, waitedMs: Date.now() - startTime };
        }

        // Check if our model is already loaded
        const ourModelLoaded = running.models.some(m =>
          m.name === modelName ||
          m.name.startsWith(modelName + ':') ||
          m.model === modelName
        );

        if (ourModelLoaded) {
          return { ready: true, waitedMs: Date.now() - startTime };
        }

        // Another model is running - notify and wait
        const currentModel = running.models[0]?.name || 'unknown';
        const elapsed = Date.now() - startTime;

        if (options?.onWaiting) {
          options.onWaiting(currentModel, elapsed);
        }

        // Wait before next check (abortable via caller signal)
        await delay(pollIntervalMs, undefined, { signal });
      } catch (error) {
        signal?.throwIfAborted();
        // If we can't check, assume available and let the actual request fail
        console.warn('[Ollama] Error checking model availability:', error);
        return { ready: true, waitedMs: Date.now() - startTime };
      }
    }

    // Timed out waiting
    const running = await this.getRunningModels(signal).catch(() => ({ models: [] }));
    return {
      ready: false,
      currentModel: running.models[0]?.name,
      waitedMs: Date.now() - startTime
    };
  }

  /**
   * Get Ollama health status including model availability
   * Returns status object with running state and available models
   */
  async getHealthStatus(): Promise<{
    running: boolean;
    hasModels: boolean;
    modelCount: number;
    models: string[];
    error?: string;
  }> {
    try {
      const running = await this.isRunning();
      if (!running) {
        return {
          running: false,
          hasModels: false,
          modelCount: 0,
          models: [],
          error: 'Ollama service is not running',
        };
      }

      const models = await this.listModels();
      return {
        running: true,
        hasModels: models.length > 0,
        modelCount: models.length,
        models: models.map(m => m.name),
      };
    } catch (error) {
      return {
        running: false,
        hasModels: false,
        modelCount: 0,
        models: [],
        error: String(error),
      };
    }
  }
}

// Singleton instance
export const ollama = new OllamaClient();

/**
 * Check if Ollama is running
 * Convenience function that uses the singleton OllamaClient instance
 */
export async function isRunning(signal?: AbortSignal): Promise<boolean> {
  return ollama.isRunning(signal);
}

/**
 * Stop the Ollama systemd service
 * This fully stops Ollama and frees all GPU memory
 */
export async function stopOllamaService(): Promise<{ success: boolean; error?: string }> {
  return ollama.stopService();
}

/**
 * Start the Ollama systemd service
 */
export async function startOllamaService(): Promise<{ success: boolean; error?: string }> {
  return ollama.startService();
}
