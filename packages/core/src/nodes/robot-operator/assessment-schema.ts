import type { ActivationAssessment } from '../../active-operator/activation.js'
import type { AutonomyMode } from '../../queue/types.js'
import { ENVIRONMENT_REQUEST_INTENT_JSON_SCHEMA } from '../llm/orchestrator-llm.node.js'

const targetSchema = {
  anyOf: [
    { type: 'null' },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'executionId'],
      properties: { kind: { const: 'execution' }, executionId: { type: 'string' } },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'desireId', 'operation'],
      properties: {
        kind: { const: 'desire' },
        desireId: { type: 'string' },
        operation: { type: 'string', enum: ['plan', 'execute', 'review', 'checkin'] },
      },
    },
  ],
}
const memoryFields = ['memoryQuery', 'memoryOrder', 'memoryTypes', 'memoryTimeRange', 'memorySleepCycle'] as const

export function buildRobotAutonomyControllerJsonSchema(
  tasks: Array<{ id: string }>,
  mode: AutonomyMode = 'semi',
  previous: ActivationAssessment['levels'] = {},
  activeExecutions?: Array<{ executionId?: string; canSteer?: boolean }>,
) {
  const full = mode === 'full'
  const updateProperties = {
    operationId: { type: 'string', enum: tasks.map(task => task.id) },
    ...(full
      ? { activation: { type: 'number', minimum: 0, maximum: 100 } }
      : { delta: { anyOf: [{ type: 'number', exclusiveMinimum: 0 }, { type: 'number', exclusiveMaximum: 0 }] } }),
    reason: { type: 'string' },
    instruction: { type: 'string' },
  }
  const update = (target?: object, operationId?: string) => ({
    type: 'object',
    additionalProperties: false,
    required: ['operationId', full ? 'activation' : 'delta', 'reason', 'instruction', ...(full ? ['target'] : [])],
    properties: {
      ...updateProperties,
      ...(operationId ? { operationId: { const: operationId } } : {}),
      ...(!full && operationId && (previous[operationId]?.activation ?? 0) === 0
        ? { delta: { type: 'number', exclusiveMinimum: 0 } }
        : {}),
      ...(target ? { target } : {}),
    },
  })
  const fullUpdates = [update({ type: 'null' })]
  if (tasks.some(task => task.id === 'robot-autonomy-executor')) {
    if (activeExecutions === undefined) {
      fullUpdates.push(update(targetSchema.anyOf[1], 'robot-autonomy-executor'))
    } else {
      const steerableIds = activeExecutions
        .filter(item => item && item.canSteer !== false && typeof item.executionId === 'string' && item.executionId.trim().length > 0)
        .map(item => item.executionId!.trim())
      if (steerableIds.length > 0) {
        fullUpdates.push(update({
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'executionId'],
          properties: { kind: { const: 'execution' }, executionId: { type: 'string', enum: steerableIds } },
        }, 'robot-autonomy-executor'))
      }
    }
  }
  if (tasks.some(task => task.id === 'desire-agent')) fullUpdates.push(update(targetSchema.anyOf[2], 'desire-agent'))
  return {
    type: 'object',
    additionalProperties: false,
    required: full ? ['updates', 'assessmentReason', 'memoryRequest'] : ['updates'],
    properties: {
      updates: {
        type: 'array',
        minItems: 1,
        items: { anyOf: full ? fullUpdates : tasks.map(task => update(undefined, task.id)) },
        ...(full
          ? {
              contains: {
                type: 'object',
                required: ['activation'],
                properties: { activation: { type: 'number', exclusiveMinimum: 0 } },
              },
            }
          : {}),
      },
      ...(full
        ? {
            assessmentReason: { type: 'string', minLength: 1 },
            memoryRequest: {
              anyOf: [
                { type: 'null' },
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: Object.fromEntries(
                    memoryFields.map(field => [field, ENVIRONMENT_REQUEST_INTENT_JSON_SCHEMA.properties[field]]),
                  ),
                },
              ],
            },
          }
        : {}),
    },
  }
}
