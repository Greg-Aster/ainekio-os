/**
 * Event Bus Schema
 *
 * Defines the unified event format for all MetaHuman services.
 * All events flow through the event bus for centralized debugging and monitoring.
 */

/**
 * Source services that can publish events
 */
export type EventSource =
  | 'core'
  | 'whisper'
  | 'kokoro'
  | 'ollama'
  | 'big-brother'
  | 'audit'
  | 'graph';

/**
 * Log levels for filtering
 */
export type EventLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Unified event format for all MetaHuman telemetry
 */
export interface MetaHumanEvent {
  /** ISO 8601 timestamp */
  timestamp: string;

  /** Source service/module */
  source: EventSource;

  /** Event type (dot-separated namespace, e.g., 'memory.captured', 'llm.request.started') */
  event: string;

  /** Correlation ID to trace requests across services */
  requestId?: string;

  /** User session ID */
  sessionId?: string;

  /** User ID for multi-user systems */
  userId?: string;

  /** Log level for filtering */
  level?: EventLevel;

  /** Duration in milliseconds (for completed operations) */
  durationMs?: number;

  /** Event-specific payload */
  data?: Record<string, unknown>;
}

/**
 * Event types by category
 * Used for type-safe event publishing
 */
export const EventTypes = {
  // Core lifecycle
  CORE_STARTED: 'core.started',
  CORE_SHUTDOWN: 'core.shutdown',

  // Agent events
  AGENT_COMPLETED: 'agent.completed',

  // Graph execution events
  GRAPH_EXECUTION_STARTED: 'graph.execution.started',
  GRAPH_NODE_ERROR: 'graph.node.error',
  GRAPH_EXECUTION_COMPLETED: 'graph.execution.completed',

  // Big Brother events
  BIG_BROTHER_ESCALATION_STARTED: 'bigbrother.escalation.started',
  BIG_BROTHER_ESCALATION_COMPLETED: 'bigbrother.escalation.completed',

  // Audit events (forwarded from audit system)
  AUDIT_SECURITY: 'audit.security',

  // Ollama events
  OLLAMA_CHAT_STARTED: 'ollama.chat.started',
  OLLAMA_CHAT_COMPLETED: 'ollama.chat.completed',
  OLLAMA_CHAT_FAILED: 'ollama.chat.failed',
  OLLAMA_GENERATE_STARTED: 'ollama.generate.started',
  OLLAMA_GENERATE_COMPLETED: 'ollama.generate.completed',
  OLLAMA_EMBEDDINGS_STARTED: 'ollama.embeddings.started',
  OLLAMA_EMBEDDINGS_COMPLETED: 'ollama.embeddings.completed',
  OLLAMA_SERVICE_STARTED: 'ollama.service.started',
  OLLAMA_SERVICE_STOPPED: 'ollama.service.stopped',

  // Whisper STT events
  WHISPER_TRANSCRIBE_STARTED: 'whisper.transcribe.started',
  WHISPER_TRANSCRIBE_COMPLETED: 'whisper.transcribe.completed',
  WHISPER_TRANSCRIBE_FAILED: 'whisper.transcribe.failed',
  WHISPER_SERVER_STOPPED: 'whisper.server.stopped',

  // Kokoro TTS events
  KOKORO_SYNTHESIZE_STARTED: 'kokoro.synthesize.started',
  KOKORO_SYNTHESIZE_COMPLETED: 'kokoro.synthesize.completed',
  KOKORO_SYNTHESIZE_FAILED: 'kokoro.synthesize.failed',
  KOKORO_SERVER_STOPPED: 'kokoro.server.stopped',

} as const;

/**
 * Generate a unique request ID for tracing
 */
export function generateRequestId(): string {
  const timestamp = Date.now().toString(36);
  const random = Math.random().toString(36).substring(2, 8);
  return `req-${timestamp}-${random}`;
}

/**
 * Create a properly formatted event
 */
export function createEvent(
  source: EventSource,
  event: string,
  options: Partial<Omit<MetaHumanEvent, 'timestamp' | 'source' | 'event'>> = {}
): MetaHumanEvent {
  return {
    timestamp: new Date().toISOString(),
    source,
    event,
    level: options.level ?? 'info',
    ...options,
  };
}
