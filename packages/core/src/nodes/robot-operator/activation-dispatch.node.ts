import { randomUUID } from 'node:crypto'
import { defineNode } from '../types.js'
import { selectActivatedOperations, type ActivationAssessment } from '../../active-operator/activation.js'
import {
  buildSalienceDecisionTrace,
  collectInFlightAutonomyOperations,
  isAutonomyAgentInFlight,
  type SalienceGovernorRecommendation,
} from '../../active-operator/governor.js'
import { loadConfig as loadActiveOperatorConfig } from '../../active-operator/state-persister.js'
import type { RobotAutonomyTaskDescriptor } from './autonomy-task-options.js'
import type { TaskInput } from '../../queue/types.js'
import { getTriggerConfigService } from '../../queue/trigger-config-service.js'
import { buildDesireAgentTaskInput } from '../../queue/work-submission.js'
import { getOperatorMode } from '../../active-operator/mode-controller.js'
import { sanitizeEnvironmentBridgeObservation } from '../../environment-interface/store.js'
import type {
  EnvironmentObservation,
  EnvironmentVisualFrame,
} from '../../environment-interface/types.js'
import { parseRobotObserverCycle, type RobotObserverCycleMetadata } from '../../robot/robot-operator.js'

const TELEMETRY_REASON_RE = /^(?:SubconsciousCore\b|Salience Governor\b|Cue-recalled desire\b)|(?:\bconf=\d|\bEVC=\d|\bdrive=[a-z_]+|\bid=desire-|\bstatus=[a-z_]+|\b\d+(?:\.\d+)?%\s*resonance\b)/i

export function stripInlineAutonomyTelemetry(text: string): string {
  return text
    .replace(/\s*\((?:[^)]*\b(?:id|status|conf|EVC|drive)=[^)]*)\)/gi, '')
    .replace(/\s+triggered by Cue resonance\s*\([^)]*\)\s*via\s+([^.;,]+)/gi, ' after noticing $1')
    .replace(/\s+triggered by (?:scene|memory|dialogue|cue):([^\s.;,]+)/gi, ' after noticing $1')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;!?])/g, '$1')
    .trim()
}

export function formatAutonomyDispatchSummary(params: {
  instruction: string
  reason?: string | null
}): string {
  const cleanInstruction = stripInlineAutonomyTelemetry(params.instruction || '')
  const rawReason = typeof params.reason === 'string' ? params.reason.trim() : ''
  if (!rawReason || TELEMETRY_REASON_RE.test(rawReason)) {
    return cleanInstruction
  }
  const cleanReason = stripInlineAutonomyTelemetry(rawReason)
  if (!cleanReason || cleanInstruction.toLowerCase().includes(cleanReason.toLowerCase())) {
    return cleanInstruction
  }
  const withPeriod = /[.!?]$/.test(cleanInstruction) ? cleanInstruction : `${cleanInstruction}.`
  return `${withPeriod} ${cleanReason}`.trim()
}

export const activeOperatorDispatchNode = defineNode({
  id: 'active_operator_dispatch', name: 'Request Activated Operations', category: 'operator',
  inputs: [
    { name: 'selectedContext', type: 'object', optional: true, description: 'Attributed context already selected and read for the originating assessment.' },
    { name: 'activationState', type: 'object', optional: true, description: 'Task catalog activation state carrying Salience Governor recommendation for audit/provenance.' },
    { name: 'salience', type: 'object', optional: true, description: 'Authoritative Salience Governor recommendation emitted by salience_governor.' },
    { name: 'assessment', type: 'object' }, { name: 'availableTasks', type: 'array' },
    { name: 'activeDesires', type: 'array', optional: true, description: 'Active and nascent desires forwarded into embodied autonomy context.' },
    { name: 'observation', type: 'object', optional: true },
    { name: 'robotObserver', type: 'object', optional: true },
    { name: 'frames', type: 'array', optional: true },
    { name: 'currentVisualEvidence', type: 'boolean', optional: true },
    { name: 'observationCurrent', type: 'boolean', optional: true },
  ],
  outputs: [
    { name: 'requests', type: 'array' },
    { name: 'systemEvents', type: 'array' },
    { name: 'inactiveReason', type: 'string', optional: true },
    { name: 'salienceTrace', type: 'object', optional: true },
  ],
  properties: {}, propertySchemas: {},
  description: 'Stages selected operations through the existing Work Coordinator. Their results remain independent of the next activation assessment.',
  async execute(inputs, context) {
    if (!inputs.assessment) {
      return { requests: [], systemEvents: [], inactiveReason: 'No active assessment' }
    }
    const assessment = inputs.assessment as ActivationAssessment
    const tasks = Array.isArray(inputs.availableTasks) ? inputs.availableTasks as RobotAutonomyTaskDescriptor[] : []
    const requests: TaskInput[] = []
    const systemEvents: any[] = []
    // Mode transitions remain owned by Mode Controller, including Reactive admission.
    const currentMode = getOperatorMode()
    const rawSelected = selectActivatedOperations(assessment.updates, currentMode)
    const proposalFromCtx = (
      context.robotOperatorContext
      && typeof context.robotOperatorContext === 'object'
      && (context.robotOperatorContext as any).salienceProposal
      && typeof (context.robotOperatorContext as any).salienceProposal === 'object'
      && (context.robotOperatorContext as any).salienceProposal.action
    )
      ? ((context.robotOperatorContext as any).salienceProposal as SalienceGovernorRecommendation)
      : undefined
    const salienceRec = (
      (inputs.salience && typeof inputs.salience === 'object' && (inputs.salience as any).action
        ? (inputs.salience as SalienceGovernorRecommendation)
        : undefined)
      ?? proposalFromCtx
      ?? (inputs.activationState
        && typeof inputs.activationState === 'object'
        && (inputs.activationState as any).governor?.salience)
    ) as SalienceGovernorRecommendation | undefined
    const shadowMode = loadActiveOperatorConfig().salienceShadowMode === true
    const subconsciousSituation = salienceRec?.subconsciousSituation ?? proposalFromCtx?.subconsciousSituation ?? undefined
    const resumedObjective = salienceRec?.resumedObjective ?? proposalFromCtx?.resumedObjective ?? undefined
    const cueRecalledDesires = (
      Array.isArray(salienceRec?.cueRecalledDesires) && salienceRec.cueRecalledDesires.length > 0
        ? salienceRec.cueRecalledDesires
        : Array.isArray(proposalFromCtx?.cueRecalledDesires) && proposalFromCtx.cueRecalledDesires.length > 0
          ? proposalFromCtx.cueRecalledDesires
          : undefined
    )
    const blockedBySalienceHold = (
      currentMode === 'full'
      && !shadowMode
      && Boolean(salienceRec)
      && salienceRec!.action !== 'propose_switch'
    )
    const selected = blockedBySalienceHold ? [] : rawSelected

    if (selected.length === 0) {
      const emptyTrace = buildSalienceDecisionTrace({
        recommendation: salienceRec,
        shadowMode,
        llmSelectedOperationIds: rawSelected.map(s => s.operationId),
        admittedOperationIds: [],
        llmReason: rawSelected[0]?.reason ?? assessment.assessmentReason ?? null,
      })
      return {
        requests,
        systemEvents,
        ...(blockedBySalienceHold && salienceRec ? { inactiveReason: `salience_${salienceRec.action}` } : {}),
        ...(emptyTrace ? { salienceTrace: emptyTrace } : {}),
      }
    }
    const username = typeof context.username === 'string' ? context.username.trim() : ''
    if (!username || username === 'system' || username === 'anonymous') {
      throw new Error('Active Operator intention could not be prepared: missing_user_owner')
    }
    const graphExecution = context.graphExecution
    if (!graphExecution) {
      throw new Error('Active Operator dispatch requires durable graph execution context')
    }
    for (const [index, update] of selected.entries()) {
      const task = tasks.find(candidate => candidate.id === update.operationId)
      if (!task) {
        throw new Error(`Active Operator selected unknown operation: ${update.operationId}`)
      }
      const config = getTriggerConfigService().load(false).config.agents[task.id]
      const cycleId = `${assessment.executionId}:${index}`
      const dispatchIdempotencyKey = `active-operator-dispatch:${cycleId}`
      const observationSummary = JSON.stringify({ sessionId: inputs.observation?.sessionId ?? null,
        sourceObservationAt: inputs.observation?.timestamp ?? null })
      const plannerDecision = { instruction: update.instruction, reason: update.reason,
        observed: observationSummary, decidedAt: assessment.assessedAt }
      const taskBriefPayload = {
        ...plannerDecision,
        ...(subconsciousSituation ? { subconsciousSituation } : {}),
        ...(resumedObjective ? { resumedObjective } : {}),
        ...(cueRecalledDesires ? { cueRecalledDesires } : {}),
      }
      if (update.target?.kind === 'desire') {
        const desireTask = buildDesireAgentTaskInput({ operation: update.target.operation,
          desireId: update.target.desireId, username, source: 'autonomy',
          reason: update.reason, correlationId: cycleId, idempotencyKey: `active-operator:${cycleId}`,
          metadata: { producer: 'robot-autonomy-controller', selectedAgent: task.id,
            decisionInstruction: update.instruction, decisionReason: update.reason, activation: update.activation,
            ...(subconsciousSituation ? { subconsciousSituation } : {}),
            ...(cueRecalledDesires ? { cueRecalledDesires } : {}) },
        })
        if (subconsciousSituation || cueRecalledDesires) {
          desireTask.input = {
            ...(desireTask.input ?? {}),
            graphContext: {
              ...((desireTask.input?.graphContext as Record<string, unknown> | undefined) ?? {}),
              origin: 'autonomy',
              triggeredBy: 'robot-autonomy-controller',
              taskBrief: JSON.stringify(taskBriefPayload),
              ...(subconsciousSituation ? { subconsciousSituation } : {}),
              ...(cueRecalledDesires ? { cueRecalledDesires } : {}),
            },
          }
        }
        requests.push({ ...desireTask, executionScope: 'independent', cognitiveMode: 'environment' })
        systemEvents.push({ role: 'system', timestamp: assessment.assessedAt,
          content: formatAutonomyDispatchSummary({ instruction: update.instruction, reason: update.reason }),
          meta: { type: 'autonomy_dispatch', source: 'robot-autonomy-controller', severity: 'info',
            agentId: 'robot-autonomy-controller', executionId: assessment.executionId,
            cycleId, operationId: task.id, activation: update.activation, target: update.target,
            tags: ['autonomy', 'autonomy-dispatch', 'system'], idempotencyKey: dispatchIdempotencyKey, plannerDecision } })
        continue
      }
      let input: TaskInput['input'] = {
        agentId: task.id, args: [], triggeredBy: 'robot-autonomy-controller', usesLLM: true, cycleId,
        sessionId: inputs.observation?.sessionId,
        plannerDecision,
        graphContext: {
          origin: 'autonomy',
          triggeredBy: 'robot-autonomy-controller',
          taskBrief: JSON.stringify(taskBriefPayload),
          ...(subconsciousSituation ? { subconsciousSituation } : {}),
          ...(resumedObjective ? { resumedObjective } : {}),
          ...(cueRecalledDesires ? { cueRecalledDesires } : {}),
        },
      }
      let systemEvent: any
      if (task.kind === 'environment-executor') {
        const rawObs = inputs.observation && typeof inputs.observation === 'object'
          ? inputs.observation as EnvironmentObservation
          : undefined
        const obsSessionId = typeof rawObs?.sessionId === 'string' && rawObs.sessionId.trim()
          ? rawObs.sessionId.trim()
          : undefined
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
        const activeDesires = Array.isArray(inputs.activeDesires) ? inputs.activeDesires : []
        const robotOperatorContext: Record<string, unknown> = {
          robotObserver: cycle,
          ...(rawObs?.timestamp ? { sourceObservationAt: rawObs.timestamp } : {}),
          currentVisualEvidence: inputs.currentVisualEvidence === true,
          ...(obsSessionId ? { sessionId: obsSessionId } : {}),
          plannerDecision,
          autonomyTasks: tasks,
          ...(inputs.activationState !== undefined ? { activationState: inputs.activationState } : {}),
          activeDesires,
          ...(inputs.selectedContext ? { selectedContext: inputs.selectedContext } : {}),
          ...(subconsciousSituation ? { subconsciousSituation } : {}),
          ...(resumedObjective && update.operationId === 'robot-autonomy-executor' ? { resumedObjective } : {}),
          ...(cueRecalledDesires ? { cueRecalledDesires } : {}),
        }
        input = {
          ...input,
          sessionId: obsSessionId,
          graph,
          ...(nextObservation ? { observation: nextObservation } : {}),
          observationCurrent: Boolean(nextObservation) && inputs.observationCurrent === true,
          robotOperatorContext,
        }
        systemEvent = {
          role: 'system',
          content: formatAutonomyDispatchSummary({ instruction: update.instruction, reason: update.reason }),
          timestamp: assessment.assessedAt,
          meta: {
            type: 'autonomy_dispatch',
            source: 'robot-autonomy-controller',
            severity: 'info',
            tags: ['autonomy', 'autonomy-dispatch', 'system', cycle.requestedBy],
            agentId: cycle.requestedBy,
            operationId: task.id,
            activation: update.activation,
            triggerSource: cycle.triggerSource,
            cognitiveMode: context.cognitiveMode ?? 'environment',
            ...(obsSessionId ? { sessionId: obsSessionId } : {}),
            executionId: graphExecution.executionId ?? assessment.executionId,
            correlationId: cycle.cycleId,
            cycleId: cycle.cycleId,
            step: cycle.step,
            targetGraph: graph,
            ...(rawObs?.timestamp ? { sourceObservationAt: rawObs.timestamp } : {}),
            idempotencyKey: dispatchIdempotencyKey,
            plannerDecision,
          },
        }
      } else {
        systemEvent = { role: 'system', timestamp: assessment.assessedAt,
          content: formatAutonomyDispatchSummary({ instruction: update.instruction, reason: update.reason }),
          meta: { type: 'autonomy_dispatch', source: 'robot-autonomy-controller', severity: 'info',
            agentId: 'robot-autonomy-controller', executionId: assessment.executionId, cycleId,
            operationId: task.id, activation: update.activation,
            tags: ['autonomy', 'autonomy-dispatch', 'system'], idempotencyKey: dispatchIdempotencyKey, plannerDecision } }
      }
      if (update.target?.kind === 'execution') {
        const targetExecutionId = update.target.executionId
        const liveTargets = graphExecution.activeExecutions?.() as Array<{ executionId: string; canSteer?: boolean }> | undefined
        const matchedTarget = liveTargets?.find(item => item.executionId === targetExecutionId)
        if (!liveTargets || (matchedTarget && matchedTarget.canSteer !== false)) {
          graphExecution.dispatch({ kind: 'execution_event', payload: {
            executionId: targetExecutionId, kind: 'autonomy_trigger',
            context: { userMessage: null, conversationInput: null, userMessageEntry: null,
              sessionId: context.sessionId ?? null, memoryTimestamp: assessment.assessedAt,
              ttsGeneration: null, idempotencyKey: null, replyToQuestionId: null, replyToContent: null,
              replyToDesireId: null, replyToDesireTitle: null, desireContext: null,
              environmentObservation: input.observation ?? null,
              environmentObservationCurrent: input.observationCurrent === true,
              robotOperatorContext: input.robotOperatorContext },
          } })
          systemEvents.push(systemEvent)
          continue
        }
      }
      if (task.kind === 'environment-executor') {
        const snapshot = collectInFlightAutonomyOperations(username)
        if (
          snapshot.inFlightOperationIds.includes('robot-autonomy-executor')
          || snapshot.activeExecutionIds.length > 0
        ) {
          continue
        }
      }
      if (task.kind === 'agent' && isAutonomyAgentInFlight(username, task.id)) {
        continue
      }
      requests.push({ type: task.taskType as TaskInput['type'], handler: task.handler,
        executionScope: 'independent', source: 'autonomy', priority: task.priority, username, cognitiveMode: 'environment',
        resource: config?.resource, input, correlationId: cycleId,
        idempotencyKey: `active-operator:${cycleId}`, maxAttempts: Math.max(1, (config?.maxRetries ?? 0) + 1),
        metadata: { producer: 'robot-autonomy-controller', selectedAgent: task.id,
          decisionInstruction: update.instruction, decisionReason: update.reason, activation: update.activation } })
      systemEvents.push(systemEvent)
    }
    const salienceTrace = buildSalienceDecisionTrace({
      recommendation: salienceRec,
      shadowMode,
      llmSelectedOperationIds: selected.map(s => s.operationId),
      admittedOperationIds: requests.map(r => String(r.metadata?.selectedAgent ?? '')).filter(Boolean),
      llmReason: selected[0]?.reason ?? assessment.assessmentReason ?? null,
    })
    if (salienceTrace) {
      for (const req of requests) {
        req.metadata = { ...(req.metadata ?? {}), salienceTrace }
      }
      for (const entry of systemEvents) {
        if (entry && typeof entry === 'object' && entry.meta && typeof entry.meta === 'object') {
          entry.meta.salienceTrace = salienceTrace
        }
      }
    }
    for (const request of requests) graphExecution.dispatch({ kind: 'coordinator_work', payload: request })
    return {
      requests,
      systemEvents,
      ...(requests.length === 0 && selected.length > 0 ? { inactiveReason: 'operation_already_in_flight' } : {}),
      ...(salienceTrace ? { salienceTrace } : {}),
    }
  },
})
