import type { UnifiedQueueManager } from '../queue/unified-queue-manager.js'
import { submitCoordinatorWork } from '../queue/work-submission.js'
import type { QueuedTask, TaskInput } from '../queue/types.js'
import type { ExecutionStore } from './store.js'
import { ExecutionBusyError, ExecutionConflictError, ExecutionDeliveryError } from './types.js'
import { saveRobotStatus, type RobotStatusSituation, type RobotStatusSourceFacts } from '../robot/robot-status.js'
import type { DispatchRecord } from './types.js'
import { queueTTS, getTTSQueueState, TTS_DELIVERY_MAX_AGE_MS } from '../tts/delivery-queue.js'
import { getSpeechOutputSettings } from '../tts/robot-speech.js'
import {
  attachConversationBufferImages,
  writeBufferEntry,
  type CameraObservationAttachment,
  type CanonicalBufferMode,
  type ConversationMessage,
} from '../buffers/conversation-buffer.js'
import { getAuthenticatedRuntimeId, getCurrentlyActiveUser } from '../auth/sessions.js'
import { eventBus } from '../infrastructure/event-bus/client.js'
import { getEnvironmentTextStreamSink } from './runtime-hooks.js'

/** The same admission contract is used by relay and by an early accepting worker. */
export function executionWorkInput(store: ExecutionStore, effect: DispatchRecord): TaskInput {
  const execution = store.get(effect.executionId)
  const input: TaskInput = effect.kind === 'graph_resume' ? {
    type: 'generic', handler: 'graph.resume', resource: `execution:${effect.executionId}`,
    source: 'system',
    input: effect.payload as Record<string, unknown>, username: store.get(effect.executionId).username,
    metadata: { producer: 'durable-execution' },
  } : effect.payload as TaskInput
  return {
    ...input, priority: input.priority ?? execution.priority, username: execution.username, correlationId: effect.executionId,
    durable: { executionId: effect.executionId, effectId: effect.effectId,
      ...(input.executionScope ? { scope: input.executionScope } : {}),
      originRuntimeId: execution.originRuntimeId,
      recovery: input.executionScope === 'independent' || input.type === 'environment_command' || input.handler?.startsWith('agent.') ? 'reconcile' : 'resume' },
  }
}

/** Reconcile terminal execution intent with the Coordinator's actual admission receipt. */
export function reconcileTerminatedExecutionWork(store: ExecutionStore, executionId: string,
  manager: UnifiedQueueManager): QueuedTask[] {
  if (!['failed', 'cancelled'].includes(store.get(executionId).status)) return []
  const cancelled: QueuedTask[] = []
  for (const effect of store.dispatches(executionId).filter(effect =>
    effect.kind === 'coordinator_work' && ['pending', 'admitted', 'cancelled'].includes(effect.status))) {
    if (effect.status === 'cancelled' && effect.workItemId
      && ['terminal', 'undispatched', 'not-sent'].some(suffix =>
        store.findEvent(executionId, `work:${effect.workItemId}:${suffix}`))) continue
    // Enqueue may have committed before its acknowledgement. The admission
    // owner alone can establish that the command never started.
    const receipt = manager.cancelAdmission(executionWorkInput(store, effect), 'Parent execution ended before work started')
    if (!effect.workItemId) store.acknowledgeAdmission(effect.effectId, receipt.id)
    if (receipt.state === 'cancelled' && !receipt.startedAt && !receipt.bodyLease) {
      store.confirmUndispatched(effect.effectId, receipt)
      cancelled.push(receipt)
    }
  }
  return cancelled
}

/** SQLite commits intent first; the Coordinator durably deduplicates admission before we attach its receipt. */
export async function relayExecutionOutbox(
  store: ExecutionStore,
  executionId: string,
  enqueue: (input: TaskInput) => Promise<QueuedTask> = submitCoordinatorWork,
  stillActive: () => boolean = () => true,
): Promise<void> {
  const execution = store.get(executionId)
  for (const pending of store.pendingDispatches(executionId)) {
    const input = pending.kind === 'execution_event'
      ? pending.payload as { executionId: string; kind: string } : undefined
    // Load the registry only for steering, before checking current admission.
    // Cancellation does not resume a graph and remains independent of versions.
    const resolveInputGraph = input?.kind === 'user_steering' || input?.kind === 'autonomy_trigger'
      ? (await import('./graph-contract.js')).resolveExecutionGraph : undefined
    if (!stillActive()) return
    const runtimeId = getAuthenticatedRuntimeId()
    if (runtimeId && execution.originRuntimeId !== runtimeId) {
      const user = getCurrentlyActiveUser()
      if (!user || user.role === 'guest' || user.username !== execution.username) return
    }
    const effect = store.dispatch(pending.effectId)
    if (effect.status !== 'pending') continue
    store.assertDispatchable(effect.effectId)
    if (input) {
      const target = input.executionId
      try {
        if (!store.find(target)) {
          throw new ExecutionConflictError(`Target execution ${target} no longer exists`)
        }
        // The graph may have changed since the intent model saw its availability.
        resolveInputGraph?.(store, target)
        store.deliverExecutionInput(effect.effectId)
      } catch (error) {
        if (error instanceof ExecutionConflictError && !(error instanceof ExecutionBusyError)) {
          store.rejectExecutionInput(effect.effectId, error.message)
          continue
        }
        throw error
      }
      await relayExecutionOutbox(store, target, enqueue, stillActive)
      continue
    }
    if (effect.kind === 'robot_status') {
      const projection = effect.payload as { situation: RobotStatusSituation; sources: RobotStatusSourceFacts }
      saveRobotStatus(store.get(executionId).username, projection.situation, {
        ...projection.sources, projection: { executionId, effectId: effect.effectId },
      })
      store.completeProjection(effect.effectId)
      continue
    }
    if (effect.kind === 'local_tts') {
      const request = effect.payload as { text: string; mode: 'conversation' | 'inner'; source: string; generation?: number; createdAt: number }
      const username = store.get(executionId).username
      if (getSpeechOutputSettings(username).speechDisabled) {
        store.completeProjection(effect.effectId)
        continue
      }
      const item = queueTTS(username, request.text, request.mode, request.source, request.generation,
        { id: effect.effectId, createdAt: request.createdAt })
      const superseded = request.generation !== undefined && request.generation !== getTTSQueueState(username).generation
      if (!item && !superseded && Date.now() - request.createdAt <= TTS_DELIVERY_MAX_AGE_MS) throw new ExecutionDeliveryError('Local speech delivery is awaiting queue capacity')
      store.completeProjection(effect.effectId)
      continue
    }
    if (effect.kind === 'buffer_entry') {
      const request = effect.payload as { mode: CanonicalBufferMode; message: ConversationMessage }
      if (!await writeBufferEntry(store.get(executionId).username, request.mode, request.message)) {
        throw new ExecutionDeliveryError('Buffer admission was rejected')
      }
      store.completeProjection(effect.effectId)
      continue
    }
    if (effect.kind === 'conversation_feed') {
      const request = effect.payload as { content: string; timestamp: number; cognitiveMode?: string; idempotencyKey?: string }
      const idempotencyKey = typeof request.idempotencyKey === 'string' && request.idempotencyKey.trim()
        ? request.idempotencyKey.trim()
        : effect.effectId
      eventBus.emit('graph', 'conversation.feed', {
        username: execution.username,
        message: { role: 'assistant', content: request.content, timestamp: request.timestamp,
          meta: { liveConversation: true, idempotencyKey,
            executionId, source: 'stream_writer',
            ...(request.cognitiveMode ? { cognitiveMode: request.cognitiveMode } : {}) } },
      }, { requestId: executionId })
      // This is admission to the existing live event transport, not a browser
      // acknowledgement. Conversation history and memory are deliberately untouched.
      store.completeProjection(effect.effectId)
      continue
    }
    if (effect.kind === 'conversation_image') {
      const request = effect.payload as {
        mode?: CanonicalBufferMode
        idempotencyKey: string
        content?: string
        timestamp?: number
        cognitiveMode?: string
        cameraObservations: CameraObservationAttachment[]
      }
      const mode: CanonicalBufferMode = request.mode ?? 'conversation'
      const observations = (Array.isArray(request.cameraObservations) ? request.cameraObservations : [])
        .map(obs => ({ ...obs, executionId: obs.executionId || executionId }))
      if (!await attachConversationBufferImages(execution.username, mode, request.idempotencyKey, executionId, observations)) {
        throw new ExecutionDeliveryError('Conversation image attachment was rejected')
      }
      if (mode === 'conversation' && observations.length > 0 && request.idempotencyKey) {
        eventBus.emit('graph', 'conversation.feed', {
          username: execution.username,
          message: {
            role: 'assistant',
            ...(typeof request.content === 'string' && request.content ? { content: request.content } : {}),
            timestamp: request.timestamp ?? Date.now(),
            meta: {
              liveConversation: true,
              idempotencyKey: request.idempotencyKey.trim(),
              executionId,
              source: 'image_output',
              cameraObservations: observations,
              ...(request.cognitiveMode ? { cognitiveMode: request.cognitiveMode } : {}),
            },
          },
        }, { requestId: executionId })
      }
      store.completeProjection(effect.effectId)
      continue
    }
    if (effect.kind === 'environment_text_stream') {
      const sink = getEnvironmentTextStreamSink()
      if (!sink) {
        throw new ExecutionDeliveryError('Environment text stream sink is not registered')
      }
      const request = effect.payload as {
        sessionId?: string
        text: string
        role?: 'assistant' | 'user' | 'system'
        source?: string
        cognitiveMode?: string
        timestamp?: string
      }
      sink({
        ...request,
        id: effect.effectId,
        executionId,
      })
      store.completeProjection(effect.effectId)
      continue
    }
    if (!['coordinator_work', 'graph_resume'].includes(effect.kind)) throw new Error(`No dispatch owner for ${effect.kind}`)
    let task: QueuedTask
    try { task = await enqueue(executionWorkInput(store, effect)) } catch (error) { throw new ExecutionDeliveryError(error) }
    store.acknowledgeAdmission(effect.effectId, task.id)
  }
}
