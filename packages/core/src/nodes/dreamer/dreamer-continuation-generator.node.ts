import { reasoningProperty } from '../llm/model-router.schema.js';
import { MODEL_ROLE_OPTIONS } from '../../models/model-roles.js';
/**
 * Dreamer Continuation Generator Node
 * Generates continuation dreams that build on previous dream narrative
 */

import { createHash } from 'node:crypto';
import { defineNode, type NodeDefinition, type NodeExecutor } from '../types.js';
import { callLLM, type RouterMessage } from '../../models/model-router.js';
import { audit } from '../../system/audit.js';
import { sanitizeCompanionThoughtOutput } from '../curiosity/inner-curiosity-memory-context.js';
import { renderPromptTemplate } from '../prompt-template.js';
import { throwIfSignalAborted } from '../execution-helpers.js';

interface DreamContinuation {
  dream: string;
  thinking?: string;
  index: number;
}

const MAX_CONTINUATIONS = 20;
const MAX_TOKENS = 32_768;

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

function integerProperty(
  value: unknown,
  fallback: number,
  name: string,
  minimum: number,
  maximum: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || (resolved as number) < minimum || (resolved as number) > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return resolved as number;
}
export function resolveContinuationLimit(
  configuredMax: unknown,
  runDreamLimit: unknown,
): number {
  const propertyLimit = integerProperty(
    configuredMax,
    4,
    'Dreamer maxContinuations',
    0,
    MAX_CONTINUATIONS,
  );
  const totalLimit = integerProperty(
    runDreamLimit,
    propertyLimit + 1,
    'Dreamer maxDreams',
    1,
    Number.MAX_SAFE_INTEGER,
  );
  return Math.min(propertyLimit, totalLimit - 1);
}

export function resolveContinuationRoll(
  executionKey: unknown,
  continuationIndex: number,
  fallback: () => number = Math.random,
): number {
  const key = typeof executionKey === 'string' ? executionKey.trim() : '';
  if (!key) return fallback();
  const digest = createHash('sha256')
    .update(`${key}:dream-continuation:${continuationIndex}`)
    .digest();
  return digest.readUInt32BE(0) / 0x1_0000_0000;
}

const DEFAULT_SYSTEM_PROMPT = `You are continuing a surreal dream sequence. You only see the previous dream fragment - use it as inspiration,
but feel free to drift, fracture, merge, or completely transform. No coherence required.
Let the symbols mutate, emotions shift unexpectedly, logic dissolve. Dreams don't follow rules.
Do not summarize; let one dream bleed into another. No length limits.`;

const DEFAULT_USER_PROMPT_TEMPLATE = `Previous Dream Fragment:
{{lastDream}}

Let the dream continue, building on this fragment alone.`;

const execute: NodeExecutor = async (inputs, context, properties) => {
  // inputs is an object keyed by handle name, not an array
  const previousDreamInput = inputs.previousDream;
  let lastDream = previousDreamInput?.dream || previousDreamInput;
  const username = context.username || context.userId;
  const temperature = numberProperty(properties?.temperature, 1.0, 'Dreamer temperature', 0, 2);
  const continuationChance = numberProperty(
    properties?.continuationChance,
    0.75,
    'Dreamer continuationChance',
    0,
    1,
  );
  const maxContinuations = context.mode === 'daydream'
    ? 0
    : resolveContinuationLimit(properties?.maxContinuations, context.maxDreams);
  const maxTokens = integerProperty(
    properties?.maxTokens,
    800,
    'Dreamer maxTokens',
    1,
    MAX_TOKENS,
  );
  const role = properties?.role ?? 'persona';
  const systemPrompt = properties?.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
  const userPromptTemplate = properties?.userPromptTemplate ?? DEFAULT_USER_PROMPT_TEMPLATE;

  if (context.mode === 'daydream' || maxContinuations === 0) {
    return {
      dreams: [],
      count: 0,
      username,
    };
  }

  if (!lastDream || typeof lastDream !== 'string') {
    return {
      dreams: [],
      count: 0,
      error: 'No initial dream provided',
    };
  }

  const signal = (context.abortSignal ?? context.signal) as AbortSignal | undefined;
  const dreams: DreamContinuation[] = [];
  let continuationIndex = 0;

  while (continuationIndex < maxContinuations) {
    throwIfSignalAborted(signal, 'Dream continuation cancelled');
    const roll = resolveContinuationRoll(context.idempotencyKey, continuationIndex + 1);

    if (roll >= continuationChance) break;

    const userPrompt = renderPromptTemplate(userPromptTemplate, { lastDream });

    const messages: RouterMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ];

    const enableThinking = properties?.enableThinking === true;
    const response = await callLLM({
      role,
      messages,
      userId: username,
      cognitiveMode: context.cognitiveMode,
      options: {
        enableThinking,
        ...(enableThinking ? { reasoningEffort: 'low' } : {}),
        temperature,
        maxTokens,
      },
      signal,
    });

    throwIfSignalAborted(signal, 'Dream continuation cancelled');
    const sanitized = sanitizeCompanionThoughtOutput(response.content, response.thinking);
    if (sanitized.emptyRaw) throw new Error('LLM returned an empty dream continuation');
    if (!sanitized.valid) {
      throw new Error(`Dream continuation rejected by hygiene gate (${sanitized.flag}): ${sanitized.reason}`);
    }
    const continuation = sanitized.text;
    const thinking = sanitized.thinking;

    lastDream = continuation;
    continuationIndex++;
    dreams.push({
      dream: continuation,
      ...(thinking ? { thinking } : {}),
      index: continuationIndex,
    });

    audit({
      level: 'info',
      category: 'decision',
      event: 'dream_continuation_generated',
      details: {
        continuationIndex,
        length: continuation.length,
        username,
      },
      actor: 'dreamer',
    });
  }

  return {
    dreams,
    count: dreams.length,
    username,
  };
};

export const DreamerContinuationGeneratorNode: NodeDefinition = defineNode({
  id: 'dreamer_continuation_generator',
  name: 'Dreamer Continuation Generator',
  category: 'dreamer',
  inputs: [
    { name: 'previousDream', type: 'object', description: 'Previous dream data' },
  ],
  outputs: [
    { name: 'dreams', type: 'array', description: 'Continuation dreams' },
    { name: 'count', type: 'number' },
  ],
  properties: {
    enableThinking: false,
    temperature: 1.0,
    continuationChance: 0.75,
    maxContinuations: 4,
    maxTokens: 800,
    role: 'persona',
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    userPromptTemplate: DEFAULT_USER_PROMPT_TEMPLATE,
  },
  propertySchemas: {
    enableThinking: reasoningProperty,
    temperature: {
      type: 'number',
      default: 1.0,
      label: 'Temperature',
      min: 0,
      max: 2,
      step: 0.1,
    },
    continuationChance: {
      type: 'number',
      default: 0.75,
      label: 'Continuation Chance',
      description: 'Probability to continue (0-1)',
      min: 0,
      max: 1,
      step: 0.05,
    },
    maxContinuations: {
      type: 'number',
      default: 4,
      label: 'Max Continuations',
      min: 0,
      max: MAX_CONTINUATIONS,
      step: 1,
    },
    maxTokens: {
      type: 'number',
      default: 800,
      label: 'Max Tokens',
      description: 'Maximum tokens for each continuation response',
      min: 1,
      max: MAX_TOKENS,
      step: 1,
    },
    role: {
      type: 'select',
      default: 'persona',
      label: 'LLM Role',
      options: [...MODEL_ROLE_OPTIONS],
    },
    systemPrompt: {
      type: 'text_multiline',
      default: DEFAULT_SYSTEM_PROMPT,
      label: 'System Prompt',
      description: 'Instructions for dream continuation.',
      rows: 8,
    },
    userPromptTemplate: {
      type: 'text_multiline',
      default: DEFAULT_USER_PROMPT_TEMPLATE,
      label: 'User Prompt Template',
      description: 'Template variables: {{lastDream}}.',
      rows: 6,
    },
  },
  description: 'Generates continuation dreams that build on previous narrative',
  execute,
});
