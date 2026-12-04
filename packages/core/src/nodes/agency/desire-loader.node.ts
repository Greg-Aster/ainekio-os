/**
 * Desire Loader Node
 *
 * Loads a desire by ID from agency storage.
 *
 * Inputs:
 *   - desireId: string - The ID of the desire to load
 *
 * Outputs:
 *   - desire: Desire object or null if not found
 *   - found: boolean
 */

import { defineNode, type NodeDefinition, type NodeExecutor } from '../types.js';
import { loadDesireFromFolder } from '../../agency/storage.js';
import type { Desire } from '../../agency/types.js';

function buildDesireSearchQuery(desire: Desire | null | undefined): string {
  if (!desire) return '';
  return [desire.title, desire.description, desire.reason]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .join('\n');
}

function stageFromContext(context: Record<string, any>): string {
  return typeof context.desireStage === 'string' && context.desireStage.trim()
    ? context.desireStage.trim()
    : 'execute';
}

function loaderFlags(desire: Desire | null | undefined, context: Record<string, any>) {
  const found = Boolean(desire);
  const needsReviewOnly = Boolean(desire && desire.status === 'reviewing' && desire.plan);
  return {
    found,
    needsPlanning: found && !needsReviewOnly,
    needsReviewOnly,
    stage: stageFromContext(context),
  };
}

const execute: NodeExecutor = async (inputs, context) => {
  // Check if desire is already provided in context (e.g., from planner passing to reviewer)
  // This allows the reviewer graph to receive the desire WITH the plan attached
  // before it's persisted to storage
  if (context.desire) {
    const desire = context.desire as Desire;
    return {
      desire,
      plan: desire.plan,
      query: buildDesireSearchQuery(desire),
      ...loaderFlags(desire, context),
    };
  }

  const desireId = typeof inputs.desireId === 'string'
    ? inputs.desireId
    : context.desireId as string | undefined;

  const username = context.username as string | undefined;

  // Single desire load by ID
  if (!desireId) {
    return {
      desire: null,
      ...loaderFlags(null, context),
      error: 'No desireId provided',
    };
  }

  console.log(`[desire-loader] Loading desire: ${desireId}`);

  // Load desire from folder
  const desire = await loadDesireFromFolder(desireId, username);

  return {
    desire,
    plan: desire?.plan,
    query: buildDesireSearchQuery(desire),
    ...loaderFlags(desire, context),
  };
};

export const DesireLoaderNode: NodeDefinition = defineNode({
  id: 'desire_loader',
  name: 'Load Desire',
  category: 'agency',
  description: 'Loads a desire by ID from folder-based agency storage',
  inputs: [
    { name: 'desireId', type: 'string', optional: true, description: 'ID of the desire to load' },
  ],
  outputs: [
    { name: 'desire', type: 'object', description: 'The loaded Desire object' },
    { name: 'plan', type: 'object', optional: true, description: 'The desire execution plan, when present' },
    { name: 'query', type: 'string', description: 'Stable title, description, and reason query for contextual search' },
    { name: 'found', type: 'boolean', description: 'Whether the desire was found' },
    { name: 'needsPlanning', type: 'boolean', optional: true, description: 'Whether the loaded desire needs plan generation before review' },
    { name: 'needsReviewOnly', type: 'boolean', optional: true, description: 'Whether the loaded desire already has a persisted reviewing plan' },
    { name: 'stage', type: 'string', optional: true, description: 'Active execution/evaluation stage (execute | outcome_review | checkin)' },
    { name: 'error', type: 'string', optional: true, description: 'Error message if failed' },
  ],
  properties: {},
  propertySchemas: {},
  execute,
});
