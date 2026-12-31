import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-queue-terminal-event-'));
process.env.METAHUMAN_ROOT = root;
fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
fs.mkdirSync(path.join(root, 'logs/run/queue'), { recursive: true });
fs.copyFileSync(new URL('../../../../etc/agents.json', import.meta.url), path.join(root, 'etc/agents.json'));
fs.writeFileSync(path.join(root, 'logs/run/queue/service-token'), 'fixture-service-token\n', { mode: 0o600 });

const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);
const { beginAuthenticatedRuntime } = await import('../auth/sessions.js');
beginAuthenticatedRuntime();

const { QueueSystem, getQueueManager, resetQueueManager } = await import('../queue/index.js');

after(() => {
  mock.restoreAll();
  eventBus.disconnect();
  resetQueueManager();
  fs.rmSync(root, { recursive: true, force: true });
});

test('C3: QueueSystem emits non-sensitive queue.task_terminal on completed, failed, cancelled, and expired transitions only', async () => {
  const emitted: Array<{ source: string; event: string; data: Record<string, unknown> }> = [];
  const emitSpy = mock.method(eventBus, 'emit', (source: string, event: string, data: Record<string, unknown>) => {
    emitted.push({ source, event, data });
  });

  const system = new QueueSystem();
  const manager = getQueueManager();

  try {
    // 1. Completed controller task
    const completed = manager.enqueue({
      type: 'generic',
      handler: 'workflow.robot-autonomy-controller',
      source: 'autonomy',
      username: 'sensitive-owner-name',
      input: { secretPrompt: 'never-leak-payload' },
      metadata: { producer: 'robot-operator' },
    });
    assert.ok(manager.claim(completed.id, 'test-worker'));
    assert.equal(emitted.filter(entry => entry.event === 'queue.task_terminal').length, 0, 'Non-terminal transitions must not emit queue.task_terminal');
    manager.complete(completed.id, true, { ok: true });

    // 2. Failed task
    const failed = manager.enqueue({
      type: 'generic',
      handler: 'agent.reflector',
      source: 'autonomy',
      username: 'sensitive-owner-name',
      input: { secret: 'no' },
      metadata: { producer: 'robot-autonomy-controller' },
    });
    assert.ok(manager.claim(failed.id, 'test-worker'));
    manager.complete(failed.id, false, { code: 'ERR', message: 'boom', retryable: false });

    // 3. Cancelled task
    const cancelled = manager.enqueue({
      type: 'environment_command',
      handler: 'environment.command',
      source: 'autonomy',
      username: 'sensitive-owner-name',
      input: { secret: 'no' },
      metadata: { producer: 'robot-autonomy-controller' },
    });
    manager.cancel(cancelled.id, 'test cancel');

    // 4. Expired task
    const expired = manager.enqueue({
      type: 'generic',
      handler: 'workflow.robot-autonomy-controller',
      source: 'autonomy',
      username: 'sensitive-owner-name',
      input: { secret: 'no' },
      deadline: new Date(Date.now() - 10_000).toISOString(),
      metadata: { producer: 'robot-operator' },
    });
    assert.ok(manager.expire(expired.id));

    const terminalEvents = emitted.filter(entry => entry.event === 'queue.task_terminal');
    assert.equal(terminalEvents.length, 4);

    assert.deepEqual(terminalEvents.map(entry => ({
      source: entry.source,
      taskId: entry.data.taskId,
      eventType: entry.data.eventType,
      handler: entry.data.handler,
      type: entry.data.type,
      state: entry.data.state,
      producer: entry.data.producer,
    })), [
      {
        source: 'core',
        taskId: completed.id,
        eventType: 'task_completed',
        handler: 'workflow.robot-autonomy-controller',
        type: 'generic',
        state: 'completed',
        producer: 'robot-operator',
      },
      {
        source: 'core',
        taskId: failed.id,
        eventType: 'task_failed',
        handler: 'agent.reflector',
        type: 'generic',
        state: 'failed',
        producer: 'robot-autonomy-controller',
      },
      {
        source: 'core',
        taskId: cancelled.id,
        eventType: 'task_cancelled',
        handler: 'environment.command',
        type: 'environment_command',
        state: 'cancelled',
        producer: 'robot-autonomy-controller',
      },
      {
        source: 'core',
        taskId: expired.id,
        eventType: 'task_expired',
        handler: 'workflow.robot-autonomy-controller',
        type: 'generic',
        state: 'expired',
        producer: 'robot-operator',
      },
    ]);

    for (const entry of terminalEvents) {
      assert.equal(Object.hasOwn(entry.data, 'username'), false, 'queue.task_terminal must never emit username');
      assert.equal(Object.hasOwn(entry.data, 'input'), false, 'queue.task_terminal must never emit task input payload');
      const serialized = JSON.stringify(entry.data);
      assert.equal(serialized.includes('sensitive-owner-name'), false);
      assert.equal(serialized.includes('never-leak-payload'), false);
    }
  } finally {
    await system.stop().catch(() => {});
    emitSpy.mock.restore();
  }
});
