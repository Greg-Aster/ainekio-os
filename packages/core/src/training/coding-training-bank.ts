/**
 * Canonical Verified Coding-Episode Harvester & Secret-Scrubbing Bank.
 *
 * Extracts verified, secret-scrubbed multi-turn coding trajectories from local
 * Qwen Code CLI sessions (`~/.qwen/projects/*\/chats/*.jsonl`) into the profile's
 * canonical `memory/training/coding/verified-episodes.jsonl` store (encrypted at
 * rest via `storageClient` for encrypted profiles).
 *
 * Output records match `train_coding_loop.py`'s Qwen Code CLI v0.30.0 wire schema
 * (`tools`, `messages`, `enableThinking`, `supervisedAssistantOrdinals`) so they
 * can be mixed directly with the frozen golden anchor corpus for incremental LoRA
 * consolidation without schema drift.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ROOT } from '../storage/paths.js'
import { storageClient } from '../storage/storage-client.js'

export const VERIFIED_CODING_EPISODES_FILE = 'coding/verified-episodes.jsonl'
export const DEFAULT_MAX_CODING_EPISODE_CHARS = 220_000

export const CANONICAL_QWEN_CODE_TOOL_NAMES = [
  'agent', 'artifact', 'ask_user_question', 'display_image', 'edit',
  'enter_plan_mode', 'exit_plan_mode', 'glob', 'grep_search', 'read_file',
  'run_shell_command', 'skill', 'tool_call', 'tool_search', 'write_file',
] as const

const CANONICAL_QWEN_CODE_TOOL_SET = new Set<string>(CANONICAL_QWEN_CODE_TOOL_NAMES)
const MUTATING_CODING_TOOLS = new Set<string>(['edit', 'write_file'])

const DEFAULT_WIRE_SCHEMA_PATH = path.join(ROOT, 'out', 'coding-lora', 'qwen_wire_schema.json')
const DEFAULT_QWEN_PROJECTS_DIR = path.join(os.homedir(), '.qwen', 'projects')

const ALLOWED_REPO_TOKENS: ReadonlyArray<{ token: string; repo: string }> = [
  { token: 'ainekio-coding-lora', repo: 'ainekio-coding-lora' },
  { token: 'ainekio-site', repo: 'ainekio-site' },
  { token: 'metahuman', repo: 'metahuman' },
  { token: 'ainekio', repo: 'Ainekio' },
]

const MINIMAL_FALLBACK_SYSTEM_PROMPT =
  'You are Qwen Code, an interactive CLI coding agent working inside the Ainekio / MetaHuman repository.'

const MINIMAL_FALLBACK_TOOLS: readonly Record<string, unknown>[] = CANONICAL_QWEN_CODE_TOOL_NAMES.map(name => ({
  type: 'function',
  function: { name, description: `Qwen Code CLI tool ${name}`, parameters: { type: 'object', properties: {} } },
}))

// Deterministic redaction patterns aligned with `brain/training/coding-lora/scrub_secrets.py` + AWS/R2 keys.
const REDACTION_RULES: ReadonlyArray<{ name: string; pattern: RegExp; placeholder: string }> = [
  { name: 'private_key_block', pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, placeholder: '<REDACTED_PRIVATE_KEY>' },
  { name: 'google_api_key', pattern: /AIzaSy[0-9A-Za-z_-]{33}/g, placeholder: '<REDACTED_GOOGLE_API_KEY>' },
  { name: 'anthropic_api_key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g, placeholder: '<REDACTED_ANTHROPIC_KEY>' },
  { name: 'openai_or_qwen_sk_key', pattern: /\bsk-(?:sp-)?[A-Za-z0-9._-]{20,}\b/g, placeholder: '<REDACTED_SK_API_KEY>' },
  { name: 'runpod_api_key', pattern: /\brpa_[A-Za-z0-9]{20,}\b/g, placeholder: '<REDACTED_RUNPOD_KEY>' },
  { name: 'huggingface_token', pattern: /\bhf_[A-Za-z0-9]{20,}\b/g, placeholder: '<REDACTED_HF_TOKEN>' },
  { name: 'github_token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{25,})\b/g, placeholder: '<REDACTED_GITHUB_TOKEN>' },
  { name: 'aws_access_key_id', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, placeholder: '<REDACTED_AWS_KEY_ID>' },
  { name: 'jwt_token', pattern: /\beyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g, placeholder: '<REDACTED_JWT_TOKEN>' },
]

const URL_TOKEN_RE = /([?&](?:token|api_key|apikey|access_token|secret|X-Amz-Signature)=)([A-Za-z0-9._~-]{24,})/gi
const ENV_ASSIGN_RE = /\b((?:[A-Z0-9_]*?(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|CLIENT_SECRET|RUNPOD_KEY|PRIVATE_KEY|OPERATOR_PASSWORD|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID))\s*=\s*)(['"]?)([A-Za-z0-9._/+=-]{16,})\2/gi
const FAILURE_OUTPUT_MARKERS = ['[API Error:', 'Operation cancelled.', '400 Proxy payload error'] as const

export interface CodingWireToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: Record<string, unknown>
  }
}

export interface CodingWireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  reasoning_content?: string
  tool_calls?: CodingWireToolCall[]
  tool_call_id?: string
  name?: string
}

export interface VerifiedCodingEpisode {
  id: string
  convId: string
  source: 'qwen-code'
  primaryRepo: string
  recordedAt: string
  enableThinking: boolean
  supervisedAssistantOrdinals: number[]
  tools: Record<string, unknown>[]
  messages: CodingWireMessage[]
  verification: {
    toolCalls: number
    mutatingCalls: number
    verifiedShellZero: boolean
  }
}

export interface CodingExtractionResult {
  episodes: VerifiedCodingEpisode[]
  rejected: Record<string, number>
  redactions: number
}

export interface CodingHarvestOptions {
  qwenProjectsDir?: string
  wireSchemaPath?: string
  maxFiles?: number
  maxOutputCharsPerTool?: number
}

export interface CodingHarvestResult {
  added: number
  total: number
  scannedFiles: number
  redactions: number
  rejected: Record<string, number>
}

interface QwenWireSchema {
  systemMessage: string
  tools: Record<string, unknown>[]
}

interface RawQwenPart {
  text?: string
  thought?: boolean
  functionCall?: {
    id?: string
    name?: string
    args?: Record<string, unknown>
  }
  functionResponse?: {
    id?: string
    name?: string
    response?: {
      output?: unknown
      error?: unknown
    }
  }
}

interface RawQwenRecord {
  uuid?: string
  sessionId?: string
  timestamp?: string
  type?: string
  subtype?: string
  cwd?: string
  message?: {
    role?: string
    parts?: RawQwenPart[]
  }
}

export function scrubCodingSecrets(text: string): { text: string; redactions: number } {
  if (!text) return { text: '', redactions: 0 }
  let out = text
  let redactions = 0

  for (const rule of REDACTION_RULES) {
    rule.pattern.lastIndex = 0
    out = out.replace(rule.pattern, () => {
      redactions += 1
      return rule.placeholder
    })
  }

  URL_TOKEN_RE.lastIndex = 0
  out = out.replace(URL_TOKEN_RE, (full, prefix: string, value: string) => {
    if (value.startsWith('<REDACTED')) return full
    redactions += 1
    return `${prefix}<REDACTED_URL_TOKEN>`
  })

  ENV_ASSIGN_RE.lastIndex = 0
  out = out.replace(ENV_ASSIGN_RE, (full, prefix: string, quote: string, value: string) => {
    if (value.startsWith('<REDACTED') || (value.toUpperCase() === value && value.includes('_'))) {
      return full
    }
    redactions += 1
    return `${prefix}${quote}<REDACTED_ENV_SECRET>${quote}`
  })

  return { text: out, redactions }
}

export function findSurvivingCodingSecrets(text: string): string[] {
  if (!text) return []
  const leaks: string[] = []
  for (const rule of REDACTION_RULES) {
    rule.pattern.lastIndex = 0
    if (rule.pattern.test(text)) {
      leaks.push(rule.name)
    }
  }
  return leaks
}

function scrubValueDeep(value: unknown): { value: unknown; redactions: number } {
  if (typeof value === 'string') {
    const scrubbed = scrubCodingSecrets(value)
    return { value: scrubbed.text, redactions: scrubbed.redactions }
  }
  if (Array.isArray(value)) {
    let redactions = 0
    const next = value.map(item => {
      const res = scrubValueDeep(item)
      redactions += res.redactions
      return res.value
    })
    return { value: next, redactions }
  }
  if (value && typeof value === 'object') {
    let redactions = 0
    const next: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const res = scrubValueDeep(v)
      redactions += res.redactions
      next[k] = res.value
    }
    return { value: next, redactions }
  }
  return { value, redactions: 0 }
}

export function detectPrimaryRepoForPath(projectDirOrCwd: string): string | null {
  const normalized = projectDirOrCwd.toLowerCase()
  if (
    normalized.includes('/tmp/')
    || normalized.startsWith('-tmp-')
    || normalized.includes('ainekio-coding-eval')
  ) {
    return null
  }
  for (const candidate of ALLOWED_REPO_TOKENS) {
    if (normalized.includes(candidate.token)) {
      return candidate.repo
    }
  }
  return null
}

function loadQwenWireSchema(wireSchemaPath = DEFAULT_WIRE_SCHEMA_PATH): QwenWireSchema {
  try {
    if (fs.existsSync(wireSchemaPath)) {
      const parsed = JSON.parse(fs.readFileSync(wireSchemaPath, 'utf8')) as {
        system_messages?: Array<{ content?: string }>
        tools?: Record<string, unknown>[]
      }
      const sysContent = Array.isArray(parsed.system_messages)
        ? parsed.system_messages.map(m => (typeof m?.content === 'string' ? m.content : '')).filter(Boolean).join('\n\n')
        : ''
      const tools = Array.isArray(parsed.tools) && parsed.tools.length > 0
        ? parsed.tools
        : [...MINIMAL_FALLBACK_TOOLS]
      return {
        systemMessage: sysContent || MINIMAL_FALLBACK_SYSTEM_PROMPT,
        tools,
      }
    }
  } catch {
    // Fall back cleanly if the captured wire schema file is absent (e.g. unit tests).
  }
  return {
    systemMessage: MINIMAL_FALLBACK_SYSTEM_PROMPT,
    tools: [...MINIMAL_FALLBACK_TOOLS],
  }
}

function truncateToolOutput(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const head = Math.floor(maxChars * 0.65)
  const tail = maxChars - head
  return `${text.slice(0, head)}\n... [truncated ${text.length - maxChars} chars] ...\n${text.slice(text.length - tail)}`
}

function parseShellExitCode(output: string): number | null {
  const match = output.match(/(?:Exit Code:|Command exited with code)\s*(-?\d+)/i)
  if (!match) return null
  const code = Number(match[1])
  return Number.isFinite(code) ? code : null
}

function hasDegenerateThinkingLoop(reasoning: string): boolean {
  const text = reasoning.trim()
  if (text.length > 8000) return true
  if (text.length < 240) return false
  const chunkLen = 80
  // Step by 1 across <= 8000 chars (~0.2ms) so repeated sentences of ANY period are caught
  const lastHitAt = new Map<string, { count: number; lastPos: number }>()
  for (let pos = 0; pos <= text.length - chunkLen; pos += 1) {
    const chunk = text.slice(pos, pos + chunkLen)
    const entry = lastHitAt.get(chunk)
    if (!entry) {
      lastHitAt.set(chunk, { count: 1, lastPos: pos })
    } else if (pos - entry.lastPos >= chunkLen) {
      entry.count += 1
      entry.lastPos = pos
      if (entry.count >= 3) return true
    }
  }
  return false
}

function increment(map: Record<string, number>, reason: string): void {
  map[reason] = (map[reason] ?? 0) + 1
}

export function extractVerifiedCodingEpisodesFromQwenJsonl(
  jsonlText: string,
  options: {
    sessionIdHint?: string
    primaryRepo?: string
    wireSchemaPath?: string
    maxOutputCharsPerTool?: number
  } = {},
): CodingExtractionResult {
  const rejected: Record<string, number> = {}
  const episodes: VerifiedCodingEpisode[] = []
  let totalRedactions = 0

  const maxOutputChars = options.maxOutputCharsPerTool ?? 8000
  const schema = loadQwenWireSchema(options.wireSchemaPath)

  const records: RawQwenRecord[] = []
  for (const rawLine of jsonlText.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    try {
      records.push(JSON.parse(line) as RawQwenRecord)
    } catch {
      increment(rejected, 'malformed_json_line')
    }
  }

  // Group into episodes starting at each real user prompt (`type === 'user'`).
  const rawEpisodes: RawQwenRecord[][] = []
  let current: RawQwenRecord[] = []
  for (const record of records) {
    if (record.type === 'system') continue
    if (record.type === 'user') {
      if (current.length > 0) rawEpisodes.push(current)
      current = [record]
    } else if (record.type === 'assistant' || record.type === 'tool_result') {
      if (current.length > 0) current.push(record)
    }
  }
  if (current.length > 0) rawEpisodes.push(current)

  for (let epIndex = 0; epIndex < rawEpisodes.length; epIndex += 1) {
    const chunk = rawEpisodes[epIndex]!
    const first = chunk[0]!
    const sessionId = first.sessionId || options.sessionIdHint || 'unknown-session'
    const detectedRepo = options.primaryRepo
      ?? (first.cwd ? detectPrimaryRepoForPath(first.cwd) : null)
    if (!detectedRepo) {
      increment(rejected, 'out_of_scope_repo')
      continue
    }

    const userTextRaw = (first.message?.parts ?? [])
      .map(part => (typeof part.text === 'string' ? part.text : ''))
      .join('\n')
      .trim()
    if (!userTextRaw) {
      increment(rejected, 'empty_user_prompt')
      continue
    }

    const userScrubbed = scrubCodingSecrets(userTextRaw)
    totalRedactions += userScrubbed.redactions

    const messages: CodingWireMessage[] = [
      { role: 'system', content: schema.systemMessage },
      { role: 'user', content: userScrubbed.text },
    ]

    let toolCalls = 0
    let mutatingCalls = 0
    let lastMutationIndex = -1
    let lastShellExitCode: number | null = null
    let verifiedShellAfterMutation = false
    let verifiedReadAfterMutation = false
    let unsupportedTool = false
    let hasFailureMarker = false
    let hasDegenerateLoop = false
    let recordedAt = first.timestamp || new Date().toISOString()
    const failedToolCallIds = new Set<string>()
    let prevCallSignatures: string[] = []
    let consecutiveRepeatTurns = 0

    // Merge consecutive assistant records that belong to the same assistant turn
    // (e.g. a thought-only record immediately followed by a functionCall record).
    for (let idx = 1; idx < chunk.length; idx += 1) {
      const rec = chunk[idx]!
      if (rec.timestamp) recordedAt = rec.timestamp
      const parts = rec.message?.parts ?? []

      if (rec.type === 'assistant') {
        const thoughtParts: string[] = []
        const textParts: string[] = []
        const calls: CodingWireToolCall[] = []

        for (const part of parts) {
          if (part.thought && typeof part.text === 'string') {
            const s = scrubCodingSecrets(part.text)
            totalRedactions += s.redactions
            thoughtParts.push(s.text)
          } else if (typeof part.text === 'string') {
            const s = scrubCodingSecrets(part.text)
            totalRedactions += s.redactions
            textParts.push(s.text)
          } else if (part.functionCall && typeof part.functionCall.name === 'string') {
            const name = part.functionCall.name.trim()
            if (!CANONICAL_QWEN_CODE_TOOL_SET.has(name)) {
              unsupportedTool = true
              break
            }
            const scrubbedArgs = scrubValueDeep(part.functionCall.args ?? {})
            totalRedactions += scrubbedArgs.redactions
            const callId = part.functionCall.id || `call_${epIndex}_${toolCalls}`
            calls.push({
              id: callId,
              type: 'function',
              function: {
                name,
                arguments: (scrubbedArgs.value && typeof scrubbedArgs.value === 'object' && !Array.isArray(scrubbedArgs.value))
                  ? (scrubbedArgs.value as Record<string, unknown>)
                  : {},
              },
            })
            toolCalls += 1
            if (MUTATING_CODING_TOOLS.has(name)) {
              mutatingCalls += 1
              lastMutationIndex = idx
              verifiedShellAfterMutation = false
              verifiedReadAfterMutation = false
            } else if (lastMutationIndex >= 0 && name === 'read_file') {
              verifiedReadAfterMutation = true
            }
          }
        }

        if (unsupportedTool) break

        const content = textParts.join('\n').trim()
        const reasoning = thoughtParts.join('\n').trim()
        if (FAILURE_OUTPUT_MARKERS.some(marker => content.includes(marker))) {
          hasFailureMarker = true
          break
        }
        if (reasoning && hasDegenerateThinkingLoop(reasoning)) {
          hasDegenerateLoop = true
          break
        }

        const prev = messages[messages.length - 1]
        if (prev && prev.role === 'assistant' && !prev.tool_calls && !prev.content && calls.length > 0 && reasoning === '') {
          // Attach tool calls to an immediately preceding reasoning-only assistant stub.
          prev.tool_calls = calls
          if (content) prev.content = content
        } else if (prev && prev.role === 'assistant' && !prev.tool_calls && calls.length === 0 && !content && reasoning) {
          prev.reasoning_content = [prev.reasoning_content, reasoning].filter(Boolean).join('\n')
        } else if (content || reasoning || calls.length > 0) {
          const msg: CodingWireMessage = {
            role: 'assistant',
            content,
            ...(reasoning ? { reasoning_content: reasoning } : {}),
            ...(calls.length > 0 ? { tool_calls: calls } : {}),
          }
          messages.push(msg)
        }
      } else if (rec.type === 'tool_result') {
        for (const part of parts) {
          const fr = part.functionResponse
          if (!fr || typeof fr.name !== 'string') continue
          const rawOutput = typeof fr.response?.output === 'string'
            ? fr.response.output
            : typeof fr.response?.error === 'string'
              ? `Error: ${fr.response.error}`
              : JSON.stringify(fr.response ?? {})
          const scrubbedOut = scrubCodingSecrets(rawOutput)
          totalRedactions += scrubbedOut.redactions
          const boundedOut = truncateToolOutput(scrubbedOut.text, maxOutputChars)

          if (fr.response?.error || boundedOut.startsWith('Error:')) {
            if (fr.id) failedToolCallIds.add(fr.id)
          }
          if (fr.name === 'run_shell_command') {
            const exitCode = parseShellExitCode(scrubbedOut.text)
            if (exitCode !== null) {
              lastShellExitCode = exitCode
              if (exitCode !== 0 && fr.id) {
                failedToolCallIds.add(fr.id)
              }
              if (exitCode === 0 && lastMutationIndex >= 0) {
                verifiedShellAfterMutation = true
              }
            }
          }

          messages.push({
            role: 'tool',
            tool_call_id: fr.id || '',
            name: fr.name,
            content: boundedOut,
          })
        }
      }
    }

    if (unsupportedTool) {
      increment(rejected, 'unsupported_tool')
      continue
    }
    if (hasFailureMarker) {
      increment(rejected, 'runtime_failure_marker')
      continue
    }
    if (hasDegenerateLoop) {
      increment(rejected, 'degenerate_thinking_loop')
      continue
    }
    if (toolCalls === 0) {
      increment(rejected, 'no_tool_calls')
      continue
    }

    const lastMessage = messages[messages.length - 1]
    if (!lastMessage || lastMessage.role !== 'assistant' || !lastMessage.content.trim() || lastMessage.tool_calls) {
      increment(rejected, 'incomplete_final_assistant_turn')
      continue
    }

    // Verification gate: if the session ran shell commands, the final shell check must exit 0.
    if (lastShellExitCode !== null && lastShellExitCode !== 0) {
      increment(rejected, 'nonzero_final_shell_exit')
      continue
    }

    // Verification gate: mutating edits must be followed by a passing shell check or verification read.
    if (mutatingCalls > 0 && !verifiedShellAfterMutation && !verifiedReadAfterMutation) {
      increment(rejected, 'unverified_mutation')
      continue
    }

    const supervisedAssistantOrdinals: number[] = []
    const seenToolSignatures = new Set<string>()
    let asstOrdinal = 0
    for (const msg of messages) {
      if (msg.role === 'assistant') {
        if (msg.reasoning_content && hasDegenerateThinkingLoop(msg.reasoning_content)) {
          hasDegenerateLoop = true
          break
        }
        const curSigs = (msg.tool_calls ?? []).map(
          tc => `${tc.function.name}:${JSON.stringify(tc.function.arguments)}`,
        )
        if (
          curSigs.length > 0
          && curSigs.length === prevCallSignatures.length
          && curSigs.every((s, idx) => s === prevCallSignatures[idx])
        ) {
          consecutiveRepeatTurns += 1
          if (consecutiveRepeatTurns >= 2) {
            hasDegenerateLoop = true
            break
          }
        } else {
          consecutiveRepeatTurns = 0
        }
        prevCallSignatures = curSigs

        let turnFailedOrDuplicate = false
        for (const tc of msg.tool_calls ?? []) {
          const sig = `${tc.function.name}:${JSON.stringify(tc.function.arguments)}`
          if (failedToolCallIds.has(tc.id) || seenToolSignatures.has(sig)) {
            turnFailedOrDuplicate = true
          }
          seenToolSignatures.add(sig)
        }
        if (!turnFailedOrDuplicate) {
          supervisedAssistantOrdinals.push(asstOrdinal)
        }
        asstOrdinal += 1
      }
    }
    if (hasDegenerateLoop) {
      increment(rejected, 'degenerate_loop')
      continue
    }
    if (supervisedAssistantOrdinals.length === 0) {
      increment(rejected, 'no_supervised_turns')
      continue
    }

    const serializedForScan = JSON.stringify(messages)
    const survivingLeaks = findSurvivingCodingSecrets(serializedForScan)
    if (survivingLeaks.length > 0) {
      increment(rejected, 'secret_leak_blocked')
      continue
    }

    const totalWireChars = serializedForScan.length + JSON.stringify(schema.tools).length
    if (totalWireChars > DEFAULT_MAX_CODING_EPISODE_CHARS) {
      increment(rejected, 'exceeds_seq_cap')
      continue
    }

    const contentDigest = createHash('sha256')
      .update(JSON.stringify(messages.slice(1)), 'utf8')
      .digest('hex')
      .slice(0, 12)

    episodes.push({
      id: `qwen__${sessionId}__ep${String(epIndex).padStart(2, '0')}__${contentDigest}`,
      convId: sessionId,
      source: 'qwen-code',
      primaryRepo: detectedRepo,
      recordedAt,
      enableThinking: true,
      supervisedAssistantOrdinals,
      tools: schema.tools,
      messages,
      verification: {
        toolCalls,
        mutatingCalls,
        verifiedShellZero: verifiedShellAfterMutation || lastShellExitCode === 0,
      },
    })
  }

  return { episodes, rejected, redactions: totalRedactions }
}

export function isValidVerifiedCodingEpisode(value: unknown): value is VerifiedCodingEpisode {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const ep = value as Record<string, unknown>
  if (typeof ep.id !== 'string' || !ep.id.trim()) return false
  if (!Array.isArray(ep.messages) || ep.messages.length < 2) return false
  let hasAssistant = false
  for (const msg of ep.messages) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return false
    const role = (msg as Record<string, unknown>).role
    if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'tool') return false
    if (role === 'assistant') hasAssistant = true
  }
  if (!hasAssistant) return false
  const wireChars = JSON.stringify(ep.messages).length + JSON.stringify(ep.tools ?? []).length
  return wireChars <= DEFAULT_MAX_CODING_EPISODE_CHARS
}

export function readVerifiedCodingTrajectories(username: string): VerifiedCodingEpisode[] {
  const result = storageClient.readSync({
    username,
    category: 'memory',
    subcategory: 'training',
    relativePath: VERIFIED_CODING_EPISODES_FILE,
    encoding: 'utf8',
  })
  if (!result.success || typeof result.data !== 'string') return []
  const episodes: VerifiedCodingEpisode[] = []
  const seenContentKeys = new Set<string>()
  for (const line of result.data.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (!isValidVerifiedCodingEpisode(parsed)) continue
      const contentKey = `${parsed.convId}:${createHash('sha256').update(JSON.stringify(parsed.messages.slice(1)), 'utf8').digest('hex').slice(0, 16)}`
      if (seenContentKeys.has(contentKey)) continue
      seenContentKeys.add(contentKey)
      episodes.push(parsed)
    } catch {
      // Ignore corrupt trailing lines.
    }
  }
  return episodes
}

export function harvestVerifiedCodingTrajectories(
  username: string,
  options: CodingHarvestOptions = {},
): CodingHarvestResult {
  const projectsDir = options.qwenProjectsDir ?? DEFAULT_QWEN_PROJECTS_DIR
  const maxFiles = options.maxFiles ?? 200
  const rejected: Record<string, number> = {}
  let redactions = 0
  let scannedFiles = 0

  const existing = readVerifiedCodingTrajectories(username)
  const seenIds = new Set(existing.map(ep => ep.id))
  const newlyAdded: VerifiedCodingEpisode[] = []

  if (fs.existsSync(projectsDir)) {
    const projectEntries = fs.readdirSync(projectsDir, { withFileTypes: true })
    const chatFiles: Array<{ filePath: string; repo: string; mtimeMs: number }> = []

    for (const entry of projectEntries) {
      if (!entry.isDirectory()) continue
      const repo = detectPrimaryRepoForPath(entry.name)
      if (!repo) continue
      const chatsDir = path.join(projectsDir, entry.name, 'chats')
      if (!fs.existsSync(chatsDir)) continue
      for (const chatEntry of fs.readdirSync(chatsDir, { withFileTypes: true })) {
        if (!chatEntry.isFile() || !chatEntry.name.endsWith('.jsonl')) continue
        const filePath = path.join(chatsDir, chatEntry.name)
        try {
          const stat = fs.statSync(filePath)
          if (stat.size > 0) {
            chatFiles.push({ filePath, repo, mtimeMs: stat.mtimeMs })
          }
        } catch {
          // Ignore disappeared transient session files.
        }
      }
    }

    chatFiles.sort((a, b) => b.mtimeMs - a.mtimeMs)

    for (const item of chatFiles.slice(0, maxFiles)) {
      scannedFiles += 1
      let content: string
      try {
        content = fs.readFileSync(item.filePath, 'utf8')
      } catch {
        increment(rejected, 'unreadable_session_file')
        continue
      }
      const sessionIdHint = path.basename(item.filePath, '.jsonl')
      const extracted = extractVerifiedCodingEpisodesFromQwenJsonl(content, {
        sessionIdHint,
        primaryRepo: item.repo,
        wireSchemaPath: options.wireSchemaPath,
        maxOutputCharsPerTool: options.maxOutputCharsPerTool,
      })
      redactions += extracted.redactions
      for (const [reason, count] of Object.entries(extracted.rejected)) {
        rejected[reason] = (rejected[reason] ?? 0) + count
      }
      for (const episode of extracted.episodes) {
        if (seenIds.has(episode.id)) continue
        seenIds.add(episode.id)
        newlyAdded.push(episode)
      }
    }
  }

  if (newlyAdded.length > 0) {
    const combined = [...existing, ...newlyAdded]
    const payload = `${combined.map(ep => JSON.stringify(ep)).join('\n')}\n`
    const writeResult = storageClient.writeSync({
      username,
      category: 'memory',
      subcategory: 'training',
      relativePath: VERIFIED_CODING_EPISODES_FILE,
      data: payload,
      encoding: 'utf8',
      mode: 0o600,
    })
    if (!writeResult.success) {
      throw new Error(writeResult.error || 'Failed to persist verified coding episodes')
    }
  }

  return {
    added: newlyAdded.length,
    total: existing.length + newlyAdded.length,
    scannedFiles,
    redactions,
    rejected,
  }
}
