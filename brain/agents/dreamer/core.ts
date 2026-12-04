/**
 * Dreamer Agent — finite overnight dream synthesis.
 *
 * Sleep Workflow owns automatic admission. This module owns one profile-scoped
 * graph execution and reports success only after episodic and inner-dialogue
 * persistence have both completed.
 */

import { randomUUID } from 'node:crypto'
import {
  audit,
  getFirstFailedNode,
  getTargetUser,
  isSleepRuntimeActive,
  loadGraphForMode,
  loadSleepConfig as loadCoreSleepConfig,
  runGraph,
  withUserContext,
  type GraphExecutionState,
  type SleepConfig,
  type SvelteFlowGraph,
} from '@metahuman/core'
import type { AgentContext, AgentInput, AgentResult } from '@metahuman/agent-runtime'

export interface DreamerOptions {
  forceRun?: boolean
  mode?: 'dream' | 'daydream'
  taskBrief?: string
  config?: SleepConfig
  username?: string
  executionId?: string
  executionTimestamp?: string
  sleepSessionId?: string
  signal?: AbortSignal
}

export interface DreamerResult {
  success: boolean
  dreamsGenerated: number
  memoriesCurated: number
  userCount: number
  errors: string[]
}

export interface UserDreamerStats {
  dreamsGenerated: number
  memoriesCurated: number
  skippedReason?: 'disabled' | 'insufficient_memories'
}

export interface DreamerGraphEvaluation extends UserDreamerStats {
  continuationCount: number
  avgAgeDays: number
  oldestAgeDays: number
}

const MAX_EXECUTION_ID_CHARS = 400
const SAFE_USERNAME_PATTERN = /^[a-zA-Z0-9_-]{1,50}$/

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Dreamer execution cancelled', 'AbortError')
}

function resolveExecutionIdentity(options: DreamerOptions): {
  executionId: string
  executionTimestamp: string
} {
  const executionId = (options.executionId || randomUUID()).trim()
  if (!executionId) throw new Error('Dreamer executionId must not be empty')
  if (executionId.length > MAX_EXECUTION_ID_CHARS) {
    throw new Error(`Dreamer executionId must not exceed ${MAX_EXECUTION_ID_CHARS} characters`)
  }

  const timestampInput = options.executionTimestamp || new Date().toISOString()
  if (Number.isNaN(Date.parse(timestampInput))) {
    throw new Error('Dreamer executionTimestamp must be a valid date')
  }
  return {
    executionId,
    executionTimestamp: new Date(timestampInput).toISOString(),
  }
}

export function buildDreamerGraphContext(
  username: string,
  maxDreams: number,
  options: DreamerOptions = {},
): Record<string, any> {
  const identity = resolveExecutionIdentity(options)
  const mode = options.mode === 'daydream' ? 'daydream' : 'dream'
  const effectiveMaxDreams = mode === 'daydream' ? 1 : maxDreams
  return {
    userId: username,
    username,
    mode,
    allowMemoryWrites: true,
    cognitiveMode: 'agent' as const,
    maxDreams: effectiveMaxDreams,
    idempotencyKey: `dreamer:${username}:${identity.executionId}`,
    memoryTimestamp: identity.executionTimestamp,
    ...(options.taskBrief ? { taskBrief: options.taskBrief } : {}),
    ...(options.sleepSessionId ? { sleepSessionId: options.sleepSessionId } : {}),
    signal: options.signal,
    abortSignal: options.signal,
  }
}

function graphNodeOutputs(
  graph: SvelteFlowGraph,
  graphResult: GraphExecutionState,
  nodeType: string,
): Record<string, any> {
  const matches = graph.nodes.filter(node => node.data.nodeType === nodeType)
  if (matches.length !== 1) {
    throw new Error(`Dreamer graph requires exactly one ${nodeType} node (found ${matches.length})`)
  }
  const state = graphResult.nodes.get(matches[0].id)
  if (!state) throw new Error(`Dreamer graph did not execute ${nodeType}`)
  if (state.status !== 'completed') {
    throw new Error(`Dreamer node ${nodeType} ended with status ${state.status}`)
  }
  if (!state.outputs) throw new Error(`Dreamer node ${nodeType} produced no outputs`)
  return state.outputs
}

export function loadSleepConfig(username?: string): SleepConfig {
  return loadCoreSleepConfig(username)
}

export async function loadDreamerGraph(username?: string): Promise<SvelteFlowGraph> {
  const loaded = await loadGraphForMode('dreamer', username)
  return loaded.graph
}

export function evaluateDreamerGraph(
  graph: SvelteFlowGraph,
  graphResult: GraphExecutionState,
  maxDreams: number,
  mode: 'dream' | 'daydream' = 'dream',
): DreamerGraphEvaluation {
  const deliveryPending = graphResult.status === 'waiting'
    && graphResult.endTime !== undefined && !graphResult.pending?.length
  if (graphResult.status !== 'completed' && !deliveryPending) {
    const failure = getFirstFailedNode(graphResult)
    throw new Error(
      failure
        ? `Dreamer graph failed at node ${failure.nodeId}: ${failure.error}`
        : 'Dreamer graph did not complete',
    )
  }

  const curator = graphNodeOutputs(graph, graphResult, 'dreamer_memory_curator')
  if (curator.error) throw new Error(`Dream memory curation failed: ${curator.error}`)
  const memoriesCurated = Number(curator.count) || 0
  const avgAgeDays = Number(curator.avgAgeDays) || 0
  const oldestAgeDays = Number(curator.oldestAgeDays) || 0
  if (memoriesCurated < 3) {
    return {
      dreamsGenerated: 0,
      memoriesCurated,
      continuationCount: 0,
      avgAgeDays,
      oldestAgeDays,
      skippedReason: 'insufficient_memories',
    }
  }

  const generator = graphNodeOutputs(graph, graphResult, 'dreamer_dream_generator')
  if (generator.error) throw new Error(`Dream generation failed: ${generator.error}`)
  if (typeof generator.dream !== 'string' || !generator.dream.trim()) {
    throw new Error('Dream generator completed without dream content')
  }

  const continuation = graphNodeOutputs(graph, graphResult, 'dreamer_continuation_generator')
  if (continuation.error) throw new Error(`Dream continuation failed: ${continuation.error}`)
  const continuationCount = Number(continuation.count) || 0
  if (!Number.isInteger(continuationCount) || continuationCount < 0) {
    throw new Error('Dream continuation count is invalid')
  }
  if (!Array.isArray(continuation.dreams) || continuation.dreams.length !== continuationCount) {
    throw new Error('Dream continuation output does not match its reported count')
  }

  const dreamsGenerated = 1 + continuationCount
  if (dreamsGenerated > maxDreams) {
    throw new Error(`Dreamer generated ${dreamsGenerated} dreams above the configured limit of ${maxDreams}`)
  }

  const saver = graphNodeOutputs(graph, graphResult, 'dreamer_dream_saver')
  if (!saver.saved || saver.savedCount !== dreamsGenerated) {
    throw new Error(
      `Dream persistence failed: ${saver.error || `saved ${Number(saver.savedCount) || 0}/${dreamsGenerated}`}`,
    )
  }
  if (!Array.isArray(saver.bufferEntries) || saver.bufferEntries.length < dreamsGenerated) {
    throw new Error('Dream persistence did not produce the required buffer admissions')
  }

  const innerDialogue = graphNodeOutputs(graph, graphResult, 'inner_dialogue_buffer')
  if (!innerDialogue.saved) {
    throw new Error(
      `Inner-dialogue persistence failed: ${innerDialogue.error || innerDialogue.reason || 'unknown error'}`,
    )
  }
  const expectedRoleCount = mode === 'daydream'
    ? Number(innerDialogue.roleCounts?.daydream ?? innerDialogue.roleCounts?.dream)
    : Number(innerDialogue.roleCounts?.dream)
  if (expectedRoleCount !== dreamsGenerated) {
    throw new Error('Inner-dialogue persistence did not admit every generated dream')
  }

  return {
    dreamsGenerated,
    memoriesCurated,
    continuationCount,
    avgAgeDays,
    oldestAgeDays,
  }
}

export async function generateUserDreams(
  username: string,
  options: DreamerOptions = {},
): Promise<UserDreamerStats> {
  console.log(`[dreamer] Processing user: ${username}`)

  try {
    throwIfAborted(options.signal)
    const config = options.config ?? loadSleepConfig(username)
    const mode = options.mode === 'daydream' ? 'daydream' : 'dream'
    if (!config.enabled && !options.forceRun && mode !== 'daydream') {
      audit({
        level: 'info',
        category: 'action',
        event: 'dreamer_skipped',
        details: { reason: 'disabled', username },
        actor: 'dreamer',
      })
      return { dreamsGenerated: 0, memoriesCurated: 0, skippedReason: 'disabled' }
    }

    const effectiveMaxDreams = mode === 'daydream' ? 1 : config.maxDreamsPerNight
    const graph = await loadDreamerGraph(username)
    const graphContext = buildDreamerGraphContext(username, effectiveMaxDreams, { ...options, mode })
    const graphResult = await runGraph({
      graph,
      context: graphContext,
      signal: options.signal,
    })
    const evaluation = evaluateDreamerGraph(graph, graphResult, effectiveMaxDreams, mode)

    if (evaluation.skippedReason === 'insufficient_memories') {
      audit({
        level: 'info',
        category: 'action',
        event: 'dreamer_skipped',
        details: {
          reason: evaluation.skippedReason,
          memoriesFound: evaluation.memoriesCurated,
          username,
        },
        actor: 'dreamer',
      })
      return evaluation
    }

    audit({
      level: 'info',
      category: 'action',
      event: 'dreamer_completed',
      details: {
        dreamsGenerated: evaluation.dreamsGenerated,
        continuationCount: evaluation.continuationCount,
        memoriesCurated: evaluation.memoriesCurated,
        username,
        usedGraph: true,
      },
      actor: 'dreamer',
    })

    return {
      dreamsGenerated: evaluation.dreamsGenerated,
      memoriesCurated: evaluation.memoriesCurated,
    }
  } catch (error) {
    audit({
      category: 'system',
      level: 'error',
      event: 'dreamer_error',
      details: { error: (error as Error).message, username },
      actor: 'dreamer',
    })
    throw error
  }
}

export function parseDreamerArgs(
  args: string[],
  environment: NodeJS.ProcessEnv = process.env,
): Pick<DreamerOptions, 'forceRun' | 'username' | 'executionId' | 'executionTimestamp' | 'sleepSessionId' | 'taskBrief'> {
  const options: Pick<DreamerOptions, 'forceRun' | 'username' | 'executionId' | 'executionTimestamp' | 'sleepSessionId' | 'taskBrief'> = {}
  const username = environment.MH_TRIGGER_USERNAME?.trim()
  const executionId = environment.MH_TASK_ID?.trim()
  const executionTimestamp = environment.MH_TASK_CREATED_AT?.trim()
  if (username) {
    if (!SAFE_USERNAME_PATTERN.test(username)) {
      throw new Error(`Invalid username format: ${username}`)
    }
    options.username = username
  }
  if (executionId) options.executionId = executionId
  if (executionTimestamp) options.executionTimestamp = executionTimestamp
  const payload = parseTaskPayload(environment.MH_TASK_PAYLOAD)
  const sleepSessionId = payload?.sleepWorkflow?.sessionId
  if (typeof sleepSessionId === 'string' && sleepSessionId.trim()) options.sleepSessionId = sleepSessionId
  const graphTaskBrief = payload?.graphContext && typeof payload.graphContext === 'object' && !Array.isArray(payload.graphContext)
    ? (payload.graphContext as Record<string, unknown>).taskBrief
    : undefined
  if (typeof graphTaskBrief === 'string' && graphTaskBrief.trim()) {
    options.taskBrief = graphTaskBrief.trim()
  }
  let seenForce = false
  for (const argument of args) {
    if (argument === '--') continue
    if (argument === '--force') {
      if (seenForce) throw new Error('Duplicate dreamer option: --force')
      seenForce = true
      options.forceRun = true
      continue
    }
    throw new Error(`Unknown dreamer option: ${argument}`)
  }
  return options
}

function parseTaskPayload(payload?: string): Record<string, any> | null {
  if (!payload) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    throw new Error('MH_TASK_PAYLOAD must contain valid JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('MH_TASK_PAYLOAD must contain a JSON object')
  }
  return parsed as Record<string, any>
}

export function taskTriggerKind(payload = process.env.MH_TASK_PAYLOAD): string | null {
  const triggeredBy = parseTaskPayload(payload)?.triggeredBy
  return typeof triggeredBy === 'string' && triggeredBy.trim() ? triggeredBy.trim() : null
}

export function resolveDreamerRunMode(
  options: Pick<DreamerOptions, 'mode' | 'forceRun'> = {},
  triggerKind = taskTriggerKind(),
  sleepActive = isSleepRuntimeActive(),
): { mode: 'dream' | 'daydream'; forceRun: boolean } {
  const autonomyWaking = triggerKind === 'robot-autonomy-controller' && !sleepActive
  const mode = options.mode ?? (autonomyWaking ? 'daydream' : 'dream')
  const forceRun = options.forceRun === true || triggerKind === 'manual' || autonomyWaking
  return { mode, forceRun }
}

export async function runCycle(options: DreamerOptions = {}): Promise<DreamerResult> {
  const result: DreamerResult = {
    success: false,
    dreamsGenerated: 0,
    memoriesCurated: 0,
    userCount: 0,
    errors: [],
  }

  try {
    throwIfAborted(options.signal)
    const triggerKind = taskTriggerKind()
    const triggerUsername = process.env.MH_TRIGGER_USERNAME?.trim() || undefined
    if (triggerUsername && options.username && triggerUsername !== options.username.trim()) {
      throw new Error('Dreamer username conflicts with the triggering user')
    }
    const requestedUsername = triggerUsername || options.username?.trim()
    const targetUser = getTargetUser(requestedUsername ? { username: requestedUsername } : undefined)
    if (!targetUser) throw new Error('No authenticated target user resolved for Dreamer')

    result.userCount = 1
    const config = options.config ?? loadSleepConfig(targetUser.username)
    const { mode, forceRun } = resolveDreamerRunMode(options, triggerKind, isSleepRuntimeActive())

    audit({
      level: 'info',
      category: 'action',
      event: 'dreamer_cycle_started',
      details: {
        mode: triggerKind === 'sleep-workflow'
          ? 'sleep-workflow'
          : mode === 'daydream'
            ? 'daydream'
            : forceRun
              ? 'manual'
              : 'direct',
        username: targetUser.username,
      },
      actor: 'dreamer',
    })

    const stats = await withUserContext(
      { userId: targetUser.userId, username: targetUser.username, role: targetUser.role },
      () => generateUserDreams(targetUser.username, {
        config,
        forceRun,
        mode,
        taskBrief: options.taskBrief,
        executionId: options.executionId,
        executionTimestamp: options.executionTimestamp,
        sleepSessionId: options.sleepSessionId,
        signal: options.signal,
      }),
    )
    result.dreamsGenerated = stats.dreamsGenerated
    result.memoriesCurated = stats.memoriesCurated
    result.success = true

    audit({
      level: 'info',
      category: 'action',
      event: 'dreamer_cycle_completed',
      details: {
        totalDreams: result.dreamsGenerated,
        totalMemories: result.memoriesCurated,
        skippedReason: stats.skippedReason,
        username: targetUser.username,
      },
      actor: 'dreamer',
    })
  } catch (error) {
    const message = (error as Error).message
    result.errors.push(message)
    audit({
      level: 'error',
      category: 'action',
      event: 'dreamer_cycle_failed',
      details: { error: message },
      actor: 'dreamer',
    })
  }

  return result
}

export async function run(ctx: AgentContext, input: AgentInput): Promise<AgentResult> {
  const startTime = Date.now()
  try {
    const args = parseDreamerArgs(input.args || [], {})
    const optionKeys = Object.keys(input.options || {})
    const allowedOptions = new Set(['forceRun', 'executionId', 'executionTimestamp'])
    const unknownOption = optionKeys.find(key => !allowedOptions.has(key))
    if (unknownOption) throw new Error(`Unknown Dreamer runtime option: ${unknownOption}`)
    if (input.options?.forceRun !== undefined && typeof input.options.forceRun !== 'boolean') {
      throw new Error('Dreamer forceRun option must be boolean')
    }
    if (input.options?.executionId !== undefined && typeof input.options.executionId !== 'string') {
      throw new Error('Dreamer executionId option must be a string')
    }
    if (input.options?.executionTimestamp !== undefined && typeof input.options.executionTimestamp !== 'string') {
      throw new Error('Dreamer executionTimestamp option must be a string')
    }

    const result = await runCycle({
      forceRun: args.forceRun === true || input.options?.forceRun === true,
      username: ctx.username,
      executionId: typeof input.options?.executionId === 'string'
        ? input.options.executionId
        : args.executionId,
      executionTimestamp: typeof input.options?.executionTimestamp === 'string'
        ? input.options.executionTimestamp
        : args.executionTimestamp,
      signal: ctx.signal,
    })
    return {
      success: result.success,
      data: result,
      error: result.errors.length > 0 ? result.errors.join('; ') : undefined,
      duration: Date.now() - startTime,
      itemsProcessed: result.dreamsGenerated,
    }
  } catch (error) {
    return {
      success: false,
      error: (error as Error).message,
      duration: Date.now() - startTime,
    }
  }
}
