/**
 * Display Buffer Node
 *
 * System utility node that displays the current chat buffer contents.
 * When triggered, loads and displays the buffer content within the node UI.
 */

import { defineNode, type NodeDefinition, type NodeExecutor } from '../types.js';
import { loadBufferForUser } from '../../conversation-buffer.js';

const SIGNAL_ONLY_KEYS = new Set([
  'completed',
  'done',
  'ok',
  'persisted',
  'saved',
  'skipped',
  'status',
  'streamed',
  'success',
  'triggered',
]);

function isSignalOnlyObject(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return true;
  return entries.every(([key, val]) => (
    SIGNAL_ONLY_KEYS.has(key)
    && (typeof val === 'boolean' || val === null || val === undefined || typeof val === 'string')
  ));
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    const seen = new WeakSet<object>();
    try {
      return JSON.stringify(value, (_key, current) => {
        if (typeof current === 'bigint') return current.toString();
        if (current && typeof current === 'object') {
          if (seen.has(current)) return '[Circular]';
          seen.add(current);
        }
        return current;
      }, 2) ?? '';
    } catch {
      return '';
    }
  }
}

const execute: NodeExecutor = async (inputs, context) => {
  // Trigger input - any truthy value triggers the display
  const trigger = inputs.trigger ?? inputs[0];

  // If no trigger or trigger is false/null, don't display
  if (!trigger) {
    return {
      display: '',
      triggered: false,
      isEmpty: true,
    };
  }

  // Extract the response to display from the trigger input
  let displayContent = '';

  if (typeof trigger === 'string') {
    displayContent = trigger;
  } else if (trigger?.output && typeof trigger.output === 'string') {
    displayContent = trigger.output;
  } else if (trigger?.response && typeof trigger.response === 'string') {
    displayContent = trigger.response;
  } else if (trigger?.content && typeof trigger.content === 'string') {
    displayContent = trigger.content;
  } else if (trigger?.text && typeof trigger.text === 'string') {
    displayContent = trigger.text;
  } else if (typeof trigger === 'object' && trigger !== null && !isSignalOnlyObject(trigger)) {
    // For non-signal objects, serialize safely without failing on circular graphs
    displayContent = safeStringify(trigger);
  }

  // If still empty, load from buffer file (propagating locked-profile / storage errors)
  const username = typeof context.username === 'string' && context.username.trim() && context.username.trim() !== 'anonymous'
    ? context.username.trim()
    : '';
  if (!displayContent && username) {
    const mode = context.mode || context.dialogueType || 'conversation';
    const bufferMode = mode === 'inner' ? 'inner' : 'conversation';
    const messages = loadBufferForUser(username, bufferMode).messages;

    // Get the last generated entry for the selected dialogue buffer.
    const generatedRoles = bufferMode === 'inner'
      ? new Set(['reflection', 'dream', 'daydream', 'reasoning'])
      : new Set(['assistant']);
    const lastGenerated = [...messages].reverse().find(message => generatedRoles.has(message.role));
    if (lastGenerated) {
      displayContent = lastGenerated.content;
    }
  }

  console.log(`[DisplayBuffer] Displaying ${displayContent.length} chars`);

  return {
    display: displayContent,
    triggered: true,
    isEmpty: displayContent.length === 0,
    charCount: displayContent.length,
  };
};

export const DisplayBufferNode: NodeDefinition = defineNode({
  id: 'display_buffer',
  name: 'Display Buffer',
  category: 'output',
  inputs: [
    { name: 'trigger', type: 'any', description: 'Trigger input - connects to stream_writer output' },
  ],
  outputs: [
    { name: 'display', type: 'string', description: 'Content being displayed' },
    { name: 'triggered', type: 'boolean', description: 'Whether display was triggered' },
    { name: 'charCount', type: 'number', description: 'Character count of displayed content' },
  ],
  properties: {},
  propertySchemas: {},
  description: 'Displays chat buffer contents in the node UI when triggered',
  execute,
});
