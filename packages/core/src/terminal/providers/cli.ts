/** Provider-specific invocation and event parsing for the shared Big Brother terminal. */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { loadFreshOperatorConfig } from '../../config.js'
import type { EscalationOptions, ReasoningStep } from '../../escalation-backend.js'
import { DEFAULT_PROVIDER_IMAGE_POLICY, parseProviderImageDataUrl } from '../../providers/types.js'
import { loadToolExecutorConfig, type CLIBackendConfig } from '../../tool-executor-config.js'

import type { TerminalProvider } from '../types.js'

export interface BigBrotherSessionResult {
  success: boolean
  output: string
  error?: string
  executionTime: number
  metadata: Record<string, unknown>
}

export interface ParsedBigBrotherEvent {
  displayLines: string[]
  finalText?: string
  threadId?: string
  error?: string
  isDelta?: boolean
  reasoningSteps: ReasoningStep[]
}

/** Per-invocation model and diagnostic settings passed to the terminal provider. */
export interface TerminalProviderOptions extends EscalationOptions {
  diagnostic?: { model?: string; reasoning: boolean; threadId?: string; access?: 'read-only' | 'repair' }
  session?: { threadId?: string }
}

export interface BigBrotherCLIInvocation {
  command: string
  args: string[]
  stdin: string
  resultFile?: string
  tempDir: string
  cwd?: string
  timeout: number
  appServer?: { model?: string; reasoning: string; cwd?: string; ephemeral?: boolean }
}

export const ALLOWED_REASONING_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max'])

const SAFE_BASE_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'TZ',
  'LANG',
  'LANGUAGE',
  'TERM',
  'COLORTERM',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'DBUS_SESSION_BUS_ADDRESS',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'NODE_EXTRA_CA_CERTS',
  'NODE_OPTIONS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'EDITOR',
  'VISUAL',
  'PAGER',
  'METAHUMAN_ROOT',
])

const SAFE_BASE_ENV_PREFIXES = ['LC_', 'SSL_']

const PROVIDER_ENV_PREFIXES: Record<TerminalProvider, readonly string[]> = {
  'claude-code': ['ANTHROPIC_', 'CLAUDE_'],
  codex: ['OPENAI_', 'CODEX_'],
  gemini: ['GEMINI_', 'GOOGLE_', 'AGY_', 'ANTIGRAVITY_', 'CLOUD_SDK_'],
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function validateCliToken(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`Invalid ${label}: expected a string`)
  if (!value || value.trim() !== value || value.startsWith('-') || /[\x00-\x1f\x7f\s]/.test(value)) {
    throw new Error(`Invalid ${label}: must be a non-empty token without leading "-", whitespace, or control characters`)
  }
  return value
}

export function validateReasoningEffort(value: unknown, label = 'reasoningEffort'): string {
  if (typeof value !== 'string' || !ALLOWED_REASONING_EFFORTS.has(value)) {
    throw new Error(`Invalid ${label}: unsupported reasoning effort value`)
  }
  return value
}

/**
 * Construct a sanitized child environment for provider subprocesses.
 * Retains safe POSIX/locale/display/TLS/proxy vars plus only the target provider's auth vars,
 * stripping internal MetaHuman secrets (e.g. MH_TERMINAL_VIEWER_TOKEN) and unrelated provider keys.
 */
export function buildSanitizedChildEnv(
  provider: TerminalProvider,
  isolatedHome?: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const providerPrefixes = PROVIDER_ENV_PREFIXES[provider]
  const env: NodeJS.ProcessEnv = {}

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue
    if (
      SAFE_BASE_ENV_KEYS.has(key)
      || SAFE_BASE_ENV_PREFIXES.some(prefix => key.startsWith(prefix))
      || providerPrefixes.some(prefix => key.startsWith(prefix))
    ) {
      env[key] = value
    }
  }

  env.TERM = 'xterm-256color'
  env.NO_COLOR = '1'
  env.IS_SANDBOX = '1'

  if (isolatedHome) {
    env.HOME = isolatedHome
    env.XDG_CONFIG_HOME = path.join(isolatedHome, '.config')
    env.XDG_DATA_HOME = path.join(isolatedHome, '.local', 'share')
    env.XDG_CACHE_HOME = path.join(isolatedHome, '.cache')
    env.XDG_STATE_HOME = path.join(isolatedHome, '.local', 'state')
  }

  return env
}

/**
 * Prepare an isolated HOME directory for Antigravity Gemini CLI/ACP subprocesses,
 * symlinking only auth/state tokens and explicitly scoping non-workspace access.
 */
export function prepareIsolatedGeminiHome(
  tempRoot: string,
  options: { allowNonWorkspaceAccess: boolean },
): { isolatedHome: string; isolatedAgyDir: string } {
  const isolatedHome = path.join(tempRoot, 'home')
  const isolatedAgyDir = path.join(isolatedHome, '.gemini', 'antigravity-cli')
  const isolatedProjectsDir = path.join(isolatedHome, '.gemini', 'config', 'projects')
  fs.mkdirSync(isolatedAgyDir, { recursive: true, mode: 0o700 })
  fs.mkdirSync(isolatedProjectsDir, { recursive: true, mode: 0o700 })

  const realHome = process.env.HOME || os.homedir()
  const realAgyDir = path.join(realHome, '.gemini', 'antigravity-cli')
  for (const file of ['antigravity-oauth-token', 'installation_id', 'jetski_state.pbtxt']) {
    const src = path.join(realAgyDir, file)
    if (fs.existsSync(src)) fs.symlinkSync(src, path.join(isolatedAgyDir, file))
  }

  fs.writeFileSync(
    path.join(isolatedAgyDir, 'settings.json'),
    JSON.stringify({ allowNonWorkspaceAccess: options.allowNonWorkspaceAccess }),
    { mode: 0o600 },
  )
  fs.writeFileSync(path.join(isolatedProjectsDir, 'default-cli-project.json'), '{}', { mode: 0o600 })

  return { isolatedHome, isolatedAgyDir }
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(block => {
      if (typeof block === 'string') return block
      if (!block || typeof block !== 'object') return ''
      const value = block as Record<string, unknown>
      if (typeof value.text === 'string') return value.text
      return typeof value.content === 'string' ? value.content : ''
    })
    .filter(Boolean)
    .join('\n')
}

function reasoningStep(type: ReasoningStep['type'], content: string, toolName?: string): ReasoningStep {
  return { type, content, toolName, timestamp: new Date().toISOString() }
}

function extractErrorMessage(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (isPlainObject(value) && typeof value.message === 'string' && value.message.trim()) {
    return value.message.trim()
  }
  return fallback
}

export function parseBigBrotherTerminalEvent(
  provider: TerminalProvider,
  line: string,
): ParsedBigBrotherEvent {
  const trimmed = line.trim()
  if (!trimmed) return { displayLines: [], reasoningSteps: [] }

  let rawEvent: unknown
  try {
    rawEvent = JSON.parse(trimmed)
  } catch {
    return { displayLines: [line], reasoningSteps: [] }
  }
  if (!isPlainObject(rawEvent)) {
    return { displayLines: [line], reasoningSteps: [] }
  }
  const event = rawEvent

  if (provider === 'claude-code') {
    if (event.type === 'system' && event.subtype === 'init') {
      return { displayLines: [`[Claude] Session ${event.session_id || 'initialized'}`], reasoningSteps: [] }
    }

    if (event.type === 'assistant' || event.type === 'user') {
      const blocks = Array.isArray(event.message?.content) ? event.message.content : [event.message?.content]
      const displayLines: string[] = []
      const reasoningSteps: ReasoningStep[] = []
      const answerParts: string[] = []

      for (const block of blocks) {
        if (typeof block === 'string') {
          displayLines.push(block)
          if (event.type === 'assistant') answerParts.push(block)
          continue
        }
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') {
          displayLines.push(block.text)
          if (event.type === 'assistant') answerParts.push(block.text)
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          displayLines.push(`💭 ${block.thinking}`)
          reasoningSteps.push(reasoningStep('thought', block.thinking))
        } else if (block.type === 'tool_use') {
          const toolName = String(block.name || 'tool')
          const input = JSON.stringify(block.input || {}, null, 2)
          displayLines.push(`🔧 ${toolName}\n${input}`)
          reasoningSteps.push(reasoningStep('tool_use', input, toolName))
        } else if (block.type === 'tool_result') {
          displayLines.push(`↳ ${textFromContent(block.content)}`)
        }
      }

      const finalText = answerParts.join('\n').trim()
      return { displayLines, finalText: finalText || undefined, reasoningSteps }
    }

    if (event.type === 'result') {
      const finalText = typeof event.result === 'string' ? event.result.trim() : ''
      const hasError = event.is_error === true || (typeof event.error === 'string' && event.error.trim().length > 0)
      if (hasError) {
        const errorText = extractErrorMessage(
          event.error,
          finalText || (typeof event.subtype === 'string' && event.subtype !== 'success' ? event.subtype : 'Claude Code error'),
        )
        return {
          displayLines: [`❌ ${errorText}`],
          error: errorText,
          reasoningSteps: [],
        }
      }
      return {
        displayLines: [`[Claude] ${event.subtype === 'success' ? 'Completed' : event.subtype || 'Finished'}`],
        finalText: finalText || undefined,
        reasoningSteps: [],
      }
    }

    if (event.type === 'error') {
      const errorText = extractErrorMessage(event.error ?? event.message, 'Claude Code error')
      return { displayLines: [`❌ ${errorText}`], error: errorText, reasoningSteps: [] }
    }

    return { displayLines: [`[Claude] ${event.type || 'event'}`], reasoningSteps: [] }
  }

  if (provider === 'gemini') {
    if (event.event === 'init') {
      const modelName = event.init?.model || 'gemini'
      return {
        displayLines: [`[Gemini] Session ${event.conversation_id || 'initialized'} (${modelName})`],
        threadId: typeof event.conversation_id === 'string' ? event.conversation_id : undefined,
        reasoningSteps: [],
      }
    }

    if (event.event === 'step_update' && isPlainObject(event.step_update)) {
      const update = event.step_update
      const displayLines: string[] = []
      const reasoningSteps: ReasoningStep[] = []
      const hasThinking = typeof update.thinking_delta === 'string' && update.thinking_delta.trim().length > 0
      const hasText = typeof update.text_delta === 'string' && update.text_delta.length > 0
      const hasTools = Array.isArray(update.tool_calls) && update.tool_calls.length > 0

      if (hasThinking) {
        displayLines.push(`💭 ${update.thinking_delta}`)
        reasoningSteps.push(reasoningStep('thought', update.thinking_delta))
      }
      if (hasText) {
        displayLines.push(update.text_delta)
      }
      if (hasTools) {
        for (const tool of update.tool_calls) {
          const toolName = String(tool?.name || 'tool')
          const input = typeof tool?.args === 'string' ? tool.args : JSON.stringify(tool?.args || {}, null, 2)
          displayLines.push(`🔧 ${toolName}\n${input}`)
          reasoningSteps.push(reasoningStep('tool_use', input, toolName))
        }
      }
      const isDelta = !hasTools && (hasThinking !== hasText)
      return { displayLines, ...(isDelta ? { isDelta: true } : {}), reasoningSteps }
    }

    if (event.event === 'result') {
      const res = isPlainObject(event.result) ? event.result : {}
      const finalText = typeof res.response === 'string' ? res.response.trim() : ''
      const error = typeof res.error === 'string' && res.error.trim()
        ? res.error.trim()
        : (res.status && res.status !== 'SUCCESS' ? String(res.status) : '')
      return {
        displayLines: error
          ? [`❌ ${error}`]
          : [finalText || '[Gemini] Completed'],
        finalText: error ? undefined : (finalText || undefined),
        threadId: typeof res.conversation_id === 'string' ? res.conversation_id : undefined,
        ...(error ? { error } : {}),
        reasoningSteps: [],
      }
    }

    if (event.type === 'error' || event.event === 'error') {
      const errorText = extractErrorMessage(event.message ?? event.error, 'Gemini error')
      return { displayLines: [`❌ ${errorText}`], error: errorText, reasoningSteps: [] }
    }
    return { displayLines: [`[Gemini] ${event.event || event.type || 'event'}`], reasoningSteps: [] }
  }

  // Codex has shipped both msg-based and item-based JSONL schemas. Schema
  // drift stays here instead of creating another backend execution path.
  const legacyMessage = event.msg
  if (isPlainObject(legacyMessage)) {
    if (legacyMessage.type === 'agent_reasoning' && typeof legacyMessage.text === 'string') {
      return {
        displayLines: [`💭 ${legacyMessage.text}`],
        reasoningSteps: [reasoningStep('thought', legacyMessage.text)],
      }
    }
    if (legacyMessage.type === 'agent_message' && typeof legacyMessage.message === 'string') {
      return {
        displayLines: [legacyMessage.message],
        finalText: legacyMessage.message.trim(),
        reasoningSteps: [],
      }
    }
    if (legacyMessage.type === 'tool_use') {
      const toolName = String(legacyMessage.tool || 'tool')
      const content = String(legacyMessage.input || '')
      return {
        displayLines: [`🔧 ${toolName}\n${content}`],
        reasoningSteps: [reasoningStep('tool_use', content, toolName)],
      }
    }
  }

  const item = isPlainObject(event.item) ? event.item : null
  if (item) {
    const itemType = String(item.type || 'item')
    if (itemType === 'agent_message') {
      const message = String(item.text || item.message || textFromContent(item.content)).trim()
      return { displayLines: message ? [message] : [], finalText: message || undefined, reasoningSteps: [] }
    }
    if (itemType === 'reasoning') {
      const text = String(item.text || item.summary || textFromContent(item.content)).trim()
      return {
        displayLines: text ? [`💭 ${text}`] : [],
        reasoningSteps: text ? [reasoningStep('thought', text)] : [],
      }
    }
    if (itemType === 'command_execution') {
      if (event.type === 'item.started') {
        return { displayLines: [], reasoningSteps: [] }
      }
      const command = String(item.command || 'command')
      const output = String(item.aggregated_output || item.output || '').trim()
      return {
        displayLines: [`$ ${command}${output ? `\n${output}` : ''}`],
        reasoningSteps: [reasoningStep('tool_use', command, 'shell')],
      }
    }
    if (itemType.includes('tool')) {
      const toolName = String(item.name || item.tool || itemType)
      const content = JSON.stringify(item.arguments || item.input || {}, null, 2)
      return {
        displayLines: [`🔧 ${toolName}\n${content}`],
        reasoningSteps: [reasoningStep('tool_use', content, toolName)],
      }
    }
  }

  if (event.type === 'thread.started') {
    return {
      displayLines: [`[Codex] Thread ${event.thread_id || 'started'}`],
      threadId: typeof event.thread_id === 'string' ? event.thread_id : undefined,
      reasoningSteps: [],
    }
  }
  if (event.type === 'turn.started') return { displayLines: ['[Codex] Working…'], reasoningSteps: [] }
  if (event.type === 'turn.completed') return { displayLines: ['[Codex] Completed'], reasoningSteps: [] }
  if (event.type === 'turn.failed') {
    const errorText = extractErrorMessage(event.error ?? event.message, 'Codex turn failed')
    return { displayLines: [`❌ ${errorText}`], error: errorText, reasoningSteps: [] }
  }
  if (event.type === 'error') {
    const errorText = extractErrorMessage(event.message ?? event.error, 'Codex error')
    return { displayLines: [`❌ ${errorText}`], error: errorText, reasoningSteps: [] }
  }
  return { displayLines: [`[Codex] ${event.type || 'event'}`], reasoningSteps: [] }
}

export function providerLabel(provider: TerminalProvider): string {
  if (provider === 'claude-code') return 'Claude Code'
  if (provider === 'gemini') return 'Gemini'
  return 'Codex'
}

function providerCommand(provider: TerminalProvider): string {
  const config = loadToolExecutorConfig()
  const backend = config.backends[provider] as CLIBackendConfig | undefined
  if (backend?.command !== undefined) return backend.command
  if (provider === 'claude-code') return 'claude'
  if (provider === 'gemini') return 'agy'
  return 'codex'
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    fs.accessSync(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function isTerminalBigBrotherProviderInstalled(provider: TerminalProvider): boolean {
  let command: string
  try {
    command = validateCliToken(providerCommand(provider), `${providerLabel(provider)} command`)
  } catch {
    return false
  }

  if (command.includes(path.sep) || command.includes('/')) {
    return isExecutableFile(command)
  }

  const searchPath = process.env.PATH || ''
  for (const dir of searchPath.split(path.delimiter)) {
    if (!dir) continue
    if (isExecutableFile(path.join(dir, command))) return true
  }
  return false
}

function ensureArg(args: string[], arg: string, value?: string): void {
  if (args.includes(arg)) return
  args.push(arg)
  if (value !== undefined) args.push(value)
}

function stripValueFlag(args: string[], flags: readonly string[]): void {
  for (let index = args.length - 1; index >= 0; index--) {
    const arg = args[index]
    if (flags.includes(arg)) {
      args.splice(index, index + 1 < args.length ? 2 : 1)
    } else if (flags.some(flag => arg.startsWith(`${flag}=`))) {
      args.splice(index, 1)
    }
  }
}

function stripBooleanFlag(args: string[], flags: readonly string[]): void {
  for (let index = args.length - 1; index >= 0; index--) {
    const arg = args[index]
    if (flags.includes(arg) || flags.some(flag => arg.startsWith(`${flag}=`))) {
      args.splice(index, 1)
    }
  }
}

function stripOptionalValueFlag(args: string[], flags: readonly string[]): void {
  for (let index = args.length - 1; index >= 0; index--) {
    const arg = args[index]
    if (flags.includes(arg)) {
      const hasValue = index + 1 < args.length && !args[index + 1].startsWith('-')
      args.splice(index, hasValue ? 2 : 1)
    } else if (flags.some(flag => arg.startsWith(`${flag}=`))) {
      args.splice(index, 1)
    }
  }
}

function setModelArg(args: string[], model: string): void {
  stripValueFlag(args, ['--model', '-m'])
  args.push('--model', model)
}

function ensureConfigOverride(args: string[], key: string, value: string | number | boolean): void {
  const prefix = `${key}=`
  for (let index = args.length - 1; index >= 0; index--) {
    const arg = args[index]
    if ((arg === '--config' || arg === '-c') && index + 1 < args.length && args[index + 1].startsWith(prefix)) {
      args.splice(index, 2)
    } else if (
      arg.startsWith(`--config=${prefix}`)
      || arg.startsWith(`-c=${prefix}`)
      || arg.startsWith(`-c${prefix}`)
    ) {
      args.splice(index, 1)
    }
  }
  args.push('--config', `${key}=${JSON.stringify(value)}`)
}

function requireNextArg(args: string[], index: number, flag: string): string {
  if (index + 1 >= args.length) {
    throw new Error(`Missing value for ${flag} flag in Codex backend arguments`)
  }
  return args[index + 1]
}

function materializeCodexImages(tempDir: string, options: EscalationOptions): string[] {
  const images = options.images || []
  if (images.length === 0) return []

  const extensions: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
  }

  return images.map((image, index) => {
    const parsed = parseProviderImageDataUrl(
      `data:${image.mimeType};base64,${image.base64}`,
      DEFAULT_PROVIDER_IMAGE_POLICY,
    )
    const extension = extensions[parsed.mimeType]
    if (!extension) throw new Error(`Codex Big Brother does not support ${parsed.mimeType} attachments`)
    const imagePath = path.join(tempDir, `image-${index + 1}.${extension}`)
    fs.writeFileSync(imagePath, Buffer.from(parsed.base64, 'base64'), { mode: 0o600 })
    return imagePath
  })
}

export function buildBigBrotherCLIInvocation(
  provider: TerminalProvider,
  prompt: string,
  options: TerminalProviderOptions,
  jobRoot = os.tmpdir(),
): BigBrotherCLIInvocation {
  const config = loadToolExecutorConfig()
  const backend = config.backends[provider] as CLIBackendConfig
  if (!backend.enabled) throw new Error(`${providerLabel(provider)} is disabled in tool-executor configuration`)
  if (backend.args && (!Array.isArray(backend.args) || backend.args.some(arg => typeof arg !== 'string'))) {
    throw new Error(`${providerLabel(provider)} arguments must be an array of strings`)
  }

  const command = validateCliToken(backend.command, `${providerLabel(provider)} command`)

  if (provider === 'claude-code' && options.images && options.images.length > 0) {
    throw new Error('Claude Code Big Brother does not support image attachments')
  }

  const bigBrother = options.username
    ? loadFreshOperatorConfig(options.username).bigBrotherMode
    : undefined

  const rawModel = options.diagnostic?.model !== undefined
    ? options.diagnostic.model
    : options.model !== undefined
      ? options.model
      : (bigBrother?.provider === provider && bigBrother.model !== undefined
          ? bigBrother.model
          : backend.modelId)
  const model = rawModel !== undefined ? validateCliToken(rawModel, 'model') : undefined

  const rawThreadId = options.session?.threadId !== undefined
    ? options.session.threadId
    : options.diagnostic?.threadId
  const threadId = rawThreadId !== undefined ? validateCliToken(rawThreadId, 'threadId') : undefined

  const rawConfiguredEffort = options.reasoningEffort !== undefined
    ? options.reasoningEffort
    : (bigBrother?.provider === provider && bigBrother.reasoningEffort !== undefined
        ? bigBrother.reasoningEffort
        : (options.session ? undefined : backend.reasoningEffort))
  const configuredEffort = rawConfiguredEffort !== undefined
    ? validateReasoningEffort(rawConfiguredEffort, 'reasoningEffort')
    : undefined

  const rawReasoning = options.enableThinking === true || options.diagnostic?.reasoning ? 'high'
    : !options.diagnostic && options.enableThinking === false ? 'none'
    : configuredEffort

  const minModelEffort = model && backend.minReasoningEffortByModel?.[model] !== undefined
    ? validateReasoningEffort(backend.minReasoningEffortByModel[model], `minReasoningEffortByModel["${model}"]`)
    : undefined
  const reasoning = rawReasoning === 'none' && minModelEffort
    ? (configuredEffort && configuredEffort !== 'none' ? configuredEffort : minModelEffort)
    : rawReasoning

  const readOnly = options.toolAccess === 'read-only' || options.diagnostic?.access === 'read-only'
  const timeout = typeof options.timeout === 'number' && Number.isFinite(options.timeout) && options.timeout > 0
    ? options.timeout
    : 0

  const tempDir = fs.mkdtempSync(path.join(jobRoot, 'metahuman-big-brother-cli-'))
  const args = [...(backend.args || [])]

  if (provider === 'gemini') {
    stripOptionalValueFlag(args, ['--print', '-p'])
    stripValueFlag(args, ['--effort', '-e'])
    ensureArg(args, '--input-format', 'stream-json')
    ensureArg(args, '--output-format', 'stream-json')
    ensureArg(args, '--disable-slash-commands')
    if (model) setModelArg(args, model)
    const geminiEffort = !reasoning || reasoning === 'none' ? 'low' : reasoning
    args.push('--effort', geminiEffort)
    if (threadId) ensureArg(args, '--resume', threadId)

    if (readOnly) {
      stripBooleanFlag(args, ['--dangerously-skip-permissions', '--yolo', '-y'])
      stripValueFlag(args, ['--mode'])
      args.push('--mode', 'plan')
      ensureArg(args, '--sandbox')
    } else if (options.diagnostic || backend.dangerouslySkipPermissions) {
      ensureArg(args, '--dangerously-skip-permissions')
    }
    args.push('--print=')

    let geminiPrompt = prompt
    try {
      const imagePaths = materializeCodexImages(tempDir, options)
      if (imagePaths.length > 0) {
        geminiPrompt = `${prompt}\n\n[Attached image file(s) on disk — inspect with read_file before answering: ${imagePaths.join(', ')}]`
      }
    } catch (error) {
      fs.rmSync(tempDir, { recursive: true, force: true })
      throw error
    }

    return {
      command,
      args,
      stdin: `${JSON.stringify({ event: 'user', message: { content: geminiPrompt } })}\n`,
      tempDir,
      cwd: options.workingDirectory || (options.diagnostic ? undefined : tempDir),
      timeout,
    }
  }

  if (provider === 'codex' && options.modelRequest && !options.diagnostic) {
    const isPureModel = !options.toolAccess && !options.workingDirectory
    const appArgs = ['app-server', '--listen', 'stdio://']
    let cwd = options.workingDirectory
    let ephemeral = false
    try {
      // Translate exec presentation/selection options; retain configured provider
      // overrides, authentication and tool permissions in the same process owner.
      for (let index = 0; index < args.length; index++) {
        const arg = args[index]
        if (arg === 'exec' || arg === 'e' || arg === '--json' || arg === '--skip-git-repo-check') continue
        if (arg === '--color' || arg === '--output-last-message' || arg === '-o') {
          if (index + 1 < args.length) index++
          continue
        }
        if (arg.startsWith('--color=') || arg.startsWith('--output-last-message=') || arg.startsWith('-o=')) continue
        if (arg === '--ephemeral') { ephemeral = true; continue }
        if (arg === '--model' || arg === '-m') {
          const val = validateCliToken(requireNextArg(args, index, arg), 'model')
          index++
          ensureConfigOverride(appArgs, 'model', val)
          continue
        }
        if (arg.startsWith('--model=') || arg.startsWith('-m=')) {
          const val = validateCliToken(arg.slice(arg.indexOf('=') + 1), 'model')
          ensureConfigOverride(appArgs, 'model', val)
          continue
        }
        if (arg === '--cd' || arg === '-C') {
          const val = requireNextArg(args, index, arg)
          index++
          if (!isPureModel) cwd = val
          continue
        }
        if (arg.startsWith('--cd=') || arg.startsWith('-C=')) {
          if (!isPureModel) cwd = arg.slice(arg.indexOf('=') + 1)
          continue
        }
        if (arg === '--sandbox' || arg === '-s') {
          const val = requireNextArg(args, index, arg)
          index++
          if (!isPureModel && !readOnly) ensureConfigOverride(appArgs, 'sandbox_mode', val)
          continue
        }
        if (arg.startsWith('--sandbox=') || arg.startsWith('-s=')) {
          const val = arg.slice(arg.indexOf('=') + 1)
          if (!isPureModel && !readOnly) ensureConfigOverride(appArgs, 'sandbox_mode', val)
          continue
        }
        if (arg === '--ask-for-approval' || arg === '-a') {
          requireNextArg(args, index, arg)
          index++
          continue
        }
        if (arg.startsWith('--ask-for-approval=') || arg.startsWith('-a=')) continue
        if (
          arg === '--yolo' || arg === '--full-auto' || arg === '--approve-for-me'
          || arg.startsWith('--yolo=') || arg.startsWith('--full-auto=') || arg.startsWith('--approve-for-me=')
        ) {
          continue
        }
        if (
          arg === '--dangerously-bypass-approvals-and-sandbox'
          || arg.startsWith('--dangerously-bypass-approvals-and-sandbox=')
        ) {
          if (!isPureModel && !readOnly) {
            ensureConfigOverride(appArgs, 'approval_policy', 'never')
            ensureConfigOverride(appArgs, 'sandbox_mode', 'danger-full-access')
          }
          continue
        }
        if (arg === '-c' || arg === '--config') {
          const cfg = requireNextArg(args, index, arg)
          index++
          if ((isPureModel || readOnly) && (cfg.startsWith('sandbox_mode=') || cfg.startsWith('approval_policy='))) {
            continue
          }
          appArgs.push('--config', cfg)
          continue
        }
        if (arg.startsWith('--config=') || arg.startsWith('-c=') || (arg.startsWith('-c') && arg.length > 2)) {
          const cfg = arg.startsWith('--config=')
            ? arg.slice('--config='.length)
            : arg.startsWith('-c=')
              ? arg.slice('-c='.length)
              : arg.slice(2)
          if ((isPureModel || readOnly) && (cfg.startsWith('sandbox_mode=') || cfg.startsWith('approval_policy='))) {
            continue
          }
          appArgs.push('--config', cfg)
          continue
        }
        appArgs.push(arg)
      }
    } catch (error) {
      fs.rmSync(tempDir, { recursive: true, force: true })
      throw error
    }

    if (model) ensureConfigOverride(appArgs, 'model', model)
    if (isPureModel) {
      cwd = tempDir
      ensureConfigOverride(appArgs, 'sandbox_mode', 'read-only')
      ensureConfigOverride(appArgs, 'approval_policy', 'never')
    } else if (readOnly) {
      ensureConfigOverride(appArgs, 'sandbox_mode', 'read-only')
      ensureConfigOverride(appArgs, 'approval_policy', 'never')
    } else if (backend.dangerouslySkipPermissions) {
      ensureConfigOverride(appArgs, 'approval_policy', 'never')
      ensureConfigOverride(appArgs, 'sandbox_mode', 'danger-full-access')
    }
    ensureConfigOverride(appArgs, 'developer_instructions', '')
    ensureConfigOverride(appArgs, 'project_doc_max_bytes', 0)
    ensureConfigOverride(appArgs, 'memories.use_memories', false)
    ensureConfigOverride(appArgs, 'memories.generate_memories', false)
    ensureConfigOverride(appArgs, 'skills.include_instructions', false)
    ensureConfigOverride(appArgs, 'model_reasoning_effort', reasoning || 'low')
    if (options.modelRequest.contextWindow !== undefined) {
      ensureConfigOverride(appArgs, 'model_context_window', options.modelRequest.contextWindow)
    }
    return {
      command,
      args: appArgs,
      stdin: '',
      tempDir,
      cwd: isPureModel ? tempDir : cwd,
      timeout,
      appServer: { model, reasoning: reasoning || 'low', cwd: isPureModel ? tempDir : cwd, ephemeral },
    }
  }

  if (provider === 'claude-code') {
    if (!args.includes('--print') && !args.includes('-p') && !args.some(a => a.startsWith('--print=') || a.startsWith('-p='))) {
      args.unshift('--print')
    }
    ensureArg(args, '--output-format', 'stream-json')
    ensureArg(args, '--verbose')
    if (readOnly) {
      stripBooleanFlag(args, ['--dangerously-skip-permissions'])
    } else if (backend.dangerouslySkipPermissions) {
      ensureArg(args, '--dangerously-skip-permissions')
    }

    if (model) setModelArg(args, model)

    return {
      command,
      args,
      stdin: prompt,
      tempDir,
      timeout,
    }
  }

  if (args.length === 0 || (args[0] !== 'exec' && args[0] !== 'e')) args.unshift('exec')
  stripValueFlag(args, ['--color', '--output-last-message', '-o'])
  // Resume this owner's exact thread, never whichever CLI session was last used.
  if (threadId) args.push('resume', threadId, '-')
  ensureArg(args, '--json')
  if (model) setModelArg(args, model)
  if (reasoning || (!options.diagnostic && !options.session)) {
    ensureConfigOverride(args, 'model_reasoning_effort', reasoning || 'low')
  }
  // --color belongs to exec, not exec resume.
  if (!threadId) args.push('--color', 'never')

  const resultFile = path.join(tempDir, 'last-message.txt')
  args.push('--output-last-message', resultFile)

  if (readOnly) {
    stripBooleanFlag(args, ['--dangerously-bypass-approvals-and-sandbox', '--yolo', '--full-auto', '--approve-for-me'])
    stripValueFlag(args, ['--sandbox', '-s', '--ask-for-approval', '-a'])
    ensureConfigOverride(args, 'sandbox_mode', 'read-only')
    ensureConfigOverride(args, 'approval_policy', 'never')
    const resume = args.indexOf('resume')
    args.splice(resume < 0 ? 1 : resume, 0, '--sandbox', 'read-only', '--ask-for-approval', 'never')
  } else if (options.diagnostic || backend.dangerouslySkipPermissions) {
    ensureArg(args, '--dangerously-bypass-approvals-and-sandbox')
  }

  try {
    const imagePaths = materializeCodexImages(tempDir, options)
    // Keep this variadic option last so no later flags can be mistaken for image paths.
    if (imagePaths.length > 0) args.push('--image', ...imagePaths)
  } catch (error) {
    fs.rmSync(tempDir, { recursive: true, force: true })
    throw error
  }

  return {
    command,
    args,
    stdin: prompt,
    resultFile,
    tempDir,
    timeout,
  }
}
