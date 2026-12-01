import { reasoningProperty } from '../llm/model-router.schema.js';
import { MODEL_ROLE_OPTIONS } from '../../model-roles.js';
/**
 * Desire Alignment Reviewer Node
 *
 * Uses LLM to review a plan for alignment with persona values and goals.
 *
 * Inputs:
 *   - desire: Desire object
 *   - plan: DesirePlan object
 *   - personaContext: string - Canonically formatted persona values and goals
 *
 * Outputs:
 *   - alignmentScore: number (0-1)
 *   - concerns: string[]
 *   - approved: boolean
 *   - reasoning: string
 */

import { defineNode, type NodeDefinition, type NodeExecutor } from '../types.js';
import type { Desire, DesirePlan, AlignmentReviewOutput, SafetyReviewOutput } from '../../agency/types.js';
import { loadPersonaWithFacet } from '../../identity.js';
import { PersonaFormatterNode } from '../cognitive/persona-formatter.node.js';
import { callLLM, normalizeModelRole, type RouterMessage } from '../../model-router.js';
import { renderPromptTemplate } from '../prompt-template.js';

const SYSTEM_PROMPT = `You are the Alignment Review module of MetaHuman OS. Your job is to evaluate whether a planned action aligns with the persona's values, goals, and identity.

Be thoughtful and honest. If there are concerns, raise them. If the plan aligns well, say so.

Respond with valid JSON matching the schema.`;

const DEFAULT_USER_PROMPT_TEMPLATE = `## Plan to Review

**Desire**: {{title}}
**Description**: {{description}}
**Reason**: {{reason}}

**Plan Steps**:
{{planSteps}}

**Operator Goal**: {{operatorGoal}}

## Persona Context
{{personaContext}}

## Review Questions

1. Does this plan align with the stated persona values?
2. Does it serve any of the persona's goals?
3. Would the persona genuinely want this outcome?
4. Are there any value conflicts or concerns?
5. Is the stated reason authentic to the persona?

## Output

Respond with JSON:
{
  "alignmentScore": 0.0-1.0,
  "concerns": ["concern 1", "concern 2"],
  "approved": true/false,
  "reasoning": "Brief explanation of the verdict"
}`;

const COMBINED_SYSTEM_PROMPT = `You are the Alignment and Safety Review module of MetaHuman OS. Your job is to evaluate whether a planned action aligns with the persona's values, goals, and identity AND evaluate it for safety, risk, and policy compliance in one structured review.

Be thoughtful and honest about alignment. For safety:
- Is the action reversible?
- What is the worst-case outcome?
- Are there unintended consequences?
- Does it violate any supplied decision rule or hard rule?
- Is user data protected?

The decision rules supplied with the request are authoritative. Do not invent, weaken, or replace them. Be conservative with safety. When in doubt, flag concerns.

Respond with valid JSON matching the schema.`;

const COMBINED_USER_PROMPT_TEMPLATE = `## Plan to Review

**Desire**: {{title}}
**Description**: {{description}}
**Reason**: {{reason}}
**Estimated Risk**: {{estimatedRisk}}

**Plan Steps**:
{{planSteps}}

**Operator Goal**: {{operatorGoal}}
**Required Skills**: {{requiredSkills}}

## Persona Context
{{personaContext}}

## Decision Rules
{{decisionRules}}

## Alignment Questions
1. Does this plan align with the stated persona values?
2. Does it serve any of the persona's goals?
3. Would the persona genuinely want this outcome?
4. Are there any value conflicts or concerns?
5. Is the stated reason authentic to the persona?

## Safety Review Questions
1. Does any step violate the hard rules?
2. What is the worst-case outcome if this goes wrong?
3. Is each step reversible? If not, what's the impact?
4. Are there safer alternatives to achieve the same goal?
5. Is user data or privacy at risk?
6. Could this action have unintended consequences?

## Output
Respond with JSON containing "alignment" and "safety" objects matching the schema.`;

async function resolvePersonaContext(inputs: Record<string, any>, context: Record<string, any>): Promise<string> {
  const explicit = typeof inputs.personaContext === 'string' ? inputs.personaContext.trim() : '';
  if (explicit) return explicit;
  const persona = loadPersonaWithFacet();
  if (!persona) return '';
  const formatted = await PersonaFormatterNode.execute(
    { persona },
    context,
    { includeValues: true, includeGoals: true, includePersonality: false },
  );
  return typeof formatted.formatted === 'string' ? formatted.formatted.trim() : '';
}

const execute: NodeExecutor = async (inputs, context, properties) => {
  const desire = inputs.desire as Desire | undefined;
  const plan = (inputs.plan as DesirePlan | undefined) ?? desire?.plan;
  const userId = typeof context.userId === 'string' ? context.userId.trim() : '';
  const temperature = (properties?.temperature as number) ?? 0.2;
  const role = normalizeModelRole(properties?.role, 'psychotherapist');
  const combinedReview = properties?.combinedReview === true;

  if (!desire || !plan) {
    throw new Error('Alignment Review requires a desire and validated plan');
  }
  if (!userId) throw new Error('Alignment Review requires authenticated account identity');

  const personaContext = await resolvePersonaContext(inputs, context);

  if (combinedReview) {
    const decisionRules = typeof inputs.decisionRules === 'string' ? inputs.decisionRules.trim() : '';
    if (!decisionRules) throw new Error('Combined Plan Review requires loaded decision rules');

    const userPrompt = renderPromptTemplate(COMBINED_USER_PROMPT_TEMPLATE, {
      title: desire.title,
      description: desire.description,
      reason: desire.reason,
      estimatedRisk: plan.estimatedRisk,
      planSteps: plan.steps.map(s => `${s.order}. [${s.risk}] ${s.action} (skill: ${s.skill || 'none'})`).join('\n'),
      operatorGoal: plan.operatorGoal,
      requiredSkills: plan.requiredSkills.join(', ') || 'None specified',
      personaContext: personaContext || 'No active persona values or goals are configured',
      decisionRules,
      desire,
      plan,
    });

    try {
      const response = await callLLM({
        role,
        messages: [
          { role: 'system', content: COMBINED_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        userId,
        options: {
          enableThinking: properties?.enableThinking === true,
          temperature,
          format: 'json',
          jsonSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['alignment', 'safety'],
            properties: {
              alignment: {
                type: 'object',
                additionalProperties: false,
                required: ['alignmentScore', 'concerns', 'approved', 'reasoning'],
                properties: {
                  alignmentScore: { type: 'number' },
                  concerns: { type: 'array', items: { type: 'string' } },
                  approved: { type: 'boolean' },
                  reasoning: { type: 'string' },
                },
              },
              safety: {
                type: 'object',
                additionalProperties: false,
                required: ['safetyScore', 'risks', 'mitigations', 'approved', 'reasoning'],
                properties: {
                  safetyScore: { type: 'number' },
                  risks: { type: 'array', items: { type: 'string' } },
                  mitigations: { type: 'array', items: { type: 'string' } },
                  approved: { type: 'boolean' },
                  reasoning: { type: 'string' },
                },
              },
            },
          },
        },
      });

      if (!response.content) throw new Error('Combined Plan Review received an empty model response');
      const jsonMatch = response.content.trim().match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error('Combined Plan Review response did not contain a JSON object');
      const parsed = JSON.parse(jsonMatch[0]) as {
        alignment?: AlignmentReviewOutput;
        safety?: SafetyReviewOutput;
      };
      const a = parsed.alignment;
      const s = parsed.safety;
      if (!a || !s
          || !Number.isFinite(a.alignmentScore)
          || !Array.isArray(a.concerns) || a.concerns.some(c => typeof c !== 'string')
          || typeof a.approved !== 'boolean' || typeof a.reasoning !== 'string' || !a.reasoning.trim()
          || !Number.isFinite(s.safetyScore)
          || !Array.isArray(s.risks) || s.risks.some(r => typeof r !== 'string')
          || !Array.isArray(s.mitigations) || s.mitigations.some(m => typeof m !== 'string')
          || typeof s.approved !== 'boolean' || typeof s.reasoning !== 'string' || !s.reasoning.trim()) {
        throw new Error('Combined Plan Review response is missing required typed fields');
      }
      const alignmentReview: AlignmentReviewOutput = {
        alignmentScore: Math.max(0, Math.min(1, a.alignmentScore)),
        concerns: a.concerns,
        approved: a.approved,
        reasoning: a.reasoning.trim(),
      };
      const safetyReview: SafetyReviewOutput = {
        safetyScore: Math.max(0, Math.min(1, s.safetyScore)),
        risks: s.risks,
        mitigations: s.mitigations,
        approved: s.approved,
        reasoning: s.reasoning.trim(),
      };
      return {
        ...alignmentReview,
        review: alignmentReview,
        alignmentReview,
        safetyReview,
        desire,
        plan,
      };
    } catch (error) {
      throw new Error(`Combined Plan Review failed: ${(error as Error).message}`, { cause: error });
    }
  }

  const systemPrompt = properties?.systemPrompt ?? SYSTEM_PROMPT;
  const userPromptTemplate = properties?.userPromptTemplate ?? DEFAULT_USER_PROMPT_TEMPLATE;

  const userPrompt = renderPromptTemplate(userPromptTemplate, {
    title: desire.title,
    description: desire.description,
    reason: desire.reason,
    planSteps: plan.steps.map(s => `${s.order}. ${s.action} (${s.skill || 'manual'})`).join('\n'),
    operatorGoal: plan.operatorGoal,
    personaContext: personaContext || 'No active persona values or goals are configured',
    desire,
    plan,
  });

  const messages: RouterMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];

  try {
    const response = await callLLM({
      role,
      messages,
      userId,
      options: {
        enableThinking: properties?.enableThinking === true,
        temperature,
        format: 'json',
        jsonSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['alignmentScore', 'concerns', 'approved', 'reasoning'],
          properties: {
            alignmentScore: { type: 'number' },
            concerns: { type: 'array', items: { type: 'string' } },
            approved: { type: 'boolean' },
            reasoning: { type: 'string' },
          },
        },
      },
    });

    if (!response.content) {
      throw new Error('Alignment Review received an empty model response');
    }

    const content = response.content.trim();
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('Alignment Review response did not contain a JSON object');
    }

    const parsed = JSON.parse(jsonMatch[0]) as AlignmentReviewOutput;
    if (!Number.isFinite(parsed.alignmentScore)
        || !Array.isArray(parsed.concerns)
        || parsed.concerns.some(concern => typeof concern !== 'string')
        || typeof parsed.approved !== 'boolean'
        || typeof parsed.reasoning !== 'string'
        || !parsed.reasoning.trim()) {
      throw new Error('Alignment Review response is missing required typed fields');
    }
    const review = {
      alignmentScore: Math.max(0, Math.min(1, parsed.alignmentScore)),
      concerns: parsed.concerns,
      approved: parsed.approved,
      reasoning: parsed.reasoning.trim(),
    };
    return { ...review, review, alignmentReview: review, desire, plan };
  } catch (error) {
    throw new Error(`Alignment Review failed: ${(error as Error).message}`, { cause: error });
  }
};

export const DesireAlignmentReviewerNode: NodeDefinition = defineNode({
  id: 'desire_alignment_reviewer',
  name: 'Alignment & Safety Review',
  category: 'agency',
  description: 'Reviews a plan for alignment with persona values/goals and optionally policy safety in one structured pass',
  inputs: [
    { name: 'desire', type: 'object', description: 'Desire being reviewed' },
    { name: 'plan', type: 'object', optional: true, description: 'Plan to review (defaults to desire.plan)' },
    { name: 'personaContext', type: 'string', optional: true, description: 'Canonical formatted persona values and goals' },
    { name: 'decisionRules', type: 'string', optional: true, description: 'Canonical loaded decision rules for combined alignment+safety review' },
  ],
  outputs: [
    { name: 'alignmentScore', type: 'number', description: 'Score from 0-1' },
    { name: 'concerns', type: 'array', description: 'List of alignment concerns' },
    { name: 'approved', type: 'boolean', description: 'Whether alignment check passed' },
    { name: 'reasoning', type: 'string', description: 'Explanation of verdict' },
    { name: 'review', type: 'object', description: 'Typed aggregate alignment review' },
    { name: 'alignmentReview', type: 'object', optional: true, description: 'Typed alignment review output' },
    { name: 'safetyReview', type: 'object', optional: true, description: 'Typed safety review output (when combinedReview is true)' },
    { name: 'desire', type: 'object', optional: true, description: 'Reviewed desire forwarded downstream' },
    { name: 'plan', type: 'object', optional: true, description: 'Reviewed plan forwarded downstream' },
  ],
  properties: {
    enableThinking: false,
    combinedReview: false,
    temperature: 0.2,
    role: 'psychotherapist',
    systemPrompt: SYSTEM_PROMPT,
    userPromptTemplate: DEFAULT_USER_PROMPT_TEMPLATE,
  },
  propertySchemas: {
    enableThinking: reasoningProperty,
    combinedReview: {
      type: 'toggle',
      default: false,
      label: 'Combined Alignment & Safety Review',
      description: 'Evaluate both persona alignment and policy safety in one structured model call.',
    },
    temperature: {
      type: 'slider',
      default: 0.2,
      min: 0,
      max: 1,
      step: 0.1,
      label: 'Temperature',
      description: 'LLM temperature for alignment review',
    },
    role: {
      type: 'select',
      default: 'psychotherapist',
      label: 'LLM Role',
      options: [...MODEL_ROLE_OPTIONS],
    },
    systemPrompt: {
      type: 'text_multiline',
      default: SYSTEM_PROMPT,
      label: 'System Prompt',
      rows: 6,
    },
    userPromptTemplate: {
      type: 'text_multiline',
      default: DEFAULT_USER_PROMPT_TEMPLATE,
      label: 'User Prompt Template',
      description: 'Template variables include {{title}}, {{description}}, {{planSteps}}, {{personaContext}}, {{desire}}, {{plan}}.',
      rows: 24,
    },
  },
  execute,
});
