/**
 * Escalation Backend Abstraction
 *
 * Provides a unified interface for "Big Brother" escalation backends.
 * Big Brother = escalating to a more capable agent when the local system
 * gets stuck or needs expert help.
 *
 * Supported backends:
 * - claude-code: Anthropic Claude Code CLI
 * - codex: OpenAI Codex CLI
 * - gemini: Google Gemini CLI
 *
 * Users can configure their preferred backend in tool-executor.json / operator.json.
 */

import { audit } from '../system/audit.js';
import { loadToolExecutorConfig } from '../tools/tool-executor-config.js';
import type { ProviderMessage } from '../providers/types.js';

// ============================================================================
// Types
// ============================================================================

/**
 * Options for executing an escalation request
 */
export interface EscalationOptions {
  toolAccess?: 'read-only';
  /** Explicit model override for provider calls. */
  model?: string;
  /** Explicit reasoning effort override for provider calls. */
  reasoningEffort?: string;
  /** Ordinary model calls request high reasoning when true, none when false; absent retains configured effort. */
  enableThinking?: boolean;
  /** Timeout in milliseconds */
  timeout?: number;
  /** Session ID for correlating audit events */
  sessionId?: string;
  /** Working directory for command execution */
  workingDirectory?: string;
  /** Username for user-specific context (profile path, CLAUDE.md, etc.) */
  username?: string;
  /** Validated images to attach to a multimodal terminal-provider request. */
  images?: EscalationImageInput[];
  /** Graph-owned messages and its existing response contract, kept separate from a coding-agent task. */
  modelRequest?: { messages: ProviderMessage[]; responseInstructions?: string; contextWindow?: number };
  /** Called when a reasoning step is detected */
  onReasoningStep?: (step: ReasoningStep) => void;
  /** Called on each raw output chunk (for terminal display) */
  onChunk?: (chunk: string) => void;
  /** Called when backend is waiting for user input (bidirectional communication) */
  onWaitingForInput?: (question: string) => void;
  /** Cancellation signal. Backends should stop active external work when supported. */
  signal?: AbortSignal;
}

export interface EscalationImageInput {
  mimeType: string;
  base64: string;
}

/**
 * Result from executing an escalation request
 */
export interface EscalationResult {
  /** Whether the execution succeeded */
  success: boolean;
  /** The output from the backend */
  output: string;
  /** Error message if execution failed */
  error?: string;
  /** Execution time in milliseconds */
  executionTime?: number;
  /** Additional metadata */
  metadata?: Record<string, any>;
}

/**
 * A reasoning step from the backend (for streaming display)
 */
export interface ReasoningStep {
  type: 'thought' | 'action' | 'observation' | 'result' | 'tool_use';
  content: string;
  timestamp: string;
  toolName?: string;
  success?: boolean;
}

/**
 * Interface that all escalation backends must implement
 */
export interface EscalationBackend {
  /** Unique identifier for this backend */
  readonly id: string;
  /** Human-readable name */
  readonly name: string;
  /** Description of the backend */
  readonly description: string;

  /**
   * Check if the backend is available on this system
   * (e.g., CLI installed, server reachable)
   */
  isAvailable(): Promise<boolean>;

  /**
   * Check if the backend is ready to execute
   * (e.g., session started, server running)
   */
  isReady(): boolean | Promise<boolean>;

  /**
   * Start/initialize the backend
   * @returns true if started successfully
   */
  start(): Promise<boolean>;

  /**
   * Pre-warm persistent provider daemons/sessions for the configured model before user turns arrive.
   */
  warmup?(options?: EscalationOptions): Promise<void>;

  /**
   * Stop/cleanup the backend
   */
  stop(): void | Promise<void>;

  /**
   * Execute a prompt and return the result
   */
  execute(prompt: string, options?: EscalationOptions): Promise<EscalationResult>;

  /**
   * Whether this backend supports streaming output
   */
  readonly supportsStreaming: boolean;
}

// ============================================================================
// Backend Registry
// ============================================================================

const backendRegistry = new Map<string, EscalationBackend>();

/**
 * Register a backend implementation
 */
export function registerBackend(backend: EscalationBackend): void {
  if (backendRegistry.has(backend.id)) {
    audit({
      level: 'warn',
      category: 'system',
      event: 'escalation_backend_replaced',
      details: { backendId: backend.id },
      actor: 'escalation-backend',
    });
  }
  backendRegistry.set(backend.id, backend);

}

/**
 * Get a backend by ID
 */
export function getBackend(id: string): EscalationBackend | undefined {
  return backendRegistry.get(id);
}

/**
 * Get the active backend based on user configuration
 */
export function getActiveBackend(username?: string): EscalationBackend | undefined {
  const config = loadToolExecutorConfig();

  // Check escalation config first (new schema)
  const escalationConfig = config.escalation;
  if (escalationConfig?.defaultBackend) {
    return backendRegistry.get(escalationConfig.defaultBackend);
  }

  // Fall back to activeBackend (existing schema)
  if (config.activeBackend) {
    return backendRegistry.get(config.activeBackend);
  }

  // Default to claude-code if registered
  return backendRegistry.get('claude-code');
}

/**
 * List all registered backends
 */
export function listBackends(): EscalationBackend[] {
  return Array.from(backendRegistry.values());
}

// ============================================================================
// Convenience Functions
// ============================================================================

/**
 * Execute an escalation using the active backend
 */
export async function escalate(
  prompt: string,
  options?: EscalationOptions & { username?: string; preferredBackend?: string }
): Promise<EscalationResult> {
  if (options?.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new DOMException('Escalation cancelled', 'AbortError');
  }
  // Ensure backends are initialized before proceeding
  await initializeBackends();

  const { username, preferredBackend, ...execOptions } = options || {};

  // Get backend
  const backend = preferredBackend
    ? getBackend(preferredBackend)
    : getActiveBackend(username);

  if (!backend) {
    return {
      success: false,
      output: '',
      error: preferredBackend
        ? `Escalation backend '${preferredBackend}' is not registered. Choose a supported provider in Settings.`
        : 'No configured escalation backend is available. Choose a supported provider in Settings.',
    };
  }

  // Check availability
  const available = await backend.isAvailable();
  if (!available) {
    return {
      success: false,
      output: '',
      error: `Backend ${backend.name} is not available. Check installation.`,
    };
  }

  // Start if not ready
  if (!(await backend.isReady())) {
    audit({
      level: 'info',
      category: 'action',
      event: 'escalation_backend_auto_start',
      details: { backendId: backend.id },
      actor: 'escalation-backend',
    });

    const started = await backend.start();
    if (!started) {
      return {
        success: false,
        output: '',
        error: `Failed to start backend ${backend.name}`,
      };
    }
  }

  // Execute
  audit({
    level: 'info',
    category: 'action',
    event: 'escalation_execute',
    details: {
      backendId: backend.id,
      promptLength: prompt.length,
      sessionId: execOptions.sessionId,
    },
    actor: 'escalation-backend',
  });

  const result = await backend.execute(prompt, { ...execOptions, username });
  if (execOptions.signal?.aborted) {
    throw execOptions.signal.reason instanceof Error
      ? execOptions.signal.reason
      : new DOMException('Escalation cancelled', 'AbortError');
  }

  audit({
    level: result.success ? 'info' : 'warn',
    category: 'action',
    event: result.success ? 'escalation_success' : 'escalation_failed',
    details: {
      backendId: backend.id,
      outputLength: result.output.length,
      executionTime: result.executionTime,
      error: result.error,
      sessionId: execOptions.sessionId,
    },
    actor: 'escalation-backend',
  });

  return result;
}

/**
 * Pre-warm a specific escalation backend and its provider session pool without blocking user turns.
 */
export async function warmEscalationBackend(
  backendId: string,
  options?: EscalationOptions,
): Promise<boolean> {
  await initializeBackends();
  const backend = getBackend(backendId);
  if (!backend) return false;
  const ready = await backend.isReady();
  if (ready && !backend.warmup) return true;
  const available = await backend.isAvailable();
  if (!available) return false;
  if (!ready) {
    audit({
      level: 'info',
      category: 'action',
      event: 'escalation_backend_prewarm_start',
      details: { backendId: backend.id, model: options?.model },
      actor: options?.username || 'escalation-backend',
    });
    const started = await backend.start();
    if (!started) return false;
  }
  if (backend.warmup) {
    await backend.warmup(options);
  }
  audit({
    level: 'info',
    category: 'action',
    event: 'escalation_backend_prewarmed',
    details: { backendId: backend.id, model: options?.model },
    actor: options?.username || 'escalation-backend',
  });
  return true;
}

// ============================================================================
// Re-export Backend IDs (from separate file to avoid circular deps)
// ============================================================================

export { BACKEND_IDS, type BackendId } from './escalation-constants.js';

// ============================================================================
// Auto-register backends
// ============================================================================
// Initialize backends when this module is first used.
// Uses dynamic import to avoid circular dependency issues during module load.

let backendsInitialization: Promise<void> | undefined;

function initializeBackends(): Promise<void> {
  // Every caller waits for the complete registry, including concurrent requests.
  // Clear cached promise on rejection so a transient load failure can recover.
  if (!backendsInitialization) {
    backendsInitialization = (async () => {
      await import('../backends/claude-code-backend.js');
      await import('../backends/codex-backend.js');
    })().catch(error => {
      backendsInitialization = undefined;
      throw error;
    });
  }
  return backendsInitialization;
}

// Immediately trigger initialization (fire-and-forget)
initializeBackends().catch(console.error);

/**
 * Ensure backends are initialized (call before using registry)
 */
export async function ensureBackendsInitialized(): Promise<void> {
  await initializeBackends();
}
