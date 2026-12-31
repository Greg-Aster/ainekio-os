import { reasoningProperty } from '../llm/model-router.schema.js';
import { MODEL_ROLE_OPTIONS } from '../../models/model-roles.js';
/**
 * Desire Question Generator Node
 *
 * Generates clarifying questions before plan generation to gather context.
 * Questions are asked for complex/high-risk desires to improve plan quality.
 *
 * Triggering conditions (any of these):
 * - Risk level is medium, high, or critical
 * - Desire source is persona_goal (personal goals need context)
 * - Description is vague (< 50 chars or missing key details)
 *
 * Inputs:
 *   - desire: Desire object from desire_loader
 *
 * Outputs:
 *   - desire: Updated desire with clarifyingQuestions populated
 *   - needsQuestions: boolean - whether questions should be asked
 *   - questions: ClarifyingQuestion[] - the generated questions
 */

import { defineNode, type NodeDefinition, type NodeExecutor } from '../types.js';
import type { Desire } from '../../agency/types.js';
import {
  DEFAULT_QUESTION_PROMPT_TEMPLATE,
  needsClarifyingQuestions,
  parseDesireQuestionsResponse,
} from '../../agency/desire-questions.js';
import { callLLM, normalizeModelRole } from '../../models/model-router.js';
import { audit } from '../../system/audit.js';
import { renderPromptTemplate } from '../prompt-template.js';

export const CLARIFYING_QUESTIONS_JSON_SCHEMA = {
  type: 'array',
  minItems: 1,
  maxItems: 4,
  items: {
    anyOf: [
      {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'type', 'required'],
        properties: {
          text: { type: 'string', minLength: 1 },
          type: { type: 'string', enum: ['free_text', 'yes_no'] },
          required: { type: 'boolean' },
        },
      },
      {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'type', 'required', 'options'],
        properties: {
          text: { type: 'string', minLength: 1 },
          type: { type: 'string', enum: ['choice'] },
          required: { type: 'boolean' },
          options: {
            type: 'array',
            minItems: 2,
            maxItems: 8,
            items: { type: 'string', minLength: 1 },
          },
        },
      },
    ],
  },
} as const;

const execute: NodeExecutor = async (inputs, context, properties) => {
  const slot0 = (inputs.desire || inputs.slot_0 || inputs[0]) as { desire?: Desire; found?: boolean } | Desire | undefined;

  // Handle both wrapped and direct desire input
  const desire: Desire | undefined = (slot0 as { desire?: Desire } | undefined)?.desire
    ?? slot0 as Desire | undefined;

  if (!desire || !desire.id) {
    return {
      desire: null,
      needsQuestions: false,
      questions: [],
      error: 'No desire provided',
    };
  }

  // Check if questions are needed
  const check = needsClarifyingQuestions(desire);

  if (!check.needs) {
    audit({
      level: 'info',
      category: 'agent',
      event: 'desire_questions_skipped',
      actor: 'desire-question-generator',
      details: {
        desireId: desire.id,
        reason: check.reason,
      },
    });

    return {
      desire,
      needsQuestions: false,
      questions: [],
      reason: check.reason,
    };
  }

  // Generate questions
  console.log(`[desire-question-generator] Generating questions for: ${desire.title}`);
  console.log(`[desire-question-generator] Reason: ${check.reason}`);

  const prompt = renderPromptTemplate(
    properties?.promptTemplate ?? DEFAULT_QUESTION_PROMPT_TEMPLATE,
    {
      title: desire.title,
      description: desire.description,
      reason: desire.reason || 'Not specified',
      source: desire.source,
      risk: desire.risk || 'unknown',
      desire,
    },
  );
  const signal = (context.abortSignal ?? context.signal) as AbortSignal | undefined;
  signal?.throwIfAborted();
  const userId = (typeof context.userId === 'string' && context.userId.trim())
    ? context.userId.trim()
    : (typeof context.username === 'string' && context.username.trim() ? context.username.trim() : undefined);
  const response = await callLLM({
    role: normalizeModelRole(properties?.role, 'persona'),
    messages: [{ role: 'user', content: prompt }],
    userId,
    cognitiveMode: typeof context.cognitiveMode === 'string' ? context.cognitiveMode : undefined,
    signal,
    options: {
      enableThinking: properties?.enableThinking === true,
      temperature: properties?.temperature ?? 0.5,
      jsonSchema: CLARIFYING_QUESTIONS_JSON_SCHEMA as unknown as Record<string, unknown>,
    },
  });
  signal?.throwIfAborted();
  const questions = parseDesireQuestionsResponse(response.content);

  // Update desire with questions
  const now = new Date().toISOString();
  const updatedDesire: Desire = {
    ...desire,
    clarifyingQuestions: {
      phase: 'before_planning',
      questions,
      answers: [],
      askedAt: now,
    },
    status: 'questioning',
    currentStage: 'questioning',
    updatedAt: now,
  };

  audit({
    level: 'info',
    category: 'agent',
    event: 'desire_questions_generated',
    actor: 'desire-question-generator',
    details: {
      desireId: desire.id,
      questionCount: questions.length,
      reason: check.reason,
    },
  });

  return {
    desire: updatedDesire,
    needsQuestions: true,
    questions,
    reason: check.reason,
  };
};

export const definition: NodeDefinition = defineNode({
  id: 'desire_question_generator',
  name: 'Generate Clarifying Questions',
  category: 'agency',
  description: 'Generates questions to gather context before plan generation',
  inputs: [
    { name: 'desire', type: 'object', description: 'Desire needing clarification' },
  ],
  outputs: [
    { name: 'desire', type: 'object', description: 'Updated desire' },
    { name: 'needsQuestions', type: 'boolean', description: 'Whether questions were generated' },
    { name: 'questions', type: 'array', description: 'Generated clarifying questions' },
    { name: 'reason', type: 'string', description: 'Why clarification is or is not needed' },
  ],
  properties: {
    enableThinking: false,
    promptTemplate: DEFAULT_QUESTION_PROMPT_TEMPLATE,
    role: 'persona',
    temperature: 0.5,
  },
  propertySchemas: {
    enableThinking: reasoningProperty,
    promptTemplate: {
      type: 'text_multiline',
      default: DEFAULT_QUESTION_PROMPT_TEMPLATE,
      label: 'Question Prompt Template',
      description: 'Template variables: {{title}}, {{description}}, {{reason}}, {{source}}, {{risk}}, {{desire}}.',
      rows: 24,
    },
    role: {
      type: 'select',
      default: 'persona',
      label: 'LLM Role',
      options: [...MODEL_ROLE_OPTIONS],
    },
    temperature: {
      type: 'number',
      default: 0.5,
      label: 'Temperature',
    },
  },
  execute,
});
