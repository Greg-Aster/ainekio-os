/**
 * RunPod Serverless Provider
 *
 * Implements the canonical Core provider contract for RunPod serverless GPU endpoints.
 * Supports both synchronous (runsync) and asynchronous (run) modes.
 *
 * Key features:
 * - Cold start detection and progress reporting
 * - Automatic retry with exponential backoff
 * - Token usage tracking
 * - Error categorization (rate limit, timeout, model error, etc.)
 */

import {
  RemoteHostNotAllowedError,
  assertResolvedRemoteHostSafe,
  validateRemoteServerUrl,
} from '../security/network-url-guard.js';
import type {
  ProviderMessage,
  ProviderOptions,
  ProviderProgressCallback,
  ProviderResponse,
} from './types.js';
import { extractRunPodOutput, parseRunPodJobStatus } from './runpod-output.js';
import { setTimeout as delay } from 'node:timers/promises';

const RUNPOD_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_RUNPOD_BASE_URL = 'https://api.runpod.ai/v2';

/** Pod transport shared by the maintained training lifecycle and its stop action. */
export async function callRunpodGraphQL<T>(
  apiKey: string,
  query: string,
  variables: Record<string, unknown> = {},
  options: { signal?: AbortSignal; fetch?: typeof fetch } = {},
): Promise<T> {
  if (!apiKey.trim()) throw new Error('RunPod API key is required');
  const response = await (options.fetch ?? fetch)('https://api.runpod.io/graphql', {
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`RunPod request failed with HTTP ${response.status}`);
  }
  const result = await response.json() as { data?: T; errors?: Array<{ message?: string }> };
  if (result.errors?.length) throw new Error('RunPod rejected the request: ' + result.errors.map(error => error.message ?? 'Unknown error').join('; '));
  if (!result.data) throw new Error('RunPod returned no result');
  return result.data;
}

/** Confirm absence after termination; a mutation acknowledgement alone is insufficient. */
export async function terminateTrainingPod(
  apiKey: string, identity: { podId: string | null; podName: string },
  options: { fetch?: typeof fetch; signal?: AbortSignal; pollIntervalMs?: number; attempts?: number } = {},
): Promise<{ podId: string | null; confirmedAt: string }> {
  if (!identity.podName.startsWith('metahuman-training-')) throw new Error('Invalid training pod identity');
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000);
  const transport = { fetch: options.fetch, signal };
  let podId = identity.podId;
  if (!podId) {
    const result = await callRunpodGraphQL<{ myself: { pods: Array<{ id: string; name: string }> } }>(apiKey,
      'query RecoverTrainingPod { myself { pods { id name } } }', {}, transport);
    if (!Array.isArray(result.myself?.pods)) throw new Error('RunPod did not return the account pod inventory');
    const matches = result.myself.pods.filter(pod => pod.name === identity.podName);
    if (matches.length > 1) throw new Error('More than one pod matches this training run; inspect RunPod before recovery');
    podId = matches[0]?.id ?? null;
  }
  const confirmed = () => ({ podId, confirmedAt: new Date().toISOString() });
  if (!podId) return confirmed();
  const inspect = async () => {
    const result = await callRunpodGraphQL<{ pod: { id: string; name: string } | null }>(apiKey,
      'query InspectTrainingCleanup($id: String!) { pod(input: { podId: $id }) { id name } }', { id: podId }, transport);
    if (!Object.hasOwn(result, 'pod')) throw new Error('RunPod returned no pod status');
    if (result.pod && (result.pod.id !== podId || result.pod.name !== identity.podName)) throw new Error('RunPod identity differs from this training run');
    return result.pod;
  };
  if (!await inspect()) return confirmed();
  let mutationError: Error | undefined;
  try {
    const result = await callRunpodGraphQL<{ podTerminate: unknown }>(apiKey,
      'mutation TerminateTrainingPod($id: String!) { podTerminate(input: { podId: $id }) }', { id: podId }, transport);
    if (!Object.hasOwn(result, 'podTerminate')) throw new Error('RunPod returned no termination acknowledgement');
  } catch (error) { mutationError = error as Error; }
  for (let attempt = 0; attempt < (options.attempts ?? 12); attempt++) {
    if (!await inspect()) return confirmed();
    await delay(options.pollIntervalMs ?? 5000, undefined, { signal });
  }
  throw new Error('Pod termination remains unconfirmed' + (mutationError ? ': ' + mutationError.message : ''));
}

// ============================================================================
// RunPod-Specific Types
// ============================================================================

export interface RunPodConfig {
  /** RunPod API key */
  apiKey: string;
  /** Serverless endpoint ID */
  endpointId: string;
  /** Custom base URL (optional, for self-hosted) */
  baseUrl?: string;
  /** Request timeout in ms (default: 120000) */
  timeout?: number;
  /** Max retries on transient failures (default: 2) */
  maxRetries?: number;
}

interface RunPodJobInput {
  messages: ProviderMessage[];
  model?: string;
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  repeat_penalty?: number;
  format?: 'text' | 'json';
}

export type RunPodProgressCallback = ProviderProgressCallback;

// ============================================================================
// Error Classes
// ============================================================================

export class RunPodError extends Error {
  constructor(
    message: string,
    public code: 'RATE_LIMIT' | 'TIMEOUT' | 'MODEL_ERROR' | 'AUTH_ERROR' | 'NETWORK_ERROR' | 'UNKNOWN',
    public statusCode?: number,
    public retryable: boolean = false
  ) {
    super(message);
    this.name = 'RunPodError';
  }
}

// ============================================================================
// Provider Implementation
// ============================================================================

export class RunPodServerlessProvider {
  readonly name = 'runpod_serverless';

  private apiKey: string;
  private endpointId: string;
  private baseUrl: string;
  private customBaseUrl: boolean;
  private timeout?: number;
  private maxRetries: number;

  constructor(config: RunPodConfig) {
    if (!config.apiKey?.trim()) throw new TypeError('RunPod API key is required');
    if (!config.endpointId?.trim()) throw new TypeError('RunPod endpoint ID is required');
    const trimmedEndpointId = config.endpointId.trim();
    if (!RUNPOD_ID_PATTERN.test(trimmedEndpointId)) {
      throw new TypeError('RunPod endpoint ID contains invalid characters');
    }
    if (config.timeout !== undefined && (!Number.isFinite(config.timeout) || config.timeout <= 0)) {
      throw new TypeError('RunPod timeout must be a positive number');
    }
    if (config.maxRetries !== undefined && (!Number.isInteger(config.maxRetries) || config.maxRetries < 0)) {
      throw new TypeError('RunPod maxRetries must be a non-negative integer');
    }

    if (config.baseUrl !== undefined) {
      const validated = validateRemoteServerUrl(config.baseUrl, { allowPath: true, label: 'RunPod base URL' });
      if (!validated.ok) {
        throw new RemoteHostNotAllowedError(validated.error);
      }
      this.baseUrl = validated.normalizedUrl;
      this.customBaseUrl = true;
    } else {
      this.baseUrl = DEFAULT_RUNPOD_BASE_URL;
      this.customBaseUrl = false;
    }

    this.apiKey = config.apiKey.trim();
    this.endpointId = trimmedEndpointId;
    this.timeout = config.timeout;
    this.maxRetries = config.maxRetries ?? 2;
  }

  /**
   * Generate a response using RunPod serverless endpoint (synchronous mode)
   */
  async generate(
    messages: ProviderMessage[],
    options: ProviderOptions = {},
    onProgress?: RunPodProgressCallback
  ): Promise<ProviderResponse> {
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const attemptStart = Date.now();
      try {
        return await this.executeRequest(messages, options, onProgress, attemptStart);
      } catch (error) {
        options.signal?.throwIfAborted();
        lastError = error instanceof Error ? error : new Error(String(error));

        // Check if error is retryable
        if (lastError instanceof RunPodError && lastError.retryable && attempt < this.maxRetries) {
          const backoffMs = Math.min(1000 * Math.pow(2, attempt), 10000);
          console.log(`[runpod] Retry ${attempt + 1}/${this.maxRetries} after ${backoffMs}ms`);
          await this.sleep(backoffMs, options.signal);
          continue;
        }

        throw lastError;
      }
    }

    throw lastError || new Error('RunPod request failed after retries');
  }

  // ============================================================================
  // Private Methods
  // ============================================================================

  private async executeRequest(
    messages: ProviderMessage[],
    options: ProviderOptions,
    onProgress?: RunPodProgressCallback,
    startTime: number = Date.now()
  ): Promise<ProviderResponse> {
    options.signal?.throwIfAborted();
    if (this.customBaseUrl) {
      await assertResolvedRemoteHostSafe(this.baseUrl, undefined, { allowPath: true, label: 'RunPod base URL' });
    }

    // Build request input
    const input: RunPodJobInput = {
      messages,
      temperature: options.temperature ?? 0.7,
      ...(options.maxTokens !== undefined && options.maxTokens > 0 ? { max_tokens: options.maxTokens } : {}),
      ...(options.topP !== undefined ? { top_p: options.topP } : {}),
      ...(options.repeatPenalty !== undefined ? { repeat_penalty: options.repeatPenalty } : {}),
    };

    if (options.model) {
      input.model = options.model;
    }

    if (options.format === 'json') {
      input.format = 'json';
    }

    // Report initial status
    onProgress?.({
      phase: 'queued',
      message: 'Sending request to GPU...',
      elapsedMs: Date.now() - startTime,
    });

    // Use synchronous endpoint for simplicity
    const url = `${this.baseUrl}/${encodeURIComponent(this.endpointId)}/runsync`;

    const response = await this.fetchWithTimeout(url, {
      signal: options.signal,
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ input }),
    });

    // Handle HTTP errors
    if (!response.ok) {
      const errorText = await response.text().catch(() => 'Unknown error');
      throw this.categorizeHttpError(response.status, errorText);
    }

    const result = parseRunPodJobStatus(await response.json());

    // Handle job status
    if (result.status === 'FAILED' || result.status === 'CANCELLED') {
      throw new RunPodError(
        result.error || 'Job failed',
        'MODEL_ERROR'
      );
    }

    if (result.status === 'TIMED_OUT') {
      throw new RunPodError(
        'GPU request timed out - try again or use a smaller request',
        'TIMEOUT',
        undefined,
        true
      );
    }

    if (result.status === 'IN_QUEUE' || result.status === 'IN_PROGRESS') {
      // For runsync, this shouldn't happen, but handle it
      onProgress?.({
        phase: 'running',
        message: 'Processing on GPU...',
        elapsedMs: Date.now() - startTime,
      });

      // If we get IN_QUEUE/IN_PROGRESS on runsync, poll for completion
      return this.pollForCompletion(result.id, options.model, onProgress, startTime, options.signal);
    }

    if (!result.output) {
      throw new RunPodError('No output in response', 'MODEL_ERROR');
    }
    const { content, usage } = extractRunPodOutput(result.output);

    if (!content) {
      throw new RunPodError('No content in response output', 'MODEL_ERROR');
    }

    // Report completion
    onProgress?.({
      phase: 'completed',
      message: 'Response received',
      elapsedMs: Date.now() - startTime,
    });

    return {
      content,
      model: options.model || 'runpod-serverless',
      provider: this.name,
      usage,
    };
  }

  /**
   * Poll for job completion (used when runsync returns IN_QUEUE)
   */
  private async pollForCompletion(
    jobId: string,
    model: string | undefined,
    onProgress?: RunPodProgressCallback,
    startTime: number = Date.now(),
    signal?: AbortSignal,
  ): Promise<ProviderResponse> {
    if (!RUNPOD_ID_PATTERN.test(jobId)) {
      throw new RunPodError('RunPod returned an invalid job ID', 'MODEL_ERROR');
    }
    const statusUrl = `${this.baseUrl}/${encodeURIComponent(this.endpointId)}/status/${encodeURIComponent(jobId)}`;
    const pollInterval = 1000;
    const maxPollTime = this.timeout;

    while (maxPollTime === undefined || Date.now() - startTime < maxPollTime) {
      signal?.throwIfAborted();
      await this.sleep(pollInterval, signal);

      const response = await this.fetchWithTimeout(statusUrl, {
        signal,
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
        },
      });

      if (!response.ok) {
        if (response.status === 401 || response.status === 403 || response.status === 404) {
          const errorText = await response.text().catch(() => 'Unknown error');
          throw this.categorizeHttpError(response.status, errorText);
        }
        await response.body?.cancel().catch(() => {});
        continue; // Retry on transient HTTP errors during polling
      }

      const result = parseRunPodJobStatus(await response.json());

      onProgress?.({
        phase: result.status === 'IN_QUEUE' ? 'queued' : 'running',
        message: result.status === 'IN_QUEUE'
          ? 'Waiting in queue...'
          : 'Processing on GPU...',
        elapsedMs: Date.now() - startTime,
      });

      if (result.status === 'COMPLETED') {
        if (!result.output) {
          throw new RunPodError('No output in completed job', 'MODEL_ERROR');
        }
        const { content, usage } = extractRunPodOutput(result.output);

        if (!content) {
          throw new RunPodError('No content in completed job output', 'MODEL_ERROR');
        }

        onProgress?.({
          phase: 'completed',
          message: 'Response received',
          elapsedMs: Date.now() - startTime,
        });

        return {
          content,
          model: model || 'runpod-serverless',
          provider: this.name,
          usage,
        };
      }

      if (result.status === 'FAILED' || result.status === 'CANCELLED') {
        throw new RunPodError(
          result.error || 'Job failed',
          'MODEL_ERROR'
        );
      }

      if (result.status === 'TIMED_OUT') {
        throw new RunPodError(
          'GPU request timed out',
          'TIMEOUT',
          undefined,
          true
        );
      }
    }

    throw new RunPodError(
      `Polling timeout after ${maxPollTime}ms`,
      'TIMEOUT',
      undefined,
      true
    );
  }

  /**
   * Fetch with caller AbortSignal (and optional explicit timeout if configured).
   */
  private async fetchWithTimeout(url: string, options: RequestInit = {}): Promise<Response> {
    options.signal?.throwIfAborted();
    let controller: AbortController | undefined;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    if (this.timeout !== undefined) {
      controller = new AbortController();
      timeoutId = setTimeout(() => controller!.abort(), this.timeout);
    }

    try {
      const signal = controller
        ? (options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal)
        : options.signal;
      const response = await fetch(url, {
        ...options,
        redirect: 'error',
        signal,
      });
      return response;
    } catch (error) {
      options.signal?.throwIfAborted();
      if (controller?.signal.aborted && error instanceof Error && error.name === 'AbortError') {
        throw new RunPodError(
          `Request timeout after ${this.timeout}ms`,
          'TIMEOUT',
          undefined,
          true
        );
      }
      throw new RunPodError(
        `Network error: ${error instanceof Error ? error.message : String(error)}`,
        'NETWORK_ERROR',
        undefined,
        true
      );
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  }

  /**
   * Categorize HTTP errors into appropriate RunPodError types
   */
  private categorizeHttpError(status: number, errorText: string): RunPodError {
    if (status === 401 || status === 403) {
      return new RunPodError(
        `Authentication failed: ${errorText}`,
        'AUTH_ERROR',
        status
      );
    }

    if (status === 429) {
      return new RunPodError(
        'Rate limited - too many requests',
        'RATE_LIMIT',
        status,
        true
      );
    }

    if (status === 408 || status === 504) {
      return new RunPodError(
        `Request timeout: ${errorText}`,
        'TIMEOUT',
        status,
        true
      );
    }

    if (status >= 500) {
      return new RunPodError(
        `Server error (${status}): ${errorText}`,
        'UNKNOWN',
        status,
        true
      );
    }

    return new RunPodError(
      `HTTP error (${status}): ${errorText}`,
      'UNKNOWN',
      status
    );
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
      const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

export interface RunpodServerlessTrainingJobInput {
  apiKey: string;
  endpointId: string;
  input: Record<string, unknown>;
  executionTimeoutMs?: number;
  pollIntervalMs?: number;
  usdPerSecond?: number;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

export interface RunpodServerlessTrainingJobResult {
  jobId: string;
  status: 'COMPLETED';
  output: Record<string, unknown>;
  executionTimeMs: number;
  delayTimeMs: number;
  estimatedCostUsd: number;
}

/**
 * Submit, poll, and cleanly cancel (on abort/wake) a RunPod Serverless LoRA training job.
 * Uses RunPod's per-second billing and configurable executionTimeout policy.
 */
export async function runRunpodServerlessTrainingJob(
  params: RunpodServerlessTrainingJobInput,
): Promise<RunpodServerlessTrainingJobResult> {
  const apiKey = params.apiKey.trim();
  const endpointId = params.endpointId.trim();
  if (!apiKey) throw new Error('RunPod API key is required');
  if (!RUNPOD_ID_PATTERN.test(endpointId)) {
    throw new Error(`Invalid RunPod serverless endpoint ID: ${endpointId}`);
  }

  const fetchImpl = params.fetch ?? fetch;
  const executionTimeoutMs = Math.max(60_000, Math.min(24 * 3_600_000, params.executionTimeoutMs ?? 3_600_000));
  const pollIntervalMs = Math.max(250, params.pollIntervalMs ?? 5_000);
  const usdPerSecond = params.usdPerSecond ?? 0.00067; // Conservative A100 80GB Flex rate (~$2.41/hr)
  const baseUrl = `${DEFAULT_RUNPOD_BASE_URL}/${endpointId}`;
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };

  params.signal?.throwIfAborted();
  const submitRes = await fetchImpl(`${baseUrl}/run`, {
    method: 'POST',
    redirect: 'error',
    headers,
    body: JSON.stringify({
      input: params.input,
      policy: {
        executionTimeout: executionTimeoutMs,
        ttl: executionTimeoutMs + 1_800_000,
      },
    }),
    signal: params.signal
      ? AbortSignal.any([params.signal, AbortSignal.timeout(60_000)])
      : AbortSignal.timeout(60_000),
  });
  if (!submitRes.ok) {
    const bodyText = await submitRes.text().catch(() => '');
    throw new Error(`RunPod serverless /run failed with HTTP ${submitRes.status}: ${bodyText.slice(0, 300)}`);
  }
  const submitted = await submitRes.json() as { id?: string; status?: string };
  const jobId = typeof submitted.id === 'string' ? submitted.id.trim() : '';
  if (!jobId) {
    throw new Error('RunPod serverless /run returned no job ID');
  }

  const cancelRemote = async () => {
    try {
      await fetchImpl(`${baseUrl}/cancel/${jobId}`, {
        method: 'POST',
        redirect: 'error',
        headers,
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      // Best-effort remote cancellation.
    }
  };

  const deadline = Date.now() + executionTimeoutMs + 1_800_000;
  try {
    while (Date.now() < deadline) {
      if (params.signal?.aborted) {
        await cancelRemote();
        params.signal.throwIfAborted();
      }

      const statusRes = await fetchImpl(`${baseUrl}/status/${jobId}`, {
        method: 'GET',
        redirect: 'error',
        headers,
        signal: params.signal
          ? AbortSignal.any([params.signal, AbortSignal.timeout(30_000)])
          : AbortSignal.timeout(30_000),
      });
      if (!statusRes.ok) {
        const errText = await statusRes.text().catch(() => '');
        throw new Error(`RunPod serverless /status failed with HTTP ${statusRes.status}: ${errText.slice(0, 300)}`);
      }
      const statusPayload = await statusRes.json() as {
        status?: string;
        output?: unknown;
        error?: string;
        executionTime?: number;
        delayTime?: number;
      };
      const jobStatus = statusPayload.status;
      if (jobStatus === 'COMPLETED') {
        const executionTimeMs = typeof statusPayload.executionTime === 'number' && Number.isFinite(statusPayload.executionTime)
          ? Math.max(0, statusPayload.executionTime)
          : 0;
        const delayTimeMs = typeof statusPayload.delayTime === 'number' && Number.isFinite(statusPayload.delayTime)
          ? Math.max(0, statusPayload.delayTime)
          : 0;
        const outputObj = statusPayload.output && typeof statusPayload.output === 'object' && !Array.isArray(statusPayload.output)
          ? (statusPayload.output as Record<string, unknown>)
          : { result: statusPayload.output };
        const durationSec = executionTimeMs > 0
          ? executionTimeMs / 1000
          : (typeof outputObj.durationSeconds === 'number' ? outputObj.durationSeconds : 0);
        return {
          jobId,
          status: 'COMPLETED',
          output: outputObj,
          executionTimeMs,
          delayTimeMs,
          estimatedCostUsd: Number((durationSec * usdPerSecond).toFixed(4)),
        };
      }
      if (jobStatus === 'FAILED' || jobStatus === 'CANCELLED' || jobStatus === 'TIMED_OUT') {
        throw new Error(
          `RunPod serverless training job ${jobId} ${jobStatus}: ${statusPayload.error || JSON.stringify(statusPayload.output ?? '')}`,
        );
      }
      await delay(pollIntervalMs, undefined, { signal: params.signal });
    }
    await cancelRemote();
    throw new Error(`RunPod serverless training job ${jobId} exceeded local polling deadline`);
  } catch (error) {
    if (params.signal?.aborted) {
      await cancelRemote();
    }
    throw error;
  }
}
