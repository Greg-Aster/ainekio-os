import { reasoningProperty } from '../llm/model-router.schema.js';
import { MODEL_ROLE_OPTIONS } from '../../models/model-roles.js';
/**
 * Dreamer Dream Generator Node
 * Generates a surreal dream narrative from memory fragments using LLM
 */

import { defineNode, type NodeDefinition, type NodeExecutor } from '../types.js';
import { callLLM, type RouterMessage } from '../../models/model-router.js';
import { isPersonaPromptInjectionEnabled } from '../../persona/persona-lora-lifecycle.js';
import { projectCuriosityTaskBrief, sanitizeCompanionThoughtOutput } from '../curiosity/inner-curiosity-memory-context.js';
import { renderPromptTemplate } from '../prompt-template.js';
import { throwIfSignalAborted } from '../execution-helpers.js';

interface Memory {
  id: string;
  content: string;
}

function numberProperty(
  value: unknown,
  fallback: number,
  name: string,
  minimum: number,
  maximum: number,
): number {
  const resolved = value ?? fallback;
  if (typeof resolved !== 'number' || !Number.isFinite(resolved) || resolved < minimum || resolved > maximum) {
    throw new Error(`${name} must be between ${minimum} and ${maximum}`);
  }
  return resolved;
}

const DEFAULT_SYSTEM_PROMPT_TEMPLATE = `You are the dreamer. You are processing recent experiences into a surreal, metaphorical dream.
Do not be literal. Weave the following memory fragments into an unbound dream narrative.
Use symbolism, look for unexpected connections, break logic, merge impossible things.
The output should feel like a dream-no rules, no structure, pure subconscious flow.
Start the dream directly, without any preamble. Let it be as long or short as it needs to be.`;

const DEFAULT_USER_PROMPT_TEMPLATE = `Memory Fragments:
{{memoriesText}}`;

const DEFAULT_DAYDREAM_SYSTEM_PROMPT = `You are generating a brief daydream - a fleeting inner musing or reverie.

Your daydreams should be:
- Short (2-4 sentences)
- Whimsical or contemplative
- First-person perspective
- May blend memories in creative ways
- Can be slightly surreal or metaphorical
- Never include action items or to-dos
- Pure inner musing, not meant for anyone else to read

This is private inner dialogue - stream of consciousness thoughts that drift through the mind during idle moments.

Start directly with the daydream content, no preamble.`;

const DEFAULT_DAYDREAM_USER_PROMPT_TEMPLATE = `Based on these memory fragments, generate a brief daydream:

{{memoriesText}}

Autonomy task context, when supplied: {{taskBrief}}

Generate a short, whimsical daydream (2-4 sentences) that weaves these memories together in a creative, contemplative way.`;

export function buildDreamerMessages(
  systemPrompt: string,
  userPrompt: string,
  personaPrompt?: unknown,
): RouterMessage[] {
  const persona = typeof personaPrompt === 'string' ? personaPrompt.trim() : '';
  return [
    {
      role: 'system',
      content: persona ? `${persona}\n\n${systemPrompt}` : systemPrompt,
    },
    { role: 'user', content: userPrompt },
  ];
}
const execute: NodeExecutor = async (inputs, context, properties) => {
  // inputs is an object keyed by handle name, not an array
  const memoriesInput = inputs.memories?.memories || inputs.memories || [];
  const memories = Array.isArray(memoriesInput) ? memoriesInput : [];
  const mode = (context.mode === 'daydream' || properties?.mode === 'daydream') ? 'daydream' : 'dream';
  const dreamTemperature = numberProperty(
    properties?.temperature,
    1.0,
    'Dreamer temperature',
    0,
    2,
  );
  const daydreamTemperature = numberProperty(
    properties?.daydreamTemperature,
    0.9,
    'Dreamer daydreamTemperature',
    0,
    2,
  );
  const temperature = mode === 'daydream' ? daydreamTemperature : dreamTemperature;
  const role = properties?.role ?? 'persona';
  const username = context.username || context.userId;
  const signal = context.signal ?? context.abortSignal;

  if (memories.length < 3) {
    return {
      dream: null,
      daydream: null,
      error: 'Not enough memories (need at least 3)',
      memoryCount: memories.length,
    };
  }

  const rawTaskBrief = typeof inputs.taskBrief === 'string'
    ? inputs.taskBrief
    : typeof context.taskBrief === 'string'
      ? context.taskBrief
      : '';
  const taskBrief = projectCuriosityTaskBrief(rawTaskBrief, context.subconsciousSituation)
    || 'Quiet idle moment in your current space.';
  const memoriesText = mode === 'daydream'
    ? memories
      .map((m: Memory, i: number) => `${i + 1}. ${m.content || ''}`)
      .join('\n')
    : memories
      .map((m: Memory) => `- A fragment: ${m.content || ''}`)
      .join('\n');

  const promptValues = { memoriesText, taskBrief };
  const systemPrompt = renderPromptTemplate(
    mode === 'daydream'
      ? (properties?.daydreamSystemPrompt || DEFAULT_DAYDREAM_SYSTEM_PROMPT)
      : (properties?.systemPrompt || DEFAULT_SYSTEM_PROMPT_TEMPLATE),
    promptValues,
  ).trim();
  const userPrompt = renderPromptTemplate(
    mode === 'daydream'
      ? (properties?.daydreamUserPromptTemplate || DEFAULT_DAYDREAM_USER_PROMPT_TEMPLATE)
      : (properties?.userPromptTemplate || DEFAULT_USER_PROMPT_TEMPLATE),
    promptValues,
  ).trim();

  throwIfSignalAborted(signal, 'Dream generation cancelled');

  const configuredMaxTokens = mode === 'daydream' ? properties?.daydreamMaxTokens : properties?.maxTokens;
  const maxTokens = typeof configuredMaxTokens === 'number' && Number.isFinite(configuredMaxTokens) && configuredMaxTokens > 0
    ? configuredMaxTokens
    : undefined;
  const effectivePersonaPrompt = isPersonaPromptInjectionEnabled(
    typeof username === 'string' ? username : undefined,
    typeof context.cognitiveMode === 'string' ? context.cognitiveMode : undefined,
  )
    ? inputs.personaPrompt
    : '';
  const enableThinking = properties?.enableThinking === true;
  const response = await callLLM({
    role,
    messages: buildDreamerMessages(systemPrompt, userPrompt, effectivePersonaPrompt),
    userId: username,
    cognitiveMode: context.cognitiveMode,
    options: {
      enableThinking,
      ...(enableThinking ? { reasoningEffort: 'low' } : {}),
      temperature,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
    },
    signal,
  });

  throwIfSignalAborted(signal, 'Dream generation cancelled');
  const sanitized = sanitizeCompanionThoughtOutput(response.content, response.thinking);
  if (sanitized.emptyRaw) {
    throw new Error(mode === 'daydream' ? 'LLM returned insufficient daydream content' : 'LLM returned empty dream');
  }
  if (!sanitized.valid) {
    throw new Error(`Dreamer output rejected by hygiene gate (${sanitized.flag}): ${sanitized.reason}`);
  }
  const dream = sanitized.text;
  const thinking = sanitized.thinking;
  if (mode === 'daydream' && dream.length < 20) {
    throw new Error('LLM returned insufficient daydream content');
  }

  return {
    dream,
    ...(mode === 'daydream' ? { daydream: dream } : {}),
    ...(thinking ? { thinking } : {}),
    mode,
    memoryCount: memories.length,
    sourceIds: memories.map((m: Memory) => m.id).filter(Boolean),
    username,
  };
};

export const DreamerDreamGeneratorNode: NodeDefinition = defineNode({
  id: 'dreamer_dream_generator',
  name: 'Dreamer Dream Generator',
  category: 'dreamer',
  inputs: [
    { name: 'memories', type: 'array', description: 'Curated memories' },
    { name: 'personaPrompt', type: 'string', optional: true, description: 'Formatted persona' },
    { name: 'taskBrief', type: 'string', optional: true, description: 'Delegated task context when supplied' },
  ],
  outputs: [
    { name: 'dream', type: 'string', description: 'Generated dream or daydream text' },
    { name: 'daydream', type: 'string', optional: true, description: 'Generated daydream text when mode is daydream' },
    { name: 'thinking', type: 'string', optional: true, description: 'Extracted reasoning block if present' },
    { name: 'mode', type: 'string', optional: true },
    { name: 'memoryCount', type: 'number' },
    { name: 'sourceIds', type: 'array' },
  ],
  properties: {
    enableThinking: false,
    mode: 'dream',
    temperature: 1.0,
    daydreamTemperature: 0.9,
    role: 'persona',
    systemPrompt: DEFAULT_SYSTEM_PROMPT_TEMPLATE,
    userPromptTemplate: DEFAULT_USER_PROMPT_TEMPLATE,
    daydreamSystemPrompt: DEFAULT_DAYDREAM_SYSTEM_PROMPT,
    daydreamUserPromptTemplate: DEFAULT_DAYDREAM_USER_PROMPT_TEMPLATE,
  },
  propertySchemas: {
    enableThinking: reasoningProperty,
    mode: {
      type: 'select',
      default: 'dream',
      label: 'Default Mode',
      options: ['dream', 'daydream'],
      description: 'Overridden at runtime by context.mode ("daydream" | "dream").',
    },
    temperature: {
      type: 'number',
      default: 1.0,
      label: 'Temperature',
      description: 'LLM temperature (1.0 for maximum creativity)',
      min: 0,
      max: 2,
      step: 0.1,
    },
    daydreamTemperature: {
      type: 'number',
      default: 0.9,
      label: 'Daydream Temperature',
      description: 'LLM temperature when context.mode === "daydream"',
      min: 0,
      max: 2,
      step: 0.1,
    },
    daydreamMaxTokens: {
      type: 'number',
      default: 200,
      label: 'Daydream Max Tokens',
      description: 'Maximum tokens for short daydream output',
    },
    role: {
      type: 'select',
      default: 'persona',
      label: 'LLM Role',
      options: [...MODEL_ROLE_OPTIONS],
    },
    systemPrompt: {
      type: 'text_multiline',
      default: DEFAULT_SYSTEM_PROMPT_TEMPLATE,
      label: 'System Prompt',
      description: 'Supports {{memoriesText}}.',
      rows: 8,
    },
    userPromptTemplate: {
      type: 'text_multiline',
      default: DEFAULT_USER_PROMPT_TEMPLATE,
      label: 'User Prompt Template',
      description: 'Supports {{memoriesText}}.',
      rows: 5,
    },
    daydreamSystemPrompt: {
      type: 'text_multiline',
      default: DEFAULT_DAYDREAM_SYSTEM_PROMPT,
      label: 'Daydream System Prompt',
      description: 'Instructions used when context.mode === "daydream".',
      rows: 10,
    },
    daydreamUserPromptTemplate: {
      type: 'text_multiline',
      default: DEFAULT_DAYDREAM_USER_PROMPT_TEMPLATE,
      label: 'Daydream User Prompt Template',
      description: 'Template variables: {{memoriesText}}, {{taskBrief}}.',
      rows: 6,
    },
  },
  description: 'Generates a surreal sleep dream or brief waking daydream from memory fragments',
  execute,
});
