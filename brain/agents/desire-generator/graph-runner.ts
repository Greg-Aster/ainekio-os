/**
 * Desire Generator — Graph Execution & Output Validation
 */

import {
  cognitiveGraphPath,
  getFirstFailedNode,
  loadGraphFile,
  requireGraphNodeOutput,
  runGraph,
  DESIRE_SOURCE_WEIGHTS,
  type CachedGraphEntry,
  type Desire,
  type DesireCandidate,
  type DesireGeneratorInputs,
  type DesireReinforcementDecision,
} from '@metahuman/core';
import {
  LOG_PREFIX,
  GRAPH_FILE,
  isRecord,
  assertValidGeneratorUsername,
  assertMatchesTriggerLock,
  type AgencyModelCallReport,
} from './types.js';

const graphCache: Record<string, CachedGraphEntry | null> = {};

async function runDesireGenerationGraph(
  operation: 'generate' | 'reinforce' | 'cycle',
  inputs: DesireGeneratorInputs,
  existingDesires: Desire[] = [],
  target: { username: string; userId: string },
  signal?: AbortSignal,
  taskBrief?: string,
  extraInput: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const username = assertValidGeneratorUsername(target.username);
  assertMatchesTriggerLock(username);
  const loaded = await loadGraphFile(cognitiveGraphPath(GRAPH_FILE), {
    cache: graphCache,
    cacheKey: GRAPH_FILE,
    logPrefix: LOG_PREFIX,
  });
  if (!loaded) throw new Error(`Desire Generator graph ${GRAPH_FILE} could not be loaded`);
  const graphState = await runGraph({
    graph: loaded.graph,
    signal,
    context: {
      username,
      userId: target.userId,
      cognitiveMode: 'agent',
      desireGeneratorInput: { operation, inputs, existingDesires, ...extraInput },
      ...(taskBrief ? { taskBrief } : {}),
      abortSignal: signal,
    },
  });
  if (graphState.status !== 'completed') {
    const failed = getFirstFailedNode(graphState);
    throw new Error(failed
      ? `Desire Generator graph failed at ${failed.nodeId}: ${failed.error}`
      : `Desire Generator graph ended with status ${graphState.status}`);
  }
  return requireGraphNodeOutput(graphState, 'desire_generation');
}

function readModelCallReport(
  output: Record<string, unknown>,
  operation: 'generate' | 'reinforce',
  field: 'modelCall' | 'reinforcementModelCall' | 'generationModelCall' = 'modelCall',
): AgencyModelCallReport | null {
  const report = output[field];
  if (report === undefined || report === null) return null;
  if (!isRecord(report)
    || report.operation !== operation
    || (report.cognitiveMode !== null && typeof report.cognitiveMode !== 'string')
    || typeof report.role !== 'string'
    || typeof report.provider !== 'string'
    || typeof report.model !== 'string'
    || typeof report.modelId !== 'string') {
    throw new Error(`Desire Generator graph did not report its ${operation} model call`);
  }
  if (report.latencyMs !== undefined && typeof report.latencyMs !== 'number') {
    throw new Error(`Desire Generator graph reported invalid ${operation} latency`);
  }
  const tokens = report.tokens;
  if (tokens !== undefined && (!isRecord(tokens)
    || typeof tokens.prompt !== 'number'
    || typeof tokens.completion !== 'number'
    || typeof tokens.total !== 'number')) {
    throw new Error(`Desire Generator graph reported invalid ${operation} token usage`);
  }
  return {
    operation,
    cognitiveMode: report.cognitiveMode,
    role: report.role,
    provider: report.provider,
    model: report.model,
    modelId: report.modelId,
    latencyMs: report.latencyMs as number | undefined,
    tokens: tokens as AgencyModelCallReport['tokens'],
  };
}

function validateReinforcementsOutput(
  rawReinforcements: unknown,
  existingDesires: Desire[],
): Map<string, DesireReinforcementDecision> {
  if (!Array.isArray(rawReinforcements)) {
    throw new Error('Desire Generator graph returned invalid reinforcements');
  }
  const validDesireIds = new Set(existingDesires.map(desire => desire.id));
  const result = new Map<string, DesireReinforcementDecision>();
  for (const item of rawReinforcements) {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || typeof item.id !== 'string' || !validDesireIds.has(item.id)
      || typeof item.targetStrength !== 'number' || !Number.isFinite(item.targetStrength) || item.targetStrength < 0 || item.targetStrength > 1
      || result.has(item.id) || typeof item.reason !== 'string' || !item.reason.trim()
      || !Array.isArray(item.evidenceIds)
      || item.evidenceIds.some((id: unknown) => typeof id !== 'string' || !id.trim())
      || !Array.isArray(item.evidence)
      || item.evidence.some((evidence: unknown) => (
        !isRecord(evidence)
        || typeof evidence.source !== 'string'
        || !Object.hasOwn(DESIRE_SOURCE_WEIGHTS, evidence.source)
        || typeof evidence.sourceId !== 'string' || !evidence.sourceId.trim()
        || typeof evidence.summary !== 'string' || !evidence.summary.trim()
      ))) {
      throw new Error('Desire Generator graph returned an invalid reinforcement');
    }
    if (item.targetStrength !== existingDesires.find(desire => desire.id === item.id)!.strength && item.evidence.length === 0) {
      throw new Error('Changed desire strength requires evidence');
    }
    result.set(item.id, item as DesireReinforcementDecision);
  }
  if (result.size !== existingDesires.length) throw new Error('Desire relevance review omitted an open desire');
  return result;
}

export async function runDesireGenerationCycle(
  existingDesires: Desire[],
  inputs: DesireGeneratorInputs,
  options: {
    target: { username: string; userId: string };
    shouldReinforce: boolean;
    hasGenerationInputs: boolean;
    cycleCapacity: {
      currentActiveDesires: Desire[];
      currentNascentDesires: Desire[];
      maxOpenDesires: number;
      decayEnabled: boolean;
      decayRatePerDay: number;
      now: string;
    };
    signal?: AbortSignal;
    taskBrief?: string;
  },
): Promise<{
  reinforcements: Map<string, DesireReinforcementDecision>;
  candidates: DesireCandidate[];
  reinforcementModelCall: AgencyModelCallReport | null;
  generationModelCall: AgencyModelCallReport | null;
  canGenerate: boolean;
  projectedOpenCount: number;
}> {
  const output = await runDesireGenerationGraph(
    'cycle',
    inputs,
    existingDesires,
    options.target,
    options.signal,
    options.taskBrief,
    {
      shouldReinforce: options.shouldReinforce,
      hasGenerationInputs: options.hasGenerationInputs,
      cycleCapacity: options.cycleCapacity,
    },
  );
  const reinforcements = options.shouldReinforce && existingDesires.length > 0
    ? validateReinforcementsOutput(output.reinforcements, existingDesires)
    : new Map<string, DesireReinforcementDecision>();
  if (!Array.isArray(output.candidates)) {
    throw new Error('Desire Generator graph returned invalid candidates');
  }
  const projectedOpenCount = typeof output.projectedOpenCount === 'number'
    ? output.projectedOpenCount
    : options.cycleCapacity.currentActiveDesires.length + options.cycleCapacity.currentNascentDesires.length;
  return {
    reinforcements,
    candidates: output.candidates as DesireCandidate[],
    reinforcementModelCall: readModelCallReport(output, 'reinforce', 'reinforcementModelCall'),
    generationModelCall: readModelCallReport(output, 'generate', 'generationModelCall'),
    canGenerate: output.canGenerate === true,
    projectedOpenCount,
  };
}
