import { reasoningProperty } from '../llm/model-router.schema.js';
import { MODEL_ROLE_OPTIONS } from '../../models/model-roles.js';
/**
 * Desire Plan Generator Node
 *
 * Uses LLM to generate an execution plan for a desire.
 *
 * Inputs:
 *   - desire: Desire object
 *   - toolCatalog: string - Available tools/skills
 *   - decisionRules: string - Policy constraints
 *   - relevantMemories: string - Context from memory search
 *
 * Outputs:
 *   - plan: DesirePlan object
 *   - success: boolean
 *   - error?: string
 */

import { defineNode, type NodeDefinition, type NodeExecutor } from '../types.js';
import type {
  Desire,
  DesirePlan,
  DesireRisk,
  PlanGenerationOutput,
  DesireGoalType,
  DesireMilestone,
} from '../../agency/types.js';
import type { TrustLevel } from '../../tools/skills.js';
import { generatePlanId, initializeGoalProgress } from '../../agency/types.js';
import { callLLM, normalizeModelRole, type RouterMessage } from '../../models/model-router.js';
import { loadExecutionAttempts } from '../../agency/storage.js';
import { renderPromptTemplate } from '../prompt-template.js';

const SYSTEM_PROMPT = `You are the Planning module of MetaHuman OS. Your job is to create concrete, executable plans for desires.

## Guidelines
- Create clear, actionable steps that an intelligent AI assistant (Big Brother/Claude) can execute
- Steps can be high-level - the operator is intelligent and will figure out specifics
- Break complex desires into 3-10 sequential steps
- Each step should have a clear action and expected outcome
- Treat the supplied tool catalog as authoritative; never claim a capability that is not listed
- A step may describe an objective without naming a skill, but it must not imply unavailable access
- For complex tasks, describe WHAT to do, not HOW specifically

## Goal Types
Determine the appropriate goal type for each desire:
- **one_time**: Single achievement, then done (e.g., "buy a car", "submit tax return")
- **recurring**: One bounded repeatable outcome. A new cycle needs fresh evidence; preferences like "stay healthy" are not executable cycles.
- **long_running**: Takes weeks/months with a clear end (e.g., "hike the PCT", "write a novel", "learn Spanish")

## Completion Criteria
For EVERY desire, specify what "DONE" actually means:
- Be specific and verifiable: "Reach Monument 78 at Canadian border" NOT "complete the hike"
- For one_time: The single condition that marks completion
- For recurring: The condition that marks this cycle as complete; repetition requires fresh evidence and a new reviewed plan
- For long_running: The ultimate end goal that must be achieved

## Milestones (for long_running only)
Break long-running goals into 3-10 major milestones:
- Each milestone should be achievable in 1-4 weeks
- Milestones are MAJOR phases, not individual steps
- Steps are for the CURRENT milestone only
- Example for "Hike the PCT":
  - Milestone 1: Research & Planning
  - Milestone 2: Preparation (gear, permits, training)
  - Milestone 3: Southern California section
  - Milestone 4: Sierra Nevada section
  - etc.

## Execution Context
Plans are executed by the configured operator through the supplied capability catalog.
The catalog, approval requirements, and policy constraints are authoritative.

## Risk Assessment
- none: Read-only, information gathering
- low: Reversible file operations, local changes
- medium: External communications, data modifications
- high: Irreversible actions, external system interactions
- critical: Financial, security, or privacy implications

Do not fabricate an achievable goal from a mood or behavioral style. If a useful finite result cannot be established, return an empty steps array with the missing information; execution must wait for clarification.

Respond with valid JSON matching the plan schema.`;

const DEFAULT_REVISION_CONTEXT_TEMPLATE = `## REVISION REQUEST{{retryLabel}}
{{retryDetails}}
This is a revision of a previous plan.{{revisionReason}}

### Previous Plan (Version {{previousVersion}})
{{previousPlanSteps}}

Operator Goal: {{previousOperatorGoal}}
Estimated Risk: {{previousEstimatedRisk}}
{{previousSuccessScoreSection}}

### {{feedbackHeading}}
{{userCritique}}
{{outcomeReviewSection}}
{{suggestionsSection}}

### Instructions
Please create a NEW plan that addresses the feedback. Do not simply repeat the previous plan.
{{retryInstructions}}`;

const DEFAULT_EXECUTION_CONTEXT_TEMPLATE = `## Previous Accomplishments
The following work has already been completed for this desire. Build upon these findings:

{{accomplishments}}

IMPORTANT: Use this context to inform the next phase. Do not repeat research that was already done.`;

const DEFAULT_MILESTONE_CONTEXT_TEMPLATE = `## Long-Running Goal Progress
This is a long-running goal with {{totalMilestones}} milestones.
- Completed: {{completedMilestoneCount}}/{{totalMilestones}} ({{progressPercent}}%)
- Completion Criteria: {{completionCriteria}}

### Completed Milestones
{{completedMilestones}}

### Current Milestone (#{{currentMilestoneNumber}})
{{currentMilestone}}

IMPORTANT: Generate a plan for the CURRENT MILESTONE only, not the entire goal.`;

const DEFAULT_USER_PROMPT_TEMPLATE = `## Desire to Plan

**Title**: {{title}}
**Description**: {{description}}
**Reason**: {{reason}}
**Source**: {{source}}
**Risk Level**: {{risk}}
**Proposed satisfaction condition**: {{completionCriteria}}
{{clarificationContext}}
{{revisionContext}}{{milestoneContext}}{{executionContext}}
## Available Tools
{{toolCatalogSection}}

## Decision Rules
{{decisionRules}}

## Relevant Context
{{relevantMemories}}

## Task

Create an execution plan with 3-10 steps. Each step should be clear enough for an intelligent AI (Claude/Big Brother) to execute.

Requirements:
1. Determine the goal type (one_time, recurring, or long_running)
2. Define specific, verifiable completion criteria
3. For long_running: Create 3-10 milestones AND steps for the FIRST milestone only
4. Clear, ordered steps describing WHAT to do
5. Expected outcome for each step
6. Explicit executionTarget per step: "robot" for one finite native Environment workflow action and its returned evidence, "operator" for the configured digital operator. Robot steps cannot be open-ended; list each finite action separately.
7. Risk assessment per step (none/low/medium/high/critical)
8. A single "operatorGoal" summarizing the overall objective
{{revisionReminder}}

Each step must terminate with observable evidence. If the outcome cannot be bounded using available capabilities, return no steps. Never reinterpret an indefinite preference as continuous action.

Output as JSON:
{
  "goalType": "one_time | recurring | long_running",
  "completionCriteria": "Specific, verifiable condition that means this desire is TRULY satisfied",
  "milestones": [
    {
      "order": 1,
      "title": "Milestone title (3-5 words)",
      "description": "What this milestone achieves"
    }
  ],
  "steps": [
    {
      "order": 1,
      "action": "Clear description of what this step accomplishes",
      "executionTarget": "operator | robot",
      "skill": "optional_skill_name_or_general",
      "inputs": { "key": "value" },
      "expectedOutcome": "What should happen when this step completes",
      "risk": "low",
      "requiresApproval": false
    }
  ],
  "estimatedRisk": "low",
  "operatorGoal": "Single sentence describing what the operator should accomplish",
  "requiredSkills": []
}

NOTE: For one_time and recurring desires, milestones can be omitted or empty.
For long_running desires, milestones are REQUIRED and steps should only cover the FIRST milestone.`;

function determineRequiredTrust(risk: string): TrustLevel {
  switch (risk) {
    case 'none':
    case 'low':
      return 'suggest';
    case 'medium':
      return 'supervised_auto';
    case 'high':
    case 'critical':
      return 'bounded_auto';
    default:
      return 'supervised_auto';
  }
}

export function latestDesirePlan(desire: Desire): DesirePlan | undefined {
  return desire.plan || desire.planHistory?.at(-1)
}

export function nextDesirePlanVersion(desire: Desire): number {
  return Math.max(
    0,
    desire.plan?.version || 0,
    ...(desire.planHistory || []).map(plan => plan.version || 0),
  ) + 1
}

const execute: NodeExecutor = async (inputs, context, properties) => {
  const desire = inputs.desire as Desire | undefined;
  const toolCatalog = typeof inputs.toolCatalog === 'string' ? inputs.toolCatalog.trim() : '';
  const decisionRules = typeof inputs.decisionRules === 'string' ? inputs.decisionRules.trim() : '';
  const relevantMemories = JSON.stringify(
    Array.isArray(inputs.relevantMemories) ? inputs.relevantMemories : [],
    null,
    2,
  );
  const username = typeof context.username === 'string' ? context.username.trim() : '';
  const userId = typeof context.userId === 'string' ? context.userId.trim() : '';
  const temperature = (properties?.temperature as number) ?? 0.3;
  const role = normalizeModelRole(properties?.role, 'planner');
  const systemPrompt = properties?.systemPrompt ?? SYSTEM_PROMPT;
  const userPromptTemplate = properties?.userPromptTemplate ?? DEFAULT_USER_PROMPT_TEMPLATE;
  const revisionContextTemplate = properties?.revisionContextTemplate ?? DEFAULT_REVISION_CONTEXT_TEMPLATE;
  const executionContextTemplate = properties?.executionContextTemplate ?? DEFAULT_EXECUTION_CONTEXT_TEMPLATE;
  const milestoneContextTemplate = properties?.milestoneContextTemplate ?? DEFAULT_MILESTONE_CONTEXT_TEMPLATE;

  if (!desire) {
    return {
      plan: null,
      success: false,
      error: 'No desire provided',
    };
  }
  if (!username || !userId) {
    throw new Error('Desire Plan Generator requires authenticated account and profile identity');
  }
  if (!toolCatalog) {
    throw new Error('Desire Plan Generator requires the canonical capability catalog');
  }
  if (!decisionRules) {
    throw new Error('Desire Plan Generator requires loaded decision rules');
  }

  const clarificationContext = desire.clarifyingQuestions?.completedAt
    ? `## Clarifying Questions and Answers\n${desire.clarifyingQuestions.answers
        .map(answer => {
          const question = desire.clarifyingQuestions?.questions
            .find(candidate => candidate.id === answer.questionId);
          return question ? `Q: ${question.text}\nA: ${answer.answer}` : null;
        })
        .filter((value): value is string => Boolean(value))
        .join('\n\n')}`
    : '';

  // Check if this is a revision (has critique and/or previous plan)
  const previousPlan = latestDesirePlan(desire);
  const isRevision = !!(desire.userCritique || previousPlan);
  const userCritique = desire.userCritique;
  const outcomeReview = desire.outcomeReview || desire.outcomeReviewHistory?.at(-1);
  const planVersion = nextDesirePlanVersion(desire);
  const failCount = desire.metrics?.executionFailCount || 0;

  // Build the revision context if applicable
  let revisionContext = '';
  if (isRevision && previousPlan) {
    // Determine if this is a retry after failure
    const isRetryAfterFailure = failCount > 0 || (outcomeReview && outcomeReview.verdict === 'retry');

    const failureGuidance = outcomeReview?.failureCategory
      ? [
          `**Failure Category**: ${outcomeReview.failureCategory}`,
          outcomeReview.failureCategory === 'plan_error' ? 'The previous approach/strategy was wrong. Need a DIFFERENT plan.' : '',
          outcomeReview.failureCategory === 'system_error' ? 'There was a system/code error. Check if the steps are technically feasible.' : '',
          outcomeReview.failureCategory === 'external_error' ? 'External dependency failed. Consider alternatives or fallbacks.' : '',
          outcomeReview.failureCategory === 'timeout' ? 'Took too long. Consider simpler/faster approaches.' : '',
          outcomeReview.failureCategory === 'partial' ? 'Partially succeeded. Build on what worked.' : '',
        ].filter(Boolean).join('\n')
      : '';

    revisionContext = renderPromptTemplate(revisionContextTemplate, {
      retryLabel: isRetryAfterFailure ? ' (Retry After Failure)' : '',
      retryDetails: isRetryAfterFailure
        ? `**THIS IS ATTEMPT #${failCount + 1}** - Previous execution(s) failed.\n${failureGuidance}`
        : '',
      revisionReason: isRetryAfterFailure
        ? ' The previous execution failed and feedback has been provided.'
        : ' The user has reviewed the plan and provided feedback.',
      previousVersion: previousPlan.version || planVersion - 1,
      previousPlanSteps: previousPlan.steps.map((s, i) => `${i + 1}. ${s.action} (skill: ${s.skill || 'none'}, risk: ${s.risk})`).join('\n'),
      previousOperatorGoal: previousPlan.operatorGoal,
      previousEstimatedRisk: previousPlan.estimatedRisk,
      previousSuccessScoreSection: outcomeReview?.successScore !== undefined
        ? `\n**Previous Success Score**: ${(outcomeReview.successScore * 100).toFixed(0)}%`
        : '',
      feedbackHeading: isRetryAfterFailure ? 'Failure Analysis & Lessons Learned' : 'User Critique',
      userCritique: userCritique || 'No specific critique provided - please improve the plan.',
      outcomeReviewSection: outcomeReview?.reasoning ? `\n**Outcome Review**: ${outcomeReview.reasoning}` : '',
      suggestionsSection: outcomeReview?.nextAttemptSuggestions?.length
        ? `\n**Suggestions**:\n${outcomeReview.nextAttemptSuggestions.map(s => `- ${s}`).join('\n')}`
        : '',
      retryInstructions: isRetryAfterFailure
        ? `**CRITICAL**: This plan MUST be different from the previous one. Simply repeating failed steps will fail again.
Consider:
1. Alternative approaches or tools
2. Breaking complex steps into smaller ones
3. Adding validation/verification steps
4. Graceful error handling`
        : 'Consider the critique carefully and make meaningful changes to address the concerns.',
      desire,
      previousPlan,
      outcomeReview: outcomeReview || null,
    });
  }

  // Load previous execution results for context (especially for long-running goals)
  let executionContext = '';
  try {
    const executions = await loadExecutionAttempts(desire.id, username);
    if (executions.length > 0) {
      // Get the most recent successful execution for context
      const successfulExecution = executions.find(e => e.status === 'completed');
      if (successfulExecution && successfulExecution.stepResults) {
        const accomplishments = successfulExecution.stepResults
          .flatMap((result, i) => {
            if (!result.success || !result.result || typeof result.result !== 'object') return [];
            const response = (result.result as Record<string, unknown>).response;
            if (typeof response !== 'string' || !response) return [];
            return [`### Step ${i + 1} Results\n${response}`];
          });

        if (accomplishments.length > 0) {
          executionContext = renderPromptTemplate(executionContextTemplate, {
            accomplishments: accomplishments.join('\n\n'),
            executions,
            successfulExecution,
          });
        }
      }
    }
  } catch (error) {
    console.warn('[plan-generator] Failed to load execution attempts:', error);
  }

  // Build milestone context for long-running goals
  let milestoneContext = '';
  if (desire.goalType === 'long_running' && desire.milestones && desire.milestones.length > 0) {
    const currentMilestone = desire.goalProgress?.currentMilestone || 0;
    const completedMilestones = desire.milestones.filter(m => m.status === 'completed');
    const currentMilestoneData = desire.milestones[currentMilestone];

    milestoneContext = renderPromptTemplate(milestoneContextTemplate, {
      totalMilestones: desire.milestones.length,
      completedMilestoneCount: completedMilestones.length,
      progressPercent: desire.goalProgress?.progressPercent || 0,
      completionCriteria: desire.completionCriteria || 'Not specified',
      completedMilestones: completedMilestones.length > 0
        ? completedMilestones.map(m => `${m.order}. ${m.title}: ${m.description || 'No description'}`).join('\n')
        : 'None yet',
      currentMilestoneNumber: currentMilestone + 1,
      currentMilestone: currentMilestoneData
        ? `**${currentMilestoneData.title}**: ${currentMilestoneData.description || 'No description'}`
        : 'None active',
      desire,
    });
  }

  const userPrompt = renderPromptTemplate(userPromptTemplate, {
    title: desire.title,
    completionCriteria: desire.completionCriteria || "Needs clarification",
    description: desire.description,
    reason: desire.reason || 'Not specified',
    source: desire.source || 'user',
    risk: desire.risk || 'medium',
    clarificationContext,
    revisionContext,
    milestoneContext,
    executionContext,
    toolCatalog,
    toolCatalogSection: toolCatalog,
    decisionRules,
    relevantMemories: relevantMemories || 'No additional context',
    revisionReminder: isRevision
      ? '\nIMPORTANT: This is a revision. Address the user critique and improve upon the previous plan.'
      : '',
    desire,
  });

  const messages: RouterMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];

  const signal = (context.abortSignal ?? context.signal) as AbortSignal | undefined;
  signal?.throwIfAborted();

  try {
    const response = await callLLM({
      role,
      messages,
      userId,
      cognitiveMode: typeof context.cognitiveMode === 'string' ? context.cognitiveMode : undefined,
      signal,
      options: {
        enableThinking: properties?.enableThinking === true,
        temperature,
        format: 'json',
        jsonSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['steps', 'estimatedRisk', 'operatorGoal'],
          properties: {
            goalType: { type: 'string', enum: ['one_time', 'recurring', 'long_running'] },
            completionCriteria: { type: 'string' },
            milestones: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['title'],
                properties: {
                  order: { type: 'number' },
                  title: { type: 'string' },
                  description: { type: 'string' },
                },
              },
            },
            steps: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['action', 'expectedOutcome', 'risk'],
                properties: {
                  order: { type: 'number' },
                  action: { type: 'string' },
                  executionTarget: { type: 'string', enum: ['operator', 'robot'] },
                  skill: { type: 'string' },
                  inputs: { type: 'object' },
                  expectedOutcome: { type: 'string' },
                  risk: { type: 'string', enum: ['none', 'low', 'medium', 'high', 'critical'] },
                  requiresApproval: { type: 'boolean' },
                },
              },
            },
            estimatedRisk: { type: 'string', enum: ['none', 'low', 'medium', 'high', 'critical'] },
            requiredSkills: { type: 'array', items: { type: 'string' } },
            operatorGoal: { type: 'string' },
          },
        },
      },
    });

    if (!response.content) {
      return {
        plan: null,
        success: false,
        error: 'Empty LLM response',
      };
    }

    // Parse JSON response
    const content = response.content.trim();
    console.log('[plan-generator] Raw LLM response length:', content.length);
    console.log('[plan-generator] Raw LLM response (first 1000 chars):', content.substring(0, 1000));

    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      console.error('[plan-generator] No JSON found in response');
      return {
        plan: null,
        success: false,
        error: 'No valid JSON in response',
      };
    }

    let parsed: PlanGenerationOutput;
    try {
      parsed = JSON.parse(jsonMatch[0]) as PlanGenerationOutput;
      console.log('[plan-generator] Parsed steps count:', parsed.steps?.length || 0);
      console.log('[plan-generator] Parsed operatorGoal:', parsed.operatorGoal);
      if (parsed.steps && parsed.steps.length > 0) {
        console.log('[plan-generator] First step:', JSON.stringify(parsed.steps[0]).substring(0, 200));
      }
    } catch (parseError) {
      console.error('[plan-generator] JSON parse error:', parseError);
      console.error('[plan-generator] Failed JSON:', jsonMatch[0].substring(0, 500));
      return {
        plan: null,
        success: false,
        error: `JSON parse error: ${(parseError as Error).message}`,
      };
    }

    // Validate parsed output has steps
    if (!parsed.steps || !Array.isArray(parsed.steps) || parsed.steps.length === 0) {
      console.error('[plan-generator] Parsed output has no steps:', JSON.stringify(parsed));
      return {
        plan: null,
        success: false,
        error: 'LLM response contained no plan steps',
      };
    }

    // Extract goal type and completion criteria from LLM response
    const parsedAny = parsed as unknown as Record<string, unknown>;
    const goalType = (parsedAny.goalType as DesireGoalType) || 'one_time';
    const completionCriteria = (parsedAny.completionCriteria as string) || undefined;

    // Parse milestones for long-running goals
    let milestones: DesireMilestone[] | undefined;
    if (goalType === 'long_running' && Array.isArray(parsedAny.milestones)) {
      milestones = (parsedAny.milestones as Array<{ order?: number; title: string; description?: string }>)
        .map((m, idx) => ({
          id: `milestone-${desire.id}-${idx + 1}`,
          order: m.order || idx + 1,
          title: m.title,
          description: m.description,
          status: idx === 0 ? 'in_progress' : 'pending' as const,
        }));
      console.log(`[plan-generator] Created ${milestones.length} milestones for long-running goal`);
    }

    // Initialize goal progress for long-running goals
    const goalProgress = milestones && milestones.length > 0
      ? initializeGoalProgress(milestones.length)
      : undefined;

    // Convert to DesirePlan
    const plan: DesirePlan = {
      id: generatePlanId(desire.id) + (planVersion > 1 ? `-v${planVersion}` : ''),
      version: planVersion,
      completionCriteria,
      steps: parsed.steps.map((step, idx) => ({
        order: step.order || idx + 1,
        action: step.action,
        executionTarget: step.executionTarget,
        skill: step.skill,
        inputs: step.inputs,
        expectedOutcome: step.expectedOutcome,
        risk: step.risk as DesireRisk,
        requiresApproval: step.requiresApproval
          || step.risk === 'medium'
          || step.risk === 'high'
          || step.risk === 'critical',
      })),
      estimatedRisk: parsed.estimatedRisk as DesireRisk,
      requiredSkills: parsed.requiredSkills || [],
      requiredTrustLevel: determineRequiredTrust(parsed.estimatedRisk),
      operatorGoal: parsed.operatorGoal,
      createdAt: new Date().toISOString(),
      basedOnCritique: isRevision ? userCritique : undefined,
    };

    console.log(`[plan-generator] Goal type: ${goalType}, Completion criteria: ${completionCriteria?.substring(0, 50)}...`);

    return {
      plan,
      success: true,
      isRevision,
      previousVersion: isRevision ? planVersion - 1 : undefined,
      // New fields for long-running goal support
      goalType,
      completionCriteria,
      milestones,
      goalProgress,
    };
  } catch (error) {
    return {
      plan: null,
      success: false,
      error: `Plan generation failed: ${(error as Error).message}`,
    };
  }
};

export const DesirePlanGeneratorNode: NodeDefinition = defineNode({
  id: 'desire_plan_generator',
  name: 'Generate Desire Plan',
  category: 'agency',
  description: 'Uses LLM to generate an execution plan for a desire',
  inputs: [
    { name: 'desire', type: 'object', description: 'Desire to create plan for' },
    { name: 'toolCatalog', type: 'string', description: 'Canonical available skills/tools' },
    { name: 'decisionRules', type: 'string', description: 'Loaded policy constraints' },
    { name: 'relevantMemories', type: 'array', optional: true, description: 'Context from memory' },
  ],
  outputs: [
    { name: 'plan', type: 'object', description: 'Generated DesirePlan' },
    { name: 'success', type: 'boolean', description: 'Whether plan was generated' },
    { name: 'error', type: 'string', optional: true, description: 'Error message if failed' },
    { name: 'goalType', type: 'string', optional: true, description: 'Goal type: one_time, recurring, or long_running' },
    { name: 'completionCriteria', type: 'string', optional: true, description: 'Verifiable completion condition' },
    { name: 'milestones', type: 'array', optional: true, description: 'Milestones for long_running goals' },
    { name: 'goalProgress', type: 'object', optional: true, description: 'Progress tracking for long_running goals' },
  ],
  properties: {
    enableThinking: false,
    temperature: 0.3,
    role: 'planner',
    systemPrompt: SYSTEM_PROMPT,
    userPromptTemplate: DEFAULT_USER_PROMPT_TEMPLATE,
    revisionContextTemplate: DEFAULT_REVISION_CONTEXT_TEMPLATE,
    executionContextTemplate: DEFAULT_EXECUTION_CONTEXT_TEMPLATE,
    milestoneContextTemplate: DEFAULT_MILESTONE_CONTEXT_TEMPLATE,
  },
  propertySchemas: {
    enableThinking: reasoningProperty,
    temperature: {
      type: 'slider',
      default: 0.3,
      min: 0,
      max: 1,
      step: 0.1,
      label: 'Temperature',
      description: 'LLM temperature for plan generation',
    },
    role: {
      type: 'select',
      default: 'planner',
      label: 'LLM Role',
      options: [...MODEL_ROLE_OPTIONS],
    },
    systemPrompt: {
      type: 'text_multiline',
      default: SYSTEM_PROMPT,
      label: 'System Prompt',
      rows: 34,
    },
    userPromptTemplate: {
      type: 'text_multiline',
      default: DEFAULT_USER_PROMPT_TEMPLATE,
      label: 'User Prompt Template',
      description: 'Main plan-generation template. Variables include {{title}}, {{revisionContext}}, {{milestoneContext}}, {{executionContext}}, {{toolCatalogSection}}, {{decisionRules}}, {{relevantMemories}}, {{desire}}.',
      rows: 42,
    },
    revisionContextTemplate: {
      type: 'text_multiline',
      default: DEFAULT_REVISION_CONTEXT_TEMPLATE,
      label: 'Revision Context Template',
      description: 'Template used when revising a previous plan.',
      rows: 22,
    },
    executionContextTemplate: {
      type: 'text_multiline',
      default: DEFAULT_EXECUTION_CONTEXT_TEMPLATE,
      label: 'Execution Context Template',
      description: 'Template used for prior successful execution context.',
      rows: 8,
    },
    milestoneContextTemplate: {
      type: 'text_multiline',
      default: DEFAULT_MILESTONE_CONTEXT_TEMPLATE,
      label: 'Milestone Context Template',
      description: 'Template used for long-running goal progress.',
      rows: 14,
    },
  },
  execute,
});
