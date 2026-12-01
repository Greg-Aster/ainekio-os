import type { NodeSchema } from '../types.js'

type PartialNodeSchema = Omit<NodeSchema, 'color' | 'bgColor' | 'execution'>

export const bodyEventContextSchema: PartialNodeSchema = {
  id: 'body_event_context', name: 'Body Event Context', category: 'environment',
  description: 'Builds event evidence and Robot Status for the editable event prompt.',
  inputs: [],
  outputs: [{ name: 'messages', type: 'array', description: 'Approved event prompt and attributed event evidence for the model.' }, { name: 'event', type: 'object', description: 'Original body event with its identity and measurements.' }],
  properties: { systemPrompt: '' },
  propertySchemas: { systemPrompt: { type: 'text_multiline', default: '', label: 'Event Trigger Prompt', description: 'Instructions for the event-analysis model.', rows: 18 } },
}

export const bodyEventDecisionSchema: PartialNodeSchema = {
  id: 'body_event_decision', name: 'Event Decision to Environment', category: 'environment',
  description: 'Carries the model-authored event decision into the existing Environment Mode child workflow.',
  inputs: [{ name: 'response', type: 'string', description: 'JSON decision returned by the event model.' }],
  outputs: [{ name: 'delegate', type: 'boolean', description: 'Whether the model selected Environment Mode delegation.' }, { name: 'decision', type: 'object', description: 'The unchanged model-authored decision, intention and reason.' },
    { name: 'invocation', type: 'object', description: 'Environment Mode child-workflow context, or null for no action.' }],
  properties: {},
}

export const environmentEventRequestSchema: PartialNodeSchema = {
  id: 'environment_event_request', name: 'Turn Input', category: 'environment',
  description: 'Unified entry for human turns, body events, and autonomous ticks. Preserves provenance and optionally persists admitted human input to the conversation buffer and memory.',
  inputs: [
    { name: 'selectedContext', type: 'object', optional: true, description: 'Attributed context already selected and read for the originating assessment.' },
    { name: 'message', type: 'string', optional: true, description: 'Current human request.' },
    { name: 'plannerDecision', type: 'object', optional: true, description: 'Intention supplied by Autonomy Input.' },
    { name: 'robotObserver', type: 'object', optional: true, description: 'Originating planner cycle.' },
    { name: 'memories', type: 'array', optional: true, description: 'Planner-delegated memories.' },
    { name: 'sourceObservationAt', type: 'string', optional: true, description: 'Original observation time.' },
    { name: 'responseMetadata', type: 'object', optional: true, description: 'Autonomous speech provenance.' },
  ],
  outputs: [
    { name: 'selectedContext', type: 'object', description: 'Attributed context already selected and read for the originating assessment.' },
    { name: 'message', type: 'string', description: 'Selected request or intention, unchanged.' },
    { name: 'origin', type: 'string', description: 'Turn provenance: human, body_event, or autonomy.' },
    { name: 'isHuman', type: 'boolean', description: 'True only when this turn originated from a human message.' },
    { name: 'sessionId', type: 'string', description: 'Resolved Environment Bridge or chat session ID.' },
    { name: 'userMessageEntry', type: 'message', optional: true, description: 'Preserved or recorded human conversation entry.' },
    { name: 'currentMemoryId', type: 'string', optional: true, description: 'Saved memory record ID of the current human input.' },
    { name: 'plannerDecision', type: 'object', description: 'Selected intention, separate from human conversation.' },
    { name: 'autonomy', type: 'boolean', description: 'Whether the selected input came from Autonomy or a body event.' },
    { name: 'robotObserver', type: 'object', description: 'Selected planner cycle.' },
    { name: 'autonomyTasks', type: 'array', description: 'Available autonomy tasks supplied by the thin autonomy trigger.' },
    { name: 'activeDesires', type: 'array', description: 'Active desires supplied by the thin autonomy trigger.' },
    { name: 'activationState', type: 'object', description: 'Autonomy activation snapshot supplied by the thin autonomy trigger.' },
    { name: 'bodyEvent', type: 'object', description: 'Attributed body event payload when origin is body_event.' },
    { name: 'memories', type: 'array', description: 'Selected planner memories.' },
    { name: 'sourceObservationAt', type: 'string', description: 'Selected planner observation time.' },
    { name: 'responseMetadata', type: 'object', description: 'Speech provenance for this input.' },
  ],
  properties: {
    saveToBuffer: false,
    saveToLongTermMemory: false,
  },
  propertySchemas: {
    saveToBuffer: {
      type: 'boolean',
      default: false,
      label: 'Save Human Turn to Buffer',
      description: 'Persist an incoming human turn to the rolling Conversation Buffer before routing.',
    },
    saveToLongTermMemory: {
      type: 'boolean',
      default: false,
      label: 'Save Human Turn to Memory',
      description: 'Persist an incoming human turn to long-term memory when profile memory writes are enabled.',
    },
  },
}
