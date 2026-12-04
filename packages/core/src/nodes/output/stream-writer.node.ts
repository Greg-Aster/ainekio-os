/**
 * Stream Writer Node
 *
 * Outputs response (terminal node)
 * Extracts response text from various input formats
 */

import { defineNode, type NodeDefinition } from '../types.js';

export const StreamWriterNode: NodeDefinition = defineNode({
  id: 'stream_writer',
  name: 'Stream Writer',
  category: 'output',
  inputs: [
    { name: 'response', type: 'string', description: 'Response to output' },
  ],
  outputs: [
    { name: 'output', type: 'string', description: 'Output text' },
    { name: 'completed', type: 'boolean', description: 'Whether output completed' },
    { name: 'displayTrigger', type: 'any', description: 'Completion payload for downstream consumers' },
  ],
  description: 'Streams response to client (terminal node)',
  properties: { publishToConversation: false },
  propertySchemas: {
    publishToConversation: {
      type: 'boolean', default: false, label: 'Publish to Conversation',
      description: 'Publishes the response to the live conversation interface without adding it to conversation buffers or memory.',
    },
  },

  execute: async (inputs, context, properties) => {
    // Named inputs with array fallback
    const inputData = inputs.response ?? inputs[0];

    // Early exit if input is null
    if (inputData === null || inputData === undefined) {
      return {
        output: '',
        completed: false,
        skipped: true,
      };
    }

    // Extract response string from various input formats
    let response = '';
    if (typeof inputData === 'string') {
      response = inputData;
    } else if (inputData?.response) {
      // Handle nested response objects
      if (typeof inputData.response === 'string') {
        response = inputData.response;
      } else if (typeof inputData.response === 'object' && inputData.response?.response) {
        response = inputData.response.response;
      } else if (typeof inputData.response === 'object' && inputData.response?.content) {
        response = inputData.response.content;
      }
    } else if (inputData?.content && typeof inputData.content === 'string') {
      response = inputData.content;
    } else if (inputData?.cleaned && typeof inputData.cleaned === 'string') {
      response = inputData.cleaned;
    } else if (inputData?.text && typeof inputData.text === 'string') {
      response = inputData.text;
    } else if (typeof inputData === 'object' && inputData !== null) {
      console.warn('[StreamWriter] Received unexpected object format:', Object.keys(inputData));
      response = JSON.stringify(inputData);
    }

    if (!response || response.trim().length === 0) {
      return {
        output: '',
        completed: false,
      };
    }

    if (properties?.publishToConversation === true) {
      if (!context.graphExecution) throw new Error('Conversation feed delivery requires the durable graph runtime');
      context.graphExecution.dispatch({ kind: 'conversation_feed', payload: {
        content: response,
        timestamp: Date.now(),
        ...(context.cognitiveMode ? { cognitiveMode: context.cognitiveMode } : {}),
      } });
    }

    return {
      output: response,
      response: response, // Alias for handler compatibility
      completed: true,
      displayTrigger: { output: response, completed: true },
    };
  },
});
