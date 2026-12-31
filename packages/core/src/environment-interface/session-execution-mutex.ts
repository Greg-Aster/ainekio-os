import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolvePath } from '../storage/storage-client.js';
import { supersedeActiveEnvironmentExecutionsInQueue } from '../queue/queue-system.js';
import { getQueueManager } from '../queue/unified-queue-manager.js';
import type { QueuedTask } from '../queue/types.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import { reconcileTerminatedExecutionWork } from '../durable-execution/coordinator-outbox.js';
import type { EnvironmentObservation } from './types.js';
import { isRecord, peekEnvironmentBridgeState } from './bridge-state-persistence.js';

function extractObservationRobotId(observation: EnvironmentObservation | Record<string, unknown> | null | undefined): string {
  if (!isRecord(observation)) return '';
  const state = isRecord(observation.state) ? observation.state : null;
  const bodyEvent = isRecord(state?.bodyEvent) ? state.bodyEvent : null;
  const eventRobotId = typeof bodyEvent?.robot_id === 'string' ? bodyEvent.robot_id.trim() : '';
  if (eventRobotId) return eventRobotId;
  const body = isRecord(state?.body) ? state.body : null;
  return typeof body?.robotId === 'string' ? body.robotId.trim() : '';
}

function hasExistingExecutionsDb(username: string): boolean {
  const trimmed = username.trim();
  if (!trimmed || trimmed === 'anonymous' || trimmed === 'guest') return false;
  const resolved = resolvePath({
    username: trimmed,
    category: 'state',
    subcategory: 'sessions',
    relativePath: 'executions.sqlite',
  });
  return Boolean(resolved.success && resolved.path && !resolved.usingFallback && fs.existsSync(resolved.path));
}

interface SessionActiveEnvironmentExecution {
  executionId: string;
  status: 'running' | 'waiting' | 'idle';
  sessionId: string;
  robotId: string;
  origin: 'human' | 'body_event' | 'autonomy';
}

function inspectSessionActiveEnvironmentExecutions(
  username: string,
  targetSessionId: string,
  targetRobotId: string,
  knownBridgeSessions: ReadonlySet<string>,
): SessionActiveEnvironmentExecution[] {
  if (!hasExistingExecutionsDb(username)) return [];
  const store = openExecutionStore(username);
  try {
    const activeRecords = store.active(username).filter(record =>
      ['running', 'waiting', 'idle'].includes(record.status) && record.cancelledAt === null,
    );
    const activeIds = new Set(activeRecords.map(r => r.executionId));
    const matches: SessionActiveEnvironmentExecution[] = [];

    for (const record of activeRecords) {
      const entry = store.entryOrNull(record.executionId) as Record<string, any> | null;
      const entryGraph = isRecord(entry?.graph) ? entry.graph : null;
      const entryContext = isRecord(entry?.context) ? entry.context : null;
      const graphNodeVersions = isRecord(entryGraph?.nodeVersions) ? entryGraph.nodeVersions : null;
      const defNodeVersions = isRecord(record.definition?.nodeVersions) ? record.definition.nodeVersions : null;
      const isDirectReasoningLoop = record.executionKind === 'reasoning_turn' || record.executionKind === 'embodied_loop';
      const hasEnvironmentLoopNodes = Boolean(
        isDirectReasoningLoop
        || (graphNodeVersions && ('environment_event_request' in graphNodeVersions || 'embodied_tool_wait' in graphNodeVersions))
        || (defNodeVersions && ('environment_event_request' in defNodeVersions || 'embodied_tool_wait' in defNodeVersions)),
      );
      const isChildActiveTask = (
        record.executionKind === 'active_task'
        || entryGraph?.cognitiveMode === 'robot-active-task'
        || entryContext?.cognitiveMode === 'robot-active-task'
        || record.definition?.graphId === 'Robot Active Task Mode'
        || (
          Boolean(defNodeVersions && ('environment_active_task_step' in defNodeVersions || 'environment_active_task_wait' in defNodeVersions))
          && !hasEnvironmentLoopNodes
        )
      );
      if (isChildActiveTask) {
        const parentDispatch = store.executionWork(record.executionId);
        const parentId = parentDispatch?.executionId
          || (typeof entryContext?.parentExecutionId === 'string' ? entryContext.parentExecutionId.trim() : '');
        if (parentId && (activeIds.has(parentId) || ['running', 'waiting', 'idle'].includes(store.find(parentId)?.status ?? ''))) {
          continue;
        }
      }
      if (!hasEnvironmentLoopNodes && [
        'Active Operator',
        'robot-autonomy-controller',
        'Environment Training Curator',
        'Big Brother Tool Workflow',
        'Environment Conversation Mode',
      ].includes(record.definition?.graphId ?? '')) {
        continue;
      }
      if (entryContext?.environmentConversationSpeak === true && !hasEnvironmentLoopNodes) {
        continue;
      }
      const isEnvironmentMode = (
        entryGraph?.cognitiveMode === 'environment'
        || entryContext?.cognitiveMode === 'environment'
        || hasEnvironmentLoopNodes
      );
      if (!isEnvironmentMode) continue;

      const existingTask = store.task(record.executionId);
      const robotCtx = isRecord(entryContext?.robotOperatorContext) ? entryContext.robotOperatorContext : null;
      const envObs = isRecord(entryContext?.environmentObservation) ? entryContext.environmentObservation : null;
      const execSessionId = (typeof robotCtx?.sessionId === 'string' && robotCtx.sessionId.trim() ? robotCtx.sessionId.trim() : '')
        || (typeof envObs?.sessionId === 'string' && envObs.sessionId.trim() ? envObs.sessionId.trim() : '')
        || (typeof existingTask?.personResume?.sessionId === 'string' && existingTask.personResume.sessionId.trim()
          ? existingTask.personResume.sessionId.trim()
          : '')
        || (typeof entryContext?.sessionId === 'string' && entryContext.sessionId.trim() ? entryContext.sessionId.trim() : '');
      const execRobotId = extractObservationRobotId(envObs);

      const sameRobot = Boolean(targetRobotId && execRobotId && targetRobotId === execRobotId);
      const differentBridgeSession = Boolean(
        !sameRobot
        && targetSessionId
        && execSessionId
        && targetSessionId !== execSessionId
        && (knownBridgeSessions.has(targetSessionId) || knownBridgeSessions.has(execSessionId)),
      );
      if (differentBridgeSession) continue;

      const robotObserver = isRecord(robotCtx?.robotObserver) ? robotCtx.robotObserver : null;
      const obsMetadata = isRecord(envObs?.metadata) ? envObs.metadata : null;
      const obsRobotObserver = isRecord(obsMetadata?.robotObserver) ? obsMetadata.robotObserver : null;
      const isAutonomy = Boolean(
        entryContext?.autonomy === true
        || entryContext?.origin === 'autonomy'
        || robotCtx?.stimulusAgent === 'robot-autonomy-controller'
        || robotObserver?.triggerSource === 'autonomy'
        || obsRobotObserver?.triggerSource === 'autonomy',
      );
      const hasBodyEventOnly = Boolean(
        !isAutonomy
        && entryContext?.origin !== 'human'
        && !(typeof entryContext?.userMessage === 'string' && entryContext.userMessage.trim())
        && (entryContext?.origin === 'body_event' || Boolean(envObs && isRecord(envObs.state) && envObs.state.bodyEvent)),
      );
      const origin: 'human' | 'body_event' | 'autonomy' = isAutonomy
        ? 'autonomy'
        : hasBodyEventOnly
          ? 'body_event'
          : 'human';

      matches.push({
        executionId: record.executionId,
        status: record.status as 'running' | 'waiting' | 'idle',
        sessionId: execSessionId,
        robotId: execRobotId,
        origin,
      });
    }
    return matches;
  } finally {
    store.close();
  }
}

function resolveQueuedObservationSessionAndRobot(task: QueuedTask): { sessionId: string; robotId: string } {
  const metaSession = typeof task.metadata?.sessionId === 'string' ? task.metadata.sessionId.trim() : '';
  const inputRecord = isRecord(task.input) ? task.input : null;
  const obs = isRecord(inputRecord?.observation) ? inputRecord.observation : null;
  const obsSession = typeof obs?.sessionId === 'string' ? obs.sessionId.trim() : '';
  const rawSession = typeof inputRecord?.sessionId === 'string' ? inputRecord.sessionId.trim() : '';
  return {
    sessionId: metaSession || obsSession || rawSession,
    robotId: extractObservationRobotId(obs),
  };
}

function cancelQueuedAutonomyControllerTasks(username: string): void {
  const manager = getQueueManager();
  for (const task of manager.getAllTasks()) {
    if (task.username !== username) continue;
    if (!['queued', 'waiting'].includes(task.state)) continue;
    if (
      task.handler === 'workflow.robot-autonomy-controller'
      || (isRecord(task.input) && task.input.agentId === 'robot-autonomy-controller')
    ) {
      manager.cancel(task.id, 'Superseded by higher-priority robot session stimulus');
    }
  }
}

function cancelIdleSessionExecutions(
  username: string,
  executionIds: readonly string[],
  reason: string,
): void {
  if (executionIds.length === 0 || !hasExistingExecutionsDb(username)) return;
  const manager = getQueueManager();
  const store = openExecutionStore(username);
  try {
    for (const executionId of executionIds) {
      const current = store.find(executionId);
      if (!current || ['completed', 'failed', 'cancelled'].includes(current.status)) continue;
      store.cancel(executionId, { eventId: `session-mutex-cancel:${executionId}`, kind: 'user_cancelled', payload: { reason } });
      reconcileTerminatedExecutionWork(store, executionId, manager);
    }
  } finally {
    store.close();
  }
}

export function reconcileSessionEnvironmentMutualExclusion(
  observation: EnvironmentObservation,
  username: string,
  isHumanVoiceTurn: boolean,
  observerTriggerSource: unknown,
): { allowEnqueue: boolean; absorbedExecutionId?: string } {
  const trimmedUser = username.trim();
  if (!trimmedUser || trimmedUser === 'anonymous' || trimmedUser === 'guest') {
    return { allowEnqueue: true };
  }
  const sessionId = observation.sessionId.trim();
  const robotId = extractObservationRobotId(observation);
  const knownBridgeSessions = new Set(
    Object.keys(peekEnvironmentBridgeState().sessions).filter(id => Boolean(id.trim())),
  );
  if (sessionId) knownBridgeSessions.add(sessionId);

  const bodyEventRecord = (
    !isHumanVoiceTurn
    && observerTriggerSource !== 'autonomy'
    && (
      observation.metadata?.perceptionEvent === 'body_event'
      || (isRecord(observation.state?.bodyEvent) && observation.state.bodyEvent.name === 'body_event')
    )
    && isRecord(observation.state?.bodyEvent)
  )
    ? observation.state.bodyEvent
    : null;
  const bodyEventData = isRecord(bodyEventRecord?.data) ? bodyEventRecord.data : null;
  const bodyEventKind = typeof bodyEventData?.kind === 'string' && bodyEventData.kind.trim()
    ? bodyEventData.kind.trim()
    : (typeof bodyEventRecord?.kind === 'string' && bodyEventRecord.kind.trim() ? bodyEventRecord.kind.trim() : '');
  const isBodyEventTurn = Boolean(bodyEventRecord);
  const isAutonomyTurn = !isHumanVoiceTurn && !isBodyEventTurn && observerTriggerSource === 'autonomy';

  const activeExecutions = inspectSessionActiveEnvironmentExecutions(
    trimmedUser,
    sessionId,
    robotId,
    knownBridgeSessions,
  );
  const manager = getQueueManager();

  if (isHumanVoiceTurn) {
    const reason = 'Superseded by newer human voice turn on robot session';
    const sessionScopes = new Set<string>([sessionId, ...activeExecutions.map(item => item.sessionId)].filter(Boolean));
    for (const scopeSessionId of sessionScopes) {
      supersedeActiveEnvironmentExecutionsInQueue(manager, trimmedUser, {
        sessionId: scopeSessionId,
        reason,
        isBridgeSession: true,
      });
    }
    cancelIdleSessionExecutions(
      trimmedUser,
      activeExecutions.filter(item => item.status === 'idle').map(item => item.executionId),
      reason,
    );
    cancelQueuedAutonomyControllerTasks(trimmedUser);
    return { allowEnqueue: true };
  }

  if (isBodyEventTurn) {
    const effectiveKind = bodyEventKind || 'body_event';
    const isHardDisruption = effectiveKind === 'tipped' || effectiveKind === 'servo_stall';
    const activeHumanExecutions = activeExecutions.filter(
      item => item.origin === 'human' && (item.status === 'running' || item.status === 'waiting'),
    );

    if (!isHardDisruption && activeHumanExecutions.length > 0 && hasExistingExecutionsDb(trimmedUser)) {
      const rawEventId = typeof bodyEventRecord?.event_id === 'string' && bodyEventRecord.event_id.trim()
        ? bodyEventRecord.event_id.trim()
        : (typeof observation.id === 'string' && observation.id.trim() ? observation.id.trim() : randomUUID());
      const liveEventId = `body-event:${rawEventId}`;
      const store = openExecutionStore(trimmedUser);
      const absorbedIds: string[] = [];
      try {
        for (const humanExec of activeHumanExecutions) {
          if (!store.findEvent(humanExec.executionId, liveEventId)) {
            store.appendEvent(humanExec.executionId, {
              eventId: liveEventId,
              kind: 'body_event',
              payload: {
                kind: effectiveKind,
                ...(bodyEventRecord ? { bodyEvent: bodyEventRecord } : {}),
                ...(sessionId ? { sessionId } : {}),
                timestamp: observation.timestamp,
              },
            });
          }
          absorbedIds.push(humanExec.executionId);
        }
      } finally {
        store.close();
      }
      const reason = `Interrupted by physical body event (${effectiveKind})`;
      const sessionScopes = new Set<string>([sessionId, ...activeExecutions.map(item => item.sessionId)].filter(Boolean));
      for (const scopeSessionId of sessionScopes) {
        supersedeActiveEnvironmentExecutionsInQueue(manager, trimmedUser, {
          sessionId: scopeSessionId,
          reason,
          excludeExecutionIds: absorbedIds,
          isBridgeSession: true,
          preserveQueuedHumanVoice: true,
        });
      }
      cancelIdleSessionExecutions(
        trimmedUser,
        activeExecutions
          .filter(item => item.status === 'idle' && !absorbedIds.includes(item.executionId))
          .map(item => item.executionId),
        reason,
      );
      cancelQueuedAutonomyControllerTasks(trimmedUser);
      return { allowEnqueue: false, absorbedExecutionId: absorbedIds[0] };
    }

    const reason = `Interrupted by physical body event (${effectiveKind})`;
    const sessionScopes = new Set<string>([sessionId, ...activeExecutions.map(item => item.sessionId)].filter(Boolean));
    for (const scopeSessionId of sessionScopes) {
      supersedeActiveEnvironmentExecutionsInQueue(manager, trimmedUser, {
        sessionId: scopeSessionId,
        reason,
        isBridgeSession: true,
        preserveQueuedHumanVoice: true,
      });
    }
    cancelIdleSessionExecutions(
      trimmedUser,
      activeExecutions.filter(item => item.status === 'idle').map(item => item.executionId),
      reason,
    );
    cancelQueuedAutonomyControllerTasks(trimmedUser);
    return { allowEnqueue: true };
  }

  if (isAutonomyTurn) {
    if (activeExecutions.length > 0) {
      return { allowEnqueue: false };
    }
    const hasQueuedSessionTurn = manager.getAllTasks().some(task => {
      if (task.username !== trimmedUser) return false;
      if (!['queued', 'leased', 'waiting'].includes(task.state)) return false;
      if (task.type !== 'environment_observation') return false;
      const scope = resolveQueuedObservationSessionAndRobot(task);
      if (robotId && scope.robotId && robotId === scope.robotId) return true;
      if (sessionId && scope.sessionId && sessionId !== scope.sessionId) return false;
      return true;
    });
    if (hasQueuedSessionTurn) {
      return { allowEnqueue: false };
    }
  }

  return { allowEnqueue: true };
}
