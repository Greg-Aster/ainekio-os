/**
 * Backend Configuration
 *
 * Configuration loading for escalation backends (Claude Code, Codex, etc.)
 * The configuration lives in etc/tool-executor.json
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { ROOT } from '../storage/path-builder.js';
import type { TerminalProvider } from '../terminal/types.js';

// ============================================================================
// Types
// ============================================================================

export interface CLIBackendConfig {
  description?: string;
  enabled: boolean;
  command: string;
  args: string[];
  modelId?: string;
  timeout: number;
  dangerouslySkipPermissions?: boolean;
  /** Default reasoning effort override for latency-sensitive escalation. */
  reasoningEffort?: string;
  /** Minimum supported reasoning effort per concrete model ID. */
  minReasoningEffortByModel?: Record<string, string>;
  /** Model ID prefixes that use `-<effort>` suffix variants. */
  effortVariantPrefixes?: string[];
  /** Model ID prefixes that also support the `-xhigh` effort variant. */
  xhighVariantPrefixes?: string[];
}

export interface EscalationConfig {
  defaultBackend: TerminalProvider;
}

export interface ToolExecutorConfig {
  activeBackend: string;
  backends: Record<TerminalProvider, CLIBackendConfig>;
  escalation: EscalationConfig;
}

// ============================================================================
// Configuration Loading
// ============================================================================

const TERMINAL_PROVIDERS: readonly TerminalProvider[] = ['claude-code', 'codex', 'gemini', 'qwen-code'];

const defaultConfig: ToolExecutorConfig = {
  activeBackend: 'codex',
  backends: {
    'claude-code': {
      description: 'Claude Code CLI',
      enabled: true,
      command: 'claude',
      args: ['--print'],
      timeout: 0,
    },
    'codex': {
      description: 'OpenAI Codex CLI',
      enabled: true,
      command: 'codex',
      args: ['exec', '--color', 'always', '--json'],
      timeout: 0,
      reasoningEffort: 'low',
    },
    'gemini': {
      description: 'Google Antigravity Gemini CLI',
      enabled: true,
      command: 'agy',
      args: ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands'],
      timeout: 0,
      reasoningEffort: 'low',
      dangerouslySkipPermissions: true,
    },
    'qwen-code': {
      description: 'Local Qwen Code CLI (Qwen4-35B-A3B + Coding LoRA)',
      enabled: true,
      command: '/home/greggles/.local/bin/qwen',
      modelId: 'qwen4-35b-a3b',
      args: ['--output-format', 'stream-json'],
      timeout: 0,
      dangerouslySkipPermissions: true,
    },
  },
  escalation: {
    defaultBackend: 'codex',
  },
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cloneBackendConfig(backend: CLIBackendConfig): CLIBackendConfig {
  return {
    ...backend,
    args: [...backend.args],
    ...(backend.minReasoningEffortByModel
      ? { minReasoningEffortByModel: { ...backend.minReasoningEffortByModel } }
      : {}),
    ...(backend.effortVariantPrefixes
      ? { effortVariantPrefixes: [...backend.effortVariantPrefixes] }
      : {}),
    ...(backend.xhighVariantPrefixes
      ? { xhighVariantPrefixes: [...backend.xhighVariantPrefixes] }
      : {}),
  };
}

function cloneDefaultConfig(): ToolExecutorConfig {
  return {
    activeBackend: defaultConfig.activeBackend,
    backends: {
      'claude-code': cloneBackendConfig(defaultConfig.backends['claude-code']),
      codex: cloneBackendConfig(defaultConfig.backends.codex),
      gemini: cloneBackendConfig(defaultConfig.backends.gemini),
      'qwen-code': cloneBackendConfig(defaultConfig.backends['qwen-code']),
    },
    escalation: { ...defaultConfig.escalation },
  };
}

function mergeBackendConfig(
  provider: TerminalProvider,
  base: CLIBackendConfig,
  rawOverride: unknown,
): CLIBackendConfig {
  if (rawOverride === undefined) return cloneBackendConfig(base);
  if (!isPlainObject(rawOverride)) {
    throw new Error(`Invalid tool-executor.json: backend "${provider}" must be an object`);
  }

  const merged = cloneBackendConfig(base);
  const override = rawOverride as Partial<CLIBackendConfig>;

  if (override.description !== undefined) merged.description = override.description;
  if (override.enabled !== undefined) merged.enabled = override.enabled;
  if (override.command !== undefined) merged.command = override.command;
  if (override.modelId !== undefined) merged.modelId = override.modelId;
  if (override.timeout !== undefined) merged.timeout = override.timeout;
  if (override.dangerouslySkipPermissions !== undefined) {
    merged.dangerouslySkipPermissions = override.dangerouslySkipPermissions;
  }
  if (override.reasoningEffort !== undefined) merged.reasoningEffort = override.reasoningEffort;

  if (override.args !== undefined) {
    if (!Array.isArray(override.args) || override.args.some(arg => typeof arg !== 'string')) {
      throw new Error(`Invalid tool-executor.json: backend "${provider}" args must be an array of strings`);
    }
    merged.args = [...override.args];
  }

  if (override.minReasoningEffortByModel !== undefined) {
    if (!isPlainObject(override.minReasoningEffortByModel)) {
      throw new Error(`Invalid tool-executor.json: backend "${provider}" minReasoningEffortByModel must be an object`);
    }
    const copy: Record<string, string> = {};
    for (const [modelKey, minEffort] of Object.entries(override.minReasoningEffortByModel)) {
      if (typeof minEffort !== 'string') {
        throw new Error(`Invalid tool-executor.json: backend "${provider}" minReasoningEffortByModel["${modelKey}"] must be a string`);
      }
      copy[modelKey] = minEffort;
    }
    merged.minReasoningEffortByModel = copy;
  }

  if (override.effortVariantPrefixes !== undefined) {
    if (!Array.isArray(override.effortVariantPrefixes) || override.effortVariantPrefixes.some(p => typeof p !== 'string')) {
      throw new Error(`Invalid tool-executor.json: backend "${provider}" effortVariantPrefixes must be an array of strings`);
    }
    merged.effortVariantPrefixes = [...override.effortVariantPrefixes];
  }

  if (override.xhighVariantPrefixes !== undefined) {
    if (!Array.isArray(override.xhighVariantPrefixes) || override.xhighVariantPrefixes.some(p => typeof p !== 'string')) {
      throw new Error(`Invalid tool-executor.json: backend "${provider}" xhighVariantPrefixes must be an array of strings`);
    }
    merged.xhighVariantPrefixes = [...override.xhighVariantPrefixes];
  }

  return merged;
}

/**
 * Load configuration from etc/tool-executor.json
 */
export function loadToolExecutorConfig(): ToolExecutorConfig {
  const configPath = path.join(ROOT, 'etc', 'tool-executor.json');
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return cloneDefaultConfig();
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid tool-executor.json: malformed JSON (${error instanceof Error ? error.message : String(error)})`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error('Invalid tool-executor.json: expected a top-level JSON object');
  }

  const base = cloneDefaultConfig();

  if (parsed.activeBackend !== undefined) {
    if (typeof parsed.activeBackend !== 'string') {
      throw new Error('Invalid tool-executor.json: "activeBackend" must be a string');
    }
    base.activeBackend = parsed.activeBackend;
  }

  if (parsed.backends !== undefined) {
    if (!isPlainObject(parsed.backends)) {
      throw new Error('Invalid tool-executor.json: "backends" must be an object');
    }
    for (const provider of TERMINAL_PROVIDERS) {
      base.backends[provider] = mergeBackendConfig(
        provider,
        base.backends[provider],
        parsed.backends[provider],
      );
    }
  }

  if (parsed.escalation !== undefined) {
    if (!isPlainObject(parsed.escalation)) {
      throw new Error('Invalid tool-executor.json: "escalation" must be an object');
    }
    if ('defaultBackend' in parsed.escalation) {
      base.escalation = {
        defaultBackend: parsed.escalation.defaultBackend as TerminalProvider,
      };
    }
  }

  return base;
}
