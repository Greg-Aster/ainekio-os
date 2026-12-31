/**
 * Unified Node Definition Types
 *
 * This file defines the unified NodeDefinition interface that combines
 * schema (visual editor) and executor (runtime) in a single definition.
 *
 * Industry standard pattern based on ComfyUI, Unreal Blueprints, and Node-RED.
 */

import type { ConversationMessage } from '../buffers/conversation-buffer.js';

// ============================================================================
// CATEGORY TYPES
// ============================================================================

export type NodeCategory =
  | 'input'
  | 'router'
  | 'context'
  | 'environment'
  | 'operator'
  | 'chat'
  | 'model'
  | 'skill'
  | 'output'
  | 'control_flow'
  | 'memory'
  | 'utility'
  | 'agent'
  | 'config'
  | 'persona'
  | 'thought'
  | 'dreamer'
  | 'curiosity'
  | 'curator'
  | 'safety'
  | 'emulation'
  | 'agency'
  | 'cognitive'
  | 'active-operator';

// ============================================================================
// SLOT TYPES (for node inputs/outputs)
// ============================================================================

export type SlotType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'object'
  | 'array'
  | 'message'
  | 'context'
  | 'cognitiveMode'
  | 'user'
  | 'memory'
  | 'llm_response'
  | 'decision'
  | 'any';

export interface NodeSlot {
  name: string;
  type: SlotType;
  optional?: boolean;
  description?: string;
  /** Human-readable label; the stable handle ID remains `name`. */
  label?: string;
  /** Optional visual group for large port contracts. */
  group?: string;
  /** Keep this port visible when a schema-driven node is collapsed. */
  primary?: boolean;
  /** Describe the property selection required for this output to contain data. */
  enabledBy?: {
    property: string;
    includes: string;
    warning?: string;
  };
}

// ============================================================================
// PROPERTY TYPES (for node configuration)
// ============================================================================

export type PropertyType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'select'
  | 'slider'
  | 'color'
  | 'json'
  | 'text_multiline'
  | 'toggle'      // Boolean toggle switch
  | 'text'        // Single-line text input
  | 'tags'        // Tag array input
  | 'multiselect'; // Multiple selection dropdown

/** Serializable validation rules shared by the editor and graph validator. */
export interface PropertyValidation {
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  message?: string;
}

export interface PropertySchema {
  type: PropertyType;
  default: any;
  label?: string;
  description?: string;
  /** Render this setting in the canvas and inspector advanced sections. */
  advanced?: boolean;
  /**
   * Optional canvas placement override. Prompt-like multiline fields are
   * primary by default; other non-advanced fields appear when the node expands.
   */
  canvas?: 'primary' | 'expanded';
  /** Semantic text shown when an empty value has useful behavior. */
  emptyLabel?: string;
  /** Optional editor-owned suggestion provider for string settings. */
  suggestions?: 'environment-sessions' | 'environment-expressions';
  min?: number;
  max?: number;
  step?: number;
  options?: string[] | { value: string; label: string }[];
  required?: boolean;
  placeholder?: string;
  rows?: number;
  validation?: PropertyValidation;
}

export type NodePresentationBadgeTone = 'neutral' | 'info' | 'success' | 'warning';

export interface NodePresentationBadge {
  label: string;
  tone?: NodePresentationBadgeTone;
}

export interface NodePresentationStatusField {
  output: string;
  label: string;
  format?: 'text' | 'availability' | 'relative-time';
  hideWhenEmpty?: boolean;
}

/** Serializable hints consumed by the shared graph-node renderer. */
export interface NodePresentation {
  defaultExpanded?: boolean;
  badges?: NodePresentationBadge[];
  statusTitle?: string;
  statusFields?: NodePresentationStatusField[];
}

// ============================================================================
// SCHEDULER CONTRACT
// ============================================================================

export type NodeActivationMode = 'required-inputs' | 'any-input' | 'always';

/** Runtime readiness owned by the graph scheduler. */
export interface NodeExecutionPolicy {
  activation: NodeActivationMode;
  /** Stable input handles that must all receive active data. */
  requiredInputs: string[];
  /** Pure model output that can be regenerated after downstream validation feedback. */
  modelOutput?: string;
  /** This node can receive ordered execution input without replaying earlier work. */
  eventInput?: boolean;
}

/** A consumer rejected one input's content, not execution or transport itself. */
export class NodeInputValidationError extends Error {
  constructor(readonly input: string, message: string) {
    super(message);
    this.name = 'NodeInputValidationError';
  }
}

export interface ModelOutputFeedback {
  response: string;
  error: string;
  consumerId: string;
}

// ============================================================================
// EXECUTION CONTEXT
// ============================================================================

export interface ProgressEvent {
  type: 'model_loading' | 'model_waiting' | 'model_ready' | 'model_switch' | 'status';
  message: string;
  model?: string;
  currentModel?: string;
  elapsedMs?: number;
}

export interface NodeExecutionContext {
  sessionId?: string;
  userId?: string;
  userMessage?: string;
  /** Original admission identity when this user input is forwarded between workflows. */
  userMessageEntry?: ConversationMessage;
  cognitiveMode?: 'dual' | 'agent' | 'emulation' | 'environment';
  originatingCognitiveMode?: 'dual' | 'agent' | 'emulation' | 'environment';
  conversationHistory?: any[];
  contextPackage?: any;
  contextInfo?: string;
  allowMemoryWrites?: boolean;
  useOperator?: boolean;
  audioBuffer?: Buffer | ArrayBuffer;
  audioFormat?: 'wav' | 'webm' | 'mp3';
  emitProgress?: (event: ProgressEvent) => void;
  /** Emit arbitrary events to the graph executor (for streaming to client) */
  emitEvent?: (type: string, data: any) => void;
  /** Persisted consumer feedback for this model occurrence, absent on normal calls. */
  modelOutputFeedback?: ModelOutputFeedback;
  /** Precomputed single-hop environment routing and task plan without an interpretationFence. */
  precomputedEnvironmentPlan?: {
    route: Record<string, unknown>;
    response: string;
  };
  [key: string]: any;
}

export type NodeExecutor = (
  inputs: Record<string, any>,
  context: NodeExecutionContext,
  nodeProperties?: Record<string, any>
) => Promise<Record<string, any>>;

// ============================================================================
// UNIFIED NODE DEFINITION
// ============================================================================

/**
 * Unified Node Definition
 *
 * Combines schema (visual representation) and executor (runtime logic)
 * in a single, self-contained definition.
 *
 * Each node file exports one NodeDefinition that includes:
 * - Visual metadata (id, name, category, colors)
 * - Input/output slot definitions
 * - Property schemas for configuration
 * - The execute() function for runtime behavior
 */
export interface NodeDefinition {
  // ---- Identity ----
  /** Unique identifier (e.g., 'user_input', 'model_router') */
  id: string;
  /** Display name shown in visual editor */
  name: string;
  /** Category for grouping in palette */
  category: NodeCategory;

  // ---- Visual ----
  /** Text/border color (hex) */
  color: string;
  /** Background color (hex) */
  bgColor: string;
  /** Optional default size [width, height] */
  size?: [number, number];

  // ---- Schema ----
  /** Input slot definitions */
  inputs: NodeSlot[];
  /** Output slot definitions */
  outputs: NodeSlot[];
  /** Default property values */
  properties?: Record<string, any>;
  /** Rich property schemas for auto-generating widgets */
  propertySchemas?: Record<string, PropertySchema>;
  /** Help text / documentation */
  description: string;
  /** Declarative visual-editor behavior; never changes runtime execution. */
  presentation?: NodePresentation;

  /** Annotation-only nodes are persisted but never invoke a runtime executor. */
  editorOnly?: boolean;

  /** Declarative scheduler readiness; materialized for every registered node. */
  execution: NodeExecutionPolicy;

  // ---- Executor ----
  /** Runtime execution function */
  execute: NodeExecutor;

  // ---- Metadata ----
  /** Schema version for migration support */
  version?: string;
  /** Mark as deprecated (will show warning in editor) */
  deprecated?: boolean;
  /** Alternative node IDs that should resolve to this node */
  aliases?: string[];
  /** Tags for search/filtering */
  tags?: string[];
}

const FORBIDDEN_PROPERTY_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const RGB_COLOR_RE = /^rgba?\([ ]*(?:\d{1,3}(?:\.\d+)?%?|\.\d+%?)[ ]*(?:,[ ]*(?:\d{1,3}(?:\.\d+)?%?|\.\d+%?)[ ]*,[ ]*(?:\d{1,3}(?:\.\d+)?%?|\.\d+%?)(?:[ ]*,[ ]*(?:0|1|0?\.\d+|\d{1,3}(?:\.\d+)?%))?|[ ]+(?:\d{1,3}(?:\.\d+)?%?|\.\d+%?)[ ]+(?:\d{1,3}(?:\.\d+)?%?|\.\d+%?)(?:[ ]*\/[ ]*(?:0|1|0?\.\d+|\d{1,3}(?:\.\d+)?%))?)[ ]*\)$/i;
const HSL_COLOR_RE = /^hsla?\([ ]*\d{1,3}(?:\.\d+)?(?:deg|rad|grad|turn)?[ ]*(?:,[ ]*\d{1,3}(?:\.\d+)?%[ ]*,[ ]*\d{1,3}(?:\.\d+)?%(?:[ ]*,[ ]*(?:0|1|0?\.\d+|\d{1,3}(?:\.\d+)?%))?|[ ]+\d{1,3}(?:\.\d+)?%[ ]+\d{1,3}(?:\.\d+)?%(?:[ ]*\/[ ]*(?:0|1|0?\.\d+|\d{1,3}(?:\.\d+)?%))?)[ ]*\)$/i;
const NAMED_COLOR_RE = /^[a-z]{3,20}$/i;

export function isForbiddenPropertyKey(key: string): boolean {
  return FORBIDDEN_PROPERTY_KEYS.has(key);
}

export function isSafeCssColor(value: string): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return HEX_COLOR_RE.test(trimmed)
    || RGB_COLOR_RE.test(trimmed)
    || HSL_COLOR_RE.test(trimmed)
    || NAMED_COLOR_RE.test(trimmed);
}

function setOwnProperty(target: Record<string, any>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function hasForbiddenPrototypeKey(value: unknown, seen = new WeakSet<object>()): boolean {
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some(item => hasForbiddenPrototypeKey(item, seen));
  }
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_PROPERTY_KEYS.has(key)) return true;
    if (hasForbiddenPrototypeKey((value as Record<string, unknown>)[key], seen)) return true;
  }
  return false;
}

function clonePropertyValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(item => clonePropertyValue(item)) as T;
  }

  if (value && typeof value === 'object') {
    const cloned: Record<string, unknown> = {};
    for (const [key, nestedValue] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_PROPERTY_KEYS.has(key)) continue;
      setOwnProperty(cloned, key, clonePropertyValue(nestedValue));
    }
    return cloned as T;
  }

  return value;
}

export function materializeProperties(
  defaults?: Record<string, any>,
  propertySchemas?: Record<string, PropertySchema>,
  overrides?: Record<string, any>,
): Record<string, any> {
  const properties: Record<string, any> = {};

  for (const [key, value] of Object.entries(defaults || {})) {
    if (FORBIDDEN_PROPERTY_KEYS.has(key)) continue;
    setOwnProperty(properties, key, clonePropertyValue(value));
  }

  for (const [key, schema] of Object.entries(propertySchemas || {})) {
    if (FORBIDDEN_PROPERTY_KEYS.has(key)) continue;
    if (!Object.hasOwn(properties, key) && Object.hasOwn(schema, 'default')) {
      setOwnProperty(properties, key, clonePropertyValue(schema.default));
    }
  }

  for (const [key, value] of Object.entries(overrides || {})) {
    if (FORBIDDEN_PROPERTY_KEYS.has(key)) continue;
    setOwnProperty(properties, key, clonePropertyValue(value));
  }

  return properties;
}

export function materializeNodeProperties(
  node: Pick<NodeDefinition, 'properties' | 'propertySchemas'>,
  overrides?: Record<string, any>,
): Record<string, any> {
  return materializeProperties(node.properties, node.propertySchemas, overrides);
}

// ============================================================================
// CATEGORY COLORS
// ============================================================================

export const categoryColors: Record<NodeCategory, { color: string; bgColor: string }> = {
  input: { color: '#60a5fa', bgColor: '#1e3a8a' },      // Blue
  router: { color: '#fbbf24', bgColor: '#92400e' },     // Amber
  context: { color: '#22d3ee', bgColor: '#155e75' },    // Cyan
  environment: { color: '#2dd4bf', bgColor: '#115e59' }, // Teal
  operator: { color: '#a78bfa', bgColor: '#5b21b6' },   // Purple
  chat: { color: '#ef4444', bgColor: '#991b1b' },       // Red
  model: { color: '#ef4444', bgColor: '#991b1b' },      // Red
  skill: { color: '#fb923c', bgColor: '#9a3412' },      // Orange
  output: { color: '#4ade80', bgColor: '#166534' },     // Green
  control_flow: { color: '#818cf8', bgColor: '#4338ca' }, // Indigo
  memory: { color: '#c084fc', bgColor: '#7e22ce' },     // Violet
  utility: { color: '#94a3b8', bgColor: '#475569' },    // Slate
  agent: { color: '#22d3ee', bgColor: '#155e75' },      // Cyan
  config: { color: '#fde047', bgColor: '#854d0e' },     // Yellow
  persona: { color: '#e879f9', bgColor: '#86198f' },    // Fuchsia
  thought: { color: '#67e8f9', bgColor: '#0e7490' },    // Sky
  dreamer: { color: '#d8b4fe', bgColor: '#6b21a8' },    // Light Purple
  curiosity: { color: '#fcd34d', bgColor: '#a16207' },  // Gold
  curator: { color: '#86efac', bgColor: '#14532d' },    // Light Green
  safety: { color: '#fca5a5', bgColor: '#7f1d1d' },     // Light Red
  emulation: { color: '#a5b4fc', bgColor: '#3730a3' },  // Light Indigo
  agency: { color: '#f59e0b', bgColor: '#78350f' },     // Warm Amber (desires, autonomy)
  cognitive: { color: '#38bdf8', bgColor: '#0c4a6e' },  // Sky Blue (reasoning, planning)
  'active-operator': { color: '#8b5cf6', bgColor: '#4c1d95' }, // Violet (autonomous operation)
};

/** Functional styling for shared nodes whose catalog category names a domain. */
export function getNodeFunctionalCategory(node: { id: string; category: NodeCategory; execution?: { modelOutput?: string } }) {
  const functionalCategories: Record<string, NodeCategory> = {
    environment_bridge_input: 'input', environment_image_input: 'input', environment_event_request: 'input',
    robot_status: 'input', environment_conversation_result: 'input',
    persona_loader: 'input', environment_context_builder: 'context',
    environment_send_action: 'output', environment_send_text: 'output', environment_conversation_delivery: 'output',
    environment_conversation: 'model', workflow_call: 'control_flow',
  };
  return node.execution?.modelOutput ? 'model' : functionalCategories[node.id] ?? node.category;
}

export function getNodeColors(node: { id: string; category: NodeCategory; execution?: { modelOutput?: string } }) {
  return categoryColors[getNodeFunctionalCategory(node)];
}

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

/**
 * Type guard to check if an object is a valid NodeDefinition
 */
export function isNodeDefinition(obj: unknown): obj is NodeDefinition {
  if (typeof obj !== 'object' || obj === null) return false;
  const node = obj as Partial<NodeDefinition>;
  return (
    typeof node.id === 'string' &&
    typeof node.name === 'string' &&
    typeof node.category === 'string' &&
    typeof node.execute === 'function' &&
    Array.isArray(node.inputs) &&
    Array.isArray(node.outputs)
  );
}

/**
 * Helper to create a node definition with category colors applied
 */
export function defineNode(
  definition: Omit<NodeDefinition, 'color' | 'bgColor' | 'execution'> & {
    color?: string;
    bgColor?: string;
    execution?: Partial<NodeExecutionPolicy>;
  }
): NodeDefinition {
  const colors = getNodeColors(definition);
  const requiredInputs = definition.execution?.requiredInputs
    ?? definition.inputs.filter(input => !input.optional).map(input => input.name);
  return {
    ...definition,
    color: definition.color ?? colors.color,
    bgColor: definition.bgColor ?? colors.bgColor,
    execution: {
      activation: definition.execution?.activation
        ?? (requiredInputs.length > 0 ? 'required-inputs' : 'any-input'),
      requiredInputs,
      ...(definition.execution?.modelOutput ? { modelOutput: definition.execution.modelOutput } : {}),
      ...(definition.execution?.eventInput ? { eventInput: true } : {}),
    },
  };
}

// ============================================================================
// SCHEMA EXTRACTION (for frontend compatibility)
// ============================================================================

/**
 * Extract just the schema portion (for frontend visual editor)
 * This maintains backward compatibility with the existing frontend
 */
export interface NodeSchema {
  id: string;
  name: string;
  category: NodeCategory;
  color: string;
  bgColor: string;
  inputs: NodeSlot[];
  outputs: NodeSlot[];
  properties?: Record<string, any>;
  propertySchemas?: Record<string, PropertySchema>;
  description: string;
  presentation?: NodePresentation;
  editorOnly?: boolean;
  execution: NodeExecutionPolicy;
  size?: [number, number];
  version?: string;
  deprecated?: boolean;
  aliases?: string[];
  tags?: string[];
  documentation?: {
    complete: boolean;
    missingInputs: string[];
    missingOutputs: string[];
    missingProperties: string[];
  };
}

/**
 * Extract schema from a NodeDefinition (drops the execute function)
 */
export function extractSchema(node: NodeDefinition): NodeSchema {
  const activationBadge: NodePresentationBadge = node.editorOnly
    ? { label: 'Editor only', tone: 'info' }
    : node.execution.activation === 'always'
      ? { label: 'Always runs', tone: 'warning' }
      : node.execution.activation === 'required-inputs'
        ? { label: 'Requires inputs', tone: 'neutral' }
        : { label: 'Active path', tone: 'neutral' };
  const presentation: NodePresentation = {
    ...(node.presentation || {}),
    badges: [activationBadge, ...(node.presentation?.badges || [])],
  };
  const documentation = {
    complete: true,
    missingInputs: node.inputs.filter(slot => !slot.description?.trim()).map(slot => slot.name),
    missingOutputs: node.outputs.filter(slot => !slot.description?.trim()).map(slot => slot.name),
    missingProperties: Object.entries(node.propertySchemas || {})
      .filter(([, schema]) => !schema.description?.trim())
      .map(([key]) => key),
  };
  documentation.complete = documentation.missingInputs.length === 0
    && documentation.missingOutputs.length === 0
    && documentation.missingProperties.length === 0;
  return {
    id: node.id,
    name: node.name,
    category: node.category,
    color: node.color,
    bgColor: node.bgColor,
    inputs: node.inputs,
    outputs: node.outputs,
    properties: materializeNodeProperties(node),
    propertySchemas: node.propertySchemas,
    description: node.description,
    presentation,
    editorOnly: node.editorOnly,
    execution: node.execution,
    size: node.size,
    version: node.version,
    deprecated: node.deprecated,
    aliases: node.aliases,
    tags: node.tags,
    documentation,
  };
}

function propertyIsEmpty(value: unknown): boolean {
  return value === undefined
    || value === null
    || value === ''
    || (Array.isArray(value) && value.length === 0);
}

function propertyOptionValue(option: string | { value: string; label: string }): string {
  return typeof option === 'string' ? option : option.value;
}

/**
 * Validate one schema-backed property without importing runtime node code.
 * The return value is suitable for inline editor feedback and server errors.
 */
export function validatePropertyValue(value: unknown, schema: PropertySchema): string | null {
  if (propertyIsEmpty(value)) {
    return schema.required ? 'A value is required.' : null;
  }

  const stringTypes: PropertyType[] = ['string', 'text', 'text_multiline', 'color'];
  if (stringTypes.includes(schema.type) && typeof value !== 'string') {
    return 'Expected text.';
  }
  if (schema.type === 'color' && (typeof value !== 'string' || !isSafeCssColor(value))) {
    return 'Expected a valid CSS color value.';
  }
  if ((schema.type === 'number' || schema.type === 'slider') && (
    typeof value !== 'number' || !Number.isFinite(value)
  )) {
    return 'Expected a finite number.';
  }
  if ((schema.type === 'boolean' || schema.type === 'toggle') && typeof value !== 'boolean') {
    return 'Expected true or false.';
  }
  if (schema.type === 'tags' && (
    !Array.isArray(value) || value.some(item => typeof item !== 'string')
  )) {
    return 'Expected a list of text tags.';
  }
  if (schema.type === 'multiselect' && !Array.isArray(value)) {
    return 'Expected a list of selected values.';
  }
  if (schema.type === 'json' && (typeof value !== 'object' || value === null)) {
    return 'Expected a JSON object or array.';
  }
  if (typeof value === 'object' && value !== null && hasForbiddenPrototypeKey(value)) {
    return 'Property value contains a forbidden prototype key.';
  }

  if (typeof value === 'number') {
    if (schema.min !== undefined && value < schema.min) return `Must be at least ${schema.min}.`;
    if (schema.max !== undefined && value > schema.max) return `Must be at most ${schema.max}.`;
  }

  if (typeof value === 'string') {
    if (schema.validation?.minLength !== undefined && value.length < schema.validation.minLength) {
      return schema.validation.message || `Must contain at least ${schema.validation.minLength} characters.`;
    }
    if (schema.validation?.maxLength !== undefined && value.length > schema.validation.maxLength) {
      return schema.validation.message || `Must contain at most ${schema.validation.maxLength} characters.`;
    }
    if (schema.validation?.pattern) {
      try {
        if (!new RegExp(schema.validation.pattern).test(value)) {
          return schema.validation.message || 'Value does not match the required format.';
        }
      } catch {
        return 'The node definition contains an invalid validation pattern.';
      }
    }
  }

  const optionValues = (schema.options || []).map(propertyOptionValue);
  if (schema.type === 'select' && optionValues.length > 0 && !optionValues.includes(String(value))) {
    return 'Select one of the available values.';
  }
  if (schema.type === 'multiselect' && optionValues.length > 0) {
    const invalid = (value as unknown[]).find(item => !optionValues.includes(String(item)));
    if (invalid !== undefined) return `Unknown selection: ${String(invalid)}.`;
  }

  return null;
}
