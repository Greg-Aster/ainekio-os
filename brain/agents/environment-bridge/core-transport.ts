import type { RawData } from 'ws';
import type { EnvironmentObservation } from '@metahuman/core/environment-interface';
import type { ParsedAudioUtterance } from './audio-transport.js';

const MAX_ACTION_STREAM_BUFFER_BYTES = 4 * 1024 * 1024;
const AUDIO_UTTERANCE_MAGIC = Buffer.from('AIKAUD01', 'ascii');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export function validateBridgeUrl(
  raw: string,
  protocols: readonly [string, string],
  label: string,
): URL {
  const parsed = new URL(raw);
  if (!protocols.includes(parsed.protocol)) {
    throw new Error(`${label} must use ${protocols[0]}// or ${protocols[1]}//`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not embed credentials`);
  }
  if (parsed.protocol === protocols[0] && !isLoopbackHost(parsed.hostname)) {
    throw new Error(`${label} must use ${protocols[1]}// for non-loopback hosts`);
  }
  return parsed;
}

export interface BridgeConfig {
  adapterUrl: string;
  transport?: 'local' | 'ssh' | 'cloudflare';
  followRobot?: boolean;
  remoteAdapterUrl?: string;
  adapterToken: string;
  coreUrl: string;
  serviceToken: string;
  graph: string;
}

export function websocketMessageIsBinary(
  raw: RawData | string,
  isBinary?: boolean,
): boolean {
  if (isBinary === true) return true;
  if (typeof raw === 'string') return false;
  const encoded = rawDataBuffer(raw);
  return encoded.subarray(0, AUDIO_UTTERANCE_MAGIC.length).equals(AUDIO_UTTERANCE_MAGIC);
}

export function rawDataBuffer(raw: RawData | string): Buffer {
  if (Array.isArray(raw)) return Buffer.concat(raw);
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  return Buffer.from(raw);
}

export function environmentObservation(value: unknown): EnvironmentObservation | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const observation = value as Partial<EnvironmentObservation>;
  if (
    typeof observation.environmentId !== 'string'
    || typeof observation.adapter !== 'string'
    || typeof observation.sessionId !== 'string'
    || typeof observation.timestamp !== 'string'
    || !observation.capabilities
    || typeof observation.capabilities !== 'object'
  ) {
    return undefined;
  }
  return observation as EnvironmentObservation;
}

async function summarizeHttpErrorBody(response: Response): Promise<string> {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const body = (await response.text().catch(() => '')).trim();
  if (!body) return response.statusText || 'empty error body';
  if (contentType.includes('text/html') || /^<!doctype\s+html|^<html\b/i.test(body)) {
    return response.statusText || 'HTML error response';
  }
  const singleLine = body.replace(/\s+/g, ' ');
  return singleLine.length > 300 ? `${singleLine.slice(0, 297)}...` : singleLine;
}

export async function postJson(
  config: BridgeConfig,
  route: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  const response = await fetch(`${config.coreUrl}${route}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${config.serviceToken}`,
      'Content-Type': 'application/json',
      'X-MetaHuman-Environment-Graph': config.graph,
    },
    body: JSON.stringify(payload),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`MetaHuman environment API failed (${response.status}): ${await summarizeHttpErrorBody(response)}`);
  }
  const result = await response.json().catch(() => undefined);
  return result && typeof result === 'object' && !Array.isArray(result)
    ? result as Record<string, unknown>
    : undefined;
}

export async function postDiagnosticAudio(
  config: BridgeConfig,
  utterance: ParsedAudioUtterance,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetch(`${config.coreUrl}/api/environment-bridge/diagnostics/audio`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${config.serviceToken}`,
      'Content-Type': 'audio/wav',
      'X-Environment-Session-Id': utterance.metadata.sessionId,
      'X-Environment-Utterance-Id': utterance.metadata.utteranceId,
      'X-Environment-Timestamp': utterance.metadata.endedAt,
      'X-Environment-Duration-Ms': String(utterance.metadata.durationMs),
      'X-Environment-Wake-Triggered': String(utterance.metadata.wakeTriggered),
      'X-Environment-Truncated': String(utterance.metadata.truncated),
    },
    body: new Uint8Array(utterance.wav),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`Environment diagnostic audio API failed (${response.status})`);
  }
}

export function buildAdapterCoarticulationMessage(
  protocolVersion: number,
  sessionId: string,
  latestObservation: EnvironmentObservation | undefined,
  coart: Record<string, unknown>,
): Record<string, unknown> | null {
  const utteranceId = typeof coart.utteranceId === 'string' ? coart.utteranceId.trim() : '';
  if (!utteranceId || (coart.action !== 'expect' && coart.action !== 'cancel')) return null;
  const bodyRecord = latestObservation?.state?.body && typeof latestObservation.state.body === 'object'
    ? latestObservation.state.body as Record<string, unknown>
    : null;
  const robotId = typeof bodyRecord?.robotId === 'string' && bodyRecord.robotId.trim() ? bodyRecord.robotId.trim() : undefined;
  const executionId = typeof coart.executionId === 'string' && coart.executionId.trim() ? coart.executionId.trim() : undefined;
  if (coart.action === 'expect') {
    return {
      type: 'environment.coarticulation.expect',
      version: protocolVersion,
      sessionId,
      ...(robotId ? { robotId } : {}),
      utteranceId,
      ...(executionId ? { executionId } : {}),
      ...(typeof coart.beatIndex === 'number' ? { beatIndex: coart.beatIndex } : {}),
      ...(typeof coart.afterUtteranceId === 'string' && coart.afterUtteranceId.trim() ? { afterUtteranceId: coart.afterUtteranceId.trim() } : {}),
      ...(typeof coart.synthLeaseMs === 'number' ? { synthLeaseMs: coart.synthLeaseMs } : {}),
    };
  }
  return {
    type: 'environment.coarticulation.cancel',
    version: protocolVersion,
    sessionId,
    ...(robotId ? { robotId } : {}),
    utteranceId,
    ...(executionId ? { executionId } : {}),
    ...(coart.failOpen === true ? { failOpen: true } : {}),
    ...(typeof coart.reason === 'string' && coart.reason ? { reason: coart.reason } : {}),
  };
}

export async function consumeActionStream(
  config: BridgeConfig,
  sessionId: string,
  sendAction: (action: Record<string, unknown>) => Promise<void>,
  signal: AbortSignal,
  cancelAction?: (cancellation: Record<string, unknown>) => void,
  readVisual?: (request: Record<string, unknown>) => void,
  ready?: () => void,
  sendTextStream?: (message: Record<string, unknown>) => void,
  sendExternalSpeech?: (speech: Record<string, unknown>) => void,
  sendCoarticulation?: (coarticulation: Record<string, unknown>) => void,
): Promise<void> {
  const url = new URL('/api/environment-bridge/stream', config.coreUrl);
  url.searchParams.set('sessionId', sessionId);
  url.searchParams.set('limit', '32');
  const response = await fetch(url, {
    redirect: 'error',
    headers: {
      Accept: 'text/event-stream',
      Authorization: `Bearer ${config.serviceToken}`,
    },
    signal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`Environment action stream failed (${response.status})`);
  }

  ready?.();
  const reader = response.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    if (signal.aborted) return;
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) {
        if (signal.aborted) return;
        throw new Error('Environment action stream ended unexpectedly');
      }
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
        let event: string | undefined;
        const dataLines: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) {
            event = line.slice('event:'.length).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice('data:'.length).replace(/^ /, ''));
          }
        }
        const rawData = dataLines.length > 0 ? dataLines.join('\n') : undefined;
        if (!rawData) continue;
        if (event === 'cancellations') {
          const data = JSON.parse(rawData) as { cancellations: Record<string, unknown>[] };
          if (!cancelAction) throw new Error('Action stream requires its cancellation transport');
          for (const cancellation of data.cancellations) cancelAction(cancellation);
          continue;
        }
        if (event === 'visual-reads') {
          if (!readVisual) throw new Error('Bridge stream requires its camera read transport');
          const data = JSON.parse(rawData) as { reads: Record<string, unknown>[] };
          for (const request of data.reads) readVisual(request);
          continue;
        }
        if (event === 'messages') {
          const data = JSON.parse(rawData) as { messages?: unknown[] };
          for (const item of data.messages ?? []) {
            if (!item || typeof item !== 'object') continue;
            sendTextStream?.(item as Record<string, unknown>);
          }
          continue;
        }
        if (event === 'external-speech') {
          const data = JSON.parse(rawData) as Record<string, unknown>;
          if (data && typeof data === 'object' && typeof data.active === 'boolean') {
            sendExternalSpeech?.(data);
          }
          continue;
        }
        if (event === 'coarticulation') {
          const data = JSON.parse(rawData) as Record<string, unknown>;
          if (data && typeof data === 'object' && typeof data.action === 'string' && typeof data.utteranceId === 'string') {
            sendCoarticulation?.(data);
          }
          continue;
        }
        if (event !== 'actions') continue;
        const data = JSON.parse(rawData) as { actions?: unknown[] };
        for (const action of data.actions ?? []) {
          if (!action || typeof action !== 'object') continue;
          await sendAction(action as Record<string, unknown>);
        }
      }
      if (buffer.length > MAX_ACTION_STREAM_BUFFER_BYTES) {
        throw new Error('Environment action stream frame exceeded maximum buffer size');
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    await reader.cancel().catch(() => undefined);
  }
}
