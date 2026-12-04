import { defineNode } from '../types.js'

export const workResultWaitNode = defineNode({
  id: 'work_result_wait', name: 'Wait for Agent Result', category: 'utility',
  description: 'Releases the workflow worker until the selected finite agent returns its correlated Coordinator result.',
  inputs: [{ name: 'work', type: 'object', description: 'Checkpointed finite-agent dispatch' }],
  outputs: [
    { name: 'result', type: 'object', description: 'Agent result, including failure or cancellation' },
    { name: 'userInput', type: 'object', description: 'Input received during this agent job, for the following input workflow' },
  ],
  properties: {},
  async execute(inputs, context) {
    if (!context.graphExecution || !inputs.work?.effectId) throw new Error('Agent result wait requires an identified dispatch')
    const pendingIds = new Set(context.graphExecution.pendingEvents().map((event: { eventId: string }) => event.eventId))
    const recorded = context.graphExecution.events().find((event: { eventId: string; kind: string; payload: unknown }) => event.kind === 'work_result'
      && (event.payload as any).effectId === inputs.work.effectId && !pendingIds.has(event.eventId))
    if (recorded) return { result: recorded.payload }
    const steeringInputs: Array<Record<string, any>> = []
    const events = []
    for (;;) {
      const event = context.graphExecution.waitForEvent('agent_result')
      events.push(event)
      const payload = event.payload as Record<string, any>
      if (event.kind === 'user_steering' && payload && typeof payload === 'object') {
        if (Array.isArray(payload.pendingInstructionTurns) && payload.pendingInstructionTurns.length > 0) {
          steeringInputs.push(...payload.pendingInstructionTurns)
        } else {
          steeringInputs.push(payload)
        }
      }
      if (event.kind === 'work_result' && payload.effectId === inputs.work.effectId) {
        if (steeringInputs.length === 0) {
          return { result: payload, userInput: undefined }
        }
        const latest = steeringInputs[steeringInputs.length - 1]
        return {
          result: payload,
          userInput: steeringInputs.length === 1
            ? { ...latest, executionEvents: events }
            : { ...latest, pendingInstructionTurns: steeringInputs, steeringInputs, executionEvents: events },
        }
      }
    }
  },
})
