import { projectDesireAwareness } from '../../agency/lifecycle-policy.js'
import type { RobotStatusAction, RobotStatusBody, RobotStatusSourceFacts } from '../../robot-status.js'
import { ROBOT_STATUS_SEMANTIC_JSON_SCHEMA } from '../../robot-status.js'
import { projectEnvironmentVisualFrame } from '../../environment-interface/perception.js'
import type { EnvironmentVisualFrame } from '../../environment-interface/types.js'
import { defineNode } from '../types.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cleanText(value: unknown, maxLength: number): string {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().slice(0, maxLength)
    : ''
}

function projected(value: unknown, budget = { leaves: 48 }, depth = 0): unknown {
  if (budget.leaves <= 0 || depth > 4) return undefined
  if (typeof value === 'string') {
    budget.leaves -= 1
    return value.slice(0, 500)
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    budget.leaves -= 1
    return value
  }
  if (Array.isArray(value)) {
    return value.slice(0, 10).flatMap(item => {
      const next = projected(item, budget, depth + 1)
      return next === undefined ? [] : [next]
    })
  }
  if (!isRecord(value)) return undefined
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !['data', 'dataUrl', 'audio', 'image', 'base64'].includes(key))
    .slice(0, 24)
    .flatMap(([key, item]) => {
      const next = projected(item, budget, depth + 1)
      return next === undefined ? [] : [[key, next]]
    }))
}

function recordProjection(value: unknown, leaves = 48): Record<string, unknown> {
  const result = projected(value, { leaves })
  return isRecord(result) ? result : {}
}

function timestamp(value: unknown): string {
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return value
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  return ''
}

function latestMessageTimestamp(value: unknown): string {
  if (!Array.isArray(value)) return ''
  return value.map(item => isRecord(item) ? timestamp(item.timestamp) : '')
    .filter(Boolean)
    .sort()
    .at(-1) ?? ''
}

function latestSession(summary: unknown, sessionId?: string): Record<string, unknown> | null {
  if (!isRecord(summary) || !Array.isArray(summary.sessions)) return null
  const sessions = summary.sessions.filter(isRecord)
  if (sessionId) return sessions.find(session => session.sessionId === sessionId) ?? null
  return sessions.sort((a, b) => {
    const connected = Number(b.status === 'connected') - Number(a.status === 'connected')
    return connected || cleanText(b.lastSeenAt, 80).localeCompare(cleanText(a.lastSeenAt, 80))
  })[0] ?? null
}

function matchingTelemetry(value: unknown, sessionId: string): Record<string, unknown> | null {
  if (!Array.isArray(value)) return null
  return value.filter(isRecord).find(item => cleanText(item.sessionId, 160) === sessionId) ?? null
}

function environmentEvidence(summary: unknown, sessionId?: string): Record<string, unknown> | null {
  const session = latestSession(summary, sessionId)
  if (!session) return null
  const observation = isRecord(session.latestObservation) ? session.latestObservation : null
  if (!observation) return null
  const visuals = Array.isArray(observation.visuals)
    ? observation.visuals.filter(isRecord)
    : isRecord(observation.visual)
      ? [observation.visual]
      : []
  return {
    text: projected(observation.text, { leaves: 20 }),
    location: projected(observation.location, { leaves: 20 }),
    map: projected(observation.map, { leaves: 28 }),
    visualFrames: visuals.slice(-3).map(frame => ({
      id: cleanText(frame.id, 200),
      timestamp: cleanText(frame.timestamp, 80),
      source: cleanText(frame.source, 160),
      description: cleanText(frame.description, 500),
    })),
  }
}

function motionFacts(
  observation: Record<string, unknown> | null,
  robotTelemetry: Record<string, unknown>,
  telemetryAt: string,
): RobotStatusBody['motion'] {
  const state = isRecord(observation?.state) ? observation.state : {}
  const body = isRecord(state.body) ? state.body : {}
  return {
    available: typeof body.motionAvailable === 'boolean' ? body.motionAvailable : null,
    activity: cleanText(robotTelemetry.state, 80),
    observedAt: telemetryAt,
  }
}

function batteryFacts(
  robotTelemetry: Record<string, unknown>,
  observedAt: string,
): RobotStatusBody['battery'] {
  return {
    voltage: typeof robotTelemetry.vbat === 'number' && Number.isFinite(robotTelemetry.vbat)
      ? robotTelemetry.vbat
      : null,
    observedAt,
  }
}

function bodyFacts(summary: unknown, telemetry: unknown, selectedSessionId?: string): RobotStatusBody | null {
  const session = latestSession(summary, selectedSessionId)
  if (!session) return null
  const sessionId = cleanText(session.sessionId, 160)
  if (!sessionId) return null
  const observation = isRecord(session.latestObservation) ? session.latestObservation : null
  const telemetrySession = matchingTelemetry(telemetry, sessionId)
  const robotTelemetry = isRecord(telemetrySession?.robotStatus) ? telemetrySession.robotStatus : {}
  const capabilities = isRecord(observation?.capabilities) ? observation.capabilities : {}
  const telemetryAt = cleanText(telemetrySession?.updatedAt, 80)
  return {
    sessionId,
    environmentId: cleanText(session.environmentId, 160),
    connectionStatus: cleanText(session.status, 40),
    observationAt: cleanText(observation?.timestamp, 80),
    telemetryAt,
    battery: batteryFacts(robotTelemetry, telemetryAt),
    motion: motionFacts(observation, robotTelemetry, telemetryAt),
    state: recordProjection(observation?.state, 40),
    telemetry: recordProjection(robotTelemetry, 32),
    capabilities: {
      actions: Array.isArray(capabilities.actions) ? capabilities.actions.slice(0, 32) : [],
      motionClasses: Array.isArray(capabilities.motionClasses) ? capabilities.motionClasses.slice(0, 16) : [],
      visual: capabilities.visual === true,
      movement: capabilities.movement === true,
    },
  }
}

function actionDescription(action: Record<string, unknown> | null): string {
  if (!action) return ''
  const metadata = isRecord(action.metadata) ? action.metadata : null
  const motionSummary = cleanText(metadata?.motionSummary, 300)
  if (motionSummary) return motionSummary
  return (typeof action.description === 'string' ? action.description.trim() : '')
    || cleanText(action.direction, 80)
    || cleanText(action.target, 200)
    || cleanText(action.type, 80)
}

function latestAction(value: unknown): RobotStatusAction | null {
  if (!Array.isArray(value)) return null
  for (const message of [...value].reverse()) {
    if (!isRecord(message)) continue
    const meta = isRecord(message.meta) ? message.meta : null
    const bridge = isRecord(meta?.bridgeRecord) ? meta.bridgeRecord : null
    if (!bridge) continue
    const action = isRecord(bridge.action) ? bridge.action : null
    const feedback = isRecord(bridge.feedback) ? bridge.feedback : null
    const actionId = cleanText(bridge.actionId, 200) || cleanText(action?.id, 200)
    if (!actionId) continue
    return {
      actionId,
      type: cleanText(action?.type, 80),
      description: actionDescription(action),
      status: cleanText(bridge.status, 80) || cleanText(feedback?.type, 80),
      message: cleanText(bridge.message, 500) || cleanText(feedback?.message, 500),
      completedAt: cleanText(action?.completedAt, 80) || timestamp(message.timestamp),
    }
  }
  return null
}

function conversation(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return []
  return value.filter(isRecord).slice(-10).flatMap(message => {
    const content = cleanText(message.content, 1_000)
    if (!content) return []
    return [{
      role: cleanText(message.role, 40),
      content,
      timestamp: timestamp(message.timestamp),
    }]
  })
}

export const robotStatusContextBuilderNode = defineNode({
  id: 'robot_status_context_builder',
  name: 'Robot Status Context Builder',
  category: 'context',
  inputs: [
    { name: 'frames', type: 'array', optional: true, description: 'Selected camera frames with recognition metadata' },
    { name: 'images', type: 'array', optional: true, description: 'Image content parts from camera selection' },
    { name: 'plannerDecision', type: 'object', optional: true, description: 'The originating autonomy intention and source time' },
    { name: 'sessionId', type: 'string', optional: true, description: 'Selected robot session' },
    { name: 'instruction', type: 'string', description: 'Editable Robot Status instructions' },
    { name: 'environmentSummary', type: 'object', optional: true, description: 'Current Environment Bridge summary' },
    { name: 'robotTelemetry', type: 'array', optional: true, description: 'Current bounded robot telemetry' },
    { name: 'conversationHistory', type: 'array', optional: true, description: 'Recent canonical conversation entries' },
    { name: 'robotHistory', type: 'array', optional: true, description: 'Recent canonical Robot Buffer entries' },
    { name: 'activeDesires', type: 'array', optional: true, description: 'Bounded active Agency Desire summaries' },
    { name: 'previousStatus', type: 'object', optional: true, description: 'Previous bounded Robot Status context' },
  ],
  outputs: [
    { name: 'messages', type: 'array', description: 'Bounded model messages for one status update' },
    { name: 'jsonSchema', type: 'object', description: 'Strict Robot Status semantic result schema' },
    { name: 'sourceFacts', type: 'object', description: 'Deterministic facts persisted beside the semantic result' },
    { name: 'needsSemanticModel', type: 'boolean', description: 'Whether attached visual frames require semantic model interpretation' },
    { name: 'deterministicSituation', type: 'object', description: 'Zero-LLM deterministic situational summary when no fresh images require semantic synthesis' },
    { name: 'context', type: 'object', description: 'Inspectible bounded Robot Status generation context' },
  ],
  properties: {},
  description: 'Builds one bounded Robot Status update from canonical robot, conversation, and Agency sources.',
  async execute(inputs) {
    const instruction = cleanText(inputs.instruction, 4_000)
    if (!instruction) throw new Error('Robot Status Context Builder requires editable instructions')
    const sessionId = inputs.sessionId
    const body = bodyFacts(inputs.environmentSummary, inputs.robotTelemetry, sessionId)
    const visualFrames = ((inputs.frames ?? []) as EnvironmentVisualFrame[]).map(projectEnvironmentVisualFrame)
    const recentConversation = conversation(inputs.conversationHistory)
    const activeDesires = projectDesireAwareness(inputs.activeDesires)
    const sourceFacts: RobotStatusSourceFacts = {
      visualFrames,
      sourceUpdatedAt: {
        environment: body?.observationAt ?? '',
        telemetry: body?.telemetryAt ?? '',
        conversation: latestMessageTimestamp(inputs.conversationHistory),
        robotHistory: latestMessageTimestamp(inputs.robotHistory),
        agency: activeDesires.map(desire => cleanText(desire.updatedAt, 80)).filter(Boolean).sort().at(-1) ?? '',
      },
      body,
      lastAction: latestAction(inputs.robotHistory),
      activeDesires: activeDesires as unknown as RobotStatusSourceFacts['activeDesires'],
    }
    const previousStatus = isRecord(inputs.previousStatus)
      ? recordProjection(inputs.previousStatus, 36)
      : null
    const previousSituation = isRecord(previousStatus?.situation) ? previousStatus.situation : null
    const envEv = environmentEvidence(inputs.environmentSummary, sessionId)
    const needsSemanticModel = Boolean(inputs.images?.length)
    const connText = body ? `${body.connectionStatus || 'unknown'} on ${body.sessionId}` : 'disconnected'
    const actText = sourceFacts.lastAction
      ? `last action ${sourceFacts.lastAction.description || sourceFacts.lastAction.type} (${sourceFacts.lastAction.status || 'recorded'})`
      : 'no recent body action recorded'
    const batText = body?.battery.voltage !== null && body?.battery.voltage !== undefined ? `, battery ${body.battery.voltage}V` : ''
    const lastUserMsg = [...recentConversation].reverse().find(m => m.role === 'user')
    const uncertainties: string[] = []
    if (!body) uncertainties.push('No connected robot session reported.')
    else {
      if (body.battery.voltage === null) uncertainties.push('Battery voltage not reported.')
      if (!visualFrames.length) uncertainties.push('No fresh camera image attached to this status projection.')
    }
    const deterministicSituation = {
      situationalSummary: cleanText(`Robot ${connText}${batText}; ${actText}.`, 1_000),
      environmentDescription: cleanText(
        (Array.isArray(envEv?.text) && envEv.text.length ? envEv.text.join(' ') : '')
        || cleanText(previousSituation?.environmentDescription, 1_000)
        || (body ? `Connected to environment ${body.environmentId || body.sessionId} without fresh visual description.` : 'Environment unavailable while robot session is disconnected.'),
        1_000,
      ),
      userContext: cleanText(
        lastUserMsg ? `Latest user message (${lastUserMsg.timestamp || 'recent'}): ${lastUserMsg.content}` : cleanText(previousSituation?.userContext, 500),
        500,
      ),
      uncertainties: uncertainties.slice(0, 6),
    }
    const context = {
      sourceFacts,
      environmentEvidence: envEv,
      plannerDecision: inputs.plannerDecision ?? null,
      recentConversation,
      previousStatus,
      evidenceRules: {
        bridgeAndRobotBufferAreFacts: true,
        conversationAndPriorStatusAreNarrativeContext: true,
        desiresArePendingWorkOnly: 'Only Desire Agent may load, plan, approve and execute a desire. Pending desires do not set current goals or motion style.',
        missingDataMustRemainUncertain: true,
      },
    }
    return {
      messages: [
        { role: 'system', content: instruction },
        { role: 'user', content: inputs.images?.length
          ? [{ type: 'text', text: JSON.stringify(context) }, ...inputs.images]
          : JSON.stringify(context) },
      ],
      jsonSchema: ROBOT_STATUS_SEMANTIC_JSON_SCHEMA,
      sourceFacts,
      needsSemanticModel,
      deterministicSituation,
      context,
    }
  },
})
