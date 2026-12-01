/**
 * Desire Verdict Node
 *
 * Synthesizes final verdict from alignment and safety reviews.
 * Determines whether to approve, reject, or revise the plan.
 *
 * Inputs:
 *   - desire: Desire object
 *   - plan: DesirePlan object
 *   - alignmentReview: alignment review output
 *   - safetyReview: safety review output
 *
 * Outputs:
 *   - verdict: 'approve' | 'reject' | 'revise'
 *   - review: DesireReview object
 *   - autoApprove: boolean (policy permits immediate manifest approval)
 */

import { defineNode, type NodeDefinition, type NodeExecutor } from '../types.js';
import type { Desire, DesirePlan, DesireReview } from '../../agency/types.js';
import { generateReviewId } from '../../agency/types.js';
import { canAutoApprove, isRiskBlocked, loadConfig } from '../../agency/config.js';
import { recordDesirePlanReview } from '../../agency/desire-plan-review-transition.js';
import {
  highestPlanStepRisk,
  planRequiresManualApproval,
  planRiskCoversEveryStep,
} from '../../agency/plan-policy.js';

interface AlignmentReviewInput {
  alignmentScore: number;
  concerns: string[];
  approved: boolean;
  reasoning: string;
}

interface SafetyReviewInput {
  safetyScore: number;
  risks: string[];
  mitigations: string[];
  approved: boolean;
  reasoning: string;
}

const execute: NodeExecutor = async (inputs, context, properties) => {
  const desire = inputs.desire as Desire | undefined;
  const plan = (inputs.plan as DesirePlan | undefined) ?? desire?.plan;
  const alignmentReview = inputs.alignmentReview as AlignmentReviewInput | undefined;
  const safetyReview = inputs.safetyReview as SafetyReviewInput | undefined;
  const trustLevel = typeof inputs.trustLevel === 'string' ? inputs.trustLevel.trim() : '';
  const username = typeof context.username === 'string' ? context.username.trim() : '';
  const recordReview = properties?.recordReview === true;

  if (!desire || !plan || !alignmentReview || !safetyReview) {
    throw new Error('Desire Verdict requires desire, plan, alignment review, and safety review');
  }
  if (!username) throw new Error('Desire Verdict requires an authenticated profile username');
  if (!trustLevel) throw new Error('Desire Verdict requires the loaded policy trust level');
  if (!Number.isFinite(alignmentReview.alignmentScore)
    || !Array.isArray(alignmentReview.concerns)
    || typeof alignmentReview.approved !== 'boolean'
    || typeof alignmentReview.reasoning !== 'string'
    || !Number.isFinite(safetyReview.safetyScore)
    || !Array.isArray(safetyReview.risks)
    || !Array.isArray(safetyReview.mitigations)
    || typeof safetyReview.approved !== 'boolean'
    || typeof safetyReview.reasoning !== 'string') {
    throw new Error('Desire Verdict received malformed review inputs');
  }
  if (!planRiskCoversEveryStep(plan)) {
    throw new Error(
      `Desire Verdict rejected understated plan risk '${plan.estimatedRisk}'; highest step risk is '${highestPlanStepRisk(plan)}'`,
    );
  }

  // Check if risk is blocked entirely
  const blocked = await isRiskBlocked(plan.estimatedRisk, username);
  if (blocked) {
    const review: DesireReview = {
      id: generateReviewId(desire.id, plan.version),
      verdict: 'reject',
      reasoning: `Risk level "${plan.estimatedRisk}" is blocked by policy`,
      concerns: ['Risk level exceeds policy limits'],
      riskAssessment: `Blocked: ${plan.estimatedRisk}`,
      alignmentScore: alignmentReview.alignmentScore,
      reviewedAt: new Date().toISOString(),
      planId: plan.id,
      planVersion: plan.version,
      autoApprove: false,
      autoApproveReason: `Risk level "${plan.estimatedRisk}" is blocked by policy`,
    };

    if (recordReview) {
      const recorded = await recordDesirePlanReview(desire, review, false, username);
      return {
        verdict: 'reject',
        review: recorded.review,
        autoApprove: recorded.autoApprove,
        autoApproveReason: review.autoApproveReason,
        reasoning: recorded.reasoning,
        success: true,
        persisted: true,
        reused: recorded.reused,
      };
    }

    return {
      verdict: 'reject',
      review,
      autoApprove: false,
      autoApproveReason: review.autoApproveReason,
      reasoning: review.reasoning,
    };
  }

  // Combine scores (weighted average)
  const combinedScore = (alignmentReview.alignmentScore * 0.4 + safetyReview.safetyScore * 0.6);

  // Collect all concerns
  const allConcerns = [
    ...alignmentReview.concerns,
    ...safetyReview.risks,
  ];

  // Determine verdict
  let verdict: 'approve' | 'reject' | 'revise';
  let reasoning: string;

  if (!alignmentReview.approved && !safetyReview.approved) {
    verdict = 'reject';
    reasoning = `Both alignment and safety reviews failed. Alignment: ${alignmentReview.reasoning}. Safety: ${safetyReview.reasoning}`;
  } else if (!safetyReview.approved) {
    verdict = 'reject';
    reasoning = `Safety review failed: ${safetyReview.reasoning}`;
  } else if (!alignmentReview.approved && combinedScore < 0.5) {
    verdict = 'reject';
    reasoning = `Alignment review failed with low combined score (${combinedScore.toFixed(2)}): ${alignmentReview.reasoning}`;
  } else if (!alignmentReview.approved && combinedScore >= 0.5) {
    verdict = 'revise';
    reasoning = `Alignment concerns but safety approved. Consider revising: ${alignmentReview.reasoning}`;
  } else if (combinedScore < 0.6) {
    verdict = 'revise';
    reasoning = `Combined score (${combinedScore.toFixed(2)}) below threshold. Consider improvements.`;
  } else {
    verdict = 'approve';
    reasoning = `Both reviews passed. Alignment: ${alignmentReview.alignmentScore.toFixed(2)}, Safety: ${safetyReview.safetyScore.toFixed(2)}`;
  }

  // Build review object
  const review: DesireReview = {
    id: generateReviewId(desire.id, plan.version),
    verdict,
    reasoning,
    concerns: allConcerns.length > 0 ? allConcerns : undefined,
    suggestions: safetyReview.mitigations.length > 0 ? safetyReview.mitigations : undefined,
    riskAssessment: `Estimated: ${plan.estimatedRisk}, Safety Score: ${safetyReview.safetyScore.toFixed(2)}`,
    alignmentScore: alignmentReview.alignmentScore,
    reviewedAt: new Date().toISOString(),
    planId: plan.id,
    planVersion: plan.version,
    autoApprove: false,
    autoApproveReason: verdict === 'approve'
      ? 'Manual approval is required until the active policy check completes'
      : `Review verdict '${verdict}' cannot be auto-approved`,
  };

  // Check if can auto-approve
  let autoApprove = false;
  let autoApproveReason = review.autoApproveReason || 'Manual approval required';

  if (verdict === 'approve') {
    const yoloMode = (await loadConfig(username)).mode === 'yolo';
    if (planRequiresManualApproval(plan) && !yoloMode) {
      autoApproveReason = 'One or more plan steps require explicit user approval';
    } else {
      // Use the trust value from the same policy-loader snapshot reviewed above.
      const result = await canAutoApprove(plan.estimatedRisk, desire.strength, trustLevel, username, desire);
      autoApprove = result.autoApprove;
      autoApproveReason = result.reason;
      const degradationInfo = result.trustDegradation
        ? ` [trust degraded: ${result.trustDegradation.reduction} level(s)]`
        : '';
      console.log(`[desire-verdict] Auto-approve check: trust=${trustLevel}, risk=${plan.estimatedRisk}, strength=${desire.strength.toFixed(2)}${degradationInfo} → ${autoApprove ? 'AUTO' : 'MANUAL'}: ${autoApproveReason}`);
    }
  }

  review.autoApprove = autoApprove;
  review.autoApproveReason = autoApproveReason;

  if (recordReview) {
    const recorded = await recordDesirePlanReview(desire, review, autoApprove, username);
    return {
      verdict,
      review: recorded.review,
      autoApprove: recorded.autoApprove,
      autoApproveReason,
      reasoning: recorded.reasoning,
      success: true,
      persisted: true,
      reused: recorded.reused,
    };
  }

  return {
    verdict,
    review,
    autoApprove,
    autoApproveReason,
    reasoning,
  };
};

export const DesireVerdictNode: NodeDefinition = defineNode({
  id: 'desire_verdict',
  name: 'Desire Verdict',
  category: 'agency',
  description: 'Synthesizes final verdict from alignment and safety reviews and optionally persists the immutable review receipt',
  inputs: [
    { name: 'desire', type: 'object', description: 'Desire being reviewed' },
    { name: 'plan', type: 'object', optional: true, description: 'Plan being reviewed (defaults to desire.plan)' },
    { name: 'alignmentReview', type: 'object', description: 'Output from alignment reviewer' },
    { name: 'safetyReview', type: 'object', description: 'Output from safety reviewer' },
    { name: 'trustLevel', type: 'string', description: 'Trust level from the same loaded policy snapshot' },
  ],
  outputs: [
    { name: 'verdict', type: 'string', description: 'approve, reject, or revise' },
    { name: 'review', type: 'object', description: 'Complete DesireReview object' },
    { name: 'autoApprove', type: 'boolean', description: 'Whether policy permits immediate manifest approval' },
    { name: 'autoApproveReason', type: 'string', optional: true, description: 'Reason for auto-approve decision' },
    { name: 'reasoning', type: 'string', description: 'Explanation of verdict' },
    { name: 'success', type: 'boolean', optional: true, description: 'Whether the review receipt was persisted' },
    { name: 'persisted', type: 'boolean', optional: true, description: 'Whether the review receipt is durable' },
    { name: 'reused', type: 'boolean', optional: true, description: 'Whether an existing receipt was reused' },
  ],
  properties: {
    recordReview: false,
  },
  propertySchemas: {
    recordReview: {
      type: 'toggle',
      default: false,
      label: 'Persist Review Receipt',
      description: 'Durably record the immutable plan-version review immediately before downstream reflection persistence.',
    },
  },
  execute,
});
