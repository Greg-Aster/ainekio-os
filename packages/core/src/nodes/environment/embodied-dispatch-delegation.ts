import type { EmbodiedTurnOrigin, PendingToolDispatchItem } from '../../environment-interface/tool-loop.js';
import type { EnvironmentObservation } from '../../environment-interface/types.js';
import { getAgentCatalogSnapshot } from '../../agents/agent-catalog.js';
import { evaluateAutonomyGovernorGate, isAutonomyAgentInFlight } from '../../active-operator/governor.js';
import { loadCuriosityConfig } from '../../settings/config.js';
import { curiosityQuestionStore, evaluateQuestionAdmission } from '../../curiosity/curiosity-questions.js';
import { openExecutionStore } from '../../durable-execution/storage.js';
import { agentTaskType } from '../../queue/agent-work-catalog.js';
import { readActiveQueueItems } from '../../queue/queue-persister.js';
import { getQueueManager } from '../../queue/unified-queue-manager.js';
import { loadGraphForMode } from '../../graph/graph-streaming.js';
import { readRobotAutonomyActivity } from '../robot-operator/autonomy-activity-history.node.js';
import { buildBigBrotherChildGraphContext } from '../utility/big-brother-tools.node.js';
import { resolveBigBrotherDelegationModel } from '../../models/model-resolver.js';
import { loadTrustLevel } from '../../tools/skills.js';
import type { ConversationMessage } from '../../buffers/conversation-buffer.js';
import type { NodeExecutionContext } from '../types.js';
import {
  authorizeDelegation,
  isOwnerOnlyBackgroundAgent,
} from './embodied-loop-helpers.js';
import type { ToolCallDispatchCommon } from './embodied-dispatch-speech.js';

export async function dispatchDelegateOperatorTool(params: {
  common: ToolCallDispatchCommon;
  origin: EmbodiedTurnOrigin;
  instruction: string;
  sessionId: string;
  observation: EnvironmentObservation | null;
  userMessageEntry: ConversationMessage | Record<string, unknown> | undefined;
  pendingItems: readonly PendingToolDispatchItem[];
  context: NodeExecutionContext;
}): Promise<PendingToolDispatchItem> {
  const {
    common, origin, instruction, sessionId, observation,
    userMessageEntry, pendingItems, context,
  } = params;
  const { callId, toolName, canonicalKey, args, duplicateMeta } = common;
  const target = typeof args.target === 'string' ? args.target : '';
  const requestText = typeof args.request === 'string' ? args.request.trim() : '';
  const username = typeof context.username === 'string' ? context.username.trim() : '';

  if (!requestText) {
    return {
      toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
      immediateResult: { admitted: false, error: 'delegate_operator requires a non-empty request' },
    };
  }

  if (target === 'memory_search') {
    if (!context.graphExecution || !username) {
      return {
        toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
        immediateResult: { admitted: false, error: 'memory_search requires authenticated durable runtime' },
      };
    }
    const auth = authorizeDelegation(username, { requireOwner: false, actionLabel: 'memory_search' });
    if (!auth.authorized) {
      return {
        toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
        immediateResult: { admitted: false, error: auth.error },
      };
    }
    const eff = context.graphExecution.dispatch({
      kind: 'coordinator_work',
      payload: {
        type: 'semantic_search', username, source: 'environment', maxAttempts: 1,
        input: { query: requestText, limit: 5 }, metadata: { producer: 'embodied-tool-dispatch' },
      },
    });
    return {
      toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'memory_search', effectId: eff.effectId,
    };
  }

  if (target === 'big_brother_tool') {
    if (!context.graphExecution || !username) {
      return {
        toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
        immediateResult: { admitted: false, error: 'big_brother_tool requires authenticated durable runtime' },
      };
    }
    const auth = authorizeDelegation(username, { requireOwner: true, actionLabel: 'Big Brother tool execution' });
    if (!auth.authorized) {
      return {
        toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
        immediateResult: { admitted: false, error: auth.error },
      };
    }
    const delegatedModel = resolveBigBrotherDelegationModel(
      username,
      typeof context.cognitiveMode === 'string' ? context.cognitiveMode : 'environment',
    );
    if (!delegatedModel) {
      return {
        toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
        immediateResult: {
          admitted: false,
          error: 'Big Brother delegation is disabled in the active Local model configuration; complete this turn directly with embodied or conversation tools.',
        },
      };
    }
    try {
      const loaded = await loadGraphForMode('big-brother-tool', username);
      const requestedAt = new Date().toISOString();
      const readOnly = args.read_only === true;
      const delegatedCliProvider = (delegatedModel.metadata?.cliProvider === 'claude-code'
        || delegatedModel.metadata?.cliProvider === 'codex'
        || delegatedModel.metadata?.cliProvider === 'gemini'
        || delegatedModel.metadata?.cliProvider === 'qwen-code')
        ? delegatedModel.metadata.cliProvider
        : undefined;
      const originalInstruction = origin === 'human' ? (instruction.trim() || requestText) : requestText;
      const childContext = buildBigBrotherChildGraphContext({
        ...context,
        ...(userMessageEntry ? { userMessageEntry: userMessageEntry as ConversationMessage } : {}),
      });
      const eff = context.graphExecution.dispatch({
        kind: 'coordinator_work',
        payload: {
          type: 'big_brother_escalation', handler: 'environment.tools', resource: 'big-brother-tools',
          executionScope: 'independent', source: 'environment', username, maxAttempts: 1,
          input: {
            request: requestText,
            selectedContext: {
              currentInstruction: originalInstruction,
              ...(originalInstruction !== requestText ? { delegatedRequest: requestText } : {}),
              readOnly,
            },
            responseContext: {
              currentInstruction: requestText,
              delegatedRequest: requestText,
              ...(originalInstruction !== requestText ? { originatingUserTurn: originalInstruction } : {}),
            },
            requestedAt,
            ...(childContext.inReplyTo ? { inReplyTo: childContext.inReplyTo } : {}),
            options: {
              ...(readOnly ? { access: 'read-only' } : {}),
              ...(delegatedCliProvider ? { provider: delegatedCliProvider } : {}),
              ...(delegatedModel.model ? { model: delegatedModel.model } : {}),
            },
            graph: loaded.graph,
            graphContext: childContext.graphContext,
          },
        },
      });
      return {
        toolCallId: callId, toolName, canonicalKey, args, duplicateMeta,
        kind: 'big_brother_tool', effectId: eff.effectId,
        immediateResult: {
          admitted: true,
          handoff_completed: true,
          pollable_in_current_turn: false,
          result_delivery: 'delivered_directly_to_user_on_completion',
          work_item_id: eff.effectId,
          summary: 'Task queued in Big Brother; Big Brother will reply directly to the user when finished.',
        },
      };
    } catch (error) {
      return {
        toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
        immediateResult: { admitted: false, error: (error as Error).message },
      };
    }
  }

  if (target === 'background_agent') {
    const agentId = typeof args.agent_id === 'string' ? args.agent_id.trim() : '';
    const rejectBg = (error: string, extra?: Record<string, unknown>): PendingToolDispatchItem => ({
      toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
      immediateResult: { admitted: false, ...(extra ?? {}), error },
    });
    if (!context.graphExecution || !username || !agentId) {
      const runnableAgents = getAgentCatalogSnapshot().agents
        .filter(a => a.enabled && a.canRun && a.lifecycle !== 'service')
        .map(a => a.id);
      return rejectBg(
        'background_agent requires agent_id and authenticated runtime',
        runnableAgents.length > 0 ? { available_agent_ids: runnableAgents } : undefined,
      );
    }
    if (agentId === 'sleep' || agentId === 'workflow.sleep' || agentId === 'sleep-workflow') {
      const sleepAuth = authorizeDelegation(username, { requireOwner: true, actionLabel: 'Sleep workflow' });
      if (!sleepAuth.authorized) return rejectBg(sleepAuth.error);
      const sleepAgent = getAgentCatalogSnapshot().agents.find(a => a.id === 'sleep-workflow');
      if (!sleepAgent || !sleepAgent.enabled || !sleepAgent.canRun) {
        return rejectBg('Sleep workflow is unavailable or disabled');
      }
      const sleepQueuedInBatch = pendingItems.some(
        item => item.kind === 'background_agent' && (item.immediateResult as Record<string, unknown> | undefined)?.agent_id === 'sleep',
      );
      if (sleepQueuedInBatch || isAutonomyAgentInFlight(username, 'sleep-workflow')) {
        return rejectBg('Sleep workflow is already queued or running', { reason: 'in_flight' });
      }
      const eff = context.graphExecution.dispatch({
        kind: 'coordinator_work',
        payload: {
          type: 'generic', handler: 'workflow.sleep', executionScope: 'independent',
          source: origin === 'human' ? 'user' : 'autonomy', priority: 'low', username, maxAttempts: 1,
          input: { triggeredBy: 'embodied-tool-dispatch', request: requestText },
          metadata: { producer: 'embodied-tool-dispatch', selectedAgent: 'sleep-workflow' },
        },
      });
      return {
        toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'background_agent', effectId: eff.effectId,
        immediateResult: { admitted: true, handoff_completed: true, pollable_in_current_turn: false, agent_id: 'sleep', work_item_id: eff.effectId },
      };
    }

    const agent = getAgentCatalogSnapshot().agents.find(a => a.id === agentId);
    const agentAuth = authorizeDelegation(username, {
      requireOwner: isOwnerOnlyBackgroundAgent(agentId, agent?.risk),
      actionLabel: `Background agent "${agentId}"`,
    });
    if (!agentAuth.authorized) return rejectBg(agentAuth.error);
    if (!agent || !agent.canRun || agent.lifecycle === 'service') {
      return rejectBg(`Background agent "${agentId}" is unavailable or disabled`);
    }
    const queuedInBatch = pendingItems.some(
      item => item.kind === 'background_agent' && (item.immediateResult as Record<string, unknown> | undefined)?.agent_id === agent.id,
    );
    if (queuedInBatch || isAutonomyAgentInFlight(username, agent.id)) {
      return rejectBg(`Background agent "${agent.id}" is already queued or running`, { reason: 'in_flight' });
    }
    if (origin !== 'human') {
      if (agent.id === 'curiosity') {
        const curCfg = loadCuriosityConfig(username);
        const openQuestions = await curiosityQuestionStore.countPending(username);
        const currentTrust = loadTrustLevel({ strict: false, username });
        const blockReason = evaluateQuestionAdmission({
          maxOpenQuestions: curCfg.maxOpenQuestions, openQuestions, currentTrust, requiredTrust: curCfg.minTrustLevel,
        });
        if (blockReason) {
          return rejectBg(`Background agent "curiosity" gated (${blockReason})`, { reason: blockReason });
        }
      }
      const currentExecId = context.graphExecution.executionId;
      const inMemTasks = getQueueManager().getAllTasks();
      const rawTasks = inMemTasks.length > 0 ? inMemTasks : readActiveQueueItems();
      const queueItems = rawTasks.filter(t => !(
        t.handler === 'environment.observation'
        && (t.activeGraphExecutionId === currentExecId || t.graphExecutions?.includes(currentExecId))
      ));
      const store = openExecutionStore(username);
      let gateReason: string | undefined;
      try {
        const scopedStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
          active: (u: string) => store.active(u).filter((r: { executionId: string }) => r.executionId !== currentExecId),
        });
        const activity = await readRobotAutonomyActivity(store, username, queueItems, 24);
        const gate = evaluateAutonomyGovernorGate({
          username,
          candidateTaskIds: ['robot-autonomy-executor', agent.id],
          observation: observation ?? undefined,
          activity,
          queueItems,
          store: scopedStore,
        });
        gateReason = gate.gatedOperations[agent.id];
      } finally {
        store.close();
      }
      if (gateReason) {
        return rejectBg(`Background agent "${agent.id}" suppressed by autonomy governor (${gateReason})`, { reason: gateReason });
      }
    }
    const eff = context.graphExecution.dispatch({
      kind: 'coordinator_work',
      payload: {
        type: agentTaskType(agent.id) as any, handler: agent.handler, executionScope: 'independent',
        source: origin === 'human' ? 'user' : 'autonomy', priority: agent.priority, username,
        cognitiveMode: 'environment', maxAttempts: 1,
        input: {
          agentId: agent.id, args: [], triggeredBy: 'embodied-tool-dispatch',
          usesLLM: agent.usesLLM, sessionId, graphContext: { taskBrief: requestText },
        },
        metadata: { producer: 'embodied-tool-dispatch', selectedAgent: agent.id },
      },
    });
    return {
      toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'background_agent', effectId: eff.effectId,
      immediateResult: { admitted: true, handoff_completed: true, pollable_in_current_turn: false, agent_id: agent.id, work_item_id: eff.effectId },
    };
  }

  return {
    toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
    immediateResult: { admitted: false, error: `Unsupported delegate_operator target: "${target}"` },
  };
}
