import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';
import type { AutonomyMode } from '../queue/types.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-active-operator-mode-'));
process.env.METAHUMAN_ROOT = root;
fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
fs.mkdirSync(path.join(root, 'logs/run'), { recursive: true });
fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: 'full' }));

const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../audit.js');
setAuditEnabled(false);

const realQueue = await import('../queue/index.js');
const appliedModes: AutonomyMode[] = [];
const queueMock = mock.module('../queue/index.js', {
  namedExports: {
    ...realQueue,
    ensureQueueSystemStarted: async () => ({
      setAutonomyMode(next: AutonomyMode) {
        appliedModes.push(next);
      },
    }),
  },
});

const { isRobotAutonomyWorkItem } = await import('../robot-operator.js');
const { buildDesireAgentTaskInput } = await import('../queue/work-submission.js');
const { ModeController, loadActiveOperatorConfig } = await import('./index.js');

after(() => {
  eventBus.disconnect();
  queueMock.restore();
  realQueue.resetQueueManager();
  fs.rmSync(root, { recursive: true, force: true });
});

test('reactive transition cancels Robot Operator assessments and controller-dispatched background tasks while preserving independent classification and user work', async () => {
  const manager = realQueue.getQueueManager();
  const controller = new ModeController();
  assert.equal(controller.mode, 'full');

  const controllerAssessment = manager.enqueue({
    type: 'generic',
    handler: 'workflow.robot-autonomy-controller',
    resource: 'remote-llm',
    source: 'autonomy',
    priority: 'low',
    username: 'fixture',
    input: { agentId: 'robot-autonomy-controller' },
    metadata: { producer: 'robot-operator' },
  });

  const leasedCodeReview = manager.enqueue({
    type: 'generic',
    handler: 'agent.system-code-review',
    resource: 'local-llm',
    source: 'autonomy',
    priority: 'low',
    username: 'fixture',
    input: {
      agentId: 'system-code-review',
      triggeredBy: 'robot-autonomy-controller',
      triggerSource: 'autonomy',
    },
    metadata: {
      producer: 'robot-autonomy-controller',
      controllerExecutionId: 'exec-1',
    },
  });
  assert.ok(manager.claim(leasedCodeReview.id, 'test-engine'));

  const queuedTrainOfThought = manager.enqueue({
    type: 'generic',
    handler: 'agent.train-of-thought',
    resource: 'local-llm',
    source: 'autonomy',
    priority: 'low',
    username: 'fixture',
    input: {
      agentId: 'train-of-thought',
      triggeredBy: 'robot-autonomy-controller',
      triggerSource: 'autonomy',
    },
  });

  const controllerDesire = manager.enqueue({
    ...buildDesireAgentTaskInput({
      operation: 'execute',
      desireId: 'desire-abc',
      username: 'fixture',
      source: 'autonomy',
      correlationId: 'exec-1:0',
      idempotencyKey: 'active-operator:exec-1:0',
      metadata: {
        producer: 'robot-autonomy-controller',
        selectedAgent: 'desire-agent',
        controllerExecutionId: 'exec-1',
      },
    }),
    executionScope: 'independent',
    cognitiveMode: 'environment',
  });

  const userTask = manager.enqueue({
    type: 'generic',
    handler: 'agent.system-code-review',
    resource: 'remote-llm',
    source: 'user',
    priority: 'high',
    username: 'fixture',
    input: { agentId: 'system-code-review' },
    metadata: { producer: 'robot-autonomy-controller' },
  });

  const unrelatedScheduledAutonomy = manager.enqueue({
    type: 'reflect',
    handler: 'agent.reflector',
    resource: 'local-llm',
    source: 'autonomy',
    priority: 'low',
    username: 'fixture',
    input: { agentId: 'reflector', triggeredBy: 'trigger-manager' },
    metadata: { producer: 'trigger-manager' },
  });

  // Independent operations spawned by robot-autonomy-controller remain false under isRobotAutonomyWorkItem
  assert.equal(isRobotAutonomyWorkItem(controllerAssessment), true);
  assert.equal(isRobotAutonomyWorkItem(leasedCodeReview), false);
  assert.equal(isRobotAutonomyWorkItem(queuedTrainOfThought), false);
  assert.equal(isRobotAutonomyWorkItem(controllerDesire), false);

  await controller.setMode('reactive', 'fixture');

  assert.equal(controller.mode, 'reactive');
  assert.deepEqual(appliedModes, ['reactive']);
  assert.equal(loadActiveOperatorConfig().autonomyMode, 'reactive');

  assert.equal(manager.getTask(controllerAssessment.id)?.state, 'cancelled');
  assert.equal(
    manager.getTask(controllerAssessment.id)?.cancellationReason,
    'Robot Operator disabled by Active Operator reactive mode',
  );

  const cancelledLeased = manager.getTask(leasedCodeReview.id);
  assert.ok(cancelledLeased?.cancellationRequestedAt, 'Leased controller-spawned task must receive immediate cancellation request');
  assert.equal(cancelledLeased?.cancellationReason, 'Robot Operator disabled by Active Operator reactive mode');

  assert.equal(manager.getTask(queuedTrainOfThought.id)?.state, 'cancelled');
  assert.equal(
    manager.getTask(queuedTrainOfThought.id)?.cancellationReason,
    'Robot Operator disabled by Active Operator reactive mode',
  );

  assert.equal(manager.getTask(controllerDesire.id)?.state, 'cancelled');
  assert.equal(
    manager.getTask(controllerDesire.id)?.cancellationReason,
    'Robot Operator disabled by Active Operator reactive mode',
  );

  assert.equal(manager.getTask(userTask.id)?.state, 'queued');
  assert.equal(manager.getTask(unrelatedScheduledAutonomy.id)?.state, 'queued');

  fs.writeFileSync(path.join(root, 'logs/run/active-operator-config.json'), JSON.stringify({ autonomyMode: 'full', semiAssessmentMinutes: 5 }));
  const status = controller.getStatus();
  assert.equal(status.mode, 'full', 'external config updates immediately reflect in ModeController status');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(appliedModes, ['reactive', 'full'], 'external config updates synchronize QueueSystem/TriggerManager mode');
});

test('reactive downshift cancels active autonomous durable executions and requests cancellation on leased environment commands while preserving user commands', async () => {
  const { registerProfileStorageConfigGetter } = await import('../path-builder.js');
  const { openExecutionStore } = await import('../durable-execution/storage.js');
  const { pendingEnvironmentCancellations } = await import('../environment-interface/store.js');
  registerProfileStorageConfigGetter(username => ({ path: path.join(root, 'profiles', username), type: 'internal' }));

  const owner = 'ainekio-owner';
  const sessionId = 'ainekio-01';
  fs.mkdirSync(path.join(root, 'profiles', owner), { recursive: true });
  const manager = realQueue.getQueueManager();
  const controller = new ModeController();
  await controller.setMode('semi', owner);

  const store = openExecutionStore(owner);
  let autonomousExecId = '';
  let humanExecId = '';
  try {
    const autoDef = {
      graphId: 'Environment Mode',
      graphHash: 'auto-fixture',
      runtimeVersion: 'fixture',
      checkpointSchemaVersion: 1,
      nodeVersions: { embodied_tool_dispatch: '1' },
    };
    const autoRecord = store.enter(owner, autoDef, 'auto-walk-exec', {
      graph: { name: 'Environment Mode', cognitiveMode: 'environment' },
      context: {
        username: owner,
        cognitiveMode: 'environment',
        origin: 'autonomy',
        robotOperatorContext: {
          stimulusAgent: 'robot-autonomy-controller',
          robotObserver: {
            cycleId: 'cycle-1',
            step: 1,
            triggerSource: 'autonomy',
            requestedBy: 'robot-autonomy-controller',
            graph: 'environment',
          },
        },
      },
    });
    autonomousExecId = autoRecord.executionId;
    const autoLease = store.claim(autonomousExecId, autoDef);
    store.settle(autoLease, 'waiting', 'physical_result');
    store.release(autoLease);

    const humanRecord = store.enter(owner, autoDef, 'human-wave-exec', {
      graph: { name: 'Environment Mode', cognitiveMode: 'environment' },
      context: {
        username: owner,
        cognitiveMode: 'environment',
        origin: 'human',
        userMessage: 'Wave hello',
      },
    });
    humanExecId = humanRecord.executionId;
    const humanLease = store.claim(humanExecId, autoDef);
    store.settle(humanLease, 'waiting', 'physical_result');
    store.release(humanLease);
  } finally {
    store.close();
  }

  // Simulate an active leased continuous walk owned by the autonomous execution with source='environment'.
  const autoWalkCommand = manager.enqueue({
    type: 'environment_command',
    handler: 'environment.command',
    resource: `environment:${sessionId}`,
    source: 'environment',
    priority: 'normal',
    username: owner,
    cognitiveMode: 'environment',
    input: {
      id: 'walk-action-1',
      type: 'move',
      direction: 'forward',
      continuous: true,
      durationMs: 0,
      sessionId,
      locomotionGoal: { kind: 'distance', direction: 'forward', metres: 2 },
    },
    durable: {
      executionId: autonomousExecId,
      effectId: 'eff-walk-1',
      recovery: 'reconcile',
    },
    metadata: { producer: 'environment-interface', sessionId },
  });
  assert.ok(manager.claim(autoWalkCommand.id, `environment-adapter:${sessionId}`));

  // Simulate human-initiated Reactive commands (both queued on the same body and
  // leased on another body session) that must survive downshift to Reactive.
  const humanQueuedCommand = manager.enqueue({
    type: 'environment_command',
    handler: 'environment.command',
    resource: `environment:${sessionId}`,
    source: 'user',
    priority: 'high',
    username: owner,
    cognitiveMode: 'environment',
    input: {
      id: 'wave-action-queued',
      type: 'requestMotion',
      description: 'Wave hello',
      sessionId,
    },
    durable: {
      executionId: humanExecId,
      effectId: 'eff-wave-queued',
      recovery: 'reconcile',
    },
    metadata: { producer: 'environment-interface', sessionId },
  });

  const otherSessionId = 'ainekio-02';
  const humanLeasedCommand = manager.enqueue({
    type: 'environment_command',
    handler: 'environment.command',
    resource: `environment:${otherSessionId}`,
    source: 'user',
    priority: 'high',
    username: owner,
    cognitiveMode: 'environment',
    input: {
      id: 'wave-action-1',
      type: 'requestMotion',
      description: 'Wave hello',
      sessionId: otherSessionId,
    },
    durable: {
      executionId: humanExecId,
      effectId: 'eff-wave-1',
      recovery: 'reconcile',
    },
    metadata: { producer: 'environment-interface', sessionId: otherSessionId },
  });
  assert.ok(manager.claim(humanLeasedCommand.id, `environment-adapter:${otherSessionId}`));

  await controller.setMode('reactive', owner);

  const reopened = openExecutionStore(owner);
  try {
    assert.equal(reopened.get(autonomousExecId).status, 'cancelled', 'Autonomous durable execution must be cancelled on Reactive downshift');
    assert.equal(reopened.get(humanExecId).status, 'waiting', 'Human durable execution must remain active on Reactive downshift');
  } finally {
    reopened.close();
  }

  const walkTask = manager.getTask(autoWalkCommand.id);
  assert.ok(walkTask?.cancellationRequestedAt, 'Leased autonomous environment_command must receive cancellation request');
  assert.equal(walkTask?.cancellationReason, 'Active Operator switched to Reactive mode');
  const pendingCancels = pendingEnvironmentCancellations(sessionId);
  assert.equal(pendingCancels.some(item => item.actionId === 'walk-action-1'), true, 'Bridge stream must receive environment.cancel for the autonomous walk');

  const humanQueuedTask = manager.getTask(humanQueuedCommand.id);
  assert.equal(humanQueuedTask?.cancellationRequestedAt, undefined, 'Queued human-initiated Reactive command must not be cancelled');
  assert.equal(humanQueuedTask?.state, 'queued');

  const humanLeasedTask = manager.getTask(humanLeasedCommand.id);
  assert.equal(humanLeasedTask?.cancellationRequestedAt, undefined, 'Leased human-initiated Reactive command must not be cancelled');
  assert.equal(humanLeasedTask?.state, 'leased');
});

test('H3 & Owner Decision #1: ModeController removes dead start/stop/reset methods and refreshes modeUpdatedAt on boot for both semi and full', async () => {
  const controller = new ModeController();
  assert.equal('start' in controller, false, 'Dead start() method must be removed');
  assert.equal('stop' in controller, false, 'Dead stop() method must be removed');
  assert.equal('reset' in controller, false, 'Dead reset() method must be removed');

  for (const mode of ['semi', 'full'] as const) {
    const staleTimestamp = '2025-01-01T00:00:00.000Z';
    fs.writeFileSync(
      path.join(root, 'logs/run/active-operator-config.json'),
      JSON.stringify({ autonomyMode: mode, semiAssessmentMinutes: 5, modeUpdatedAt: staleTimestamp }),
    );
    await controller.applyConfiguredMode('fixture');
    const refreshed = loadActiveOperatorConfig();
    assert.equal(refreshed.autonomyMode, mode);
    assert.ok(
      refreshed.modeUpdatedAt && Date.parse(refreshed.modeUpdatedAt) > Date.parse(staleTimestamp),
      `applyConfiguredMode must refresh activation baseline on boot for ${mode}`,
    );
  }
});
