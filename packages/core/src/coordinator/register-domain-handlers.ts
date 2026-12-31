/**
 * Composition root for domain-owned Work Coordinator handlers.
 *
 * Registers chat, agency (desire), and robot-autonomy work handlers with the
 * queue engine's default handler registry via lazy dynamic imports so the
 * queue engine layer (`packages/core/src/queue/`) has zero imports into
 * `api/`, `agency/`, or `active-operator/`.
 */

import { registerDefaultWorkHandler } from '../queue/work-handler-registry.js';
import {
  registerEnvironmentBridgeHooks,
  registerForegroundMindHooks,
} from '../queue/runtime-hooks.js';
import {
  registerEnvironmentTextStreamSink,
  registerNodeContractResolver,
  registerVisualReadReconciler,
} from '../durable-execution/runtime-hooks.js';
import { getNode, materializeNodeProperties } from '../nodes/index.js';
import { registerEnvironmentToolsWorkHandler } from '../nodes/environment/work-handlers.js';
import { validateSvelteFlowGraph } from '../graph/cognitive-graph-schema.js';
import {
  queueEnvironmentBridgeText,
  reconcileEnvironmentDepthDemands,
  reconcileEnvironmentVisualRead,
  recordEnvironmentActionResult,
  summarizeEnvironmentBridgeState,
} from '../environment-interface/store.js';
import { registerEnvironmentInterfaceWorkHandlers } from '../environment-interface/work-handlers.js';
import { recordParkedObjectiveInForegroundMind } from '../subconscious-governor/foreground-mind.js';

let domainHandlersRegistered = false;

export function registerDomainWorkHandlers(): void {
  if (domainHandlersRegistered) return;
  domainHandlersRegistered = true;

  registerNodeContractResolver({ getNode, materializeNodeProperties, validateGraph: validateSvelteFlowGraph });
  registerEnvironmentTextStreamSink(queueEnvironmentBridgeText);
  registerVisualReadReconciler(reconcileEnvironmentVisualRead);
  registerEnvironmentBridgeHooks({
    reconcileDepthDemands: reconcileEnvironmentDepthDemands,
    summarizeBridgeState: summarizeEnvironmentBridgeState,
    recordActionResult: recordEnvironmentActionResult,
  });
  registerForegroundMindHooks({
    recordParkedObjective: recordParkedObjectiveInForegroundMind,
  });
  registerEnvironmentInterfaceWorkHandlers();
  registerEnvironmentToolsWorkHandler();

  registerDefaultWorkHandler('chat.persona', async (task, context) => {
    const { executeChatTurn } = await import('../api/handlers/persona-chat.js');
    return executeChatTurn('persona-chat', task, context);
  });
  registerDefaultWorkHandler('chat.response-pipeline', async (task, context) => {
    const { executeChatTurn } = await import('../api/handlers/persona-chat.js');
    return executeChatTurn('response-pipeline', task, context);
  });
  registerDefaultWorkHandler('agency.desire-checkin', async (task, context) => {
    const { executeDesireCheckinWork } = await import('../agency/desire-checkin-handler.js');
    return executeDesireCheckinWork(task, context);
  });
  registerDefaultWorkHandler('agency.desire-execute', async (task, context) => {
    const { executeDesireExecutionWork } = await import('../agency/desire-execution-handler.js');
    return executeDesireExecutionWork(task, context);
  });
  registerDefaultWorkHandler('agency.desire-outcome-review', async (task, context) => {
    const { executeDesireOutcomeReviewWork } = await import('../agency/desire-outcome-handler.js');
    return executeDesireOutcomeReviewWork(task, context);
  });
  registerDefaultWorkHandler('workflow.robot-autonomy-controller', async (task, context) => {
    const { executeRobotAutonomyTriggerWork } = await import('../active-operator/robot-autonomy-trigger-handler.js');
    return executeRobotAutonomyTriggerWork(task, context);
  });
}
