/**
 * Desire Generator — Memory Pattern Detection & Input Freshness Filtering
 */

import { createHash } from 'node:crypto';
import {
  filterUnanalyzedGeneratorInputs,
  type DesireGeneratorInputs,
  type MemoryPattern,
  type MemorySummary,
} from '@metahuman/core';
import { LOG_PREFIX, isRecord } from './types.js';

function detectTimePatterns(
  memories: MemorySummary[],
  tagFrequency: Map<string, { count: number; memoryIds: string[] }>,
): Array<{ description: string; frequency: number; memoryIds: string[] }> {
  const timeSlots = {
    morning: { start: 5, end: 12, tags: new Map<string, string[]>() },
    afternoon: { start: 12, end: 17, tags: new Map<string, string[]>() },
    evening: { start: 17, end: 22, tags: new Map<string, string[]>() },
    night: { start: 22, end: 5, tags: new Map<string, string[]>() },
  };

  for (const memory of memories) {
    const hour = new Date(memory.timestamp).getHours();
    let slot: keyof typeof timeSlots;

    if (hour >= 5 && hour < 12) slot = 'morning';
    else if (hour >= 12 && hour < 17) slot = 'afternoon';
    else if (hour >= 17 && hour < 22) slot = 'evening';
    else slot = 'night';

    const tags = memory.tags || [];
    for (const tag of tags) {
      const normalizedTag = tag.toLowerCase().trim();
      if (normalizedTag.length < 2) continue;

      const existing = timeSlots[slot].tags.get(normalizedTag);
      if (existing) {
        existing.push(memory.id);
      } else {
        timeSlots[slot].tags.set(normalizedTag, [memory.id]);
      }
    }
  }

  const patterns: Array<{ description: string; frequency: number; memoryIds: string[] }> = [];

  for (const [slotName, slotData] of Object.entries(timeSlots)) {
    for (const [tag, memoryIds] of slotData.tags.entries()) {
      const totalCount = tagFrequency.get(tag)?.count || 0;
      const slotCount = memoryIds.length;

      if (totalCount >= 3 && slotCount / totalCount >= 0.7) {
        patterns.push({
          description: `"${tag}" tends to occur in the ${slotName} (${slotCount}/${totalCount} times)`,
          frequency: slotCount,
          memoryIds: memoryIds.slice(0, 10),
        });
      }
    }
  }

  return patterns.slice(0, 3);
}

export function detectMemoryPatterns(memories: MemorySummary[]): MemoryPattern[] {
  if (memories.length < 3) {
    return [];
  }

  const excludedTags = new Set([
    'processed', 'unprocessed', 'system', 'meta', 'test',
    'conversation', 'observation', 'episodic', 'memory',
  ]);

  const tagFrequency = new Map<string, { count: number; memoryIds: string[] }>();

  for (const memory of memories) {
    const tags = memory.tags || [];
    for (const tag of tags) {
      const normalizedTag = tag.toLowerCase().trim();
      if (excludedTags.has(normalizedTag) || normalizedTag.length < 2) {
        continue;
      }

      const existing = tagFrequency.get(normalizedTag);
      if (existing) {
        existing.count++;
        existing.memoryIds.push(memory.id);
      } else {
        tagFrequency.set(normalizedTag, { count: 1, memoryIds: [memory.id] });
      }
    }
  }

  const coOccurrences = new Map<string, { count: number; memoryIds: string[] }>();

  for (const memory of memories) {
    const tags = (memory.tags || [])
      .map(t => t.toLowerCase().trim())
      .filter(t => !excludedTags.has(t) && t.length >= 2);

    for (let i = 0; i < tags.length; i++) {
      for (let j = i + 1; j < tags.length; j++) {
        const pair = [tags[i], tags[j]].sort().join(' + ');
        const existing = coOccurrences.get(pair);
        if (existing) {
          existing.count++;
          if (!existing.memoryIds.includes(memory.id)) {
            existing.memoryIds.push(memory.id);
          }
        } else {
          coOccurrences.set(pair, { count: 1, memoryIds: [memory.id] });
        }
      }
    }
  }

  const patterns: MemoryPattern[] = [];
  let patternIndex = 0;

  const frequentTags = [...tagFrequency.entries()]
    .filter(([_, data]) => data.count >= 3)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 5);

  for (const [tag, data] of frequentTags) {
    patterns.push({
      id: `pattern-tag-${patternIndex++}`,
      description: `Recurring theme: "${tag}" appears frequently (${data.count} times)`,
      frequency: data.count,
      relatedMemoryIds: data.memoryIds.slice(0, 10),
    });
  }

  const frequentPairs = [...coOccurrences.entries()]
    .filter(([_, data]) => data.count >= 2)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 5);

  for (const [pair, data] of frequentPairs) {
    patterns.push({
      id: `pattern-pair-${patternIndex++}`,
      description: `Connected themes: "${pair}" appear together (${data.count} times)`,
      frequency: data.count,
      relatedMemoryIds: data.memoryIds.slice(0, 10),
    });
  }

  const timePatterns = detectTimePatterns(memories, tagFrequency);
  patterns.push(...timePatterns.map((tp, idx) => ({
    id: `pattern-time-${idx}`,
    description: tp.description,
    frequency: tp.frequency,
    relatedMemoryIds: tp.memoryIds,
  })));

  console.log(`${LOG_PREFIX} Detected ${patterns.length} memory patterns`);
  return patterns.slice(0, 10);
}

function inputEvidenceToken(prefix: string, item: { id: string; attribution?: MemorySummary['attribution'] }): string {
  const { attribution: _attribution, ...originalMemory } = item;
  const contentHash = createHash('sha256')
    .update(JSON.stringify(prefix === 'memory_pattern' ? originalMemory : item))
    .digest('hex')
    .slice(0, 20);
  return `${prefix}:${item.id}:${contentHash}`;
}

type OperationalExecutionEntry = NonNullable<DesireGeneratorInputs['operationalContext']>['executions'][number];

function isSelfInitiatedAutonomousExecution(execution: OperationalExecutionEntry): boolean {
  const hasUserMessage = typeof execution.admittedInput?.userMessage === 'string'
    && execution.admittedInput.userMessage.trim().length > 0;
  if (hasUserMessage) return false;
  const hasUserInstruction = Array.isArray(execution.instructions)
    && execution.instructions.some(inst => inst.nodeType === 'user_input');
  if (hasUserInstruction) return false;
  if (Boolean(execution.admittedInput?.autonomyDecision)) return true;
  if (Array.isArray(execution.instructions) && execution.instructions.length > 0) {
    return execution.instructions.every(inst => {
      const decision = isRecord(inst.plannerDecision) ? inst.plannerDecision : null;
      return decision?.source === 'autonomy';
    });
  }
  return false;
}

function operationalEvidenceTokens(
  inputs: DesireGeneratorInputs,
): Array<{ executionId: string; reference: string; token: string }> {
  return (inputs.operationalContext?.executions ?? []).flatMap(execution => {
    if (!execution.task?.objectiveId) return [];
    if (isSelfInitiatedAutonomousExecution(execution)) return [];
    return execution.events.filter(event => event.kind === 'physical_result' || event.kind === 'action_accepted').map(event => {
      const reference = `operational:execution:${execution.executionId}:event:${event.eventId}`;
      return {
        executionId: execution.executionId,
        reference,
        token: `execution_task:${execution.task!.objectiveId}:${event.eventId}:${createHash('sha256').update(JSON.stringify(event)).digest('hex').slice(0, 20)}`,
      };
    });
  });
}

function inputEvidenceTokens(inputs: DesireGeneratorInputs): string[] {
  return [
    ...inputs.userRequests.map(item => inputEvidenceToken('user_request', item)),
    ...inputs.personaGoals.map(item => inputEvidenceToken('persona_goal', item)),
    ...inputs.urgentTasks.map(item => inputEvidenceToken('urgent_task', item)),
    ...inputs.activeTasks.map(item => inputEvidenceToken('task', item)),
    ...inputs.recentMemories.map(item => inputEvidenceToken('memory_pattern', item)),
    ...inputs.pendingCuriosityQuestions.map(item => inputEvidenceToken('curiosity', item)),
    ...inputs.recentReflections.map(item => inputEvidenceToken('reflection', item)),
    ...inputs.recentDreams.map(item => inputEvidenceToken('dream', item)),
  ].sort();
}

export async function filterFreshGeneratorInputs(
  username: string,
  inputs: DesireGeneratorInputs,
): Promise<{ inputs: DesireGeneratorInputs; tokens: string[] }> {
  const operational = operationalEvidenceTokens(inputs);
  const allTokens = [...inputEvidenceTokens(inputs), ...operational.map(item => item.token)];
  const freshTokens = await filterUnanalyzedGeneratorInputs(allTokens, username);
  const fresh = new Set(freshTokens);
  const filter = <T extends { id: string }>(prefix: string, items: T[]): T[] =>
    items.filter(item => fresh.has(inputEvidenceToken(prefix, item)));
  const recentMemories = filter('memory_pattern', inputs.recentMemories);
  const freshOperational = operational.filter(item => fresh.has(item.token));
  const liveExecutionIds = (inputs.operationalContext?.robotStatus?.executions ?? [])
    .filter(execution => execution.status === 'running' || execution.status === 'waiting')
    .map(execution => execution.executionId);
  const retainedExecutionIds = new Set<string>([
    ...liveExecutionIds,
    ...recentMemories.flatMap(memory => memory.attribution?.executionId ? [memory.attribution.executionId] : []),
    ...freshOperational.map(item => item.executionId),
  ]);
  return {
    tokens: freshTokens,
    inputs: {
      ...inputs,
      ...(inputs.operationalContext
        ? {
            operationalContext: {
              ...inputs.operationalContext,
              executions: inputs.operationalContext.executions.filter(
                execution => retainedExecutionIds.has(execution.executionId)
                  && !isSelfInitiatedAutonomousExecution(execution),
              ),
              freshEventReferences: freshOperational.map(item => item.reference),
            },
          }
        : {}),
      userRequests: filter('user_request', inputs.userRequests),
      personaGoals: filter('persona_goal', inputs.personaGoals),
      urgentTasks: filter('urgent_task', inputs.urgentTasks),
      activeTasks: filter('task', inputs.activeTasks),
      recentMemories,
      memoryPatterns: detectMemoryPatterns(recentMemories),
      pendingCuriosityQuestions: filter('curiosity', inputs.pendingCuriosityQuestions),
      recentReflections: filter('reflection', inputs.recentReflections),
      recentDreams: filter('dream', inputs.recentDreams),
    },
  };
}

export function countEvidenceBySource(inputs: DesireGeneratorInputs): Record<string, number> {
  return {
    'user requests': inputs.userRequests.length,
    'persona goals': inputs.personaGoals.length,
    'urgent tasks': inputs.urgentTasks.length,
    tasks: inputs.activeTasks.length,
    memories: inputs.recentMemories.length,
    'memory patterns': inputs.memoryPatterns.length,
    'curiosity questions': inputs.pendingCuriosityQuestions.length,
    reflections: inputs.recentReflections.length,
    dreams: inputs.recentDreams.length,
  };
}
