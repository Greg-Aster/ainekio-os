import { parseRobotObserverCycle } from '../../robot/robot-operator.js';
import { defineNode } from '../types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value: unknown, maxLength: number): string {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().slice(0, maxLength)
    : '';
}

export const robotOperatorInputNode = defineNode({
  id: 'robot_operator_input',
  name: 'Robot Operator Input',
  category: 'operator',
  inputs: [
    { name: 'actionRobotObserver', type: 'object', optional: true, description: 'Robot Operator cycle restored with the current Work Coordinator action' },
  ],
  outputs: [
    { name: 'selectedContext', type: 'object', description: 'Attributed context already selected and read for the originating assessment.' },
    { name: 'robotObserver', type: 'object', description: 'Validated Robot Operator cycle metadata' },
    { name: 'plannerDecision', type: 'object', description: 'Planner-authored observation, instruction, and reason' },
    { name: 'plannerInstruction', type: 'string', description: 'Planner-authored instruction' },
    { name: 'frames', type: 'array', description: 'Delegated camera images with their frame-bound recognition metadata' },
    { name: 'memories', type: 'array', description: 'Planner-delegated historical memories' },
    { name: 'stimulusAgent', type: 'string', description: 'Robot Operator child that admitted this cycle' },
    { name: 'sourceObservationAt', type: 'string', description: 'Timestamp of the bridge observation used for this cycle' },
    { name: 'sessionId', type: 'string', description: 'Environment Bridge session selected for this Robot Operator cycle' },
    { name: 'currentVisualEvidence', type: 'boolean', description: 'Whether this cycle includes a newly acquired current frame' },
    { name: 'inputSource', type: 'string', description: 'Robot Operator trigger source: user or autonomy' },
    { name: 'responseMetadata', type: 'object', description: 'Conversation provenance for an optional Robot Operator response' },
    { name: 'available', type: 'boolean', description: 'Whether a valid Robot Operator cycle is present' },
  ],
  description: 'Reads only the Robot Operator handoff supplied with the current Work Coordinator execution.',
  async execute(inputs, context) {
    const supplied = isRecord(context.robotOperatorContext)
      ? context.robotOperatorContext
      : null;
    const robotObserver = parseRobotObserverCycle(
      supplied?.robotObserver ?? inputs.actionRobotObserver,
    );
    const rawDecision = isRecord(supplied?.plannerDecision)
      ? supplied.plannerDecision
      : null;
    const observed = typeof rawDecision?.observed === 'string' ? rawDecision.observed : '';
    const instruction = typeof rawDecision?.instruction === 'string' ? rawDecision.instruction : '';
    const reason = typeof rawDecision?.reason === 'string' ? rawDecision.reason : '';
    const decidedAt = cleanText(rawDecision?.decidedAt, 100);
    const plannerDecision = observed.trim() && instruction.trim() && reason.trim()
      ? {
          observed,
          instruction,
          reason,
          ...(decidedAt ? { decidedAt } : {}),
        }
      : null;
    const memories = Array.isArray(supplied?.memories)
      ? supplied.memories
      : [];
    return {
      selectedContext: supplied?.selectedContext,
      robotObserver,
      frames: Array.isArray(supplied?.frames) ? supplied.frames : [],
      plannerDecision,
      plannerInstruction: plannerDecision?.instruction ?? '',
      memories,
      stimulusAgent: cleanText(supplied?.stimulusAgent, 100),
      sourceObservationAt: cleanText(supplied?.sourceObservationAt, 100),
      sessionId: cleanText(supplied?.sessionId, 200),
      currentVisualEvidence: supplied?.currentVisualEvidence === true,
      inputSource: context.graphExecution?.task()?.desireId ? 'autonomy' : robotObserver?.triggerSource ?? 'user',
      responseMetadata: robotObserver?.triggerSource === 'autonomy'
        ? {
            source: 'autonomy',
            dialogueSource: robotObserver.requestedBy,
            correlationId: robotObserver.cycleId,
            tags: ['robot-operator', robotObserver.requestedBy, 'autonomy-trigger'],
          }
        : {},
      available: Boolean(robotObserver),
    };
  },
});
