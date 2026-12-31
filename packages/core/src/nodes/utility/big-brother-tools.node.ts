import { getUserContext } from '../../storage/context.js'
import { graphContextSnapshot } from '../../durable-execution/graph-contract.js'
import {
  systemCodeReviewAuthorization,
  verifyAndHarvestWorktreeRepair,
  withDisposableCodeReviewWorktree,
  type CodeReviewVerificationGate,
} from '../../help-tickets/code-review.js'
import { ROOT } from '../../storage/path-builder.js'
import { getUserByUsername, listUsers } from '../../auth/users.js'
import { defineNode } from '../types.js'
import { executeBigBrotherTool } from '../../terminal/client.js'
import { bigBrotherToolRequestSchema, bigBrotherToolExecutionSchema } from './big-brother-tools.schema.js'

function requireAuthenticatedToolUsername(context: Record<string, any>): string {
  const alsUser = getUserContext()
  const fromContext = typeof context.username === 'string' ? context.username.trim() : ''
  const username = fromContext || alsUser?.username?.trim() || ''
  if (!username || username === 'guest' || username === 'anonymous') {
    throw new Error('Big Brother tool execution requires an authenticated owner user')
  }
  if (alsUser && alsUser.username && alsUser.username !== 'anonymous' && alsUser.role !== 'owner') {
    throw new Error('Big Brother tool execution requires owner role')
  }
  const registered = getUserByUsername(username)
  if (registered) {
    if (registered.role !== 'owner') {
      throw new Error('Big Brother tool execution requires owner role')
    }
    return registered.username
  }
  // Allow isolated test fixtures with no users.json only when ALS explicitly attests owner role for this username.
  if (listUsers().length === 0 && alsUser && alsUser.username === username && alsUser.role === 'owner') {
    return username
  }
  throw new Error('Big Brother tool execution requires an authenticated owner user')
}

function explicitOptionOverrides(
  defaults: Record<string, any>,
  properties?: Record<string, any>,
): Record<string, any> {
  const overrides: Record<string, any> = {}
  for (const [key, value] of Object.entries(properties || {})) {
    if (value === undefined) continue
    if (!Object.hasOwn(defaults, key) || defaults[key] !== value) {
      overrides[key] = value
    }
  }
  return overrides
}

function definedEntries(record?: Record<string, any>): Record<string, any> {
  const result: Record<string, any> = {}
  for (const [key, value] of Object.entries(record || {})) {
    if (value !== undefined) result[key] = value
  }
  return result
}

/**
 * Snapshot parent graph context for an independent `big_brother_escalation` child
 * execution while stripping parent-turn-scoped delivery identity (`idempotencyKey`,
 * `memoryTimestamp`, `pendingInstructionTurns`, `userMessage*`) so each child
 * workflow owns its own conversation/memory identity and links back via `inReplyTo`.
 */
export function buildBigBrotherChildGraphContext(parentContext: Record<string, any>): {
  graphContext: Record<string, any>
  inReplyTo?: string
} {
  const userEntryMeta = parentContext?.userMessageEntry?.role === 'user'
    && parentContext.userMessageEntry?.meta
    && typeof parentContext.userMessageEntry.meta === 'object'
    ? (parentContext.userMessageEntry.meta as Record<string, unknown>)
    : undefined
  const explicitUserEntryKey = typeof userEntryMeta?.idempotencyKey === 'string'
    ? userEntryMeta.idempotencyKey.trim()
    : ''
  const parentTurnKey = typeof parentContext?.idempotencyKey === 'string'
    ? parentContext.idempotencyKey.trim()
    : ''
  const hasParentUserMessage = typeof parentContext?.userMessage === 'string'
    && parentContext.userMessage.trim().length > 0
  const inReplyTo = explicitUserEntryKey
    || (parentTurnKey && hasParentUserMessage ? `${parentTurnKey}:user` : '')
    || undefined

  const snapshot = graphContextSnapshot({
    ...parentContext,
    graphExecution: undefined,
    idempotencyKey: undefined,
    memoryTimestamp: undefined,
    pendingInstructionTurns: undefined,
    userMessage: undefined,
    userMessageEntry: undefined,
    environmentConversationResponse: undefined,
    environmentConversationMetadata: undefined,
    environmentConversationSpeak: undefined,
  })
  return {
    graphContext: snapshot,
    ...(inReplyTo ? { inReplyTo } : {}),
  }
}

export const bigBrotherToolRequestNode = defineNode({
  ...bigBrotherToolRequestSchema,
  async execute(inputs, context, properties) {
    context.abortSignal?.throwIfAborted()
    const username = requireAuthenticatedToolUsername(context)
    if (!context.graphExecution) {
      throw new Error('Big Brother tool request requires durable graph execution context')
    }
    const { loadGraphForMode } = await import('../../graph/graph-streaming.js')
    const loaded = await loadGraphForMode('big-brother-tool', username)
    context.abortSignal?.throwIfAborted()
    const requestedAt = new Date().toISOString()
    const options = explicitOptionOverrides(bigBrotherToolRequestSchema.properties, properties)
    if (inputs.selectedContext?.readOnly === true && options.access === undefined) {
      options.access = 'read-only'
    }
    const childContext = buildBigBrotherChildGraphContext(context)
    const effect = context.graphExecution.dispatch({ kind: 'coordinator_work', payload: {
      type: 'big_brother_escalation', handler: 'environment.tools', resource: 'big-brother-tools',
      executionScope: 'independent', source: 'environment', username, maxAttempts: 1,
      input: { request: inputs.request, selectedContext: inputs.selectedContext,
        responseContext: inputs.responseContext ?? { currentInstruction: inputs.request }, requestedAt,
        ...(childContext.inReplyTo ? { inReplyTo: childContext.inReplyTo } : {}),
        options, graph: loaded.graph,
        graphContext: childContext.graphContext },
    } })
    return { toolWork: { effectId: effect.effectId, state: 'submitted', requestedAt, request: inputs.request } }
  },
})

export const bigBrotherToolExecutionNode = defineNode({
  ...bigBrotherToolExecutionSchema,
  async execute(inputs, context, properties) {
    context.abortSignal?.throwIfAborted()
    const username = requireAuthenticatedToolUsername(context)
    const executionId = context.graphExecution?.executionId
    if (!context.environmentToolWork && !executionId) {
      throw new Error('Big Brother tool execution requires environmentToolWork or durable graph execution context')
    }
    const nodeOptions = definedEntries(properties)
    const workOptions = definedEntries(context.environmentToolWork?.options)
    const mergedOptions = {
      ...bigBrotherToolExecutionSchema.properties,
      ...nodeOptions,
      ...workOptions,
    }
    const work = context.environmentToolWork
      ? { ...context.environmentToolWork, options: mergedOptions }
      : {
          request: inputs.request,
          selectedContext: inputs.selectedContext,
          responseContext: inputs.selectedContext,
          options: mergedOptions,
          taskId: executionId!,
          requestedAt: new Date().toISOString(),
        }
    if (context.codeReview && (typeof work.request !== 'string' || !work.request.trim())) {
      return {
        request: '',
        selectedContext: work.responseContext,
        toolWork: {
          taskId: work.taskId,
          effectId: work.effectId,
          request: '',
          requestedAt: work.requestedAt,
          completedAt: new Date().toISOString(),
          state: 'failed',
          result: '',
          error: 'Code review planner returned no investigation request',
        },
      }
    }
    const codeReviewExecutionId = context.codeReview
      ? (context.codeReview.reviewExecutionId || executionId)
      : undefined
    if (context.codeReview && !codeReviewExecutionId) {
      throw new Error('Code review tool execution requires reviewExecutionId or durable graph execution context')
    }
    const access = (
      work.selectedContext?.readOnly === true
      || work.options?.access === 'read-only'
      || work.access === 'read-only'
    ) ? 'read-only' as const : undefined
    const reviewAuth = context.codeReview ? systemCodeReviewAuthorization(username) : undefined
    const allowSourceChanges = Boolean(
      context.codeReview
      && reviewAuth?.canRepair
      && context.codeReview.allowSourceChanges !== false
      && access !== 'read-only',
    )
    let result
    try {
      const cliProvider = (work.options?.provider === 'claude-code'
        || work.options?.provider === 'codex'
        || work.options?.provider === 'gemini'
        || work.options?.provider === 'qwen-code')
        ? work.options.provider
        : undefined
      const runTerminalTool = (worktreePath?: string) => {
        const selectedContext = worktreePath
          ? {
              ...(work.selectedContext && typeof work.selectedContext === 'object' ? work.selectedContext : {}),
              workingDirectory: worktreePath,
            }
          : work.selectedContext
        return executeBigBrotherTool({ prompt: work.options.prompt, model: work.options.model || undefined,
          ...(cliProvider ? { provider: cliProvider } : {}),
          reasoning: work.options.reasoning, username, toolTaskId: work.taskId,
          ...(access ? { access } : {}),
          ...(context.codeReview ? { codeReview: { executionId: codeReviewExecutionId!,
            issueIds: context.codeReview.issueIds } } : {}),
          data: {
            request: work.request,
            selectedContext,
            ...(worktreePath ? { workingDirectory: worktreePath } : {}),
          },
          source: { taskId: work.taskId, effectId: work.effectId, requestedAt: work.requestedAt,
            originalRequest: work.request, sessionId: context.sessionId } }, context.abortSignal)
      }

      if (allowSourceChanges) {
        result = await withDisposableCodeReviewWorktree(ROOT, codeReviewExecutionId!, async worktreePath => {
          const toolResult = await runTerminalTool(worktreePath)
          if (!toolResult.success) {
            return toolResult
          }
          const verification = await verifyAndHarvestWorktreeRepair({
            repoRoot: ROOT,
            worktreePath,
            executionId: codeReviewExecutionId!,
            username,
            issueIds: context.codeReview.issueIds,
            request: work.request,
            agentOutput: toolResult.output,
            provider: typeof toolResult.metadata?.provider === 'string' ? toolResult.metadata.provider : cliProvider,
            model: work.options.model || undefined,
            verificationGates: Array.isArray(context.codeReview.verificationGates)
              ? context.codeReview.verificationGates as CodeReviewVerificationGate[]
              : undefined,
            signal: context.abortSignal,
          })
          const metadata: Record<string, unknown> = {
            ...(toolResult.metadata ?? {}),
            repairVerification: verification,
          }
          if (verification.rejected) {
            return {
              ...toolResult,
              success: false,
              error: verification.rejectionReason || 'Code review repair rejected by verification gate',
              metadata,
            }
          }
          return {
            ...toolResult,
            metadata,
          }
        })
      } else {
        result = await runTerminalTool()
      }
    } catch (error) {
      context.abortSignal?.throwIfAborted()
      // A failed provider remains explicit evidence for the return workflow.
      result = { success: false, output: '', error: error instanceof Error ? error.message : String(error) }
    }
    context.abortSignal?.throwIfAborted()
    const inReplyTo = typeof work.inReplyTo === 'string' && work.inReplyTo.trim()
      ? work.inReplyTo.trim()
      : undefined
    return { request: work.request, selectedContext: work.responseContext,
      toolWork: { taskId: work.taskId, effectId: work.effectId,
        ...(inReplyTo ? { inReplyTo } : {}),
        request: work.request,
        requestedAt: work.requestedAt, completedAt: new Date().toISOString(),
        state: result.success ? 'completed' : 'failed', result: result.output, error: result.error,
        repairAuthorization: result.metadata?.repairAuthorization,
        ...(result.metadata?.repairVerification ? { repairVerification: result.metadata.repairVerification } : {}) } }
  },
})
