import { reasoningProperty } from '../llm/model-router.schema.js';
import { callLLM, type RouterMessage } from '../../model-router.js';
import { isPersonaPromptInjectionEnabled } from '../../persona-lora-lifecycle.js';
import { renderPromptTemplate } from '../prompt-template.js';
import { defineNode, type NodeDefinition, type NodeExecutionContext } from '../types.js';
import {
  innerCuriosityMemoryContext,
  projectCuriosityTaskBrief,
  sanitizeCompanionThoughtOutput,
} from './inner-curiosity-memory-context.js';

const DEFAULT_SYSTEM_PROMPT = `You are {{personaName}}, reflecting privately in your own inner thoughts on recent experiences and what is happening around you.{{personaSection}}

Ask yourself one genuine, first-person curiosity question sparked by those experiences or your current surroundings—whether about a concrete object or place, an unfinished idea or project, a real-world topic to explore, or a pattern across events. Keep it natural, plain-text, and under 100 words.`;

const DEFAULT_USER_PROMPT = `Recent experiences:
{{memoriesText}}

Current situation:
{{taskBrief}}

What genuine question do I want to ask myself right now?`;

const DEFAULT_OUTWARD_SYSTEM_PROMPT = `{{personaPrompt}}

Looking back at these recent memories, you're genuinely curious about something. Ask the user ONE natural, conversational question that reflects your authentic curiosity.

Be yourself - ask in your own voice, not like an AI. Keep it under 20 words and make it feel like a real question you'd ask a friend.`;

const DEFAULT_OUTWARD_USER_PROMPT = `Recent experiences you're reflecting on:
{{memoriesText}}

Current situation:
{{taskBrief}}

What are you genuinely curious about? Ask one natural question.`;

const MAX_QUESTION_CHARS = 1_500;

export interface InnerCuriosityQuestionDependencies {
  callModel: typeof callLLM;
}

const DEFAULT_DEPENDENCIES: InnerCuriosityQuestionDependencies = { callModel: callLLM };

function throwIfAborted(context: NodeExecutionContext): void {
  const signal = (context.abortSignal ?? context.signal) as AbortSignal | undefined;
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new DOMException('Inner Curiosity question generation cancelled', 'AbortError');
}

function personaName(identity: unknown): string {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) {
    throw new Error('Inner Curiosity question generation requires active persona identity');
  }
  const name = (identity as Record<string, unknown>).name;
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('Inner Curiosity question generation requires persona.identity.name');
  }
  return name.trim();
}

function boundedNumber(
  value: unknown,
  fallback: number,
  label: string,
  minimum: number,
  maximum: number,
  integer = false,
): number {
  const selected = value === undefined ? fallback : value;
  if (typeof selected !== 'number' || !Number.isFinite(selected)
    || selected < minimum || selected > maximum || (integer && !Number.isSafeInteger(selected))) {
    throw new Error(`${label} must be ${integer ? 'an integer ' : ''}from ${minimum} to ${maximum}`);
  }
  return selected;
}

function resolveStageAwarePersonaPrompt(
  rawPersonaInput: unknown,
  username: string | undefined,
  cognitiveMode: unknown,
): string {
  const promptInjectionEnabled = isPersonaPromptInjectionEnabled(
    username,
    typeof cognitiveMode === 'string' ? cognitiveMode : undefined,
  );
  if (!promptInjectionEnabled) return '';
  if (typeof rawPersonaInput === 'string') return rawPersonaInput.trim();
  if (rawPersonaInput && typeof rawPersonaInput === 'object' && !Array.isArray(rawPersonaInput)) {
    const formatted = (rawPersonaInput as { formatted?: unknown }).formatted;
    if (typeof formatted === 'string') return formatted.trim();
  }
  return '';
}

export async function executeInnerCuriosityQuestionGenerator(
  inputs: Record<string, unknown>,
  context: NodeExecutionContext,
  properties: Record<string, unknown> = {},
  dependencies: InnerCuriosityQuestionDependencies = DEFAULT_DEPENDENCIES,
): Promise<Record<string, unknown>> {
  throwIfAborted(context);
  const memories = Array.isArray(inputs.memories) ? inputs.memories : [];
  const resolvedUsername = typeof context.username === 'string' && context.username.trim()
    ? context.username.trim()
    : typeof context.userId === 'string' && context.userId.trim()
      ? context.userId.trim()
      : undefined;
  const projectedBrief = projectCuriosityTaskBrief(inputs.taskBrief, context.subconsciousSituation)
    || 'Quiet idle moment in your current space.';

  if (context.curiosityMode === 'outward') {
    if (!resolvedUsername) {
      throw new Error('Curiosity Question Generator requires a username in graph context');
    }
    if (memories.length === 0) {
      return { status: 'skipped', hasValidQuestion: false, reason: 'no-memories', question: null, memoriesConsidered: 0 };
    }
    const memoriesText = innerCuriosityMemoryContext(memories, 'Outward Curiosity memories');
    const personaPrompt = resolveStageAwarePersonaPrompt(inputs.personaPrompt, resolvedUsername, context.cognitiveMode);
    const values = { personaPrompt, personaSection: personaPrompt ? `\n\n${personaPrompt}` : '', memoriesText, taskBrief: projectedBrief };
    const messages: RouterMessage[] = [
      {
        role: 'system',
        content: renderPromptTemplate(
          typeof properties.outwardSystemPrompt === 'string'
            ? properties.outwardSystemPrompt
            : DEFAULT_OUTWARD_SYSTEM_PROMPT,
          values,
        ).trim(),
      },
      {
        role: 'user',
        content: renderPromptTemplate(
          typeof properties.outwardUserPromptTemplate === 'string'
            ? properties.outwardUserPromptTemplate
            : DEFAULT_OUTWARD_USER_PROMPT,
          values,
        ).trim(),
      },
    ];
    const outwardTemperature = boundedNumber(
      properties.outwardTemperature,
      0.6,
      'Outward Curiosity question temperature',
      0,
      2,
    );
    const enableThinking = typeof properties?.enableThinking === 'boolean' ? properties.enableThinking : false;
    const signal = (context.abortSignal ?? context.signal) as AbortSignal | undefined;
    const response = await dependencies.callModel({
      role: 'persona',
      messages,
      userId: resolvedUsername,
      cognitiveMode: context.cognitiveMode,
      options: {
        enableThinking,
        ...(enableThinking ? { reasoningEffort: 'low' } : {}),
        temperature: outwardTemperature,
      },
      signal,
      onProgress: context.emitProgress,
    });
    throwIfAborted(context);
    const sanitized = sanitizeCompanionThoughtOutput(response.content, response.thinking);
    if (!sanitized.valid) {
      return {
        status: 'skipped',
        hasValidQuestion: false,
        question: null,
        reason: 'invalid-output',
        hygieneFlag: sanitized.flag,
        ...(sanitized.thinking ? { thinking: sanitized.thinking } : {}),
        memoriesConsidered: memories.length,
      };
    }
    return {
      status: 'generated',
      hasValidQuestion: true,
      question: sanitized.text,
      rawQuestion: sanitized.text,
      ...(sanitized.thinking ? { thinking: sanitized.thinking } : {}),
      username: resolvedUsername,
      memoriesConsidered: memories.length,
    };
  }

  if (inputs.personaLoaded !== true) {
    throw new Error('Inner Curiosity question generation requires confirmed persona loading');
  }
  if (memories.length === 0) {
    return { status: 'skipped', hasValidQuestion: false, reason: 'no-memories', memoriesConsidered: 0 };
  }
  const name = personaName(inputs.identity);
  const memoriesText = innerCuriosityMemoryContext(memories, 'Inner Curiosity memories');
  const personaPrompt = resolveStageAwarePersonaPrompt(inputs.personaPrompt, resolvedUsername, context.cognitiveMode);
  const personaSection = personaPrompt ? `\n\n${personaPrompt}` : '';
  const values = {
    personaName: name,
    personaPrompt,
    personaSection,
    memoriesText,
    taskBrief: projectedBrief,
  };
  const messages: RouterMessage[] = [
    {
      role: 'system',
      content: renderPromptTemplate(
        typeof properties.systemPrompt === 'string' ? properties.systemPrompt : DEFAULT_SYSTEM_PROMPT,
        values,
      ).trim(),
    },
    {
      role: 'user',
      content: renderPromptTemplate(
        typeof properties.userPromptTemplate === 'string' ? properties.userPromptTemplate : DEFAULT_USER_PROMPT,
        values,
      ).trim(),
    },
  ];
  const temperature = boundedNumber(properties.temperature, 0.8, 'Inner Curiosity question temperature', 0, 2);
  const maxTokens = properties.maxTokens === -1
    ? -1
    : boundedNumber(properties.maxTokens, 768, 'Inner Curiosity question maxTokens', 32, 4_096, true);
  const enableThinking = typeof properties?.enableThinking === 'boolean' ? properties.enableThinking : true;
  const signal = (context.abortSignal ?? context.signal) as AbortSignal | undefined;
  const response = await dependencies.callModel({
    role: 'persona',
    messages,
    userId: typeof context.userId === 'string' ? context.userId : context.username,
    cognitiveMode: context.cognitiveMode,
    options: {
      enableThinking,
      ...(enableThinking ? { reasoningEffort: 'low' } : {}),
      temperature,
      maxTokens,
    },
    signal,
    onProgress: context.emitProgress,
  });
  throwIfAborted(context);
  const sanitized = sanitizeCompanionThoughtOutput(response.content, response.thinking);
  if (sanitized.emptyRaw) {
    throw new Error('Inner Curiosity question model returned empty content');
  }
  if (!sanitized.valid) {
    return {
      status: 'skipped',
      hasValidQuestion: false,
      question: null,
      personaName: name,
      memoriesConsidered: memories.length,
      reason: 'invalid-output',
      hygieneFlag: sanitized.flag,
      ...(sanitized.thinking ? { thinking: sanitized.thinking } : {}),
    };
  }
  if (sanitized.text.length > MAX_QUESTION_CHARS) {
    throw new Error(`Inner Curiosity question model exceeded the ${MAX_QUESTION_CHARS}-character limit`);
  }
  return {
    status: 'generated',
    hasValidQuestion: true,
    question: sanitized.text,
    personaName: name,
    memoriesConsidered: memories.length,
    ...(sanitized.thinking ? { thinking: sanitized.thinking } : {}),
  };
}

export const InnerCuriosityQuestionGeneratorNode: NodeDefinition = defineNode({
  id: 'inner_curiosity_question_generator',
  name: 'Generate Curiosity Question',
  category: 'curiosity',
  inputs: [
    { name: 'taskBrief', type: 'string', optional: true, description: 'Purpose and observations supplied by the delegating autonomy decision' },
    { name: 'memories', type: 'array', description: 'Bounded sampled episodic memories' },
    { name: 'personaLoaded', type: 'boolean', description: 'Confirms canonical persona identity finished loading' },
    { name: 'identity', type: 'object', optional: true, description: 'Canonical persona identity supplying personaName' },
    { name: 'personaPrompt', type: 'string', optional: true, description: 'Formatted persona prompt included only when Stage 1-2 prompt injection is enabled' },
  ],
  outputs: [
    { name: 'status', type: 'string', description: 'Generation outcome status (generated or skipped)' },
    { name: 'hasValidQuestion', type: 'boolean', optional: true, description: 'True iff a clean, non-refusal question passed output hygiene' },
    { name: 'question', type: 'string', optional: true, description: 'Clean first-person curiosity question with <think> stripped' },
    { name: 'rawQuestion', type: 'string', optional: true, description: 'Outward curiosity question text' },
    { name: 'thinking', type: 'string', optional: true, description: 'Extracted <think> deliberation kept separate from question prose' },
    { name: 'personaName', type: 'string', optional: true, description: 'Resolved canonical persona name' },
    { name: 'memoriesConsidered', type: 'number', description: 'Number of sampled memories evaluated' },
    { name: 'reason', type: 'string', optional: true, description: 'Skip reason when generation is skipped' },
    { name: 'hygieneFlag', type: 'string', optional: true, description: 'Hygiene rejection flag when output is blocked' },
  ],
  properties: {
    enableThinking: true,
    temperature: 0.8,
    outwardTemperature: 0.6,
    maxTokens: 768,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    userPromptTemplate: DEFAULT_USER_PROMPT,
    outwardSystemPrompt: DEFAULT_OUTWARD_SYSTEM_PROMPT,
    outwardUserPromptTemplate: DEFAULT_OUTWARD_USER_PROMPT,
  },
  propertySchemas: {
    enableThinking: { ...reasoningProperty, default: true },
    temperature: { type: 'slider', default: 0.8, min: 0, max: 2, step: 0.05, label: 'Inner Temperature', description: 'Sampling temperature for private first-person curiosity questions.' },
    outwardTemperature: { type: 'slider', default: 0.6, min: 0, max: 2, step: 0.05, label: 'Outward Temperature', description: 'Sampling temperature for outward user-facing curiosity questions.' },
    maxTokens: { type: 'number', default: -1, min: -1, max: 4_096, label: 'Maximum Tokens', description: 'Completion token budget (-1 for unlimited on llama.cpp).' },
    systemPrompt: {
      type: 'text_multiline',
      default: DEFAULT_SYSTEM_PROMPT,
      label: 'System Prompt',
      description: 'Supports {{personaName}}, {{personaSection}}, {{personaPrompt}}, {{memoriesText}}, {{taskBrief}}.',
      rows: 7,
    },
    userPromptTemplate: {
      type: 'text_multiline',
      default: DEFAULT_USER_PROMPT,
      label: 'User Prompt',
      description: 'Supports {{personaName}}, {{memoriesText}}, {{taskBrief}}.',
      rows: 6,
    },
    outwardSystemPrompt: {
      type: 'text_multiline',
      default: DEFAULT_OUTWARD_SYSTEM_PROMPT,
      label: 'Outward System Prompt',
      description: 'Supports {{personaPrompt}}, {{memoriesText}}, {{taskBrief}}.',
      rows: 7,
    },
    outwardUserPromptTemplate: {
      type: 'text_multiline',
      default: DEFAULT_OUTWARD_USER_PROMPT,
      label: 'Outward User Prompt',
      description: 'Supports {{personaPrompt}}, {{memoriesText}}, {{taskBrief}}.',
      rows: 6,
    },
  },
  description: 'Generates one outward or private self-directed curiosity question from bounded memories and canonical persona identity.',
  execute: executeInnerCuriosityQuestionGenerator,
});
