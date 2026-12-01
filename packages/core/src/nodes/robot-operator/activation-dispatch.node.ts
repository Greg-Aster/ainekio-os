import { randomUUID } from 'node:crypto'
import { defineNode } from '../types.js'
import { selectActivatedOperations, type ActivationAssessment } from '../../active-operator/activation.js'
import type { RobotAutonomyTaskDescriptor } from './autonomy-task-options.js'
import type { TaskInput } from '../../queue/types.js'
import { getTriggerConfigService } from '../../queue/trigger-config-service.js'
import { buildDesireAgentTaskInput } from '../../queue/work-submission.js'
import { getOperatorMode } from '../../active-operator/mode-controller.js'
import {
  sanitizeEnvironmentBridgeObservation,
  type EnvironmentObservation,
  type EnvironmentVisualFrame,
} from '../../environment-interface/index.js'
import { parseRobotObserverCycle, type RobotObserverCycleMetadata } from '../../robot-operator.js'

export const activeOperatorDispatchNode = defineNode({
  id: 'active_operator_dispatch', name: 'Request Activated Operations', category: 'operator',
  inputs: [
    { name: 'selectedContext', type: 'object', optional: true, description: 'Attributed context already selected and read for the originating assessment.' },
    { name: 'assessment', type: 'object' }, { name: 'availableTasks', type: 'array' },
    { name: 'observation', type: 'object', optional: true },
    { name: 'robotObserver', type: 'object', optional: true },
    { name: 'frames', type: 'array', optional: true },
    { name: 'currentVisualEvidence', type: 'boolean', optional: true },
    { name: 'observationCurrent', type: 'boolean', optional: true },
  ],
  outputs: [{ name: 'requests', type: 'array' }, { name: 'innerEntries', type: 'array' }, { name: 'inactiveReason', type: 'string', optional: true }],
  properties: {}, propertySchemas: {},
  description: 'Stages selected operations through the existing Work Coordinator. Their results remain independent of the next activation assessment.',
  async execute(inputs, context) {
    if (!inputs.assessment) {
      return { requests: [], innerEntries: [], inactiveReason: 'No active assessment' }
    }
    const assessment = inputs.assessment as ActivationAssessment
    const tasks = inputs.availableTasks as RobotAutonomyTaskDescriptor[]
    const requests: TaskInput[] = []
    const innerEntries: any[] = []
    // Mode transitions remain owned by Mode Controller, including Reactive admission.
    const selected = selectActivatedOperations(assessment.updates, getOperatorMode())
    for (const [index, update] of selected.entries()) {
      const task = tasks.find(candidate => candidate.id === update.operationId)!
      const config = getTriggerConfigService().load(false).config.agents[task.id]
      const cycleId = `${assessment.executionId}:${index}`
      const observationSummary = JSON.stringify({ sessionId: inputs.observation?.sessionId ?? null,
        sourceObservationAt: inputs.observation?.timestamp ?? null })
      const plannerDecision = { instruction: update.instruction, reason: update.reason,
        observed: observationSummary, decidedAt: assessment.assessedAt }
      if (update.target?.kind === 'desire') {
        requests.push({ ...buildDesireAgentTaskInput({ operation: update.target.operation,
          desireId: update.target.desireId, username: context.username!, source: 'autonomy',
          reason: update.reason, correlationId: cycleId, idempotencyKey: `active-operator:${cycleId}`,
          metadata: { producer: 'robot-autonomy-controller', selectedAgent: task.id,
            decisionInstruction: update.instruction, decisionReason: update.reason, activation: update.activation },
        }), executionScope: 'independent', cognitiveMode: 'environment' })
        innerEntries.push({ role: 'reflection', timestamp: assessment.assessedAt,
          content: `Intention: ${update.instruction}\n\nReason: ${update.reason}`,
          meta: { source: 'autonomy', dialogueSource: 'robot-autonomy-controller', executionId: assessment.executionId,
            cycleId, operationId: task.id, target: update.target, plannerDecision } })
        continue
      }
      let input: TaskInput['input'] = {
        agentId: task.id, args: [], triggeredBy: 'robot-autonomy-controller', usesLLM: true, cycleId,
        sessionId: inputs.observation?.sessionId,
        plannerDecision,
        graphContext: { taskBrief: JSON.stringify(plannerDecision) },
      }
      let innerEntry: any
      if (task.kind === 'environment-executor') {
        const rawObs = inputs.observation && typeof inputs.observation === 'object'
          ? inputs.observation as EnvironmentObservation
          : undefined
        const obsSessionId = typeof rawObs?.sessionId === 'string' && rawObs.sessionId.trim()
          ? rawObs.sessionId.trim()
          : undefined
        const username = typeof context.username === 'string' ? context.username.trim() : ''
        if (!username || username === 'system') throw new Error('Active Operator intention could not be prepared: missing_user_owner')
        const graph = typeof context.robotOperatorEnvironmentGraph === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(context.robotOperatorEnvironmentGraph.trim())
          ? context.robotOperatorEnvironmentGraph.trim()
          : 'environment'
        const parsedObserver = parseRobotObserverCycle({ ...inputs.robotObserver, cycleId })
        const cycle: RobotObserverCycleMetadata = parsedObserver
          ? { ...parsedObserver, graph }
          : { cycleId: cycleId || `robot-operator-${randomUUID()}`, step: 1, triggerSource: 'autonomy', graph, requestedBy: 'robot-autonomy-controller' }
        const frames = inputs.frames as EnvironmentVisualFrame[] | undefined
        const nextObservation: EnvironmentObservation | undefined = rawObs && obsSessionId
          ? sanitizeEnvironmentBridgeObservation({
              ...rawObs,
              ...(frames ? { visual: frames.at(-1), visuals: frames } : {}),
              feedback: rawObs.feedback ?? [],
              metadata: { ...(rawObs.metadata ?? {}), correlationId: cycle.cycleId },
            })
          : undefined
        const robotOperatorContext: Record<string, unknown> = {
          robotObserver: cycle,
          ...(rawObs?.timestamp ? { sourceObservationAt: rawObs.timestamp } : {}),
          currentVisualEvidence: inputs.currentVisualEvidence === true,
          ...(obsSessionId ? { sessionId: obsSessionId } : {}),
          plannerDecision,
          ...(inputs.selectedContext ? { selectedContext: inputs.selectedContext } : {}),
        }
        input = {
          ...input,
          sessionId: obsSessionId,
          graph,
          ...(nextObservation ? { observation: nextObservation } : {}),
          observationCurrent: Boolean(nextObservation) && inputs.observationCurrent === true,
          robotOperatorContext,
        }
        innerEntry = {
          role: 'reflection',
          content: `Intention: ${update.instruction}\n\nReason: ${update.reason}`,
          timestamp: assessment.assessedAt,
          meta: {
            source: 'autonomy',
            dialogueSource: cycle.requestedBy,
            tags: ['autonomy', 'autonomy-intention', 'inner', cycle.requestedBy],
            agentId: cycle.requestedBy,
            triggerSource: cycle.triggerSource,
            cognitiveMode: context.cognitiveMode ?? 'environment',
            ...(obsSessionId ? { sessionId: obsSessionId } : {}),
            executionId: context.graphExecution?.executionId ?? assessment.executionId,
            correlationId: cycle.cycleId,
            cycleId: cycle.cycleId,
            step: cycle.step,
            targetGraph: graph,
            ...(rawObs?.timestamp ? { sourceObservationAt: rawObs.timestamp } : {}),
            plannerDecision,
          },
        }
      } else {
        innerEntry = { role: 'reflection', timestamp: assessment.assessedAt,
          content: `Operation: ${task.name}\n\nIntention: ${update.instruction}\n\nReason: ${update.reason}`,
          meta: { source: 'autonomy', dialogueSource: 'robot-autonomy-controller', agentId: 'robot-autonomy-controller',
            executionId: assessment.executionId, cycleId, operationId: task.id, activation: update.activation,
            tags: ['autonomy', 'autonomy-intention', 'inner'], plannerDecision } }
      }
      if (update.target?.kind === 'execution') {
        const targetExecutionId = update.target.executionId
        const liveTargets = context.graphExecution?.activeExecutions?.() as Array<{ executionId: string; canSteer?: boolean }> | undefined
        const matchedTarget = liveTargets?.find(item => item.executionId === targetExecutionId)
        if (!liveTargets || (matchedTarget && matchedTarget.canSteer !== false)) {
          context.graphExecution!.dispatch({ kind: 'execution_event', payload: {
            executionId: targetExecutionId, kind: 'autonomy_trigger',
            context: { userMessage: null, conversationInput: null, userMessageEntry: null,
              sessionId: context.sessionId ?? null, memoryTimestamp: assessment.assessedAt,
              ttsGeneration: null, idempotencyKey: null, replyToQuestionId: null, replyToContent: null,
              replyToDesireId: null, replyToDesireTitle: null, desireContext: null,
              environmentObservation: input.observation ?? null,
              environmentObservationCurrent: input.observationCurrent === true,
              robotOperatorContext: input.robotOperatorContext },
          } })
          innerEntries.push(innerEntry)
          continue
        }
      }
      requests.push({ type: task.taskType as TaskInput['type'], handler: task.handler,
        executionScope: 'independent', source: 'autonomy', priority: task.priority, username: context.username!, cognitiveMode: 'environment',
        resource: config?.resource, input, correlationId: cycleId,
        idempotencyKey: `active-operator:${cycleId}`, maxAttempts: Math.max(1, (config?.maxRetries ?? 0) + 1),
        metadata: { producer: 'robot-autonomy-controller', selectedAgent: task.id,
          decisionInstruction: update.instruction, decisionReason: update.reason, activation: update.activation } })
      innerEntries.push(innerEntry)
    }
    for (const request of requests) context.graphExecution!.dispatch({ kind: 'coordinator_work', payload: request })
    return { requests, innerEntries }
  },
})
