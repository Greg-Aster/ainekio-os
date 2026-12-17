import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { TriggerManagerConfig } from './trigger-manager.js';
import { UnifiedQueueManager } from './unified-queue-manager.js';
import { eventBus } from '../infrastructure/event-bus/client.js';

const sleepRuntimeFile = path.join(os.tmpdir(), `metahuman-work-coordinator-sleep-${randomUUID()}.json`);
process.env.MH_SLEEP_RUNTIME_FILE = sleepRuntimeFile;
process.on('exit', () => fs.rmSync(sleepRuntimeFile, { force: true }));

const [{ ExecutionEngine }, { SLEEP_WORKFLOW_STAGES }, { TriggerManager }, { registerDomainWorkHandlers }] = await Promise.all([
  import('./execution-engine.js'),
  import('./sleep-workflow.js'),
  import('./trigger-manager.js'),
  import('../coordinator/register-domain-handlers.js'),
]);
registerDomainWorkHandlers();

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for coordinator state');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const triggerConfig: TriggerManagerConfig = {
  version: '1',
  revision: 1,
  globalSettings: { pauseAll: false, timezone: 'UTC' },
  agents: {
    reflector: {
      id: 'reflector',
      enabled: true,
      type: 'activity',
      lifecycle: 'scheduled-work',
      handler: 'agent.reflector',
      priority: 'low',
      allowedModes: ['semi', 'full'],
      startupPolicy: 'skip',
      inactivityThreshold: 1,
      probability: 1,
      maxRetries: 1,
    },
  },
};

function input(overrides: Record<string, unknown> = {}) {
  return {
    type: 'generic' as const,
    handler: 'test.echo',
    resource: 'local-llm',
    source: 'system' as const,
    input: {},
    username: 'owner',
    ...overrides,
  };
}

{
  const manager = new UnifiedQueueManager();
  const engine = new ExecutionEngine({}, manager);
  assert.equal(engine.hasHandler('vector.append-event'), true, 'vector indexing must have a coordinator-owned executor');
  assert.equal(engine.hasHandler('agency.desire-checkin'), true, 'long-running desire check-ins must have a coordinator-owned executor');
}

{
  const manager = new UnifiedQueueManager();
  const background = manager.enqueue(input({ priority: 'background', resource: 'local-llm' }));
  const critical = manager.enqueue(input({ priority: 'critical', resource: 'vector-index' }));

  assert.equal(manager.getNextExecutable()?.id, critical.id, 'selection must be global priority-first');
  assert.notEqual(background.id, critical.id);
}

{
  const manager = new UnifiedQueueManager();
  manager.enqueue(input({ priority: 'critical', notBefore: new Date(Date.now() + 60_000).toISOString() }));
  const runnable = manager.enqueue(input({ priority: 'normal' }));

  assert.equal(manager.getNextExecutable()?.id, runnable.id, 'not-before work must not block runnable work');
}

{
  const manager = new UnifiedQueueManager();
  const expired = manager.enqueue(input({ deadline: new Date(Date.now() - 1_000).toISOString() }));

  assert.equal(manager.getNextExecutable(), null);
  assert.equal(manager.getTask(expired.id)?.state, 'expired');
}

{
  const manager = new UnifiedQueueManager();
  const first = manager.enqueue(input({ idempotencyKey: 'timer:reflector:2026-07-14T12' }));
  const duplicate = manager.enqueue(input({ idempotencyKey: 'timer:reflector:2026-07-14T12' }));

  assert.equal(duplicate.id, first.id, 'active idempotency keys must return the existing work item');
  assert.equal(manager.getAllTasks().length, 1);

  manager.claim(first.id);
  manager.complete(first.id, true, { completed: true });
  const nextCycle = manager.enqueue(input({ idempotencyKey: 'timer:reflector:2026-07-14T12' }));
  assert.notEqual(nextCycle.id, first.id, 'a terminal item must release its idempotency key for the next cycle');
}

{
  const manager = new UnifiedQueueManager();
  const queued = manager.enqueue(input());
  const leased = manager.claim(queued.id);

  assert.equal(leased?.state, 'leased');
  assert.equal(manager.cancel(queued.id, 'operator stop')?.state, 'leased', 'running work remains visible until its executor acknowledges cancellation');
  assert.ok(manager.getTask(queued.id)?.cancellationRequestedAt);

  manager.acknowledgeCancellation(queued.id);
  assert.equal(manager.getTask(queued.id)?.state, 'cancelled');
}

{
  const manager = new UnifiedQueueManager({ historyLimit: 2 });
  for (let index = 0; index < 3; index += 1) {
    const task = manager.enqueue(input({ idempotencyKey: `history:${index}` }));
    manager.claim(task.id);
    manager.complete(task.id, true, { index });
  }

  assert.equal(manager.getHistory().length, 2, 'terminal history must be bounded');
  assert.equal(manager.getHistory()[0]?.result?.index, 2);
}

{
  const beforeRestart = new UnifiedQueueManager({ historyLimit: 3 });
  for (let index = 0; index < 3; index += 1) {
    const task = beforeRestart.enqueue(input({ idempotencyKey: `restore-history:${index}` }));
    beforeRestart.claim(task.id);
    beforeRestart.complete(task.id, true, { index });
  }
  const expected = beforeRestart.getHistory().map(task => task.id);
  const persisted = beforeRestart.exportState();
  for (const task of persisted.history || []) {
    const index = Number(task.result?.index ?? 0);
    task.completedAt = new Date(Date.UTC(2020, 0, 1, 0, 0, index)).toISOString();
  }
  persisted.history?.reverse();

  const afterRestart = new UnifiedQueueManager({ historyLimit: 3 });
  afterRestart.importState(persisted);
  assert.deepEqual(
    afterRestart.getHistory().map(task => task.id),
    expected,
    'terminal history must remain newest-first after persistence restore',
  );

  const newest = afterRestart.enqueue(input({ idempotencyKey: 'restore-history:newest' }));
  afterRestart.claim(newest.id);
  afterRestart.complete(newest.id, true, { index: 3 });
  assert.deepEqual(
    afterRestart.getHistory().map(task => task.result?.index),
    [3, 2, 1],
    'new terminal work must evict the oldest restored receipt',
  );
}

{
  const beforeRestart = new UnifiedQueueManager();
  const task = beforeRestart.enqueue(input({ maxAttempts: 2 }));
  beforeRestart.claim(task.id);

  const afterRestart = new UnifiedQueueManager();
  afterRestart.importState(beforeRestart.exportState());

  const restored = afterRestart.getTask(task.id);
  assert.equal(restored?.state, 'queued', 'interrupted leased work must be reconciled on restart');
  assert.equal(restored?.attempt, 1);
}

{
  for (const error of ['Temporary transport failure', { code: 'transport_failure', message: 'Temporary transport failure', retryable: true }]) {
    const manager = new UnifiedQueueManager();
    const task = manager.enqueue(input({ resource: 'io', maxAttempts: 2 }));
    assert.ok(manager.claim(task.id));
    assert.equal(manager.requeue(task, error), true);
    assert.equal(task.state, 'queued');
    assert.equal(task.error?.retryable, true, 'queued retries must retain their retryable error contract');
    assert.ok(manager.claim(task.id));
    assert.equal(manager.requeue(task, error), false);
    assert.equal(task.state, 'failed');
    assert.equal(task.error?.retryable, false, 'exhausted attempts must have a terminal error contract');
  }
}

{
  const manager = new UnifiedQueueManager();
  const task = manager.enqueue(input({
    type: 'user_message',
    source: 'user',
    maxAttempts: 9,
  }));
  manager.claim(task.id);
  assert.equal(task.maxAttempts, 1, 'interactive user messages must be admitted for one attempt');
  task.maxAttempts = 9;

  assert.equal(
    manager.requeue(task, { code: 'chat_failed', message: 'chat failed', retryable: true }),
    false,
    'a failed interactive chat turn must not be retried',
  );
  assert.equal(task.maxAttempts, 1, 'interactive user messages must execute once');
  assert.equal(manager.getTask(task.id)?.state, 'failed');
}

{
  const beforeRestart = new UnifiedQueueManager();
  const stale = beforeRestart.enqueue(input({ source: 'timer' }));
  const userMessage = beforeRestart.enqueue(input({
    type: 'user_message',
    source: 'user',
    priority: 'critical',
  }));
  const state = beforeRestart.exportState();
  for (const task of state.items || []) {
    task.createdAt = new Date(Date.now() - 60_000).toISOString();
  }

  const afterRestart = new UnifiedQueueManager();
  afterRestart.configure({
    enabled: true,
    lanes: {
      'local-llm': { id: 'local-llm', maxConcurrent: 1 },
      'vector-index': { id: 'vector-index', maxConcurrent: 1 },
      'remote-llm': { id: 'remote-llm', maxConcurrent: 1 },
    },
    execution: { staleTaskTimeoutMs: 1_000 },
  });
  afterRestart.importState(state);

  assert.equal(afterRestart.getTask(stale.id)?.state, 'expired', 'stale non-user work must not return to the live queue');
  assert.equal(afterRestart.getTask(stale.id)?.error?.code, 'stale_recovery_task');
  assert.equal(afterRestart.getTask(userMessage.id)?.state, 'queued', 'queued user work must survive recovery');
}

{
  const manager = new UnifiedQueueManager();
  const engine = new ExecutionEngine({ wakeFallbackMs: 250 }, manager);
  engine.registerHandler('test.echo', async task => ({ echoed: task.input.value }));
  engine.start();

  manager.enqueue(input({ priority: 'critical', handler: 'missing.handler' }));
  const runnable = manager.enqueue(input({ priority: 'normal', input: { value: 42 } }));
  await waitFor(() => manager.getTask(runnable.id)?.state === 'completed');

  assert.equal(manager.getTask(runnable.id)?.result?.echoed, 42, 'an unavailable handler must not block compatible work');
  await engine.stop();
}

{
  const manager = new UnifiedQueueManager();
  const engine = new ExecutionEngine({ wakeFallbackMs: 250 }, manager);
  engine.registerHandler('test.blocking', async (_task, context) => {
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(new DOMException('cancelled', 'AbortError'));
      context.signal.addEventListener('abort', abort, { once: true });
      setTimeout(resolve, 5_000).unref?.();
    });
    return {};
  });
  engine.start();

  const task = manager.enqueue(input({ handler: 'test.blocking' }));
  await waitFor(() => manager.getTask(task.id)?.state === 'leased');
  manager.cancel(task.id, 'test stop');
  await waitFor(() => manager.getTask(task.id)?.state === 'cancelled');

  assert.equal(manager.getTask(task.id)?.cancellationReason, 'test stop');
  await engine.stop();
}

{
  const manager = new UnifiedQueueManager();
  const engine = new ExecutionEngine({ wakeFallbackMs: 250 }, manager);
  engine.registerHandler('test.blocking', async (_task, context) => {
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(new DOMException('cancelled', 'AbortError'));
      context.signal.addEventListener('abort', abort, { once: true });
      setTimeout(resolve, 5_000).unref?.();
    });
    return {};
  });
  engine.registerHandler('test.echo', async task => ({ echoed: task.input.value }));
  engine.start();

  const background = manager.enqueue(input({
    handler: 'test.blocking',
    priority: 'high',
    source: 'timer',
  }));
  await waitFor(() => manager.getTask(background.id)?.state === 'leased');
  const userMessage = manager.enqueue(input({
    type: 'user_message',
    handler: 'test.echo',
    priority: 'critical',
    source: 'user',
    input: { value: 42 },
  }));

  await waitFor(() => manager.getTask(background.id)?.state === 'cancelled');
  await waitFor(() => manager.getTask(userMessage.id)?.state === 'completed');
  assert.match(
    manager.getTask(background.id)?.cancellationReason || '',
    /Preempted by critical user message/,
    'critical user work must preempt lower-priority background work in the same resource',
  );
  assert.equal(manager.getTask(userMessage.id)?.result?.echoed, 42);
  await engine.stop();
}

{
  const manager = new UnifiedQueueManager();
  const triggers = new TriggerManager(manager, triggerConfig, {
    getActiveUser: () => ({ userId: 'fixture-owner', username: 'fixture', role: 'owner' }),
  });

  assert.deepEqual(triggers.evaluateActivityTriggers(Date.now() + 2_000), [], 'reactive mode must not admit proactive work');
  triggers.start();
  assert.deepEqual(triggers.evaluateActivityTriggers(Date.now() + 2_000), [], 'a running clock must remain suppressed in reactive mode');
  assert.equal(triggers.getSnapshot().triggers[0]?.lastSuppressionReason, 'mode:reactive');
  triggers.setAutonomyMode('semi');
  const admitted = triggers.evaluateActivityTriggers(Date.now() + 2_000);
  const duplicate = triggers.evaluateActivityTriggers(Date.now() + 2_000);
  const task = manager.getTask(admitted[0]);

  assert.equal(admitted.length, 1);
  assert.deepEqual(duplicate, [], 'one inactivity event may be admitted only once');
  assert.equal(task?.handler, 'agent.reflector', 'timer work must preserve exact handler identity');
  assert.equal(task?.source, 'timer');
  assert.equal(task?.priority, 'background');
  assert.equal(manager.isPaused(), false, 'proactive admission must not pause user work');
  triggers.stop();
}

{
  const manager = new UnifiedQueueManager();
  const engine = new ExecutionEngine({ wakeFallbackMs: 250 }, manager);
  for (const stage of SLEEP_WORKFLOW_STAGES) {
    engine.registerHandler(stage.handler, async () => ({ stage: stage.id }));
  }
  engine.start();

  const parent = manager.enqueue({
    type: 'sleep_workflow',
    handler: 'workflow.sleep',
    resource: 'local-llm',
    source: 'user',
    priority: 'normal',
    username: 'owner',
    input: { force: true },
    maxAttempts: 1,
  });
  await waitFor(() => manager.getTask(parent.id)?.state === 'completed');
  await waitFor(() => manager.getHistory().filter(task => task.parentTaskId === parent.id).length === SLEEP_WORKFLOW_STAGES.length);
  const children = manager.getHistory().filter(task => task.parentTaskId === parent.id);
  assert.deepEqual(children.map(task => task.handler).reverse(), SLEEP_WORKFLOW_STAGES.map(stage => stage.handler));
  assert.equal(children.every(task => task.state === 'completed'), true);
  await engine.stop();
}

{
  const manager = new UnifiedQueueManager();
  let recoveryFinished = false;
  let releaseRecovery!: () => void;
  const recovery = new Promise<void>(resolve => { releaseRecovery = resolve; });
  const engine = new ExecutionEngine({ maintain: async dispatchReady => {
    dispatchReady();
    await recovery;
    recoveryFinished = true;
  } }, manager);
  engine.registerHandler('test.echo', async () => {
    assert.equal(recoveryFinished, false, 'Ready work must run before unrelated recovery completes');
    return { replied: true };
  });
  const task = manager.enqueue(input({ resource: 'environment-conversation' }));
  engine.start();
  try {
    await waitFor(() => manager.getTask(task.id)?.state === 'completed');
    assert.deepEqual(manager.getTask(task.id)?.result, { replied: true });
  } finally {
    releaseRecovery();
    await engine.stop();
  }
}

{
  // Phase A: graph.resume shares local-llm capacity (no parallel :8080 stampedes) and respects priority,
  // while acquireInteractiveLease (chat.persona.stream) holds local-llm and precedes low-priority autonomy.
  const manager = new UnifiedQueueManager();
  const executionOrder: string[] = [];
  let concurrentOnLlm = 0;
  let maxObservedConcurrent = 0;
  let releaseFirstResume!: () => void;
  const firstResumeGate = new Promise<void>(resolve => { releaseFirstResume = resolve; });

  const engine = new ExecutionEngine({ wakeFallbackMs: 50 }, manager);
  engine.registerHandler('graph.resume', async (task) => {
    concurrentOnLlm += 1;
    maxObservedConcurrent = Math.max(maxObservedConcurrent, concurrentOnLlm);
    executionOrder.push(String(task.input.label));
    if (task.input.label === 'autonomy-resume-1') {
      await firstResumeGate;
    }
    concurrentOnLlm -= 1;
    return { resumed: task.input.label };
  });
  engine.registerHandler('test.low-autonomy', async () => {
    concurrentOnLlm += 1;
    maxObservedConcurrent = Math.max(maxObservedConcurrent, concurrentOnLlm);
    executionOrder.push('low-autonomy-agent');
    concurrentOnLlm -= 1;
    return { ok: true };
  });
  engine.start();

  try {
    const resumeAuto1 = manager.enqueue({
      type: 'generic',
      handler: 'graph.resume',
      resource: 'execution:exec-auto-1',
      priority: 'low',
      source: 'system',
      username: 'owner',
      input: { executionId: 'exec-auto-1', label: 'autonomy-resume-1' },
      maxAttempts: 1,
    });
    await waitFor(() => manager.getTask(resumeAuto1.id)?.state === 'leased');
    assert.equal(manager.getLaneStatus('local-llm').canExecute, false, 'leased graph.resume must occupy local-llm capacity');

    // Enqueue a second low-priority resume, a low-priority autonomy agent, a high-priority user resume,
    // and an interactive critical persona-chat stream lease while exec-auto-1 holds local-llm.
    const resumeAuto2 = manager.enqueue({
      type: 'generic',
      handler: 'graph.resume',
      resource: 'execution:exec-auto-2',
      priority: 'low',
      source: 'system',
      username: 'owner',
      input: { executionId: 'exec-auto-2', label: 'autonomy-resume-2' },
      maxAttempts: 1,
    });
    const lowAgent = manager.enqueue({
      type: 'generic',
      handler: 'test.low-autonomy',
      resource: 'local-llm',
      priority: 'low',
      source: 'autonomy',
      username: 'owner',
      input: {},
      maxAttempts: 1,
    });
    const resumeUser = manager.enqueue({
      type: 'generic',
      handler: 'graph.resume',
      resource: 'execution:exec-user-1',
      priority: 'high',
      source: 'system',
      username: 'owner',
      input: { executionId: 'exec-user-1', label: 'user-resume-high' },
      maxAttempts: 1,
    });

    const interactivePromise = manager.acquireInteractiveLease({
      username: 'owner',
      sessionId: 'chat-1',
      mode: 'conversation',
    });

    // Neither resumeAuto2 nor resumeUser may start in parallel while resumeAuto1 holds local-llm.
    assert.equal(manager.getTask(resumeAuto2.id)?.state, 'queued');
    assert.equal(manager.getTask(resumeUser.id)?.state, 'queued');

    releaseFirstResume();

    // Critical interactive stream lease must claim local-llm BEFORE high/low queued tasks!
    const interactiveLease = await interactivePromise;
    assert.equal(interactiveLease.task.state, 'leased');
    assert.equal(manager.getTask(resumeUser.id)?.state, 'queued', 'high-priority resume waits while critical interactive stream holds local-llm');
    assert.equal(manager.getTask(lowAgent.id)?.state, 'queued', 'low-priority autonomy waits while critical interactive stream holds local-llm');
    executionOrder.push('interactive-chat-stream');
    interactiveLease.release(true);

    await waitFor(() =>
      manager.getTask(resumeUser.id)?.state === 'completed'
      && manager.getTask(resumeAuto2.id)?.state === 'completed'
      && manager.getTask(lowAgent.id)?.state === 'completed',
    );

    assert.equal(maxObservedConcurrent, 1, 'local-llm concurrency must never exceed 1 across graph.resume and interactive chat');
    assert.deepEqual(executionOrder, [
      'autonomy-resume-1',
      'interactive-chat-stream',
      'user-resume-high',
      'autonomy-resume-2',
      'low-autonomy-agent',
    ]);
  } finally {
    await engine.stop();
  }

  // Restart recovery cancels stale interactive HTTP stream leases instead of re-queuing dead sockets.
  const preCrash = new UnifiedQueueManager();
  const orphanStream = preCrash.enqueue({
    type: 'user_message',
    handler: 'chat.persona.stream',
    priority: 'critical',
    source: 'user',
    resource: 'local-llm',
    username: 'owner',
    input: {},
  });
  const recovered = new UnifiedQueueManager();
  recovered.importState(JSON.parse(JSON.stringify(preCrash.exportState())));
  assert.equal(recovered.getTask(orphanStream.id)?.state, 'cancelled');
  assert.equal(recovered.getLaneStatus('local-llm').canExecute, true);
}

console.log('work coordinator contract passed');
eventBus.disconnect();
fs.rmSync(sleepRuntimeFile, { force: true });
delete process.env.MH_SLEEP_RUNTIME_FILE;
