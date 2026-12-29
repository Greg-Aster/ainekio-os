import { reasoningProperty } from '../llm/model-router.schema.js';
import { callLLM, type RouterMessage } from '../../model-router.js';
import { renderPromptTemplate } from '../prompt-template.js';
import { defineNode, type NodeDefinition, type NodeExecutionContext } from '../types.js';
import {
  innerCuriosityMemoryContext,
  projectCuriosityTaskBrief,
  sanitizeCompanionThoughtOutput,
} from './inner-curiosity-memory-context.js';
import { executeInnerCuriosityMemorySearch } from './inner-curiosity-memory-search.node.js';

const DEFAULT_SYSTEM_PROMPT = `You are {{personaName}} thinking quietly to yourself in natural first-person inner monologue. Reflect on your question using the supplied experiences in two to four plain spoken sentences (no markdown headers, HTML tags, or bullet lists), staying honest about uncertainty or missing evidence.`;

const DEFAULT_USER_PROMPT = `My question: {{question}}

Recent experiences:
{{memoriesText}}{{searchContext}}

Current situation:
{{taskBrief}}

What do I actually make of this right now, and what—if anything—makes me want to look closer or test it?`;

const MAX_ANSWER_CHARS = 10_000;

export interface InnerCuriosityAnswerDependencies {
  callModel: typeof callLLM;
}

const DEFAULT_DEPENDENCIES: InnerCuriosityAnswerDependencies = { callModel: callLLM };

function throwIfAborted(context: NodeExecutionContext): void {
  const signal = (context.abortSignal ?? context.signal) as AbortSignal | undefined;
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new DOMException('Inner Curiosity answer generation cancelled', 'AbortError');
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must not be empty`);
  return value.trim();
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

export async function executeInnerCuriosityAnswerGenerator(
  inputs: Record<string, unknown>,
  context: NodeExecutionContext,
  properties: Record<string, unknown> = {},
  dependencies: InnerCuriosityAnswerDependencies = DEFAULT_DEPENDENCIES,
): Promise<Record<string, unknown>> {
  throwIfAborted(context);
  const rawQuestion = requiredText(inputs.question, 'Inner Curiosity answer question');
  const personaName = requiredText(inputs.personaName, 'Inner Curiosity answer personaName');
  const questionCheck = sanitizeCompanionThoughtOutput(rawQuestion);
  if (!questionCheck.valid) {
    return {
      status: 'skipped',
      hasValidAnswer: false,
      question: null,
      answer: null,
      personaName,
      searchResultCount: 0,
      reason: 'invalid-output',
      hygieneFlag: questionCheck.flag,
    };
  }
  const question = questionCheck.text;
  const memoriesText = innerCuriosityMemoryContext(inputs.memories, 'Inner Curiosity memories');
  let searchResults: unknown[];
  if (inputs.searchResults === undefined) {
    const search = await executeInnerCuriosityMemorySearch(
      { question },
      context,
      {
        maxTerms: properties.maxTerms ?? 3,
        resultsPerTerm: properties.resultsPerTerm ?? 3,
        maxResults: properties.maxResults ?? 9,
      },
    );
    searchResults = Array.isArray(search.searchResults) ? search.searchResults : [];
  } else {
    searchResults = Array.isArray(inputs.searchResults) ? inputs.searchResults : [];
  }
  const relatedText = searchResults.length > 0
    ? innerCuriosityMemoryContext(searchResults, 'Inner Curiosity search results')
    : '';
  const searchContext = relatedText ? `\n\nRelevant indexed memories:\n${relatedText}` : '';
  const projectedBrief = projectCuriosityTaskBrief(inputs.taskBrief, context.subconsciousSituation)
    || 'Quiet idle moment in your current space.';
  const values = { personaName, question, memoriesText, searchContext, taskBrief: projectedBrief };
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
  const temperature = boundedNumber(properties.temperature, 0.7, 'Inner Curiosity answer temperature', 0, 2);
  const maxTokens = properties.maxTokens === -1
    ? -1
    : boundedNumber(properties.maxTokens, 768, 'Inner Curiosity answer maxTokens', 64, 4_096, true);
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
    throw new Error('Inner Curiosity answer model returned empty content');
  }
  if (!sanitized.valid) {
    return {
      status: 'skipped',
      hasValidAnswer: false,
      question,
      answer: null,
      personaName,
      searchResultCount: searchResults.length,
      reason: 'invalid-output',
      hygieneFlag: sanitized.flag,
      ...(sanitized.thinking ? { thinking: sanitized.thinking } : {}),
    };
  }
  if (sanitized.text.length > MAX_ANSWER_CHARS) {
    throw new Error(`Inner Curiosity answer model exceeded the ${MAX_ANSWER_CHARS}-character limit`);
  }
  return {
    status: 'generated',
    hasValidAnswer: true,
    question,
    answer: sanitized.text,
    ...(sanitized.thinking ? { thinking: sanitized.thinking } : {}),
    personaName,
    searchResultCount: searchResults.length,
    searchResults,
    memories: inputs.memories,
    ...(inputs.sampling !== undefined ? { sampling: inputs.sampling } : {}),
  };
}

export const InnerCuriosityAnswerGeneratorNode: NodeDefinition = defineNode({
  id: 'inner_curiosity_answer_generator',
  name: 'Answer Inner Curiosity Question',
  category: 'curiosity',
  inputs: [
    { name: 'taskBrief', type: 'string', optional: true, description: 'Purpose and observations supplied by the delegating autonomy decision' },
    { name: 'question', type: 'string', description: 'Clean first-person curiosity question to reflect upon' },
    { name: 'personaName', type: 'string', description: 'Canonical persona name' },
    { name: 'memories', type: 'array', description: 'Bounded sampled memories' },
    { name: 'sampling', type: 'object', optional: true, description: 'Bounded sampling diagnostics forwarded to durable checkpoint' },
    { name: 'searchResults', type: 'array', optional: true, description: 'Optional pre-resolved memory search results' },
  ],
  outputs: [
    { name: 'status', type: 'string', description: 'Answer generation status (generated or skipped)' },
    { name: 'hasValidAnswer', type: 'boolean', optional: true, description: 'True iff a clean first-person answer passed output hygiene' },
    { name: 'question', type: 'string', optional: true, description: 'Validated curiosity question' },
    { name: 'answer', type: 'string', optional: true, description: 'Clean first-person answer with <think> stripped' },
    { name: 'thinking', type: 'string', optional: true, description: 'Extracted <think> deliberation kept separate from answer prose' },
    { name: 'personaName', type: 'string', description: 'Canonical persona name' },
    { name: 'searchResultCount', type: 'number', description: 'Count of related memories retrieved' },
    { name: 'searchResults', type: 'array', optional: true, description: 'Related indexed memories retrieved for this question' },
    { name: 'memories', type: 'array', optional: true, description: 'Original bounded memory sample forwarded when answer is valid' },
    { name: 'sampling', type: 'object', optional: true, description: 'Sampling diagnostics forwarded when answer is valid' },
    { name: 'reason', type: 'string', optional: true, description: 'Skip reason when answer fails output hygiene' },
    { name: 'hygieneFlag', type: 'string', optional: true, description: 'Hygiene rejection flag when output is blocked' },
  ],
  properties: {
    enableThinking: true,
    temperature: 0.7,
    maxTokens: 768,
    maxTerms: 3,
    resultsPerTerm: 3,
    maxResults: 9,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    userPromptTemplate: DEFAULT_USER_PROMPT,
  },
  propertySchemas: {
    enableThinking: { ...reasoningProperty, default: true },
    temperature: { type: 'slider', default: 0.7, min: 0, max: 2, step: 0.05, label: 'Temperature', description: 'Sampling temperature for private curiosity answer reflection.' },
    maxTokens: { type: 'number', default: -1, min: -1, max: 4_096, label: 'Maximum Tokens', description: 'Completion token budget (-1 for unlimited on llama.cpp).' },
    maxTerms: { type: 'number', default: 3, min: 1, max: 12, label: 'Maximum Search Terms', description: 'Maximum search phrases derived from the question.', advanced: true },
    resultsPerTerm: { type: 'number', default: 3, min: 1, max: 20, label: 'Results Per Term', description: 'Maximum indexed memory hits per search phrase.', advanced: true },
    maxResults: { type: 'number', default: 9, min: 1, max: 50, label: 'Maximum Results', description: 'Maximum deduplicated indexed memories included.', advanced: true },
    systemPrompt: {
      type: 'text_multiline',
      default: DEFAULT_SYSTEM_PROMPT,
      label: 'System Prompt',
      description: 'Supports {{personaName}}, {{question}}, {{memoriesText}}, and {{searchContext}}.',
      rows: 7,
    },
    userPromptTemplate: {
      type: 'text_multiline',
      default: DEFAULT_USER_PROMPT,
      label: 'User Prompt',
      description: 'Supports {{personaName}}, {{question}}, {{memoriesText}}, {{searchContext}}, and {{taskBrief}}.',
      rows: 8,
    },
  },
  description: 'Answers one private self-directed question using bounded recent and semantically related profile memories.',
  execute: executeInnerCuriosityAnswerGenerator,
});
