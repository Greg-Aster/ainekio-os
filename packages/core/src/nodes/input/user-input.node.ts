/**
 * User Input Node
 *
 * Unified input node - prioritizes chat interface by default,
 * can accept text from connected nodes
 */

import { defineNode, type NodeDefinition } from '../types.js';
import { ConversationBufferNode, prepareConversationEntries } from '../output/conversation-buffer.node.js';
import { MemoryCaptureNode } from '../output/memory-capture.node.js';

export const UserInputNode: NodeDefinition = defineNode({
  id: 'user_input',
  name: 'User Input',
  category: 'input',
  inputs: [
    { name: 'text', type: 'string', optional: true, description: 'Text input from text_input node' },
  ],
  outputs: [
    { name: 'message', type: 'string', description: 'Final user message' },
    { name: 'entry', type: 'message', optional: true, description: 'Preserved or recorded conversation entry' },
    { name: 'entries', type: 'array', description: 'Conversation entries prepared for selected storage destinations' },
    { name: 'bufferSaved', type: 'boolean', description: 'Whether conversation buffer admission completed' },
    { name: 'memorySaved', type: 'boolean', description: 'Whether long-term memory saving completed' },
    { name: 'currentMemoryId', type: 'string', optional: true, description: 'Saved memory record ID of the current input.' },
    { name: 'inputSource', type: 'string', description: 'Source of input: text or chat' },
    { name: 'instructionSource', type: 'string', description: 'Instruction provenance: user' },
    { name: 'cognitiveMode', type: 'cognitiveMode', description: 'Active cognitive mode for this turn' },
    { name: 'allowTools', type: 'boolean', description: 'Whether delegated operator tool use is permitted for this turn' },
    { name: 'isCardResponse', type: 'boolean', description: 'Whether this turn is a structured card response' },
    { name: 'isChatTurn', type: 'boolean', description: 'Whether this turn is an interactive chat turn' },
    { name: 'sessionId', type: 'string', description: 'Current session ID' },
    { name: 'userId', type: 'string', description: 'Current user ID' },
    { name: 'timestamp', type: 'string', description: 'Input timestamp' },
  ],
  properties: {
    message: '',
    prioritizeChatInterface: true,
    saveToBuffer: false,
    saveToLongTermMemory: false,
  },
  propertySchemas: {
    saveToBuffer: {
      type: 'boolean', default: false, label: 'Save to Conversation Buffer',
      description: 'Record the current input in the rolling conversation buffer before forwarding it',
    },
    saveToLongTermMemory: {
      type: 'boolean', default: false, label: 'Save to Long-Term Memory',
      description: 'Save the current input as a conversation memory when profile memory writes are enabled',
    },
    message: {
      type: 'string',
      default: '',
      label: 'Default Message',
      description: 'Default message if no input received',
      placeholder: 'Enter default message...',
    },
    prioritizeChatInterface: {
      type: 'boolean',
      default: true,
      label: 'Prioritize Chat Interface',
      description: 'When enabled, always uses chat interface input over connected nodes',
    },
  },
  description: 'Unified input node - prioritizes chat interface by default, can accept text from connected nodes',

  execute: async (inputs, context, properties) => {
    let message = '';
    let inputSource = 'chat';

    // Check the prioritizeChatInterface property (default: true)
    const prioritizeChatInterface = properties?.prioritizeChatInterface !== false;

    if (prioritizeChatInterface) {
      // Priority when prioritizing chat interface:
      // 1. Chat interface (context.userMessage) - main chat sends messages here
      // 2. Connected text input (inputs.text) - flow editor text_input node
      // 3. Node property fallback (properties.message)

      if (context.userMessage) {
        message = context.userMessage;
        inputSource = 'chat';
      } else if (inputs.text) {
        // From connected text_input node in flow editor
        message = inputs.text;
        inputSource = 'text';
      } else {
        message = properties?.message || '';
        inputSource = 'chat';
      }
    } else {
      // Priority order when NOT prioritizing chat interface:
      // 1. Text input from text_input node (inputs.text)
      // 2. Fallback to context.userMessage
      // 3. Final fallback to properties.message

      if (inputs.text) {
        // From text_input node
        message = inputs.text;
        inputSource = 'text';
      } else if (context.userMessage) {
        // Fallback to chat interface
        message = context.userMessage;
        inputSource = 'chat';
      } else {
        // Final fallback to node property
        message = properties?.message || '';
        inputSource = 'chat';
      }
    }

    // An internal handoff retains the original admission. Connected text
    // or a newly supplied message must not inherit a previous message's identity.
    const entry = inputSource === 'chat' && message === context.userMessage
      && context.userMessageEntry?.content === message ? context.userMessageEntry : undefined;

    const isCardResponse = typeof context.cardType === 'string' && context.cardType.trim().length > 0;
    const isChatTurn = !isCardResponse;
    const cognitiveMode = typeof context.cognitiveMode === 'string' && context.cognitiveMode.trim()
      ? context.cognitiveMode.trim()
      : 'dual';
    const allowTools = isChatTurn && cognitiveMode !== 'emulation' && context.useOperator === true;

    const storageInputs = { userMessage: message, entry };
    const admission = isChatTurn && properties?.saveToBuffer === true
      ? await ConversationBufferNode.execute(storageInputs, context, {})
      : null;
    const entries = admission?.entries ?? (isChatTurn && properties?.saveToLongTermMemory === true
      ? prepareConversationEntries(storageInputs, context) : []);
    const memory = isChatTurn && properties?.saveToLongTermMemory === true
      ? await MemoryCaptureNode.execute({ entries }, context, {})
      : null;

    return {
      message,
      entry: admission?.entry ?? entries.at(-1) ?? entry,
      entries,
      bufferSaved: admission?.persisted === true,
      memorySaved: memory?.saved === true,
      currentMemoryId: memory?.saved === true ? memory.eventIds?.at(-1) : undefined,
      inputSource,
      instructionSource: 'user',
      cognitiveMode,
      allowTools,
      isCardResponse,
      isChatTurn,
      sessionId: context.sessionId || `session-${Date.now()}`,
      userId: context.userId || 'anonymous',
      timestamp: new Date().toISOString(),
    };
  },
});
