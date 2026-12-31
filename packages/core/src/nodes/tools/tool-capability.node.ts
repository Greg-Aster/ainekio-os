/**
 * Tool Capability Node (Scope 4)
 *
 * Declarative Orange capability card wired directly onto a reasoning model's
 * `tools` port on the Svelte Flow canvas.
 */

import { CANONICAL_EMBODIED_TOOL_NAMES } from '../../graph/cognitive-graph-contract.js';
import { defineNode, type NodeDefinition } from '../types.js';

const TOOL_NAME_OPTIONS = [
  { value: 'sense_environment', label: 'sense_environment — Inspect camera, detections & clearance' },
  { value: 'move_body', label: 'move_body — Walk, turn, or approach a visual target' },
  { value: 'control_posture_or_expression', label: 'control_posture_or_expression — Posture, balance & expression' },
  { value: 'speak_aloud', label: 'speak_aloud — Speak aloud or emit inner thought' },
  { value: 'delegate_operator', label: 'delegate_operator — Delegate specialist workflow or agent' },
  { value: 'complete_or_park_objective', label: 'complete_or_park_objective — Finish or park active goal' },
] as const;

export const ToolCapabilityNode: NodeDefinition = defineNode({
  id: 'tool_capability',
  name: 'Tool Capability',
  category: 'skill',
  description: 'Declares one native tool capability wired onto a reasoning model tools input (Scope 4). Multiple Tool Capability nodes may fan into model_router.tools.',
  inputs: [],
  outputs: [
    {
      name: 'tool',
      type: 'object',
      primary: true,
      description: 'Declarative tool capability bound to the reasoning model',
    },
  ],
  properties: {
    toolName: 'sense_environment',
    descriptionOverride: '',
    customSchemaJson: '',
  },
  propertySchemas: {
    toolName: {
      type: 'string',
      default: 'sense_environment',
      label: 'Tool Name',
      description: 'Select one of the 6 canonical embodied tools or enter a custom tool identifier.',
      required: true,
      canvas: 'primary',
      placeholder: 'sense_environment',
      options: [...TOOL_NAME_OPTIONS],
      validation: {
        pattern: '^[a-zA-Z0-9_.-]+$',
        message: 'Use letters, numbers, underscores, hyphens, or dots for tool identifiers.',
      },
    },
    descriptionOverride: {
      type: 'text_multiline',
      default: '',
      label: 'Description Note',
      description: 'Optional informational note or custom description override for this tool capability.',
      placeholder: 'Optional notes about when the agent should use this tool...',
      rows: 2,
      canvas: 'expanded',
    },
    customSchemaJson: {
      type: 'text_multiline',
      default: '',
      label: 'Custom Tool JSON Schema',
      description: 'Optional OpenAI-compatible function tool JSON schema for custom non-embodied tools. Leave empty for the 6 canonical embodied tools.',
      placeholder: '{"type":"function","function":{"name":"custom_tool","parameters":{"type":"object","properties":{}}}}',
      rows: 4,
      advanced: true,
    },
  },
  presentation: {
    badges: [{ label: 'Scope 4 Tool', tone: 'info' }],
  },
  tags: ['tool', 'capability', 'scope4', 'embodied', ...CANONICAL_EMBODIED_TOOL_NAMES],
  execute: async (_inputs, _context, nodeProperties) => {
    const toolName = typeof nodeProperties?.toolName === 'string' && nodeProperties.toolName.trim()
      ? nodeProperties.toolName.trim()
      : 'sense_environment';
    const descriptionOverride = typeof nodeProperties?.descriptionOverride === 'string' && nodeProperties.descriptionOverride.trim()
      ? nodeProperties.descriptionOverride.trim()
      : undefined;
    let customSchema: Record<string, unknown> | undefined;
    if (typeof nodeProperties?.customSchemaJson === 'string' && nodeProperties.customSchemaJson.trim()) {
      try {
        const parsed = JSON.parse(nodeProperties.customSchemaJson);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          customSchema = parsed as Record<string, unknown>;
        }
      } catch {
        // Keep superstep execution resilient; invalid JSON is surfaced by capability inspection.
      }
    }
    return {
      tool: {
        toolName,
        ...(descriptionOverride ? { descriptionOverride } : {}),
        ...(customSchema ? { customSchema } : {}),
      },
    };
  },
});
