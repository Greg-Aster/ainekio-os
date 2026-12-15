import { createHash } from 'node:crypto'

import type { AgentContext, AgentInput, AgentResult } from '@metahuman/agent-runtime'
import { getTriggerConfigService } from '@metahuman/core/queue'
import {
  acquireLock,
  appendPersonaInsights,
  applyPersonaLearningProposal,
  archivePersonaCore,
  audit,
  captureEvent,
  cognitiveGraphPath,
  getFirstFailedNode,
  getTargetUser,
  getUserContext,
  hasDurableExecution,
  isDurableExecutionCompleted,
  loadGraphFile,
  loadPersonaCore,
  loadPsychoanalyzerConfig,
  readPersonaInsights,
  requireGraphNodeOutput,
  resolveRetryableDurableAdmissionKey,
  runGraph,
  savePersonaCore,
  scanEpisodicMemoryRecords,
  storageClient,
  validatePersonaLearningProposal,
  withUserContext,
  type AppliedPersonaLearningChange,
  type CachedGraphEntry,
  type PersonaCore,
  type PersonaLearningApplyResult,
  type PersonaLearningProposal,
  type PersonaInsightEntry,
  type PsychoanalyzerConfig,
} from '@metahuman/core'

export type { PsychoanalyzerConfig }

const ANALYSIS_ALGORITHM_VERSION = 'psychoanalyzer-v3'
const PSYCHOANALYZER_GRAPH_FILE = 'psychoanalyzer.json'
const COMPLETED_REVIEWS_RELATIVE_PATH = 'psychoanalyzer/completed-reviews.json'
const MAX_COMPLETED_REVIEW_ENTRIES = 200
const SAFE_USERNAME_PATTERN = /^[a-zA-Z0-9_-]{1,50}$/
const psychoanalyzerGraphCache: Record<string, CachedGraphEntry | null> = {}

export interface PsychoanalyzerMemory {
  role?: string
  source?: string
  cognitiveMode?: string
  id: string
  timestamp: string
  content: string
  type: string
  tags: string[]
}

export interface PsychoanalyzerOptions {
  username?: string
  signal?: AbortSignal
}

export interface UserPsychoanalyzerStats {
  memoriesAnalyzed: number
  confidence: number
  changesApplied: number
  changesRejected: number
  skipped?: boolean
  skipReason?: string
}

export interface PsychoanalyzerResult {
  success: boolean
  usersProcessed: number
  errors: string[]
  stats: Record<string, UserPsychoanalyzerStats>
}

export interface PsychoanalyzerTarget {
  userId: string
  username: string
  role: string
}

export interface PsychoanalyzerInsightContext {
  sessionId: string
  preparedAt: string
  memoriesAnalyzed: number
  confidence: number
  archiveFilename?: string
  config: PsychoanalyzerConfig
}

export interface PsychoanalyzerTherapySessionContext {
  sessionId: string
  preparedAt: string
  memoriesAnalyzed: number
  confidence: number
}

export interface PsychoanalyzerExecutionDependencies {
  now: () => Date
  withContext: <T>(target: PsychoanalyzerTarget, callback: () => T | Promise<T>) => Promise<T>
  acquireRunLock: (name: string) => { release: () => void }
  isEnabled: () => boolean
  loadConfig: (username: string) => Promise<PsychoanalyzerConfig>
  selectMemories: (
    username: string,
    config: PsychoanalyzerConfig,
    now: Date,
    signal?: AbortSignal,
  ) => Promise<PsychoanalyzerMemory[]>
  loadPersona: () => PersonaCore
  hasCompletedReview: (username: string, inputDigest: string) => Promise<boolean>
  analyze: (
    memories: PsychoanalyzerMemory[],
    persona: PersonaCore,
    config: PsychoanalyzerConfig,
    signal?: AbortSignal,
    executionId?: string,
  ) => Promise<PersonaLearningProposal>
  apply: (
    persona: PersonaCore,
    proposal: PersonaLearningProposal,
    config: PsychoanalyzerConfig,
    appliedAt: string,
  ) => PersonaLearningApplyResult
  archivePersona: (persona: PersonaCore, archivedAt: Date) => string
  savePersona: (persona: PersonaCore, updatedAt: Date) => void
  persistTherapySession: (
    username: string,
    context: PsychoanalyzerTherapySessionContext,
    persona: PersonaCore,
    proposal: PersonaLearningProposal,
    applied: AppliedPersonaLearningChange[],
  ) => void | Promise<void>
  persistInsights: (
    username: string,
    context: PsychoanalyzerInsightContext,
    applied: AppliedPersonaLearningChange[],
  ) => void | Promise<void>
  recordCompletedReview?: (
    username: string,
    sessionId: string,
    completedAt: string,
  ) => void | Promise<void>
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Psychoanalyzer run cancelled')
  }
}

function extractUserContent(content: string): { content: string; fromUserSpeakerPrefix: boolean } {
  const speakerPattern = /^(User|Me|Human|Assistant|AI|Bot|System):/im
  if (!speakerPattern.test(content)) {
    return { content: content.trim(), fromUserSpeakerPrefix: false }
  }

  const userLines: string[] = []
  let inUserBlock = false
  for (const line of content.split('\n')) {
    if (/^(User|Me|Human):/i.test(line)) {
      inUserBlock = true
      const value = line.replace(/^(User|Me|Human):\s*/i, '').trim()
      if (value) userLines.push(value)
    } else if (/^(Assistant|AI|Bot|System):/i.test(line)) {
      inUserBlock = false
    } else if (inUserBlock && line.trim()) {
      userLines.push(line.trim())
    }
  }
  return { content: userLines.join('\n'), fromUserSpeakerPrefix: userLines.length > 0 }
}

function compareMemories(
  left: PsychoanalyzerMemory,
  right: PsychoanalyzerMemory,
  priorityTags: ReadonlySet<string>,
): number {
  const leftPriority = left.tags.some(tag => priorityTags.has(tag)) ? 1 : 0
  const rightPriority = right.tags.some(tag => priorityTags.has(tag)) ? 1 : 0
  if (leftPriority !== rightPriority) return rightPriority - leftPriority
  const timestampOrder = Date.parse(right.timestamp) - Date.parse(left.timestamp)
  return timestampOrder || left.id.localeCompare(right.id)
}

export async function loadConfig(username?: string): Promise<PsychoanalyzerConfig> {
  return loadPsychoanalyzerConfig(username)
}

export async function selectMemories(
  config: PsychoanalyzerConfig,
  options: { username?: string; now?: Date; signal?: AbortSignal } = {},
): Promise<PsychoanalyzerMemory[]> {
  const username = options.username ?? getTargetUser()?.username
  if (!username) throw new Error('No target user resolved for psychoanalyzer memory selection')

  const cutoff = (options.now ?? new Date()).getTime()
    - config.memorySelection.daysBack * 24 * 60 * 60 * 1000
  const priorityTags = new Set(config.memorySelection.priorityTags)
  const selected: PsychoanalyzerMemory[] = []
  const seenIds = new Set<string>()

  for (const outcome of scanEpisodicMemoryRecords(username, {
    maxFiles: config.memorySelection.maxScanFiles,
    newestFirst: true,
  })) {
    throwIfAborted(options.signal)
    if (outcome.status === 'failed') {
      throw new Error(`Cannot scan episodic memory ${outcome.relativePath}: ${outcome.error}`)
    }

    const event = outcome.record.event
    const eventType = event.type ?? 'unknown'
    if (seenIds.has(event.id)) throw new Error(`Duplicate episodic memory id: ${event.id}`)
    seenIds.add(event.id)
    if (config.memorySelection.excludeTypes.includes(eventType)) continue
    if (Date.parse(event.timestamp) < cutoff) continue

    const explicitRole = typeof event.metadata?.role === 'string' ? event.metadata.role : undefined
    const source = typeof event.metadata?.source === 'string' ? event.metadata.source : undefined
    if (config.memorySelection.userInputOnly && explicitRole !== undefined && explicitRole !== 'user') continue
    let role = explicitRole
    let content: string
    if (config.memorySelection.userInputOnly && explicitRole === undefined) {
      const extracted = extractUserContent(event.content)
      content = extracted.content
      if (extracted.fromUserSpeakerPrefix) {
        role = 'user'
      }
    } else {
      content = event.content.trim()
    }
    if (!content) continue

    selected.push({
      id: event.id,
      ...(role !== undefined ? { role } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(typeof event.metadata?.cognitiveMode === 'string' ? { cognitiveMode: event.metadata.cognitiveMode } : {}),
      timestamp: event.timestamp,
      content: content.slice(0, 4000),
      type: eventType,
      tags: event.tags ?? [],
    })
    selected.sort((left, right) => compareMemories(left, right, priorityTags))
    if (selected.length > config.memorySelection.maxMemories) selected.pop()
  }

  let remainingCharacters = config.analysis.maxEvidenceCharacters
  return selected.flatMap(memory => {
    if (remainingCharacters <= 0) return []
    const content = memory.content.slice(0, Math.min(remainingCharacters, 4000))
    remainingCharacters -= content.length
    return content ? [{ ...memory, content }] : []
  })
}

function learnablePersona(persona: PersonaCore): Record<string, unknown> {
  const source = persona as Record<string, any>
  return {
    personality: {
      traits: source.personality?.traits ?? {},
      communicationStyle: source.personality?.communicationStyle ?? {},
      interests: source.personality?.interests ?? [],
    },
    values: { core: source.values?.core ?? [] },
    goals: source.goals ?? {},
    context: source.context ?? {},
    decisionHeuristics: source.decisionHeuristics ?? [],
    writingStyle: { motifs: source.writingStyle?.motifs ?? [] },
  }
}

function hashJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function analysisConfig(config: PsychoanalyzerConfig): Record<string, unknown> {
  return {
    memorySelection: config.memorySelection,
    analysis: config.analysis,
    updateStrategy: config.updateStrategy,
    reconciliation: config.reconciliation,
  }
}

export function computePsychoanalyzerInputDigest(
  memories: PsychoanalyzerMemory[],
  persona: PersonaCore,
  config: PsychoanalyzerConfig,
): string {
  return hashJson({
    algorithm: ANALYSIS_ALGORITHM_VERSION,
    subjectIdentity: persona.identity,
    memories,
    persona: learnablePersona(persona),
    config: analysisConfig(config),
  })
}

export function psychoanalyzerRunIdForDigest(inputDigest: string): string {
  return `psych-${inputDigest.slice(0, 24)}`
}

export async function analyzePersonaEvidence(
  memories: PsychoanalyzerMemory[],
  persona: PersonaCore,
  config: PsychoanalyzerConfig,
  signal?: AbortSignal,
  executionId?: string,
): Promise<PersonaLearningProposal> {
  throwIfAborted(signal)
  const activeContext = getUserContext()
  const target = activeContext
    ? { userId: activeContext.userId, username: activeContext.username, role: activeContext.role }
    : getTargetUser()
  if (!target) throw new Error('Psychoanalyzer graph requires an authenticated user context')
  const loaded = await loadGraphFile(cognitiveGraphPath(PSYCHOANALYZER_GRAPH_FILE), {
    cache: psychoanalyzerGraphCache,
    cacheKey: PSYCHOANALYZER_GRAPH_FILE,
    logPrefix: '[psychoanalyzer]',
  })
  if (!loaded) throw new Error(`Psychoanalyzer graph ${PSYCHOANALYZER_GRAPH_FILE} could not be loaded`)
  const isResumingExecution = Boolean(executionId && hasDurableExecution(target.username, executionId))
  const admissionKey = executionId && !isResumingExecution
    ? resolveRetryableDurableAdmissionKey(target.username, executionId)
    : undefined
  const graphState = await runGraph({
    graph: loaded.graph,
    ...(isResumingExecution && executionId ? { executionId } : {}),
    signal,
    context: {
      username: target.username,
      userId: target.userId,
      cognitiveMode: 'agent',
      ...(admissionKey ? { requestId: admissionKey } : {}),
      psychoanalyzerInput: { memories, persona, config },
      abortSignal: signal,
    },
  })
  throwIfAborted(signal)
  if (graphState.status !== 'completed') {
    const failed = getFirstFailedNode(graphState)
    throw new Error(failed
      ? `Psychoanalyzer graph failed at ${failed.nodeId}: ${failed.error}`
      : `Psychoanalyzer graph ended with status ${graphState.status}`)
  }
  const output = requireGraphNodeOutput(graphState, 'psychoanalyzer_analysis')
  return validatePersonaLearningProposal(output.proposal, new Set(memories.map(memory => memory.id)))
}

function formatChangeValue(change: AppliedPersonaLearningChange): string {
  if (typeof change.value === 'string') return change.value
  return JSON.stringify(change.value)
}

function ensureSentence(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''
  const capitalized = cleaned[0]!.toUpperCase() + cleaned.slice(1)
  return /[.!?]$/.test(capitalized) ? capitalized : `${capitalized}.`
}

function describeAppliedChangeProse(change: AppliedPersonaLearningChange): string {
  switch (change.path) {
    case 'personality.traits': {
      const update = change.value as { trait: string; score: number }
      const direction = typeof change.previousValue === 'number'
        ? (update.score > change.previousValue ? 'stronger' : 'more measured')
        : 'more defined'
      return ensureSentence(`I notice my ${update.trait} becoming ${direction}`)
    }
    case 'personality.communicationStyle':
      return change.operation === 'remove'
        ? ensureSentence(`I am stepping back from a ${String(change.value)} tone`)
        : ensureSentence(`I lean toward a ${String(change.value)} tone when I communicate`)
    case 'personality.interests':
      return change.operation === 'remove'
        ? ensureSentence(`I am less drawn to ${String(change.value)} than before`)
        : ensureSentence(`I feel a lasting interest in ${String(change.value)}`)
    case 'values.core':
      return change.operation === 'remove'
        ? ensureSentence(`I am stepping back from holding ${String(change.value)} as a core value`)
        : ensureSentence(`I hold ${String(change.value)} closely as a core value`)
    case 'goals':
      return change.operation === 'remove'
        ? ensureSentence(`I am letting go of the aspiration to ${String(change.value)}`)
        : ensureSentence(`I want to keep growing toward ${String(change.value)}`)
    case 'context.domains':
      return change.operation === 'remove'
        ? ensureSentence(`My day-to-day attention has moved away from ${String(change.value)}`)
        : ensureSentence(`I am paying closer attention to ${String(change.value)}`)
    case 'context.currentFocus':
      return change.operation === 'remove'
        ? ensureSentence(`My current focus has shifted beyond ${String(change.value)}`)
        : ensureSentence(`Right now my focus centers on ${String(change.value)}`)
    case 'context.projects':
      return change.operation === 'remove'
        ? ensureSentence(`I have moved on from focusing on ${String(change.value)}`)
        : ensureSentence(`I am invested in ${String(change.value)}`)
    case 'decisionHeuristics': {
      if (change.operation === 'remove') {
        return ensureSentence(`I no longer rely on my earlier habit around ${String(change.value)}`)
      }
      const heuristic = change.value as { signal: string; response: string }
      return ensureSentence(`When ${heuristic.signal}, I aim to ${heuristic.response}`)
    }
    case 'writingStyle.motifs':
      return change.operation === 'remove'
        ? ensureSentence(`I return less often to the theme of ${String(change.value)}`)
        : ensureSentence(`I naturally return to the theme of ${String(change.value)}`)
  }
}

export function buildTherapySessionExchange(
  persona: PersonaCore,
  proposal: PersonaLearningProposal,
  applied: AppliedPersonaLearningChange[],
): { content: string; response: string } {
  const personaName = persona.identity?.name?.trim() || 'Companion'
  const content = `Reflect as ${personaName} on what recent experiences taught you about your perspective, priorities, and habits.`
  const parts: string[] = []
  const summary = proposal.summary.replace(/\s+/g, ' ').trim()
  if (summary) {
    parts.push(`Reflecting on my recent experiences, ${ensureSentence(summary)}`)
  }
  for (const change of applied) {
    const sentence = describeAppliedChangeProse(change)
    if (sentence) parts.push(sentence)
  }
  const response = parts.join(' ').trim()
  return { content, response }
}

export async function persistTherapySession(
  username: string,
  context: PsychoanalyzerTherapySessionContext,
  persona: PersonaCore,
  proposal: PersonaLearningProposal,
  applied: AppliedPersonaLearningChange[],
): Promise<void> {
  if (applied.length === 0) return
  const { content, response } = buildTherapySessionExchange(persona, proposal, applied)
  if (!response) return
  captureEvent(content, {
    username,
    type: 'therapy_session',
    response,
    timestamp: context.preparedAt,
    idempotencyKey: `psychoanalyzer:therapy-session:${context.sessionId}`,
    tags: ['psychoanalyzer', 'persona-evolution', 'therapy_session'],
    metadata: {
      cognitiveMode: 'environment',
      source: 'psychoanalyzer',
      sessionId: context.sessionId,
      changesApplied: applied.length,
    },
  })
}

async function persistInsights(
  username: string,
  context: PsychoanalyzerInsightContext,
  applied: AppliedPersonaLearningChange[],
): Promise<void> {
  if (!context.config.insights.enabled || applied.length === 0) return
  const entries: PersonaInsightEntry[] = applied.map(change => ({
    timestamp: context.preparedAt,
    type: change.operation === 'add' ? 'addition' : change.operation === 'remove' ? 'removal' : 'update',
    category: change.path.split('.')[0],
    section: change.path,
    items: [formatChangeValue(change)],
    memoriesAnalyzed: context.memoriesAnalyzed,
    confidence: context.confidence,
    reasoning: change.reason,
    archiveCompared: context.archiveFilename,
    sessionId: context.sessionId,
  }))

  await appendPersonaInsights(
    username,
    entries,
    context.config.insights.maxEntries,
    context.preparedAt,
  )
}

interface CompletedReviewEntry {
  sessionId: string
  completedAt: string
}

function readCompletedReviewEntries(username: string): CompletedReviewEntry[] {
  const result = storageClient.readSync({
    username,
    category: 'state',
    relativePath: COMPLETED_REVIEWS_RELATIVE_PATH,
    encoding: 'utf8',
  })
  if (!result.success || typeof result.data !== 'string') return []
  try {
    const parsed = JSON.parse(result.data) as { entries?: unknown }
    if (!Array.isArray(parsed?.entries)) return []
    return parsed.entries.filter((entry): entry is CompletedReviewEntry =>
      Boolean(entry)
      && typeof entry === 'object'
      && typeof (entry as CompletedReviewEntry).sessionId === 'string'
      && Boolean((entry as CompletedReviewEntry).sessionId.trim())
      && typeof (entry as CompletedReviewEntry).completedAt === 'string',
    )
  } catch {
    return []
  }
}

export function recordCompletedReview(username: string, sessionId: string, completedAt: string): void {
  const existing = readCompletedReviewEntries(username).filter(entry => entry.sessionId !== sessionId)
  const entries = [...existing, { sessionId, completedAt }].slice(-MAX_COMPLETED_REVIEW_ENTRIES)
  const writeResult = storageClient.writeSync({
    username,
    category: 'state',
    relativePath: COMPLETED_REVIEWS_RELATIVE_PATH,
    data: JSON.stringify({ version: 1, entries }, null, 2),
    encoding: 'utf8',
    mode: 0o600,
  })
  if (!writeResult.success) {
    throw new Error(writeResult.error || `Failed to persist completed review state for ${username}`)
  }
}

export async function hasCompletedReview(username: string, inputDigest: string): Promise<boolean> {
  const shortDigest = inputDigest.slice(0, 24)
  const runId = psychoanalyzerRunIdForDigest(inputDigest)
  if (isDurableExecutionCompleted(username, runId)) return true
  const matchesReview = (sessionId: string) => sessionId === runId
    || sessionId.startsWith(`${runId}:`)
    || sessionId.endsWith(`:${shortDigest}`)
  if (readCompletedReviewEntries(username).some(entry => matchesReview(entry.sessionId))) return true
  const insights = await readPersonaInsights(username)
  return insights.entries.some(entry => matchesReview(entry.sessionId))
}

const productionDependencies: PsychoanalyzerExecutionDependencies = {
  now: () => new Date(),
  withContext: (target, callback) => withUserContext(target, callback),
  acquireRunLock: name => acquireLock(name, { exitOnSignal: false }),
  isEnabled: () => {
    const agent = getTriggerConfigService().load(false).config.agents.psychoanalyzer
    if (!agent) throw new Error('Psychoanalyzer is not registered in the Agent Catalog')
    return agent.enabled
  },
  loadConfig,
  selectMemories: (username, config, now, signal) => selectMemories(config, { username, now, signal }),
  loadPersona: loadPersonaCore,
  hasCompletedReview,
  analyze: analyzePersonaEvidence,
  apply: (persona, proposal, config, appliedAt) => applyPersonaLearningProposal(
    persona,
    proposal,
    config,
    { appliedAt },
  ),
  archivePersona: archivePersonaCore,
  savePersona: savePersonaCore,
  persistTherapySession,
  persistInsights,
  recordCompletedReview,
}

export async function executePsychoanalysis(
  target: PsychoanalyzerTarget,
  options: Pick<PsychoanalyzerOptions, 'signal'> = {},
  dependencies: PsychoanalyzerExecutionDependencies = productionDependencies,
): Promise<UserPsychoanalyzerStats> {
  return dependencies.withContext(target, async () => {
    const lockName = `psychoanalyzer-${createHash('sha256').update(target.username).digest('hex').slice(0, 16)}`
    const lock = dependencies.acquireRunLock(lockName)
    try {
      throwIfAborted(options.signal)
      if (!dependencies.isEnabled()) {
        return {
          memoriesAnalyzed: 0,
          confidence: 0,
          changesApplied: 0,
          changesRejected: 0,
          skipped: true,
          skipReason: 'Disabled in Agent Catalog',
        }
      }

      const config = await dependencies.loadConfig(target.username)
      const persona = dependencies.loadPersona()
      const runStartedAt = dependencies.now()
      const memories = await dependencies.selectMemories(
        target.username,
        config,
        runStartedAt,
        options.signal,
      )
      throwIfAborted(options.signal)
      if (memories.length < config.memorySelection.minMemories) {
        return {
          memoriesAnalyzed: memories.length,
          confidence: 0,
          changesApplied: 0,
          changesRejected: 0,
          skipped: true,
          skipReason: `Insufficient memories (${memories.length}/${config.memorySelection.minMemories})`,
        }
      }

      const sourceInputDigest = computePsychoanalyzerInputDigest(memories, persona, config)
      if (await dependencies.hasCompletedReview(target.username, sourceInputDigest)) {
        return {
          memoriesAnalyzed: memories.length,
          confidence: 0,
          changesApplied: 0,
          changesRejected: 0,
          skipped: true,
          skipReason: 'No new evidence or persona changes since the last completed review',
        }
      }

      const runId = psychoanalyzerRunIdForDigest(sourceInputDigest)
      const proposal = await dependencies.analyze(memories, persona, config, options.signal, runId)
      throwIfAborted(options.signal)

      const appliedAt = runStartedAt.toISOString()
      const result = dependencies.apply(persona, proposal, config, appliedAt)
      const completionInputDigest = computePsychoanalyzerInputDigest(memories, result.persona, config)
      const sessionId = completionInputDigest === sourceInputDigest
        ? runId
        : `${runId}:${completionInputDigest.slice(0, 24)}`

      let archiveFilename: string | undefined
      if (result.applied.length > 0) {
        archiveFilename = dependencies.archivePersona(persona, runStartedAt)
        throwIfAborted(options.signal)
        dependencies.savePersona(result.persona, runStartedAt)
        throwIfAborted(options.signal)
        await dependencies.persistTherapySession(
          target.username,
          {
            sessionId,
            preparedAt: appliedAt,
            memoriesAnalyzed: memories.length,
            confidence: proposal.confidence,
          },
          result.persona,
          proposal,
          result.applied,
        )
      }

      throwIfAborted(options.signal)
      await dependencies.persistInsights(
        target.username,
        {
          sessionId,
          preparedAt: appliedAt,
          memoriesAnalyzed: memories.length,
          confidence: proposal.confidence,
          archiveFilename,
          config,
        },
        result.applied,
      )

      if (result.applied.length === 0 || !config.insights.enabled) {
        throwIfAborted(options.signal)
        await dependencies.recordCompletedReview?.(target.username, sessionId, appliedAt)
      }

      return {
        memoriesAnalyzed: memories.length,
        confidence: proposal.confidence,
        changesApplied: result.applied.length,
        changesRejected: result.rejected.length,
      }
    } finally {
      lock.release()
    }
  })
}

export async function runPsychoanalysis(
  username: string,
  options: Pick<PsychoanalyzerOptions, 'signal'> = {},
): Promise<UserPsychoanalyzerStats> {
  const target = getTargetUser({ username })
  if (!target) throw new Error(`Psychoanalyzer target user does not exist: ${username}`)
  return executePsychoanalysis(target, options)
}

export function parsePsychoanalyzerArgs(
  args: string[],
  environmentUsername?: string,
): PsychoanalyzerOptions {
  let cliUsername: string | undefined
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (argument === '--') continue
    if (argument === '--username') {
      if (cliUsername !== undefined) throw new Error('Duplicate psychoanalyzer option: --username')
      const username = args[++index]?.trim()
      if (!username || username.startsWith('--')) throw new Error('--username requires a value')
      cliUsername = username
      continue
    }
    if (argument.startsWith('--username=')) {
      if (cliUsername !== undefined) throw new Error('Duplicate psychoanalyzer option: --username')
      const username = argument.slice('--username='.length).trim()
      if (!username || username.startsWith('--')) throw new Error('--username requires a value')
      cliUsername = username
      continue
    }
    throw new Error(`Unknown psychoanalyzer option: ${argument}`)
  }

  const triggeredUsername = environmentUsername?.trim() || undefined
  if (triggeredUsername && cliUsername && triggeredUsername !== cliUsername) {
    throw new Error('Psychoanalyzer username conflicts with the triggering user')
  }
  const resolvedUsername = triggeredUsername ?? cliUsername
  if (resolvedUsername !== undefined && !SAFE_USERNAME_PATTERN.test(resolvedUsername)) {
    throw new Error(`Invalid username format: ${resolvedUsername}`)
  }
  return resolvedUsername !== undefined ? { username: resolvedUsername } : {}
}

export async function runCycle(options: PsychoanalyzerOptions = {}): Promise<PsychoanalyzerResult> {
  const result: PsychoanalyzerResult = { success: true, usersProcessed: 0, errors: [], stats: {} }
  const target = getTargetUser(options.username ? { username: options.username } : undefined)
  if (!target) {
    return { ...result, success: false, errors: ['No target user resolved for psychoanalyzer'] }
  }

  try {
    const stats = await executePsychoanalysis(target, { signal: options.signal })
    result.stats[target.username] = stats
    result.usersProcessed = 1
    audit({
      category: 'action',
      level: 'info',
      event: 'psychoanalyzer_completed',
      actor: 'psychoanalyzer',
      details: { username: target.username, ...stats },
    })
  } catch (error) {
    result.success = false
    result.errors.push(`Error processing ${target.username}: ${(error as Error).message}`)
  }
  return result
}

export async function run(ctx: AgentContext, input: AgentInput): Promise<AgentResult> {
  const startTime = Date.now()
  try {
    const allowedOptions = new Set(['username'])
    for (const key of Object.keys(input.options ?? {})) {
      if (!allowedOptions.has(key)) {
        throw new Error(`Unknown psychoanalyzer option: ${key}`)
      }
    }
    const rawOptionUsername = input.options?.username
    if (rawOptionUsername !== undefined && typeof rawOptionUsername !== 'string') {
      throw new Error('Psychoanalyzer username option must be a string')
    }
    const optionUsername = typeof rawOptionUsername === 'string' ? rawOptionUsername.trim() : undefined
    if (rawOptionUsername !== undefined && !optionUsername) {
      throw new Error('Psychoanalyzer username option must not be empty')
    }
    const contextUsername = ctx.username?.trim() || undefined
    if (contextUsername && optionUsername && optionUsername !== contextUsername) {
      throw new Error('Psychoanalyzer structured username conflicts with the triggering user')
    }
    const parsed = parsePsychoanalyzerArgs(input.args ?? [], contextUsername ?? optionUsername)
    const result = await runCycle({
      username: parsed.username,
      signal: ctx.signal,
    })
    return {
      success: result.success,
      data: { usersProcessed: result.usersProcessed, stats: result.stats },
      errors: result.errors.length > 0 ? result.errors : undefined,
      durationMs: Date.now() - startTime,
    }
  } catch (error) {
    return {
      success: false,
      error: (error as Error).message,
      durationMs: Date.now() - startTime,
    }
  }
}
