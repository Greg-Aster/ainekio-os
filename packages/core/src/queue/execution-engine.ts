/**
 * Event-driven executor registry for coordinator work.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { UnifiedQueueManager, getQueueManager } from './unified-queue-manager.js';
import { WorkOutcomeUnknownError, type QueueEvent, type QueuedTask } from './types.js';
import { audit } from '../audit.js';
import { ROOT } from '../paths.js';
import { systemPaths } from '../path-builder.js';
import { readSystemActivityTimestamp } from '../system-activity.js';
import { isWithinSleepWindow, loadSleepConfig } from '../sleep-config.js';
import { getTriggerConfigService } from './trigger-config-service.js';
import {
  advanceSleepWorkflow,
  beginSleepWorkflow,
  markSleepStageRunning,
} from './sleep-workflow.js';
import { wakeSleepSession } from '../sleep-runtime.js';
import {
  beginEnvironmentPerceptionCycle,
  loadRobotOperatorConfig,
  parseRobotObserverCycle,
} from '../robot-operator.js';
import {
  AGENT_CATALOG_DEFINITIONS,
  canonicalAgentIdForSource,
} from '../agent-catalog-definitions.js';
import { agentHandlerId, isPersistentService } from './agent-work-catalog.js';
import {
  buildAgentNodePath,
  resolveAgentExecutablePath,
  resolveAgentRunner,
} from '../agent-executable-resolver.js';
import { agentFailureMessage } from '../agent-process-runner.js';
import { getUserByUsername } from '../users.js';
import { withUserContext } from '../context.js';
import { deliverDurableWorkReceipt } from '../durable-execution/work-results.js';
import { ExecutionBusyError, ExecutionCancelledError, ExecutionConflictError } from '../durable-execution/types.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import { reconcileEnvironmentDepthDemands } from '../environment-interface/store.js';
import { executionWorkInput, reconcileTerminatedExecutionWork } from '../durable-execution/coordinator-outbox.js';
import { canWriteMemory } from '../cognitive-mode.js';
import type { GraphExecutionState } from '../graph-executor.js';
import { GraphConfigurationError } from '../graph-streaming.js';

class MissingWorkHandlerError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function completedNodeOutput(
  graphState: GraphExecutionState,
  nodeType: string,
): Record<string, unknown> | null {
  const matches = [...graphState.nodes.values()].filter(node => node.definition?.type === nodeType);
  if (matches.length !== 1 || matches[0].status !== 'completed' || !matches[0].outputs) return null;
  return matches[0].outputs;
}

function compactQueuedEnvironmentAction(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const result: Record<string, unknown> = {};
  for (const key of ['id', 'type', 'description', 'expression', 'direction', 'target', 'status']) {
    if (typeof value[key] === 'string' && value[key].trim()) result[key] = value[key].trim();
  }
  if (typeof value.units === 'number') result.units = value.units;
  return Object.keys(result).length > 0 ? result : null;
}

function compactTaskDecision(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const result: Record<string, unknown> = {};
  for (const key of [
    'outcome',
    'overallObjectiveState',
    'reason',
    'objective',
    'observationSummary',
    'completionEvidence',
    'requiredCompletionBasis',
  ]) {
    if (typeof value[key] === 'string' && value[key].trim()) result[key] = value[key].trim();
  }
  if (typeof value.objectiveComplete === 'boolean') result.objectiveComplete = value.objectiveComplete;
  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Summarize what one Environment graph actually admitted or persisted. This is
 * a receipt for later autonomy context; graph completion itself is not treated
 * as proof that a physical action completed.
 */
export function summarizeEnvironmentGraphEffect(
  graphState: GraphExecutionState,
): Record<string, unknown> {
  const effect: Record<string, unknown> = {};
  const toolWait = completedNodeOutput(graphState, 'embodied_tool_wait');
  const bridge = isRecord(toolWait?.bridgeRecord)
    ? toolWait.bridgeRecord
    : completedNodeOutput(graphState, 'environment_send_action');
  if (bridge) {
    const commands = Array.isArray(bridge.commands)
      ? bridge.commands.map(compactQueuedEnvironmentAction).filter(Boolean)
      : [];
    effect.actionQueue = {
      status: typeof bridge.status === 'string' ? bridge.status : 'unknown',
      reason: typeof bridge.reason === 'string' ? bridge.reason : '',
      queuedCount: typeof bridge.count === 'number' ? bridge.count : commands.length,
      rejectedCount: typeof bridge.rejectedCount === 'number' ? bridge.rejectedCount : 0,
      commands,
    };
  }

  const loopDecision = compactTaskDecision(toolWait?.taskDecision);
  if (loopDecision) effect.objectiveEvaluation = loopDecision;
  const activeTask = completedNodeOutput(graphState, 'environment_active_task');
  if (activeTask?.finished) effect.objectiveEvaluation = compactTaskDecision(activeTask.taskDecision);

  const statusOut = completedNodeOutput(graphState, 'robot_status_out');
  if (statusOut) effect.robotStatusPersisted = statusOut.persisted === true;
  return effect;
}

const AGENT_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const SAFE_AGENT_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'TERM',
  'COLORTERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'NODE_EXTRA_CA_CERTS',
  'NODE_OPTIONS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'METAHUMAN_ROOT',
  'METAHUMAN_DATA_DIR',
  'PORT',
  'HOST',
  'DEPLOYMENT_MODE',
  'MH_WORK_COORDINATOR_URL',
  'MH_SLEEP_RUNTIME_FILE',
  'MH_ENVIRONMENT_SPEECH_SPOOL',
  'OLLAMA_MODELS',
  'DEBUG_GRAPH',
  'HIGH_SECURITY',
]);

const SAFE_AGENT_ENV_PREFIXES = ['LC_', 'SSL_'] as const;

function isServiceAgent(agentId: string): boolean {
  const canonicalId = canonicalAgentIdForSource(agentId);
  if (isPersistentService(agentId) || isPersistentService(canonicalId)) return true;
  const servicesPath = path.join(systemPaths.etc, 'services.json');
  if (!fs.existsSync(servicesPath)) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(servicesPath, 'utf8'));
    const services = raw?.services;
    if (services && typeof services === 'object' && !Array.isArray(services)) {
      return agentId in services || canonicalId in services;
    }
    return false;
  } catch {
    // Fail closed if services.json is unreadable so services cannot be misclassified as finite agents.
    return true;
  }
}

function buildSanitizedAgentEnv(task: QueuedTask, sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (
      SAFE_AGENT_ENV_KEYS.has(key)
      || SAFE_AGENT_ENV_PREFIXES.some(prefix => key.startsWith(prefix))
    ) {
      env[key] = value;
    }
  }
  env.NODE_PATH = buildAgentNodePath();
  env.MH_TRIGGER_USERNAME = task.username;
  env.MH_TASK_ID = task.id;
  env.MH_TASK_CREATED_AT = task.createdAt;
  env.MH_TASK_PAYLOAD = JSON.stringify(task.input);
  env.MH_GRAPH_WORK = JSON.stringify({
    id: task.id,
    username: task.username,
    handler: task.handler,
    attempt: task.attempt,
    maxAttempts: task.maxAttempts,
    priority: task.priority,
    durable: task.durable,
    originatingCognitiveMode: task.originatingCognitiveMode,
  });
  if (task.durable) {
    env.MH_PARENT_EXECUTION = JSON.stringify(task.durable);
  }
  return env;
}

const AGENT_HANDLERS: Record<string, string> = Object.fromEntries(
  Object.values(AGENT_CATALOG_DEFINITIONS)
    .filter(definition => definition.lifecycle === 'scheduled-work'
      && (!definition.handler || definition.handler.startsWith('agent.')))
    .map(definition => [definition.handler ?? `agent.${definition.id}`, definition.id]),
);

async function withTaskUserContext<T>(
  task: QueuedTask,
  operation: (user: { userId: string; username: string; role: 'owner' | 'standard' | 'guest' }) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const user = getUserByUsername(task.username);
  if (!user) throw new Error(`Work item user does not exist: ${task.username}`);
  const contextUser = { userId: user.id, username: user.username, role: user.role };
  return withUserContext(
    contextUser,
    () => operation(contextUser),
    signal,
  );
}

function configuredSleepTimezone(): string | undefined {
  try {
    return getTriggerConfigService().load().config.globalSettings.timezone;
  } catch {
    return undefined;
  }
}

export interface WorkHandlerContext {
  signal: AbortSignal;
  emit: (chunk: string) => void;
  enqueue: UnifiedQueueManager['enqueue'];
}

export type WorkHandler = (
  task: QueuedTask,
  context: WorkHandlerContext,
) => Promise<any | void>;

export interface ExecutionEngineOptions {
  wakeFallbackMs?: number;
  maintain?: (dispatchReady: () => void) => Promise<void>;
  onError?: (error: Error, task?: QueuedTask) => void;
  supersedeActiveEnvironmentExecutions?: (
    username: string,
    options?: {
      sessionId?: string;
      reason?: string;
      excludeExecutionIds?: readonly string[];
    },
  ) => string[];
}

export class ExecutionEngine {
  private maintenanceError?: string;
  private readonly queueManager: UnifiedQueueManager;
  private readonly handlers = new Map<string, WorkHandler>();
  private readonly activeExecutions = new Map<string, Promise<void>>();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly queueListener: (event: QueueEvent) => void;
  private readonly wakeFallbackMs: number;
  private readonly options: ExecutionEngineOptions;
  private shutdownController = new AbortController();
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private wakeResolver?: () => void;

  constructor(options: ExecutionEngineOptions = {}, queueManager = getQueueManager()) {
    this.queueManager = queueManager;
    this.wakeFallbackMs = Math.max(250, options.wakeFallbackMs ?? 1_000);
    this.options = options;
    this.registerDefaultHandlers();
    this.queueListener = (event) => this.onQueueEvent(event);
    this.queueManager.addEventListener(this.queueListener);
  }

  dispose(): void {
    this.queueManager.removeEventListener?.(this.queueListener);
  }

  registerHandler(handlerId: string, handler: WorkHandler): void {
    if (!handlerId.trim()) throw new Error('Work handler id is required');
    this.handlers.set(handlerId, handler);
    this.wake();
  }

  unregisterHandler(handlerId: string): void {
    this.handlers.delete(handlerId);
  }

  hasHandler(handlerId: string): boolean {
    return this.handlers.has(handlerId);
  }

  getHandlerIds(): string[] {
    return [...this.handlers.keys()].sort();
  }

  registerAgentHandler(agentId: string, handlerId = agentHandlerId(agentId)): boolean {
    if (!AGENT_ID_PATTERN.test(agentId)) return false;
    if (handlerId !== agentHandlerId(agentId) && handlerId !== `agent.${agentId}`) return false;
    if (isServiceAgent(agentId)) return false;
    if (this.handlers.has(handlerId)) return true;
    if (!resolveAgentExecutablePath(agentId, { allowService: false })) return false;
    this.registerHandler(handlerId, (task, context) => this.runAgent(task, agentId, context.signal));
    return true;
  }

  isAgentSourceResolvable(agentId: string): boolean {
    if (!AGENT_ID_PATTERN.test(agentId) || isServiceAgent(agentId)) return false;
    return Boolean(resolveAgentExecutablePath(agentId, { allowService: false }));
  }

  private registerDefaultHandlers(): void {
    this.registerHandler('tts.robot-speech', (task, context) => withTaskUserContext(task, async () => {
      const { runRobotSpeechWork } = await import('../tts/robot-speech.js');
      return runRobotSpeechWork(task.input as unknown as Parameters<typeof runRobotSpeechWork>[0], task.username!, context.signal);
    }, context.signal));
    // Deadlines use the existing Coordinator's durable notBefore admission.
    this.registerHandler('environment.active-task-deadline', async task => task.input);
    this.registerHandler('environment.display-feedback', (task) => withTaskUserContext(task, async () => {
      const { enqueueEnvironmentAction } = await import('../environment-interface/store.js');
      const feedback = isRecord(task.input.feedback) ? task.input.feedback : {};
      const release = feedback.operation === 'release';
      const token = typeof feedback.token === 'string' ? feedback.token.trim() : '';
      const expression = release
        ? undefined
        : (typeof feedback.expression === 'string' && feedback.expression.trim()
            ? feedback.expression.trim()
            : feedback.stage === 'error' ? 'confused' : 'thinking');
      const command = enqueueEnvironmentAction(
        {
          type: 'faceExpression',
          expression,
          displayToken: token || undefined,
          displayIfToken: typeof feedback.ifToken === 'string' ? feedback.ifToken : undefined,
          displayRelease: release,
          displayTimeoutMs: typeof feedback.timeoutMs === 'number'
            ? feedback.timeoutMs
            : (feedback.stage === 'error' ? 5_000 : 60_000),
          displayBackground: typeof feedback.background === 'boolean'
            ? feedback.background
            : feedback.stage !== 'error',
          sessionId: typeof feedback.sessionId === 'string' && feedback.sessionId.trim()
            ? feedback.sessionId.trim()
            : undefined,
        },
        {
          allowedActions: ['faceExpression'],
          username: task.username,
          source: 'system',
          correlationId: task.correlationId ?? task.id,
        },
      );
      return { success: true, commands: [command], token, status: 'coordinated_for_adapter' };
    }));
    this.registerHandler('environment.conversation', (task, context) => withTaskUserContext(task, async () => {
      const { runEnvironmentConversationWork } = await import('../environment-interface/conversation.js');
      return runEnvironmentConversationWork(task.input as unknown as Parameters<typeof runEnvironmentConversationWork>[0], task.username!, context.signal);
    }));
    this.registerHandler('environment.tools', (task, context) => withTaskUserContext(task, async (user) => {
      if (user.role !== 'owner') {
        throw new Error('Big Brother tool execution requires owner role');
      }
      const { runGraph, requireGraphNodeOutput } = await import('../graph-runtime.js');
      const { buildBigBrotherChildGraphContext } = await import('../nodes/utility/big-brother-tools.node.js');
      const rawParentContext = task.input.graphContext && typeof task.input.graphContext === 'object'
        ? task.input.graphContext as Record<string, any>
        : {};
      const sanitizedParent = buildBigBrotherChildGraphContext(rawParentContext);
      const explicitInReplyTo = typeof task.input.inReplyTo === 'string' && task.input.inReplyTo.trim()
        ? task.input.inReplyTo.trim()
        : sanitizedParent.inReplyTo;
      const workIdentity = task.durable?.effectId || task.id;
      const targetGraph = task.input.graph
        ?? (await (await import('../graph-streaming.js')).loadGraphForMode('big-brother-tool', user.username)).graph;
      const state = await runGraph({
        graph: targetGraph,
        signal: context.signal,
        context: {
          ...sanitizedParent.graphContext,
          graphExecution: undefined,
          idempotencyKey: `big-brother-tools:${workIdentity}`,
          memoryTimestamp: undefined,
          pendingInstructionTurns: undefined,
          environmentConversationResponse: undefined,
          environmentConversationSpeak: undefined,
          username: user.username,
          userId: user.userId,
          userRole: user.role,
          environmentToolWork: {
            ...task.input,
            ...(explicitInReplyTo ? { inReplyTo: explicitInReplyTo } : {}),
            taskId: task.id,
            effectId: task.durable?.effectId,
          },
          userMessage: '',
          userMessageEntry: undefined,
          environmentConversationMetadata: {
            source: 'big-brother-tools',
            taskId: task.id,
            ...(task.durable?.effectId ? { effectId: task.durable.effectId } : {}),
            ...(explicitInReplyTo ? { inReplyTo: explicitInReplyTo } : {}),
            originalRequest: task.input.request,
            requestedAt: task.input.requestedAt,
          },
        },
      });
      if (state.status === 'failed') throw state.error ?? new Error('Big Brother tool workflow failed');
      // The tool result is finite; its workflow still owns independently queued
      // speech and any later receipts after this worker releases its lane.
      const result = requireGraphNodeOutput(state, 'big_brother_tool_execution').toolWork;
      if (result.state === 'failed') throw new Error(result.error || 'Big Brother tool request failed');
      return result;
    }));
    this.registerHandler('environment.cancel-owned-work', async task => {
      if (!task.durable) throw new Error('Active task cleanup requires a durable owner');
      const owned = this.queueManager.findTask(candidate => candidate.username === task.username
        && candidate.durable?.executionId === task.durable!.executionId
        && (typeof task.input.deadlineEffectId === 'string'
          ? candidate.handler === 'environment.active-task-deadline' && candidate.durable?.effectId === task.input.deadlineEffectId
          : typeof task.input.actionId === 'string' && candidate.type === 'environment_command'
            && candidate.input.id === task.input.actionId && candidate.input.sessionId === task.input.sessionId));
      if (!owned) return { requested: false };
      const reason = String(task.input.reason ?? 'Active task deadline superseded');
      const { deliverDurableWorkReceipt } = await import('../durable-execution/work-results.js');
      if (typeof task.input.actionId === 'string') {
        for (const childUpdate of this.queueManager.getAllTasks()) {
          if (childUpdate.type === 'environment_command'
            && childUpdate.state === 'queued'
            && childUpdate.username === task.username
            && childUpdate.durable?.executionId === task.durable!.executionId
            && childUpdate.input.sessionId === task.input.sessionId
            && childUpdate.input.movementUpdate?.actionId === task.input.actionId) {
            this.queueManager.cancel(childUpdate.id, 'Parent motion cancellation requested before steering update was sent');
            await deliverDurableWorkReceipt(childUpdate, this.queueManager);
          }
        }
      }
      this.queueManager.cancel(owned.id, reason);
      if (owned.handler === 'environment.active-task-deadline' || owned.state === 'cancelled') {
        await deliverDurableWorkReceipt(owned, this.queueManager);
      }
      // A request receipt never claims that the body action has terminated.
      return { requested: true };
    });
    this.registerHandler('environment.identify', (task, context) => withTaskUserContext(task, async () => {
      const { identifyActiveTaskImage } = await import('../environment-interface/active-task.js');
      return identifyActiveTaskImage(task.input as Parameters<typeof identifyActiveTaskImage>[0], context.signal);
    }));
    this.registerHandler('graph.resume', async (task, context) => {
      const { openExecutionStore } = await import('../durable-execution/storage.js');
      const { runGraph } = await import('../graph-runtime.js');
      const { emitConversationLoopActivity } = await import('../environment-interface/tool-loop.js');
      const executionId = String(task.input.executionId || '');
      const store = openExecutionStore(task.username);
      let entry;
      try { entry = store.entry(executionId); } finally { store.close(); }
      const chatSessionId = typeof entry?.context?.sessionId === 'string' && entry.context.sessionId
        ? entry.context.sessionId
        : undefined;
      return withTaskUserContext(task, async () => {
        try {
          const state = await runGraph({
            graph: entry.graph, context: entry.context, executionId,
            resumeEventId: typeof task.input.eventId === 'string' ? task.input.eventId : undefined,
            signal: context.signal,
          });
          if (state.status === 'failed') {
            emitConversationLoopActivity(task.username, {
              executionId,
              ...(chatSessionId ? { chatSessionId } : {}),
              active: false,
              phase: 'terminal',
              status: 'failed',
            });
            throw state.error ?? new Error('Resumed workflow failed');
          }
          return { executionId, status: state.status, effect: summarizeEnvironmentGraphEffect(state) };
        } catch (error) {
          emitConversationLoopActivity(task.username, {
            executionId,
            ...(chatSessionId ? { chatSessionId } : {}),
            active: false,
            phase: 'terminal',
            status: context.signal.aborted ? 'cancelled' : 'failed',
          });
          throw error;
        }
      }, context.signal);
    });
    this.registerHandler('vector.index-build', async (task) => {
      const { refreshMemoryIndex } = await import('../vector-index.js');
      return withTaskUserContext(task, () => refreshMemoryIndex({
        username: task.username,
        force: task.input.force === true,
        maxAgeHours: task.input.maxAgeHours,
        source: task.source,
      }));
    });

    this.registerHandler('vector.append-event', async (task) => {
      const {
        appendEventToIndex,
        MemoryIndexIncompatibleError,
        MemoryIndexUnavailableError,
      } = await import('../vector-index.js');
      try {
        const indexed = await withTaskUserContext(task, () => appendEventToIndex({
          id: task.input.id,
          timestamp: task.input.timestamp,
          content: task.input.content,
          type: task.input.type,
          tags: task.input.tags,
          entities: task.input.entities,
          metadata: task.input.metadata,
          path: task.input.path,
        }, { username: task.username }));
        return { eventId: task.input.id, indexed };
      } catch (error) {
        if (!(error instanceof MemoryIndexUnavailableError)
            && !(error instanceof MemoryIndexIncompatibleError)) {
          throw error;
        }
        const { submitMemoryIndexRefresh } = await import('./work-submission.js');
        const reconciliation = await submitMemoryIndexRefresh({
          username: task.username,
          source: 'system',
          force: error instanceof MemoryIndexIncompatibleError,
          metadata: { producer: 'vector-append-event', reason: error.code },
        });
        return {
          eventId: task.input.id,
          indexed: false,
          reconciliationQueued: true,
          reconciliationTaskId: reconciliation.id,
          reason: error.message,
        };
      }
    });

    this.registerHandler('vector.semantic-search', async (task) => {
      const { queryIndexWithReconciliation } = await import('../vector-index.js');
      if (task.input.memorySleepCycle === 'latest' && !task.input.sleepSessionId) return [];
      return withTaskUserContext(task, () => queryIndexWithReconciliation(
        task.input.query,
        {
          topK: task.input.limit || 10,
          memoryTypes: task.input.memoryTypes,
          memoryOrder: task.input.memoryOrder,
          memoryTimeRange: task.input.memoryTimeRange,
          currentMemoryId: task.input.currentMemoryId,
          sleepSessionId: task.input.sleepSessionId,
          username: task.username,
          reconciliationSource: task.metadata?.producer || 'vector-semantic-search',
        },
      ));
    });

    for (const [handlerId, agentId] of Object.entries(AGENT_HANDLERS)) {
      this.registerHandler(handlerId, (task, context) => this.runAgent(task, agentId, context.signal));
    }

    this.registerHandler('chat.persona', async (task, context) => {
      const { executeChatWork } = await import('./chat-work-handler.js');
      return executeChatWork('persona', task, context);
    });
    this.registerHandler('chat.response-pipeline', async (task, context) => {
      const { executeChatWork } = await import('./chat-work-handler.js');
      return executeChatWork('response-pipeline', task, context);
    });
    this.registerHandler('agency.desire-checkin', async (task, context) => {
      const { executeDesireCheckinWork } = await import('./desire-checkin-handler.js');
      return executeDesireCheckinWork(task, context);
    });
    this.registerHandler('agency.desire-execute', async (task, context) => {
      const { executeDesireExecutionWork } = await import('./desire-execution-handler.js');
      return executeDesireExecutionWork(task, context);
    });
    this.registerHandler('agency.desire-outcome-review', async (task, context) => {
      const { executeDesireOutcomeReviewWork } = await import('./desire-outcome-handler.js');
      return executeDesireOutcomeReviewWork(task, context);
    });
    this.registerHandler('environment.observation', async (task, context) => {
      const observation = task.input.observation ?? task.input;
      const actionContext = isRecord(task.input.actionContext)
        ? task.input.actionContext
        : null;
      const suppliedRobotOperatorContext = isRecord(task.input.robotOperatorContext)
        ? task.input.robotOperatorContext
        : null;
      let robotObserver = parseRobotObserverCycle(
        suppliedRobotOperatorContext?.robotObserver ?? actionContext?.robotObserver,
      );
      if (
        !robotObserver
        && observation?.metadata?.perceptionEvent === 'audio_utterance'
        && typeof observation.metadata.correlationId === 'string'
      ) {
        const config = loadRobotOperatorConfig();
        robotObserver = beginEnvironmentPerceptionCycle(
          observation.metadata.correlationId,
          typeof task.input.graph === 'string'
            ? task.input.graph
            : config.environmentGraph,
        );
      }
      // Autonomous stimulus agents carry the shared Robot Operator graph owner
      // and their runtime instruction with the returned observation.
      const graphName = robotObserver?.graph || task.input.graph;
      if (!graphName || task.username === 'system') {
        return { recorded: true, sessionId: observation.sessionId, graphExecuted: false };
      }

      const [{ loadGraphForMode }, { runGraph }, {
        isHumanVoiceObservationTask,
        isPhysicalDisruptionBodyEventTask,
        supersedeActiveEnvironmentExecutionsInQueue,
      }] = await Promise.all([
        import('../graph-streaming.js'),
        import('../graph-runtime.js'),
        import('./queue-system.js'),
      ]);
      const user = getUserByUsername(task.username);
      if (!user) throw new Error(`Environment bridge user not found: ${task.username}`);
      const voiceTurn = isHumanVoiceObservationTask(task);
      const disruption = voiceTurn.isHumanVoice
        ? { isPhysicalDisruption: false, kind: '', sessionId: '' }
        : isPhysicalDisruptionBodyEventTask(task);
      if (voiceTurn.isHumanVoice && user.role !== 'guest') {
        const supersedeOptions = {
          sessionId: voiceTurn.sessionId,
          reason: 'Superseded by newer human voice turn on robot session',
          excludeExecutionIds: task.graphExecutions,
        };
        if (this.options.supersedeActiveEnvironmentExecutions) {
          this.options.supersedeActiveEnvironmentExecutions(user.username, supersedeOptions);
        } else {
          supersedeActiveEnvironmentExecutionsInQueue(this.queueManager, user.username, supersedeOptions);
        }
      } else if (disruption.isPhysicalDisruption && user.role !== 'guest') {
        const supersedeOptions = {
          sessionId: disruption.sessionId || undefined,
          reason: `Interrupted by physical body event (${disruption.kind})`,
          excludeExecutionIds: task.graphExecutions,
        };
        if (this.options.supersedeActiveEnvironmentExecutions) {
          this.options.supersedeActiveEnvironmentExecutions(user.username, supersedeOptions);
        } else {
          supersedeActiveEnvironmentExecutionsInQueue(this.queueManager, user.username, supersedeOptions);
        }
      }
      const loaded = await loadGraphForMode(graphName, user.username);
      const conversationInput = (observation.text ?? [])
        .filter((event: any) => event?.source === 'player')
        .map((event: any) => typeof event?.text === 'string' ? event.text.trim() : '')
        .filter(Boolean)
        .join('\n');
      const hasAutonomousOrBodyStimulus = Boolean(robotObserver) || Boolean(observation?.state?.bodyEvent);
      const graphState = await withUserContext(
        { userId: user.id, username: user.username, role: user.role },
        () => runGraph({
          graph: loaded.graph,
          signal: context.signal,
          context: {
            sessionId: observation.sessionId,
            userMessage: conversationInput,
            userId: user.id,
            username: user.username,
            cognitiveMode: 'environment',
            mode: 'conversation',
            dialogueType: 'conversation',
            allowMemoryWrites: (Boolean(conversationInput) || hasAutonomousOrBodyStimulus)
              && canWriteMemory('environment'),
            environment: 'server',
            environmentObservation: observation,
            environmentObservationCurrent: task.input.observationCurrent === true,
            environmentActionContext: actionContext,
            robotOperatorContext: robotObserver
              ? {
                  ...(suppliedRobotOperatorContext ?? {}),
                  robotObserver,
                }
              : null,
            abortSignal: context.signal,
            ttsGeneration: typeof task.input.ttsGeneration === 'number'
              ? task.input.ttsGeneration
              : undefined,
          },
        }),
      );
      if (graphState.status === 'failed') throw graphState.error ?? new Error('Environment graph execution failed');
      return {
        recorded: true,
        sessionId: observation.sessionId,
        graphExecuted: true,
        executionId: graphState.executionId,
        executionStatus: graphState.status,
        graph: graphName,
        robotObserver,
        effect: summarizeEnvironmentGraphEffect(graphState),
      };
    });
    this.registerHandler('workflow.robot-autonomy-controller', async (task, context) => {
      const { executeRobotAutonomyTriggerWork } = await import('./robot-autonomy-trigger-handler.js');
      return executeRobotAutonomyTriggerWork(task, context);
    });

    this.registerHandler('training.personalization', async (task, context) => {
      const { runAutomaticTrainingForSleep } = await import('../training-automation.js');
      return runAutomaticTrainingForSleep(task.username, String(task.input.sleepWorkflow?.sessionId ?? ''), context.signal);
    });

    this.registerHandler('training.tool-loop', async (task, context) => {
      const { runAutomaticToolLoopConsolidationForSleep } = await import('../training-automation.js');
      return runAutomaticToolLoopConsolidationForSleep(task.username, String(task.input.sleepWorkflow?.sessionId ?? ''), context.signal);
    });

    this.registerHandler('training.coding-lora', async (task, context) => {
      const { runAutomaticCodingConsolidationForSleep } = await import('../training-automation.js');
      return runAutomaticCodingConsolidationForSleep(task.username, String(task.input.sleepWorkflow?.sessionId ?? ''), context.signal);
    });

    this.registerHandler('workflow.sleep', async (task, context) => {
      const config = loadSleepConfig(task.username);
      if (!config.enabled) return { skipped: true, reason: 'sleep_disabled' };

      const manuallyRequested = task.source === 'user' || task.input.force === true;
      if (!manuallyRequested && !isWithinSleepWindow(config.window, configuredSleepTimezone())) {
        return { skipped: true, reason: 'outside_sleep_window' };
      }
      const lastActivity = readSystemActivityTimestamp();
      const idleMs = lastActivity ? Date.now() - lastActivity : Number.POSITIVE_INFINITY;
      if (!manuallyRequested && idleMs < Math.max(0, config.minIdleMins || 0) * 60_000) {
        return { skipped: true, reason: 'system_active' };
      }

      return beginSleepWorkflow(task, context.enqueue);
    });

    this.registerHandler('generic', async (task) => ({ accepted: true, input: task.input }));
  }

  start(): void {
    if (this.running) return;
    if (this.shutdownController.signal.aborted) {
      this.shutdownController = new AbortController();
    }
    this.running = true;
    this.loopPromise = this.runLoop();
    audit({ category: 'system', event: 'execution_engine_started', actor: 'system', level: 'info' });
  }

  async stop(): Promise<void> {
    if (!this.running && !this.loopPromise) return;
    this.running = false;
    this.shutdownController.abort(new DOMException('Work coordinator shutting down', 'AbortError'));
    this.wake();
    await this.loopPromise;
    await Promise.allSettled(this.activeExecutions.values());
    this.loopPromise = null;
    audit({ category: 'system', event: 'execution_engine_stopped', actor: 'system', level: 'info' });
  }

  private attachGraphExecution(task: QueuedTask, executionId: string): () => void {
    const release = this.queueManager.attachExecution(task.id, executionId);
    return () => {
      try {
        const store = openExecutionStore(task.username);
        try { reconcileTerminatedExecutionWork(store, executionId, this.queueManager); }
        finally { store.close(); }
      } finally { release(); reconcileEnvironmentDepthDemands(executionId); }
    };
  }

  private onQueueEvent(event: QueueEvent): void {
    if (event.taskId && ['task_completed', 'task_failed', 'task_cancelled', 'task_expired'].includes(event.type)) {
      const task = this.queueManager.getTask(event.taskId);
      // Adapter results and cancellation/expiry settle through lifecycle events.
      // Cancellation can bypass execute() entirely or exit before its normal
      // completion path; all use the same durable receipt owner immediately.
      if (task?.durable && (!this.canHandle(task) || event.type === 'task_cancelled' || event.type === 'task_expired')) {
        void deliverDurableWorkReceipt(task, this.queueManager).catch(error => {
          const failure = error instanceof Error ? error : new Error(String(error));
          this.options.onError?.(failure, task);
          console.error('[Work Coordinator] External work receipt delivery failed:', failure);
        });
      }
    }
    if (event.taskId && (event.type === 'task_cancelled' || event.type === 'task_expired')) {
      const task = this.queueManager.getTask(event.taskId);
      if (task?.input?.sleepWorkflow?.sessionId) {
        const sessionId = task.input.sleepWorkflow.sessionId;
        const parentTaskId = task.input.sleepWorkflow.parentTaskId;
        const hasActiveTasks = this.queueManager.getAllTasks().some(other =>
          other.id === parentTaskId || other.input?.sleepWorkflow?.sessionId === sessionId,
        );
        wakeSleepSession(`Sleep stage ${task.handler} ${event.type.replace('task_', '')}`, {
          hasActiveTasks,
          username: task.username,
        });
      }
    }
    if (event.type === 'task_enqueued' && event.taskId) {
      const incoming = this.queueManager.getTask(event.taskId);
      if (incoming?.type === 'user_message' && incoming.priority === 'critical') {
        const runningBackgroundTask = this.queueManager.getAllTasks().find(task =>
          task.state === 'leased'
          && (
            task.resource === incoming.resource
            || (
              incoming.resource === 'local-llm'
              && (task.handler === 'graph.resume' || task.handler === 'environment.conversation')
            )
          )
          && task.source !== 'user'
          && task.priority !== 'critical'
          && !task.cancellationRequestedAt);
        if (runningBackgroundTask) {
          const preemptReason = `Preempted by critical user message ${incoming.id}`;
          if (
            runningBackgroundTask.username
            && runningBackgroundTask.handler !== 'graph.resume'
            && (!runningBackgroundTask.durable || runningBackgroundTask.durable.scope === 'independent')
          ) {
            const attachedExecutionIds = [...new Set([
              ...(runningBackgroundTask.graphExecutions ?? []),
              ...(runningBackgroundTask.activeGraphExecutionId ? [runningBackgroundTask.activeGraphExecutionId] : []),
            ].filter((id): id is string => typeof id === 'string' && Boolean(id)))];
            if (attachedExecutionIds.length > 0) {
              try {
                const store = openExecutionStore(runningBackgroundTask.username);
                try {
                  for (const execId of attachedExecutionIds) {
                    const record = store.find(execId);
                    if (record && !['completed', 'failed', 'cancelled'].includes(record.status)) {
                      store.cancel(execId, {
                        eventId: `preempt-cancel:${incoming.id}:${execId}`,
                        kind: 'user_cancelled',
                        payload: { reason: preemptReason },
                      });
                    }
                    reconcileTerminatedExecutionWork(store, execId, this.queueManager);
                  }
                } finally {
                  store.close();
                }
              } catch (error) {
                console.error(`[Work Coordinator] Failed to cancel preempted task executions for ${runningBackgroundTask.id}:`, error);
              }
            }
          }
          this.queueManager.cancel(
            runningBackgroundTask.id,
            preemptReason,
          );
        }
      }
    }
    if (event.type === 'task_cancel_requested' && event.taskId) {
      this.abortControllers.get(event.taskId)?.abort(event.details?.reason || 'Work cancelled');
    }
    this.wake();
  }

  private wake(): void {
    this.wakeResolver?.();
    this.wakeResolver = undefined;
  }

  private async waitForWake(): Promise<void> {
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.wakeResolver === finish) this.wakeResolver = undefined;
        resolve();
      };
      const timer = setTimeout(finish, this.wakeFallbackMs);
      timer.unref?.();
      this.wakeResolver = finish;
      if (!this.running) finish();
    });
  }

  private async runLoop(): Promise<void> {
    while (this.running) {
      let dispatched = false;
      const dispatchReady = () => { dispatched = this.dispatchReady() || dispatched; };
      try { await this.options.maintain?.(dispatchReady); this.maintenanceError = undefined; }
      catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        if (this.maintenanceError !== failure.message) {
          this.options.onError?.(failure);
          console.error('[Work Coordinator] Durable receipt recovery failed:', failure);
          this.maintenanceError = failure.message;
        }
        // Admission and accepting owners still validate the affected execution.
        // An inaccessible profile must not stop unrelated Coordinator work.
      }
      dispatchReady();

      if (!dispatched) await this.waitForWake();
    }
  }

  private dispatchReady(): boolean {
    this.queueManager.releaseWaiting();
    let dispatched = false;
    while (this.running) {
      const next = this.queueManager.getNextExecutable(task => this.canHandle(task));
      if (!next) break;
      const task = this.queueManager.claim(next.id);
      if (!task) break;
      dispatched = true;
      const execution = this.execute(task).catch(error => {
        const failure = error instanceof Error ? error : new Error(String(error));
        this.options.onError?.(failure, task);
        console.error(`[Work Coordinator] Unhandled execution error for ${task.id}:`, failure);
      }).finally(() => {
        this.activeExecutions.delete(task.id);
        this.abortControllers.delete(task.id);
        this.wake();
      });
      this.activeExecutions.set(task.id, execution);
    }
    return dispatched;
  }

  private async execute(task: QueuedTask): Promise<void> {
    const handler = this.resolveHandler(task);
    const controller = new AbortController();
    const shutdownSignal = this.shutdownController.signal;
    const handlerSignal = AbortSignal.any([controller.signal, shutdownSignal]);
    this.abortControllers.set(task.id, controller);
    const currentBeforeStart = this.queueManager.getTask(task.id);
    if (currentBeforeStart?.cancellationRequestedAt || task.cancellationRequestedAt) {
      controller.abort(currentBeforeStart?.cancellationReason || task.cancellationReason || 'Work cancelled');
    }
    const startedAt = Date.now();
    let handlerCompleted = false;

    try {
      try {
        markSleepStageRunning(task);
      } catch (sleepError) {
        this.options.onError?.(sleepError instanceof Error ? sleepError : new Error(String(sleepError)), task);
      }
      if (controller.signal.aborted || task.cancellationRequestedAt) {
        this.queueManager.acknowledgeCancellation(task.id);
        return;
      }
      if (shutdownSignal.aborted) {
        return;
      }

      let alreadyCommitted = false;
      if (task.durable) {
        const store = openExecutionStore(task.username);
        try {
          const effect = store.dispatch(task.durable.effectId);
          if (store.get(effect.executionId).cancelledAt !== null) throw new ExecutionCancelledError(effect.executionId);
          // The Coordinator may wake before the relay attaches its receipt.
          // Re-admission verifies the identical immutable input at its owner.
          if (!effect.workItemId) {
            if (this.queueManager.enqueue(executionWorkInput(store, effect)).id !== task.id) throw new Error('Conflicting work receipt');
            store.acknowledgeAdmission(effect.effectId, task.id);
          } else if (effect.workItemId !== task.id) throw new Error('Work does not match its durable admission receipt');
          // Acceptance may discover that a wake's event was already consumed
          // or its execution ended while this Coordinator job was queued.
          const accepted = effect.status === 'completed' ? effect : store.acceptAction(effect.effectId);
          if (accepted.status === 'completed') {
            alreadyCommitted = true;
          }
        } finally { store.close(); }
      }
      if (alreadyCommitted) {
        this.queueManager.complete(task.id, true, { alreadyCommitted: true });
        const settled = this.queueManager.getTask(task.id);
        if (settled) {
          try {
            await deliverDurableWorkReceipt(settled, this.queueManager);
          } catch (receiptError) {
            this.options.onError?.(
              receiptError instanceof Error ? receiptError : new Error(String(receiptError)),
              task,
            );
          }
        }
        return;
      }
      if (!handler) throw new MissingWorkHandlerError(`No executor registered for ${task.handler}`);
      const { withGraphWork } = await import('../durable-execution/runtime.js');
      const result = await withGraphWork(task, id => this.attachGraphExecution(task, id), () => handler(task, {
        signal: handlerSignal,
        emit: chunk => this.queueManager.appendOutput(task.id, chunk),
        enqueue: this.queueManager.enqueue.bind(this.queueManager),
      }), async input => this.queueManager.enqueue(input));
      if (controller.signal.aborted || this.queueManager.getTask(task.id)?.cancellationRequestedAt || task.cancellationRequestedAt) {
        this.queueManager.acknowledgeCancellation(task.id);
        return;
      }
      if (shutdownSignal.aborted) {
        // Coordinator is shutting down: preserve 'leased' ledger state so restart recovery reconciles cleanly.
        return;
      }

      const normalizedResult = result && typeof result === 'object' ? result : {};
      handlerCompleted = true;
      try {
        this.queueManager.complete(task.id, true, normalizedResult);
      } catch (persistError) {
        // Handler already completed; never re-queue already-completed work on ledger persistence failure.
        this.options.onError?.(persistError instanceof Error ? persistError : new Error(String(persistError)), task);
        return;
      }
      const completedTask = this.queueManager.getTask(task.id);
      if (completedTask) {
        try {
          await deliverDurableWorkReceipt(completedTask, this.queueManager);
        } catch (receiptError) {
          this.options.onError?.(receiptError instanceof Error ? receiptError : new Error(String(receiptError)), task);
        }
      }
      try {
        advanceSleepWorkflow(this.queueManager, task, 'completed');
      } catch (sleepError) {
        this.options.onError?.(sleepError instanceof Error ? sleepError : new Error(String(sleepError)), task);
      }
      audit({
        category: 'action',
        event: 'task_executed',
        actor: 'execution_engine',
        level: 'info',
        details: {
          taskId: task.id,
          type: task.type,
          handler: task.handler,
          resource: task.resource,
          durationMs: Date.now() - startedAt,
        },
      });
    } catch (error) {
      if (error instanceof ExecutionCancelledError) {
        this.queueManager.cancel(task.id, error.message);
        this.queueManager.acknowledgeCancellation(task.id);
        return;
      }
      if (error instanceof ExecutionBusyError) {
        this.queueManager.wait(task.id, error.message, new Date(error.retryAt).toISOString());
        return;
      }
      if (controller.signal.aborted || this.queueManager.getTask(task.id)?.cancellationRequestedAt || task.cancellationRequestedAt) {
        this.queueManager.acknowledgeCancellation(task.id);
        return;
      }
      if (shutdownSignal.aborted) {
        // Coordinator shutdown aborted the in-flight handler; preserve 'leased' state for restart recovery.
        return;
      }
      const normalized = error instanceof Error ? error : new Error(String(error));
      if (handlerCompleted || this.queueManager.getTask(task.id)?.state === 'completed') {
        // Work succeeded; a failed cross-store receipt handoff is recovered from
        // its persisted terminal receipt, never by executing the work again.
        this.options.onError?.(normalized, task);
        return;
      }
      let conflictError: ExecutionConflictError | undefined;
      let configurationError: GraphConfigurationError | undefined;
      for (let cause: unknown = normalized; cause instanceof Error; cause = cause.cause) {
        if (!conflictError && cause instanceof ExecutionConflictError && !(cause instanceof ExecutionBusyError)) {
          conflictError = cause;
        }
        if (!configurationError && cause instanceof GraphConfigurationError) {
          configurationError = cause;
        }
        if (conflictError && configurationError) break;
      }
      const conflict = Boolean(conflictError);
      const failure = {
        code: normalized instanceof MissingWorkHandlerError ? 'missing_work_handler' : configurationError ? 'workflow_configuration_invalid' : conflict ? 'execution_conflict' : normalized instanceof WorkOutcomeUnknownError ? 'outcome_unknown' : 'handler_failed',
        message: normalized.message,
        retryable: !(normalized instanceof MissingWorkHandlerError) && !configurationError && !conflict && !(normalized instanceof WorkOutcomeUnknownError),
      };
      // Re-running an unchanged job cannot reconcile an immutable version or
      // receipt conflict. Preserve its execution and report the failed work.
      let retried = false;
      if (conflict) this.queueManager.complete(task.id, false, failure);
      else retried = this.queueManager.requeue(task, failure);
      if (this.queueManager.getTask(task.id)?.state === 'waiting') {
        this.options.onError?.(normalized, task);
        return;
      }
      if (!retried) {
        const failedTask = this.queueManager.getTask(task.id);
        if (failedTask) {
          try {
            await deliverDurableWorkReceipt(failedTask, this.queueManager);
          } catch (receiptError) {
            this.options.onError?.(receiptError instanceof Error ? receiptError : new Error(String(receiptError)), task);
          }
        }
        try {
          advanceSleepWorkflow(this.queueManager, task, 'failed', normalized.message);
        } catch (sleepError) {
          this.options.onError?.(sleepError instanceof Error ? sleepError : new Error(String(sleepError)), task);
        }
      }
      this.options.onError?.(normalized, task);
      audit({
        category: 'action',
        event: 'task_failed',
        actor: 'execution_engine',
        level: 'error',
        details: {
          taskId: task.id,
          type: task.type,
          handler: task.handler,
          durationMs: Date.now() - startedAt,
          error: normalized.message,
          retried,
        },
      });
    }
  }

  private canHandle(task: QueuedTask): boolean {
    // Bridge owns physical command and visual-read acceptance; interactive SSE
    // handlers own chat.persona.stream leases. Every other admitted item must
    // run or report its missing executor through this owner.
    return Boolean(this.resolveHandler(task))
      || !(
        task.type === 'environment_command'
        || task.handler === 'environment.visual-read'
        || task.handler === 'chat.persona.stream'
      );
  }

  private resolveHandler(task: QueuedTask): WorkHandler | undefined {
    const registered = this.handlers.get(task.handler);
    if (registered) return registered;
    if (!task.handler.startsWith('agent.')) return undefined;
    const agentId = task.handler.slice('agent.'.length);
    if (!AGENT_ID_PATTERN.test(agentId) || isServiceAgent(agentId)) return undefined;
    if (!resolveAgentExecutablePath(agentId, { allowService: false })) return undefined;
    return (work, context) => this.runAgent(work, agentId, context.signal);
  }

  private runAgent(task: QueuedTask, agentId: string, signal: AbortSignal): Promise<Record<string, any>> {
    if (!AGENT_ID_PATTERN.test(agentId) || isServiceAgent(agentId)) {
      return Promise.reject(new Error(`Agent ${agentId} cannot be executed as finite coordinator work`));
    }
    const fullPath = resolveAgentExecutablePath(agentId, { allowService: false });
    if (!fullPath) return Promise.reject(new Error(`No maintained executable for agent: ${agentId}`));
    if (signal.aborted) {
      return Promise.reject(new DOMException('Work cancelled', 'AbortError'));
    }
    return new Promise((resolve, reject) => {
      const args = Array.isArray(task.input.args)
        ? task.input.args.filter((value): value is string => typeof value === 'string')
        : [];
      const child = spawn(resolveAgentRunner(fullPath), [fullPath, ...args], {
        cwd: ROOT,
        env: buildSanitizedAgentEnv(task),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      const graphAttachments = new Map<string, () => void>();
      let graphAttachmentError: Error | undefined;
      let agentOutcome: Record<string, unknown> | undefined;
      let settled = false;
      child.on('message', (message: any) => {
        try {
          if (message?.type === 'mh:graph-release') {
            graphAttachments.get(message.requestId)?.();
            graphAttachments.delete(message.requestId);
          } else if (message?.type === 'mh:graph-attach') {
            graphAttachments.set(message.requestId, this.attachGraphExecution(task, message.executionId));
          } else if (message?.type === 'mh:agent-result' && isRecord(message.outcome)) {
            agentOutcome = message.outcome;
          }
        } catch (error) {
          graphAttachmentError = error instanceof Error ? error : new Error(String(error));
        }
      });
      let stdout = '';
      let stderr = '';
      const abort = () => {
        try { child.kill('SIGTERM'); } catch {}
      };
      const cleanup = (): Error | undefined => {
        signal.removeEventListener('abort', abort);
        for (const release of graphAttachments.values()) {
          try { release(); }
          catch (error) { graphAttachmentError = error instanceof Error ? error : new Error(String(error)); }
        }
        graphAttachments.clear();
        return graphAttachmentError;
      };
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', data => { stdout += data.toString(); });
      child.stderr?.on('data', data => { stderr += data.toString(); });
      child.on('error', error => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      });
      child.on('close', (code, exitSignal) => {
        if (settled) return;
        settled = true;
        const attachmentError = cleanup();
        if (signal.aborted) {
          reject(new DOMException('Work cancelled', 'AbortError'));
        } else if (attachmentError) {
          reject(attachmentError);
        } else if (code === 0) {
          resolve({ stdout, stderr, ...(agentOutcome ? { outcome: agentOutcome } : {}) });
        } else if (exitSignal) {
          reject(new WorkOutcomeUnknownError(`Agent ${agentId} exited on ${exitSignal} without a terminal result`));
        } else {
          reject(new Error(agentFailureMessage(agentId, code, stderr || stdout)));
        }
      });
    });
  }
}
