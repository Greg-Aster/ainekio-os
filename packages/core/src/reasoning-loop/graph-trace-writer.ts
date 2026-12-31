/**
 * Asynchronous non-blocking NDJSON graph execution trace writer.
 *
 * Serializes trace writes onto a background fs.promises queue so graph
 * execution never blocks on synchronous filesystem I/O, while preserving
 * 0o700 directory permissions, 0o600 file permissions, path/object redaction,
 * and 2 MiB rotation.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { systemPaths } from '../storage/path-builder.js';

const TRACE_MAX_BYTES = 2 * 1024 * 1024;

export interface GraphTraceEntry {
  timestamp: string;
  mode?: string;
  graph?: string;
  sessionId?: string;
  requestId?: string;
  status: 'started' | 'completed' | 'failed';
  durationMs?: number;
  eventCount?: number;
  error?: unknown;
}

function formatThrownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sanitizeTraceError(error: unknown): string | undefined {
  if (error === undefined || error === null) return undefined;
  const name = error instanceof Error && error.name ? error.name : '';
  const code = typeof (error as { code?: unknown })?.code === 'string'
    ? String((error as { code: string }).code)
    : '';
  const rawMessage = formatThrownError(error).replace(/[\r\n]+/g, ' ').trim();
  // Redact absolute filesystem/profile paths so user-private paths and payloads do not leak into global traces.
  const redacted = rawMessage
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}/g, '[redacted-path]')
    .replace(/[A-Za-z]:\\(?:[^\\\s"']+[\\/]?)+/g, '[redacted-path]')
    .replace(/\{[\s\S]*\}/g, '[redacted-object]')
    .trim();
  const prefix = [name && name !== 'Error' ? name : '', code ? `[${code}]` : ''].filter(Boolean).join(' ');
  const combined = prefix && !redacted.startsWith(prefix)
    ? `${prefix}: ${redacted || 'Execution failed'}`
    : (redacted || prefix || 'Execution failed');
  return combined.length > 240 ? `${combined.slice(0, 237)}...` : combined;
}

function isTestRuntime(): boolean {
  if (process.env.NODE_ENV === 'test') return true;
  if (process.env.NODE_TEST_CONTEXT) return true;
  if (process.execArgv.includes('--test')) return true;
  return /\.(spec|test)\.(ts|mts|mjs|js|cjs)$/.test(process.argv[1] ?? '');
}

function shouldWriteGraphTrace(): boolean {
  const explicitPath = process.env.METAHUMAN_GRAPH_TRACE_PATH?.trim();
  if (explicitPath) return true;
  if (process.env.METAHUMAN_GRAPH_TRACE_ENABLE === '1') return true;
  return !isTestRuntime();
}

function resolveTraceFilePath(): string {
  const explicitPath = process.env.METAHUMAN_GRAPH_TRACE_PATH?.trim();
  return explicitPath || path.join(systemPaths.logs, 'graph-traces.ndjson');
}

async function persistTraceLine(traceFile: string, line: string): Promise<void> {
  const traceDir = path.dirname(traceFile);
  await fs.mkdir(traceDir, { recursive: true, mode: 0o700 });
  await fs.chmod(traceDir, 0o700).catch(() => {});

  const lineBytes = Buffer.byteLength(line, 'utf8');
  let needsRotate = false;
  try {
    const existing = await fs.stat(traceFile);
    if (existing.isFile() && existing.size + lineBytes > TRACE_MAX_BYTES) {
      needsRotate = true;
    }
  } catch (statError) {
    if ((statError as NodeJS.ErrnoException)?.code !== 'ENOENT') throw statError;
  }

  if (needsRotate) {
    const raw = await fs.readFile(traceFile, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    const keepBudget = Math.max(0, Math.floor(TRACE_MAX_BYTES / 2) - lineBytes);
    const kept: string[] = [];
    let usedBytes = 0;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const candidate = `${lines[i]}\n`;
      const candidateBytes = Buffer.byteLength(candidate, 'utf8');
      if (usedBytes + candidateBytes > keepBudget) break;
      kept.push(candidate);
      usedBytes += candidateBytes;
    }
    kept.reverse();
    kept.push(line);
    const tmpFile = `${traceFile}.tmp.${process.pid}.${Date.now()}`;
    await fs.writeFile(tmpFile, kept.join(''), { encoding: 'utf8', mode: 0o600 });
    await fs.chmod(tmpFile, 0o600).catch(() => {});
    await fs.rename(tmpFile, traceFile);
  } else {
    await fs.appendFile(traceFile, line, { encoding: 'utf8', mode: 0o600 });
    await fs.chmod(traceFile, 0o600).catch(() => {});
  }
}

let writeQueue: Promise<void> = Promise.resolve();

/**
 * Queue a graph execution trace line for asynchronous serialized persistence.
 * Never blocks the caller on synchronous disk I/O and skips live trace writes
 * under unit tests unless explicitly enabled via env override.
 */
export function writeGraphTrace(trace: GraphTraceEntry): void {
  if (!shouldWriteGraphTrace()) return;
  try {
    const traceFile = resolveTraceFilePath();
    const sanitizedTrace = {
      ...trace,
      ...(trace.error !== undefined ? { error: sanitizeTraceError(trace.error) } : {}),
    };
    const line = JSON.stringify(sanitizedTrace) + '\n';
    writeQueue = writeQueue
      .then(() => persistTraceLine(traceFile, line))
      .catch(error => {
        console.error('[graph-executor] Failed to write trace:', error);
      });
  } catch (error) {
    console.error('[graph-executor] Failed to write trace:', error);
  }
}

/** Await all queued asynchronous trace writes (primarily for tests and graceful shutdown). */
export function flushGraphTraces(): Promise<void> {
  return writeQueue;
}
