import { defineNode, type NodeExecutionContext } from '../types.js'
import { workResultWaitNode } from '../utility/work-result-wait.node.js'

function normalizeAutonomousSilence(text: unknown, context: NodeExecutionContext): string {
  const raw = typeof text === 'string' ? text : ''
  const trimmed = raw.trim()
  const isAutonomous = context.autonomy === true || Boolean(context.robotOperatorContext?.plannerDecision)
  if (isAutonomous && (!trimmed || /^\[?\s*silent\s*\]?$/i.test(trimmed))) {
    return ''
  }
  return raw
}

export const environmentConversationResultNode = defineNode({
  id: 'environment_conversation_result', name: 'Conversation Work Result', category: 'environment',
  inputs: [{ name: 'work', type: 'object', optional: true, description: 'Identified conversation inference whose result is supplied to the output nodes' }],
  outputs: [
    { name: 'response', type: 'string', description: 'Generated conversation text from this finite work item' },
    { name: 'metadata', type: 'object', description: 'Recorded origin metadata for the assistant response' },
    { name: 'userEntry', type: 'message', optional: true, description: 'Optional paired user request entry persisted alongside the assistant reply' },
    { name: 'speak', type: 'boolean', description: 'Whether this standalone delivery workflow should also speak the response via TTS' },
  ],
  description: 'Supplies the completed inference to the existing buffer, memory and speech owners.',
  async execute(inputs, context) {
    const userEntry = context.environmentConversationUserEntry ?? null
    const speak = context.environmentConversationSpeak !== false
    const work = inputs.work ?? context.environmentConversationWork
    if (work) {
      const joined = await workResultWaitNode.execute({ work }, context, {})
      const result = joined.result.result
      if (result.state !== 'completed') throw new Error(result.error?.message ?? `Environment conversation ${result.state}`, { cause: result.error })
      return { response: normalizeAutonomousSilence(result.result.response, context), metadata: work.metadata, userEntry, speak }
    }
    return { response: normalizeAutonomousSilence(context.environmentConversationResponse, context), metadata: context.environmentConversationMetadata, userEntry, speak }
  },
})
