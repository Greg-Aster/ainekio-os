import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import type { GraphExecutionState } from '../graph/graph-executor.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-controller-yield-'));
process.env.METAHUMAN_ROOT = root;
fs.mkdirSync(path.join(root, 'etc'));
fs.writeFileSync(path.join(root, 'etc', 'agents.json'), JSON.stringify({
  agents: { 'robot-autonomy-controller': { enabled: true } },
}));
const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);
const username = 'controller-fixture';
let capturedContext: any
let returnedState: GraphExecutionState = { status: 'waiting', nodes: new Map(), startTime: Date.now() };
const runtime = await import('../graph/graph-runtime.js');
mock.module('../graph/graph-runtime.js', { namedExports: { ...runtime, runGraph: async (options: any) => { capturedContext = options.context; return returnedState } } });
const users = await import('../auth/users.js');
mock.module('../auth/users.js', { namedExports: { ...users,
  getUserByUsername: () => ({ id: username, username, role: 'owner' }) } });
const streaming = await import('../graph/graph-streaming.js');
mock.module('../graph/graph-streaming.js', { namedExports: { ...streaming,
  loadGraphForMode: async () => ({ graph: {}, source: 'fixture' }) } });
const { executeRobotAutonomyTriggerWork } = await import('../active-operator/robot-autonomy-trigger-handler.js');

test('Controller preserves a yielded execution before its decision node runs', async () => {
  returnedState = { ...returnedState, status: 'waiting', error: undefined,
    executionId: 'controller-awaiting-camera', nodes: new Map() };
  const result = await executeRobotAutonomyTriggerWork({
    id: 'fixture-controller-wait', username, handler: 'workflow.robot-autonomy-controller', source: 'user',
    input: { agentId: 'robot-autonomy-controller' },
  } as never, { signal: new AbortController().signal } as never);
  assert.equal(result.executionId, 'controller-awaiting-camera');
  assert.equal(result.executionStatus, 'waiting');
  assert.equal('decision' in result, false);
  assert.equal('dispatch' in result, false);
});


test('Controller reports failures cleanly and completes without legacy parser requirements', async () => {
  const invoke = () => executeRobotAutonomyTriggerWork({
    id: 'fixture-controller-terminal', username, handler: 'workflow.robot-autonomy-controller', source: 'user',
    input: { agentId: 'robot-autonomy-controller' },
  } as never, { signal: new AbortController().signal } as never);
  returnedState = { ...returnedState, status: 'failed', error: new Error('Camera read failed') };
  await assert.rejects(invoke, /Camera read failed/);
  returnedState = { ...returnedState, status: 'completed', error: undefined, executionId: 'controller-done', nodes: new Map() };
  const completed = await invoke();
  assert.equal(completed.graphExecuted, true);
  assert.equal(completed.executionStatus, 'completed');
  assert.equal(completed.agentId, 'robot-autonomy-controller');
});

test('Retired robot-status and robot-goal-review workflows are rejected', async () => {
  for (const retired of ['robot-status', 'robot-goal-review'] as const) {
    await assert.rejects(
      () => executeRobotAutonomyTriggerWork({
        id: `${retired}-fixture`, username, source: 'user', handler: `workflow.${retired}`,
        input: { agentId: retired, sessionId: 'body-fixture' },
      } as never, { signal: new AbortController().signal } as never),
      /Unsupported robot autonomy workflow/,
    );
  }
});

test.after(() => { mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); });
