import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-work-lifecycle-'));
process.env.METAHUMAN_ROOT = root;
globalThis.fetch = async () => { throw new Error('Network is forbidden in work lifecycle tests'); };
const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);
const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { UnifiedQueueManager } = await import('./unified-queue-manager.js');
const { ExecutionEngine } = await import('./execution-engine.js');
after(() => fs.rmSync(root, { recursive: true, force: true }));

const input = { type: 'generic' as const, source: 'system' as const, username: 'fixture', input: {} };
async function until(predicate: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Expected work transition did not occur');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('priority, independent execution and completion advance without another admission', async () => {
  const manager = new UnifiedQueueManager();
  const engine = new ExecutionEngine({}, manager);
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  const seen: string[] = [];
  engine.registerHandler('fixture.work', async task => {
    seen.push(task.input.name);
    if (task.input.name === 'urgent') await held;
    return {};
  });
  const ordinary = manager.enqueue({ ...input, handler: 'fixture.work', resource: 'shared', priority: 'normal', input: { name: 'ordinary' } });
  manager.enqueue({ ...input, handler: 'fixture.work', resource: 'shared', priority: 'critical', input: { name: 'urgent' } });
  const parallel = manager.enqueue({ ...input, handler: 'fixture.work', resource: 'separate', priority: 'low', input: { name: 'parallel' } });
  engine.start();
  try {
    await until(() => manager.getTask(parallel.id)?.state === 'completed');
    assert.deepEqual(seen, ['urgent', 'parallel']);
    assert.equal(manager.getTask(ordinary.id)?.state, 'queued');
    finish();
    await until(() => manager.getTask(ordinary.id)?.state === 'completed');
    assert.deepEqual(seen, ['urgent', 'parallel', 'ordinary']);
  } finally { finish(); await engine.stop(); }
});

test('an unavailable executor fails once; Bridge work retains its real external owner', async () => {
  const manager = new UnifiedQueueManager();
  const engine = new ExecutionEngine({}, manager);
  const missing = manager.enqueue({ ...input, handler: 'fixture.missing', resource: 'missing', maxAttempts: 3 });
  const bridge = manager.enqueue({ ...input, handler: 'environment.visual-read', resource: 'camera', input: { sessionId: 'fixture' } });
  engine.start();
  try {
    await until(() => manager.getTask(missing.id)?.state === 'failed');
    assert.equal(manager.getTask(missing.id)?.error?.code, 'missing_work_handler');
    assert.equal(manager.getTask(missing.id)?.attempt, 0);
    assert.equal(manager.getTask(bridge.id)?.state, 'queued');
  } finally { await engine.stop(); }
});

test('cancellation remains attached to finite work until its result and releases the next job', async () => {
  const manager = new UnifiedQueueManager();
  const engine = new ExecutionEngine({}, manager);
  engine.registerHandler('fixture.cancel', async (_task, context) => {
    await new Promise<void>(resolve => context.signal.addEventListener('abort', () => resolve(), { once: true }));
    return { lateSuccess: true };
  });
  engine.registerHandler('fixture.next', async () => ({ done: true }));
  const first = manager.enqueue({ ...input, handler: 'fixture.cancel', resource: 'shared' });
  const next = manager.enqueue({ ...input, handler: 'fixture.next', resource: 'shared' });
  engine.start();
  try {
    await until(() => manager.getTask(first.id)?.state === 'leased');
    manager.cancel(first.id, 'Cancelled by fixture');
    await until(() => manager.getTask(next.id)?.state === 'completed');
    assert.equal(manager.getTask(first.id)?.state, 'cancelled');
    assert.equal(manager.getTask(first.id)?.result, undefined);
  } finally { await engine.stop(); }
});

test('ExecutionEngine.execute() catches locked-profile / receipt failures without unhandled rejection and never requeues completed work on persistence failure', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    // 1. Locked / missing durable execution store inside execute() and catch receipt delivery
    const manager = new UnifiedQueueManager();
    const errors: Error[] = [];
    const engine = new ExecutionEngine({ onError: error => errors.push(error) }, manager);
    const badDurable = manager.enqueue({
      ...input,
      handler: 'fixture.durable-fail',
      resource: 'durable-fail',
      durable: { executionId: 'nonexistent-exec', effectId: 'nonexistent-effect', recovery: 'resume' },
    });
    engine.registerHandler('fixture.durable-fail', async () => ({ ok: true }));
    engine.start();
    try {
      await until(() => manager.getTask(badDurable.id)?.state === 'failed');
      // Allow any microtasks/promises from dispatchReady to flush
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(unhandled.length, 0, 'execute() must never leak an unhandled rejection');
      assert.ok(errors.length >= 1, 'Error must be reported via onError');
    } finally {
      await engine.stop();
      engine.dispose();
    }

    // 2. Post-handler complete() persistence failure must NEVER re-queue already-completed work
    const persistManager = new UnifiedQueueManager();
    const persistErrors: Error[] = [];
    const persistEngine = new ExecutionEngine({ onError: error => persistErrors.push(error) }, persistManager);
    let runs = 0;
    persistEngine.registerHandler('fixture.once', async () => {
      runs += 1;
      return { ran: runs };
    });
    const task = persistManager.enqueue({ ...input, handler: 'fixture.once', resource: 'once', maxAttempts: 3 });
    let failComplete = true;
    persistManager.setOnQueueChange(() => {
      if (failComplete && persistManager.getTask(task.id)?.state === 'completed') {
        failComplete = false;
        throw new Error('Injected ledger write failure during complete()');
      }
    });
    persistEngine.start();
    try {
      await until(() => persistErrors.some(err => /Injected ledger write failure/.test(err.message)));
      await new Promise(resolve => setTimeout(resolve, 40));
      assert.equal(runs, 1, 'Already-completed work must never be re-queued and executed a second time');
      assert.equal(persistManager.getTask(task.id)?.state, 'leased', 'Task stays leased rather than being requeued into queued');
      assert.equal(unhandled.length, 0);
    } finally {
      await persistEngine.stop();
      persistEngine.dispose();
    }
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('ExecutionEngine.stop() aborts active handlers via shutdown signal while preserving leased state for restart recovery', async () => {
  const manager = new UnifiedQueueManager();
  const engine = new ExecutionEngine({}, manager);
  let sawAbort = false;
  engine.registerHandler('fixture.shutdown-wait', async (_task, context) => {
    await new Promise<void>((_resolve, reject) => {
      context.signal.addEventListener('abort', () => {
        sawAbort = true;
        reject(new DOMException('Shutdown abort', 'AbortError'));
      }, { once: true });
    });
    return {};
  });
  const task = manager.enqueue({ ...input, handler: 'fixture.shutdown-wait', resource: 'shutdown-lane', maxAttempts: 2 });
  engine.start();
  await until(() => manager.getTask(task.id)?.state === 'leased');
  await engine.stop();
  engine.dispose();

  assert.equal(sawAbort, true, 'stop() must abort active handlers cleanly');
  assert.equal(manager.getTask(task.id)?.state, 'leased', 'Graceful shutdown must preserve leased state rather than falsely cancelling user work');
  assert.equal(manager.getTask(task.id)?.cancellationRequestedAt, undefined);

  // Restart recovery requeues the preserved leased item cleanly.
  const restarted = new UnifiedQueueManager();
  restarted.importState(JSON.parse(JSON.stringify(manager.exportState())));
  assert.equal(restarted.getTask(task.id)?.state, 'queued');
});

test('ExecutionEngine blocks persistent services and invalid agent IDs, and sanitizes child agent env while preserving MH_TASK_PAYLOAD', async () => {
  const manager = new UnifiedQueueManager();
  const engine = new ExecutionEngine({}, manager);
  try {
    assert.equal(engine.registerAgentHandler('environment-bridge'), false);
    assert.equal(engine.registerAgentHandler('terminal'), false);
    assert.equal(engine.registerAgentHandler('robot-operator'), false);
    assert.equal(engine.registerAgentHandler('active-operator'), false);
    assert.equal(engine.registerAgentHandler('../evil'), false);
    assert.equal(engine.registerAgentHandler('reflector', 'agent.terminal'), false);
    assert.equal(engine.isAgentSourceResolvable('environment-bridge'), false);
    assert.equal(engine.isAgentSourceResolvable('../evil'), false);

    // Spawn a real finite fixture agent and inspect its child environment
    const repoRoot = path.resolve(import.meta.dirname, '../../../..');
    for (const linked of ['node_modules', 'packages']) {
      const target = path.join(root, linked);
      if (!fs.existsSync(target)) {
        fs.symlinkSync(path.join(repoRoot, linked), target, 'dir');
      }
    }
    const { createUser, getUserByUsername } = await import('../auth/users.js');
    if (!getUserByUsername('fixture')) {
      createUser('fixture', 'fixture-password', 'owner');
    }
    const agentDir = path.join(root, 'brain', 'agents', 'env-probe');
    fs.mkdirSync(agentDir, { recursive: true });
    fs.writeFileSync(path.join(agentDir, 'index.ts'), `
      console.log(JSON.stringify({
        payload: process.env.MH_TASK_PAYLOAD ?? null,
        username: process.env.MH_TRIGGER_USERNAME ?? null,
        bridgeToken: process.env.MH_ENVIRONMENT_BRIDGE_TOKEN ?? null,
        adapterToken: process.env.MH_ENVIRONMENT_ADAPTER_TOKEN ?? null,
        viewerToken: process.env.MH_TERMINAL_VIEWER_TOKEN ?? null,
        openaiKey: process.env.OPENAI_API_KEY ?? null,
      }));
    `);
    const prevEnv = {
      MH_ENVIRONMENT_BRIDGE_TOKEN: process.env.MH_ENVIRONMENT_BRIDGE_TOKEN,
      MH_ENVIRONMENT_ADAPTER_TOKEN: process.env.MH_ENVIRONMENT_ADAPTER_TOKEN,
      MH_TERMINAL_VIEWER_TOKEN: process.env.MH_TERMINAL_VIEWER_TOKEN,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    };
    process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'secret-bridge';
    process.env.MH_ENVIRONMENT_ADAPTER_TOKEN = 'secret-adapter';
    process.env.MH_TERMINAL_VIEWER_TOKEN = 'secret-viewer';
    process.env.OPENAI_API_KEY = 'sk-secret-openai';
    try {
      const task = manager.enqueue({
        ...input,
        handler: 'agent.env-probe',
        resource: 'env-probe-lane',
        input: { agentId: 'env-probe', marker: 'preserved-payload' },
      });
      engine.start();
      await until(() => ['completed', 'failed'].includes(manager.getTask(task.id)?.state ?? ''), 10_000);
      const finished = manager.getTask(task.id)!;
      assert.equal(finished.state, 'completed', finished.error?.message);
      const observed = JSON.parse(String(finished.result?.stdout ?? '').trim());
      assert.deepEqual(JSON.parse(observed.payload), { agentId: 'env-probe', marker: 'preserved-payload' });
      assert.equal(observed.username, 'fixture');
      assert.equal(observed.bridgeToken, null);
      assert.equal(observed.adapterToken, null);
      assert.equal(observed.viewerToken, null);
      assert.equal(observed.openaiKey, null);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await engine.stop();
    }
  } finally {
    engine.dispose();
  }
});

test('UnifiedQueueManager prunes idle non-base resources, rejects NaN dates, skips system failure notices, and attaches against live tasks after rollback', () => {
  const manager = new UnifiedQueueManager();
  assert.throws(() => manager.enqueue({ ...input, deadline: 'not-a-date' }), /Invalid work item deadline/);
  assert.throws(() => manager.enqueue({ ...input, notBefore: 'not-a-date' }), /Invalid work item notBefore/);

  // Prune dynamic non-base resources once tasks settle
  for (let i = 0; i < 20; i++) {
    const task = manager.enqueue({ ...input, handler: 'fixture.dyn', resource: `execution:dyn-${i}` });
    assert.ok(manager.claim(task.id));
    manager.complete(task.id, true, {});
  }
  const resourceKeys = [...((manager as unknown as { resources: Map<string, unknown> }).resources).keys()];
  assert.deepEqual(resourceKeys.sort(), ['local-llm', 'remote-llm', 'vector-index']);

  // System tasks must not set failureNoticePending (prevents permanent history retention leaks)
  const sysTask = manager.enqueue({ ...input, username: 'system', handler: 'fixture.sys', maxAttempts: 1 });
  assert.ok(manager.claim(sysTask.id));
  manager.complete(sysTask.id, false, 'system failure');
  assert.equal(manager.getTask(sysTask.id)?.failureNoticePending, undefined);

  // attachExecution release callback must look up the live task after an intervening rollback
  const execTask = manager.enqueue({ ...input, handler: 'fixture.attach', resource: 'attach-lane' });
  assert.ok(manager.claim(execTask.id));
  const release = manager.attachExecution(execTask.id, 'exec-live-1');
  let rejectNext = true;
  manager.setOnQueueChange(() => {
    if (rejectNext) {
      rejectNext = false;
      throw new Error('Transient commit failure');
    }
  });
  assert.throws(() => manager.wait(execTask.id, 'transient'), /Transient commit failure/);
  assert.equal(manager.getTask(execTask.id)?.activeGraphExecutionId, 'exec-live-1');
  release();
  assert.equal(manager.getTask(execTask.id)?.activeGraphExecutionId, undefined, 'Release must clear activeGraphExecutionId on the rolled-back live task');
});

test('importState runs supersedePendingDisplay in chronological createdAt order rather than priority-sorted export order', () => {
  const saved = {
    lastUpdated: new Date().toISOString(),
    items: [
      // Export order puts higher priority (newer T2) BEFORE lower priority (older T1)
      {
        id: 'newer-high',
        type: 'environment_command' as const,
        handler: 'environment.command',
        state: 'queued' as const,
        priority: 'high' as const,
        source: 'environment' as const,
        username: 'fixture',
        resource: 'environment-display:body',
        createdAt: '2026-12-01T00:00:02.000Z',
        attempt: 0,
        maxAttempts: 1,
        input: { type: 'faceExpression', sessionId: 'body', expression: 'happy', displayBackground: true },
      },
      {
        id: 'older-normal',
        type: 'environment_command' as const,
        handler: 'environment.command',
        state: 'queued' as const,
        priority: 'normal' as const,
        source: 'environment' as const,
        username: 'fixture',
        resource: 'environment-display:body',
        createdAt: '2026-12-01T00:00:01.000Z',
        attempt: 0,
        maxAttempts: 1,
        input: { type: 'faceExpression', sessionId: 'body', expression: 'thinking', displayBackground: true },
      },
    ],
    history: [],
    durableReceipts: [],
  };
  const restored = new UnifiedQueueManager();
  restored.importState(saved);
  assert.equal(restored.getTask('older-normal')?.state, 'cancelled', 'Older display expression must be superseded by newer one');
  assert.equal(restored.getTask('newer-high')?.state, 'queued', 'Newer display expression must survive importState');
});

test('executeChatTurn enforces authoritative live user resolution, deterministic turn identity, and SSE error propagation', async () => {
  const { spawnSync } = await import('node:child_process');
  const chatRoot = fs.mkdtempSync(path.join(root, 'chat-handler-'));
  const personaChatUrl = JSON.stringify(new URL('../api/handlers/persona-chat.ts', import.meta.url).href);
  const usersUrl = JSON.stringify(new URL('../auth/users.ts', import.meta.url).href);
  const graphRuntimeUrl = JSON.stringify(new URL('../graph/graph-runtime.ts', import.meta.url).href);
  const indexUrl = JSON.stringify(new URL('../index.ts', import.meta.url).href);
  try {
    const child = spawnSync(process.execPath, [
      '--experimental-test-module-mocks',
      '--import', 'tsx',
      '--input-type=module',
      '-e',
      `
        import assert from 'node:assert/strict';
        import { mock } from 'node:test';
        const { createUser } = await import(${usersUrl});
        const liveUser = createUser('live-chat-user', 'fixture-password', 'standard');
        let capturedContext = null;
        const runtime = await import(${graphRuntimeUrl});
        mock.module(${graphRuntimeUrl}, {
          namedExports: {
            ...runtime,
            runGraph: async (params) => {
              capturedContext = params.context;
              params.eventHandler?.({ type: 'progress', data: { step: 'streaming', message: 'hi' } });
              return { status: 'failed', startTime: 1, error: new Error('Direct graph failure'), nodes: new Map() };
            },
          },
        });
        const core = await import(${indexUrl});
        mock.module(${indexUrl}, {
          namedExports: {
            ...core,
            loadGraphForMode: async () => ({ graph: { name: 'fixture', nodes: [], edges: [] }, source: 'fixture' }),
            getActiveFacet: () => 'default',
          },
        });
        const { executeChatTurn } = await import(${personaChatUrl});
        const emitted = [];
        const ctx = {
          signal: new AbortController().signal,
          emit: (chunk) => emitted.push(chunk),
          enqueue: () => { throw new Error('unused'); },
        };

        // 1. Missing user must be rejected
        await assert.rejects(
          () => executeChatTurn('persona-chat', { id: 't1', handler: 'chat.persona', username: 'ghost', createdAt: '2026-12-01T00:00:00.000Z', input: { personaChat: { message: 'hello' } } }, ctx),
          /Chat work user does not exist: ghost/,
        );

        // 2. Mismatched metadata.requestUser.username must be rejected
        await assert.rejects(
          () => executeChatTurn('persona-chat', {
            id: 't2', handler: 'chat.persona', username: 'live-chat-user', createdAt: '2026-12-01T00:00:00.000Z',
            input: { personaChat: { message: 'hello' } }, metadata: { requestUser: { username: 'other-user', role: 'owner' } },
          }, ctx),
          /requestUser mismatch/,
        );

        // 3. Live user id/role override spoofed metadata.requestUser.role, deterministic idempotencyKey/timestamp are set, and graph failure emits SSE error + rejects
        await assert.rejects(
          () => executeChatTurn('persona-chat', {
            id: 't3', handler: 'chat.persona', username: 'live-chat-user', createdAt: '2026-12-01T12:34:56.000Z',
            input: { personaChat: { message: 'hello', mode: 'conversation' } },
            metadata: { requestUser: { username: 'live-chat-user', userId: 'forged', role: 'owner' } },
          }, ctx),
          /Direct graph failure/,
        );
        assert.equal(capturedContext.userId, liveUser.id);
        assert.equal(capturedContext.userRole, 'standard');
        assert.equal(capturedContext.idempotencyKey, 'chat:t3');
        assert.equal(capturedContext.memoryTimestamp, '2026-12-01T12:34:56.000Z');
        assert.ok(emitted.some(frame => frame.includes('"type":"error"') && frame.includes('Direct graph failure')));
        console.log('CHAT_HANDLER_OK');
      `,
    ], { env: { ...process.env, METAHUMAN_ROOT: chatRoot }, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    assert.match(child.stdout, /CHAT_HANDLER_OK/);
  } finally {
    fs.rmSync(chatRoot, { recursive: true, force: true });
  }
});

test('human Environment Mode conversation turn supersedes waiting Environment Mode execution and reconciles outbox/queue while inner mode preserves it', async () => {
  const { randomUUID } = await import('node:crypto');
  const { beginAuthenticatedRuntime, getAuthenticatedRuntimeId } = await import('../auth/sessions.js');
  const { createUser, getUserByUsername } = await import('../auth/users.js');
  const { openExecutionStore } = await import('../durable-execution/storage.js');
  const { executionWorkInput } = await import('../durable-execution/coordinator-outbox.js');
  const { QueueSystem } = await import('./queue-system.js');

  if (!getAuthenticatedRuntimeId()) beginAuthenticatedRuntime();
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'etc', 'queue.json'), path.join(root, 'etc', 'queue.json'));
  if (!fs.existsSync(path.join(root, 'etc', 'agents.json'))) {
    fs.copyFileSync(path.join(repoRoot, 'etc', 'agents.json'), path.join(root, 'etc', 'agents.json'));
  }

  const username = 'env-supersede-human';
  if (!getUserByUsername(username)) {
    createUser(username, 'fixture-password', 'standard');
  }

  const system = new QueueSystem();
  try {
    assert.equal(system.initialize(), true);

    const envDef = {
      graphId: 'Environment Mode',
      graphHash: 'env-supersede-hash-1',
      runtimeVersion: 'langgraph-svelteflow-1:test',
      checkpointSchemaVersion: 1,
      nodeVersions: {
        environment_event_request: 'v1',
        embodied_tool_wait: 'v1',
      },
    };
    const actionId = `act-${randomUUID()}`;
    const cmdEffectId = `eff-cmd-${randomUUID()}`;
    const unadmittedEffectId = `eff-unadmitted-${randomUUID()}`;
    const resumeEffectId = `eff-resume-${randomUUID()}`;

    const store = openExecutionStore(username);
    let executionId!: string;
    let cmdTaskId!: string;
    let resumeTaskId!: string;
    try {
      const record = store.enter(
        username,
        envDef,
        `explore-turn-${randomUUID()}`,
        {
          graph: { name: 'Environment Mode', cognitiveMode: 'environment' },
          context: {
            cognitiveMode: 'environment',
            sessionId: 'ainekio-01',
            environmentObservation: { sessionId: 'ainekio-01' },
          },
        },
      );
      executionId = record.executionId;
      const lease = store.claim(executionId, envDef);
      try {
        store.db.transaction(() => {
          store.commitTransition(executionId, 'cp-explore-1', {
            transitionId: 'tx-explore-1',
            status: 'waiting',
            dispatches: [
              {
                effectId: cmdEffectId,
                kind: 'coordinator_work',
                actionId,
                payload: {
                  type: 'environment_command',
                  handler: 'environment.command',
                  resource: 'environment:ainekio-01',
                  source: 'environment',
                  username,
                  input: { id: actionId, type: 'captureImage', sessionId: 'ainekio-01' },
                },
              },
              {
                effectId: unadmittedEffectId,
                kind: 'coordinator_work',
                payload: {
                  type: 'generic',
                  handler: 'environment.visual-read',
                  resource: 'camera',
                  source: 'environment',
                  username,
                  input: { sessionId: 'ainekio-01' },
                },
              },
              {
                effectId: resumeEffectId,
                kind: 'graph_resume',
                payload: { executionId },
              },
            ],
          });
        }).immediate();
        store.settle(lease, 'waiting', 'action_result');
      } finally {
        store.release(lease);
      }

      const cmdTask = system.queue.enqueue(executionWorkInput(store, store.dispatch(cmdEffectId)));
      store.acknowledgeAdmission(cmdEffectId, cmdTask.id);
      cmdTaskId = cmdTask.id;

      const resumeTask = system.queue.enqueue(executionWorkInput(store, store.dispatch(resumeEffectId)));
      store.acknowledgeAdmission(resumeEffectId, resumeTask.id);
      resumeTaskId = resumeTask.id;
    } finally {
      store.close();
    }

    // 1. Private inner dialogue turn must NOT supersede the active Environment Mode execution.
    const innerTask = system.enqueue({
      type: 'user_message',
      handler: 'chat.persona',
      source: 'user',
      username,
      cognitiveMode: 'environment',
      input: {
        personaChat: {
          message: 'Private internal reflection note',
          mode: 'inner',
          sessionId: 'inner-session-1',
        },
      },
    });
    assert.equal(innerTask.state, 'queued');
    {
      const verifyStore = openExecutionStore(username);
      try {
        assert.equal(verifyStore.get(executionId).status, 'waiting', 'mode: inner must preserve active Environment Mode execution');
      } finally {
        verifyStore.close();
      }
      assert.equal(system.queue.getTask(cmdTaskId)?.state, 'queued');
      assert.equal(system.queue.getTask(resumeTaskId)?.state, 'queued');
    }

    // 2. Human conversation turn in Environment Mode immediately supersedes the waiting execution and its pending work.
    const humanTask = system.enqueue({
      type: 'user_message',
      handler: 'chat.persona',
      source: 'user',
      username,
      cognitiveMode: 'environment',
      input: {
        personaChat: {
          message: 'Pause right there, Ainekio.',
          mode: 'conversation',
          sessionId: 'ainekio-01',
        },
      },
    });
    assert.equal(humanTask.state, 'queued');

    const afterStore = openExecutionStore(username);
    try {
      assert.equal(afterStore.get(executionId).status, 'cancelled', 'waiting Environment Mode execution must be cancelled');
      assert.ok(
        ['cancelled', 'completed'].includes(afterStore.dispatch(cmdEffectId).status),
        'admitted environment_command outbox effect must be settled/reconciled',
      );
      assert.ok(
        afterStore.findEvent(executionId, `work:${cmdTaskId}:not-sent`)
        || afterStore.findEvent(executionId, `work:${cmdTaskId}:undispatched`),
        'admitted environment_command must record non-dispatch confirmation event',
      );
      assert.equal(afterStore.dispatch(unadmittedEffectId).status, 'cancelled', 'unadmitted coordinator_work outbox effect must be reconciled');
      const unadmittedWorkId = afterStore.dispatch(unadmittedEffectId).workItemId;
      assert.ok(unadmittedWorkId, 'reconcileTerminatedExecutionWork must attach cancelled admission receipt');
      assert.ok(
        afterStore.findEvent(executionId, `work:${unadmittedWorkId}:undispatched`),
        'reconcileTerminatedExecutionWork must confirm undispatched event for never-started outbox work',
      );
    } finally {
      afterStore.close();
    }
    assert.equal(system.queue.getTask(cmdTaskId)?.state, 'cancelled', 'pending environment_command queue item must be cancelled');
    assert.equal(system.queue.getTask(resumeTaskId)?.state, 'cancelled', 'pending graph.resume queue item must be cancelled');
  } finally {
    await system.dispose();
  }
});

test('superseding an autonomous Environment Mode execution parks its active objective in ForegroundMind and cancels it cleanly', async () => {
  const { randomUUID } = await import('node:crypto');
  const { beginAuthenticatedRuntime, getAuthenticatedRuntimeId } = await import('../auth/sessions.js');
  const { createUser, getUserByUsername } = await import('../auth/users.js');
  const { openExecutionStore } = await import('../durable-execution/storage.js');
  const { readForegroundMindState, resetForegroundMindCache } = await import('../subconscious-governor/foreground-mind.js');
  const { QueueSystem } = await import('./queue-system.js');

  if (!getAuthenticatedRuntimeId()) beginAuthenticatedRuntime();
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'etc', 'queue.json'), path.join(root, 'etc', 'queue.json'));
  if (!fs.existsSync(path.join(root, 'etc', 'agents.json'))) {
    fs.copyFileSync(path.join(repoRoot, 'etc', 'agents.json'), path.join(root, 'etc', 'agents.json'));
  }

  const username = 'env-supersede-autonomy';
  if (!getUserByUsername(username)) {
    createUser(username, 'fixture-password', 'standard');
  }
  resetForegroundMindCache(username);

  const system = new QueueSystem();
  try {
    assert.equal(system.initialize(), true);

    const envDef = {
      graphId: 'Environment Mode',
      graphHash: 'env-autonomy-hash-1',
      runtimeVersion: 'langgraph-svelteflow-1:test',
      checkpointSchemaVersion: 1,
      nodeVersions: {
        environment_event_request: 'v1',
        embodied_tool_wait: 'v1',
      },
    };
    const objectiveId = `obj-${randomUUID()}`;
    const store = openExecutionStore(username);
    let executionId!: string;
    try {
      const record = store.enter(
        username,
        envDef,
        `autonomy-explore-${randomUUID()}`,
        {
          graph: { name: 'Environment Mode', cognitiveMode: 'environment' },
          context: {
            cognitiveMode: 'environment',
            origin: 'autonomy',
            robotOperatorContext: {
              sessionId: 'ainekio-01',
              stimulusAgent: 'robot-autonomy-controller',
              robotObserver: { triggerSource: 'autonomy' },
            },
            environmentObservation: {
              sessionId: 'ainekio-01',
              state: { body: { robotId: 'ainekio-sim-v2' } },
            },
          },
        },
      );
      executionId = record.executionId;
      const lease = store.claim(executionId, envDef);
      try {
        store.db.transaction(() => {
          store.commitTransition(executionId, 'cp-auto-1', {
            transitionId: 'tx-auto-1',
            status: 'waiting',
            task: {
              objectiveId,
              executionId,
              completionCriteria: 'Inspect the open hallway corner',
              objective: 'Explore the open hallway corner near the bookshelf',
              instruction: 'Walk toward the hallway corner and look around',
              source: 'autonomy',
              decision: {
                outcome: 'continue',
                reason: 'Exploring unexplored sector',
                objectiveComplete: false,
              },
              selectedAction: { type: 'walk', direction: 'forward' },
              actionId: 'auto-act-1',
              actionStatus: 'dispatched',
              feedback: null,
              baselineFrame: null,
              updatedAt: new Date().toISOString(),
            },
          });
        }).immediate();
        store.settle(lease, 'waiting', 'action_result');
      } finally {
        store.release(lease);
      }
    } finally {
      store.close();
    }

    const cancelled = system.supersedeActiveEnvironmentExecutions(username, {
      sessionId: 'ainekio-01',
      reason: 'Superseded by new human turn',
    });
    assert.deepEqual(cancelled, [executionId]);

    const afterStore = openExecutionStore(username);
    try {
      assert.equal(afterStore.get(executionId).status, 'cancelled');
    } finally {
      afterStore.close();
    }

    const foreground = readForegroundMindState(username);
    assert.ok(foreground.parkedObjectiveSummary, 'ForegroundMind must record the parked autonomous objective');
    assert.equal(foreground.parkedObjectiveSummary?.objectiveId, objectiveId);
    assert.equal(foreground.parkedObjectiveSummary?.executionId, executionId);
    assert.equal(
      foreground.parkedObjectiveSummary?.objective,
      'Explore the open hallway corner near the bookshelf',
    );
    assert.equal(foreground.parkedObjectiveSummary?.reason, 'Superseded by new human turn');
    assert.equal(foreground.parkedObjectiveSummary?.sessionId, 'ainekio-01');
    assert.equal(foreground.parkedObjectiveSummary?.robotId, 'ainekio-sim-v2');
  } finally {
    resetForegroundMindCache(username);
    await system.dispose();
  }
});

test('robot-microphone audio_utterance environment_observation supersedes waiting autonomous Environment Mode execution and parks its objective', async () => {
  const { randomUUID } = await import('node:crypto');
  const { beginAuthenticatedRuntime, getAuthenticatedRuntimeId } = await import('../auth/sessions.js');
  const { createUser, getUserByUsername } = await import('../auth/users.js');
  const { openExecutionStore } = await import('../durable-execution/storage.js');
  const { executionWorkInput } = await import('../durable-execution/coordinator-outbox.js');
  const { readForegroundMindState, resetForegroundMindCache } = await import('../subconscious-governor/foreground-mind.js');
  const { nodeRegistry, nodeExecutors } = await import('../nodes/index.js');
  const { defineNode } = await import('../nodes/types.js');
  const { QueueSystem } = await import('./queue-system.js');

  if (!getAuthenticatedRuntimeId()) beginAuthenticatedRuntime();
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');
  fs.mkdirSync(path.join(root, 'etc', 'cognitive-graphs'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'etc', 'queue.json'), path.join(root, 'etc', 'queue.json'));
  if (!fs.existsSync(path.join(root, 'etc', 'agents.json'))) {
    fs.copyFileSync(path.join(repoRoot, 'etc', 'agents.json'), path.join(root, 'etc', 'agents.json'));
  }

  const username = 'env-supersede-voice-obs';
  if (!getUserByUsername(username)) {
    createUser(username, 'fixture-password', 'standard');
  }
  resetForegroundMindCache(username);

  const probeGraphName = 'voice-supersede-probe';
  const probeNodeId = 'test_voice_supersede_probe_node';
  const observedStatusesDuringRun: string[] = [];
  const probeNode = defineNode({
    id: probeNodeId,
    name: probeNodeId,
    category: 'utility',
    description: 'Records superseded execution status when environment.observation graph runs',
    inputs: [],
    outputs: [{ name: 'ok', type: 'boolean' }],
    execute: async (_inputs, context) => {
      const checkStore = openExecutionStore(context.username);
      try {
        for (const rec of checkStore.list(context.username)) {
          if (rec.definition.graphId === 'Environment Mode') {
            observedStatusesDuringRun.push(rec.status);
          }
        }
      } finally {
        checkStore.close();
      }
      return { ok: true };
    },
  });
  nodeRegistry.set(probeNode.id, probeNode);
  nodeExecutors.set(probeNode.id, probeNode.execute);
  fs.writeFileSync(
    path.join(root, 'etc', 'cognitive-graphs', `${probeGraphName}-mode.json`),
    JSON.stringify({
      version: '1.0',
      format: 'svelte-flow',
      name: 'Voice Supersede Probe',
      cognitiveMode: 'environment',
      scheduler: {
        version: 1,
        activation: 'demand',
        skippedState: 'explicit',
        sideEffectOrder: 'serial-topological',
        maxLoopIterations: 5,
      },
      nodes: [{
        id: 'probe',
        type: 'genericNode',
        position: { x: 0, y: 0 },
        data: { label: 'probe', nodeType: probeNodeId, properties: {} },
      }],
      edges: [],
    }),
  );

  const seedWaitingAutonomousExecution = (system: InstanceType<typeof QueueSystem>, objective: string) => {
    const envDef = {
      graphId: 'Environment Mode',
      graphHash: `env-voice-hash-${randomUUID()}`,
      runtimeVersion: 'langgraph-svelteflow-1:test',
      checkpointSchemaVersion: 1,
      nodeVersions: {
        environment_event_request: 'v1',
        embodied_tool_wait: 'v1',
      },
    };
    const objectiveId = `obj-${randomUUID()}`;
    const resumeEffectId = `eff-resume-${randomUUID()}`;
    const store = openExecutionStore(username);
    let executionId!: string;
    let resumeTaskId!: string;
    try {
      const record = store.enter(
        username,
        envDef,
        `autonomy-explore-${randomUUID()}`,
        {
          graph: { name: 'Environment Mode', cognitiveMode: 'environment' },
          context: {
            cognitiveMode: 'environment',
            origin: 'autonomy',
            robotOperatorContext: {
              sessionId: 'ainekio-01',
              stimulusAgent: 'robot-autonomy-controller',
              robotObserver: { triggerSource: 'autonomy' },
            },
            environmentObservation: {
              sessionId: 'ainekio-01',
              state: { body: { robotId: 'ainekio-v2' } },
            },
          },
        },
      );
      executionId = record.executionId;
      const lease = store.claim(executionId, envDef);
      try {
        store.db.transaction(() => {
          store.commitTransition(executionId, `cp-auto-${randomUUID()}`, {
            transitionId: `tx-auto-${randomUUID()}`,
            status: 'waiting',
            task: {
              objectiveId,
              executionId,
              completionCriteria: 'Inspect the room',
              objective,
              instruction: objective,
              source: 'autonomy',
              decision: {
                outcome: 'continue',
                reason: 'Full Auto exploration loop',
                objectiveComplete: false,
              },
              selectedAction: { type: 'walk', direction: 'forward' },
              actionId: `act-${randomUUID()}`,
              actionStatus: 'dispatched',
              feedback: null,
              baselineFrame: null,
              updatedAt: new Date().toISOString(),
            },
            dispatches: [{
              effectId: resumeEffectId,
              kind: 'graph_resume',
              payload: { executionId },
            }],
          });
        }).immediate();
        store.settle(lease, 'waiting', 'action_result');
      } finally {
        store.release(lease);
      }
      const resumeTask = system.queue.enqueue(executionWorkInput(store, store.dispatch(resumeEffectId)));
      store.acknowledgeAdmission(resumeEffectId, resumeTask.id);
      resumeTaskId = resumeTask.id;
    } finally {
      store.close();
    }
    return { executionId, objectiveId, resumeTaskId };
  };

  const system = new QueueSystem();
  try {
    assert.equal(system.initialize(), true);

    // 1. Admission-time supersession via QueueSystem.enqueue for audio_utterance with player text.
    const first = seedWaitingAutonomousExecution(system, 'Explore toward the living room rug');
    const queuedVoiceTask = system.enqueue({
      type: 'environment_observation',
      handler: 'environment.observation',
      source: 'environment',
      username,
      cognitiveMode: 'environment',
      input: {
        graph: probeGraphName,
        observation: {
          id: `obs-mic-${randomUUID()}`,
          environmentId: 'ainekio',
          adapter: 'ainekio-gateway',
          sessionId: 'ainekio-01',
          timestamp: new Date().toISOString(),
          metadata: { perceptionEvent: 'audio_utterance' },
          text: [{
            id: `utt-${randomUUID()}`,
            source: 'player',
            text: 'Hey Ainekio, come over here.',
            timestamp: new Date().toISOString(),
            channel: 'microphone',
          }],
        },
      },
      metadata: { producer: 'environment-bridge', sessionId: 'ainekio-01' },
    });
    assert.equal(queuedVoiceTask.state, 'queued');

    {
      const verifyStore = openExecutionStore(username);
      try {
        assert.equal(verifyStore.get(first.executionId).status, 'cancelled', 'audio_utterance enqueue must cancel active autonomous execution');
      } finally {
        verifyStore.close();
      }
      assert.equal(system.queue.getTask(first.resumeTaskId)?.state, 'cancelled');
      const foreground = readForegroundMindState(username);
      assert.equal(foreground.parkedObjectiveSummary?.executionId, first.executionId);
      assert.equal(foreground.parkedObjectiveSummary?.objectiveId, first.objectiveId);
      assert.equal(foreground.parkedObjectiveSummary?.objective, 'Explore toward the living room rug');
      assert.equal(foreground.parkedObjectiveSummary?.reason, 'Superseded by newer human voice turn on robot session');
      assert.equal(foreground.parkedObjectiveSummary?.sessionId, 'ainekio-01');
      assert.equal(foreground.parkedObjectiveSummary?.robotId, 'ainekio-v2');
    }

    // 2. Execution-time supersession via ExecutionEngine environment.observation handler
    // (covers publishEnvironmentObservation -> UnifiedQueueManager.enqueue directly).
    const second = seedWaitingAutonomousExecution(system, 'Wander around the workbench');
    const directVoiceTask = system.queue.enqueue({
      type: 'environment_observation',
      handler: 'environment.observation',
      source: 'environment',
      username,
      cognitiveMode: 'environment',
      input: {
        graph: probeGraphName,
        observation: {
          id: `obs-mic-direct-${randomUUID()}`,
          environmentId: 'ainekio',
          adapter: 'ainekio-gateway',
          sessionId: 'ainekio-01',
          timestamp: new Date().toISOString(),
          metadata: { perceptionEvent: 'audio_utterance' },
          text: [{
            id: `utt-direct-${randomUUID()}`,
            source: 'player',
            text: 'Stop exploring and look at me.',
            timestamp: new Date().toISOString(),
            channel: 'microphone',
          }],
        },
      },
      metadata: { producer: 'environment-bridge', sessionId: 'ainekio-01' },
    });
    assert.ok(system.queue.claim(directVoiceTask.id));
    await (system.engine as unknown as { execute(work: typeof directVoiceTask): Promise<void> }).execute(directVoiceTask);
    assert.equal(system.queue.getTask(directVoiceTask.id)?.state, 'completed');

    {
      const verifyStore = openExecutionStore(username);
      try {
        assert.equal(verifyStore.get(second.executionId).status, 'cancelled', 'environment.observation handler must supersede active autonomous execution before running graph');
      } finally {
        verifyStore.close();
      }
      assert.equal(system.queue.getTask(second.resumeTaskId)?.state, 'cancelled');
      assert.ok(
        observedStatusesDuringRun.length > 0 && observedStatusesDuringRun.every(status => status === 'cancelled'),
        `Active Environment Mode executions must already be cancelled before voice turn graph executes (saw: ${observedStatusesDuringRun.join(', ')})`,
      );
      const foreground = readForegroundMindState(username);
      assert.equal(foreground.parkedObjectiveSummary?.executionId, second.executionId);
      assert.equal(foreground.parkedObjectiveSummary?.objectiveId, second.objectiveId);
      assert.equal(foreground.parkedObjectiveSummary?.objective, 'Wander around the workbench');
      assert.equal(foreground.parkedObjectiveSummary?.reason, 'Superseded by newer human voice turn on robot session');
    }
  } finally {
    nodeRegistry.delete(probeNode.id);
    nodeExecutors.delete(probeNode.id);
    resetForegroundMindCache(username);
    await system.dispose();
  }
});

test('non-disruptive non-human environment_observation dispatches (autonomy, wake bodyEvent, state/camera) never supersede active Environment Mode executions', async () => {
  const { randomUUID } = await import('node:crypto');
  const { beginAuthenticatedRuntime, getAuthenticatedRuntimeId } = await import('../auth/sessions.js');
  const { createUser, getUserByUsername } = await import('../auth/users.js');
  const { openExecutionStore } = await import('../durable-execution/storage.js');
  const { readForegroundMindState, resetForegroundMindCache } = await import('../subconscious-governor/foreground-mind.js');
  const { nodeRegistry, nodeExecutors } = await import('../nodes/index.js');
  const { defineNode } = await import('../nodes/types.js');
  const { QueueSystem, isHumanVoiceObservationTask, isPhysicalDisruptionBodyEventTask } = await import('./queue-system.js');

  if (!getAuthenticatedRuntimeId()) beginAuthenticatedRuntime();
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');
  fs.mkdirSync(path.join(root, 'etc', 'cognitive-graphs'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'etc', 'queue.json'), path.join(root, 'etc', 'queue.json'));
  if (!fs.existsSync(path.join(root, 'etc', 'agents.json'))) {
    fs.copyFileSync(path.join(repoRoot, 'etc', 'agents.json'), path.join(root, 'etc', 'agents.json'));
  }

  const username = 'env-preserve-nonhuman-obs';
  if (!getUserByUsername(username)) {
    createUser(username, 'fixture-password', 'standard');
  }
  resetForegroundMindCache(username);

  const noopGraphName = 'nonhuman-obs-noop';
  const noopNodeId = 'test_nonhuman_obs_noop_node';
  const noopNode = defineNode({
    id: noopNodeId,
    name: noopNodeId,
    category: 'utility',
    description: 'No-op graph node for non-human observation test',
    inputs: [],
    outputs: [{ name: 'ok', type: 'boolean' }],
    execute: async () => ({ ok: true }),
  });
  nodeRegistry.set(noopNode.id, noopNode);
  nodeExecutors.set(noopNode.id, noopNode.execute);
  fs.writeFileSync(
    path.join(root, 'etc', 'cognitive-graphs', `${noopGraphName}-mode.json`),
    JSON.stringify({
      version: '1.0',
      format: 'svelte-flow',
      name: 'Nonhuman Obs Noop',
      cognitiveMode: 'environment',
      scheduler: {
        version: 1,
        activation: 'demand',
        skippedState: 'explicit',
        sideEffectOrder: 'serial-topological',
        maxLoopIterations: 5,
      },
      nodes: [{
        id: 'noop',
        type: 'genericNode',
        position: { x: 0, y: 0 },
        data: { label: 'noop', nodeType: noopNodeId, properties: {} },
      }],
      edges: [],
    }),
  );

  const system = new QueueSystem();
  try {
    assert.equal(system.initialize(), true);

    const envDef = {
      graphId: 'Environment Mode',
      graphHash: 'env-preserve-hash-1',
      runtimeVersion: 'langgraph-svelteflow-1:test',
      checkpointSchemaVersion: 1,
      nodeVersions: {
        environment_event_request: 'v1',
        embodied_tool_wait: 'v1',
      },
    };
    const store = openExecutionStore(username);
    let executionId!: string;
    try {
      const record = store.enter(
        username,
        envDef,
        `active-explore-${randomUUID()}`,
        {
          graph: { name: 'Environment Mode', cognitiveMode: 'environment' },
          context: {
            cognitiveMode: 'environment',
            origin: 'autonomy',
            robotOperatorContext: {
              sessionId: 'ainekio-01',
              stimulusAgent: 'robot-autonomy-controller',
              robotObserver: { triggerSource: 'autonomy' },
            },
            environmentObservation: { sessionId: 'ainekio-01' },
          },
        },
      );
      executionId = record.executionId;
      const lease = store.claim(executionId, envDef);
      try {
        store.db.transaction(() => {
          store.commitTransition(executionId, 'cp-keep-1', {
            transitionId: 'tx-keep-1',
            status: 'waiting',
            task: {
              objectiveId: 'obj-keep-1',
              executionId,
              completionCriteria: 'Keep exploring',
              objective: 'Stay on current autonomous exploration',
              instruction: 'Keep exploring',
              source: 'autonomy',
              decision: { outcome: 'continue', reason: 'Active', objectiveComplete: false },
              selectedAction: { type: 'walk', direction: 'forward' },
              actionId: 'keep-act-1',
              actionStatus: 'dispatched',
              feedback: null,
              baselineFrame: null,
              updatedAt: new Date().toISOString(),
            },
          });
        }).immediate();
        store.settle(lease, 'waiting', 'action_result');
      } finally {
        store.release(lease);
      }
    } finally {
      store.close();
    }

    const nonHumanInputs = [
      // 1. Autonomous robot-autonomy-controller stimulus (source: 'autonomy')
      {
        type: 'environment_observation' as const,
        handler: 'environment.observation',
        source: 'autonomy' as const,
        username,
        cognitiveMode: 'environment' as const,
        input: {
          graph: noopGraphName,
          triggeredBy: 'robot-autonomy-controller',
          robotOperatorContext: {
            stimulusAgent: 'robot-autonomy-controller',
            robotObserver: { triggerSource: 'autonomy' },
          },
          observation: {
            id: `obs-auto-${randomUUID()}`,
            environmentId: 'ainekio',
            adapter: 'ainekio-gateway',
            sessionId: 'ainekio-01',
            timestamp: new Date().toISOString(),
            text: [{ id: 'sys-1', source: 'system', text: 'Autonomy salience tick', timestamp: new Date().toISOString() }],
          },
        },
        metadata: { producer: 'robot-autonomy-controller', sessionId: 'ainekio-01' },
      },
      // 2. Startup wake body event observation without player text
      {
        type: 'environment_observation' as const,
        handler: 'environment.observation',
        source: 'environment' as const,
        username,
        cognitiveMode: 'environment' as const,
        input: {
          graph: noopGraphName,
          observation: {
            id: `obs-body-wake-${randomUUID()}`,
            environmentId: 'ainekio',
            adapter: 'ainekio-gateway',
            sessionId: 'ainekio-01',
            timestamp: new Date().toISOString(),
            metadata: { perceptionEvent: 'body_event' },
            state: { bodyEvent: { name: 'body_event', event_id: 'wake-keep-1', robot_id: 'ainekio-v2', data: { kind: 'wake', reason: 'boot' } } },
          },
        },
        metadata: { producer: 'environment-bridge', sessionId: 'ainekio-01' },
      },
      // 3. Camera/state observation with whitespace-only player text and environment text
      {
        type: 'environment_observation' as const,
        handler: 'environment.observation',
        source: 'environment' as const,
        username,
        cognitiveMode: 'environment' as const,
        input: {
          graph: noopGraphName,
          observation: {
            id: `obs-cam-${randomUUID()}`,
            environmentId: 'ainekio',
            adapter: 'ainekio-gateway',
            sessionId: 'ainekio-01',
            timestamp: new Date().toISOString(),
            text: [
              { id: 'blank-player', source: 'player', text: '   ', timestamp: new Date().toISOString() },
              { id: 'env-note', source: 'environment', text: 'Camera frame refreshed', timestamp: new Date().toISOString() },
            ],
          },
        },
        metadata: { producer: 'environment-bridge', sessionId: 'ainekio-01' },
      },
      // 4. Autonomous dispatch that happens to carry quoted player text in observation
      {
        type: 'environment_observation' as const,
        handler: 'environment.observation',
        source: 'autonomy' as const,
        username,
        cognitiveMode: 'environment' as const,
        input: {
          graph: noopGraphName,
          triggeredBy: 'robot-autonomy-controller',
          observation: {
            id: `obs-auto-with-text-${randomUUID()}`,
            environmentId: 'ainekio',
            adapter: 'ainekio-gateway',
            sessionId: 'ainekio-01',
            timestamp: new Date().toISOString(),
            text: [{ id: 'stale-player', source: 'player', text: 'Earlier transcript', timestamp: new Date().toISOString() }],
          },
        },
      },
    ];

    for (const candidate of nonHumanInputs) {
      assert.equal(isHumanVoiceObservationTask(candidate).isHumanVoice, false);
      assert.equal(isPhysicalDisruptionBodyEventTask(candidate).isPhysicalDisruption, false);
      const task = system.enqueue(candidate);
      assert.ok(system.queue.claim(task.id));
      await (system.engine as unknown as { execute(work: typeof task): Promise<void> }).execute(task);
      assert.equal(system.queue.getTask(task.id)?.state, 'completed');
    }

    const afterStore = openExecutionStore(username);
    try {
      assert.equal(
        afterStore.get(executionId).status,
        'waiting',
        'Non-disruptive non-human observations must never supersede active Environment Mode executions',
      );
    } finally {
      afterStore.close();
    }
    const foreground = readForegroundMindState(username);
    assert.equal(
      foreground.parkedObjectiveSummary ?? null,
      null,
      'Non-disruptive non-human observations must not park the active autonomous objective in ForegroundMind',
    );
  } finally {
    nodeRegistry.delete(noopNode.id);
    nodeExecutors.delete(noopNode.id);
    resetForegroundMindCache(username);
    await system.dispose();
  }
});

test('physical disruption body events (tipped, rapid_movement, servo_stall) supersede active Environment Mode executions and park interrupted goal in ForegroundMind', async () => {
  const { randomUUID } = await import('node:crypto');
  const { beginAuthenticatedRuntime, getAuthenticatedRuntimeId } = await import('../auth/sessions.js');
  const { createUser, getUserByUsername } = await import('../auth/users.js');
  const { openExecutionStore } = await import('../durable-execution/storage.js');
  const { executionWorkInput } = await import('../durable-execution/coordinator-outbox.js');
  const { readForegroundMindState, resetForegroundMindCache } = await import('../subconscious-governor/foreground-mind.js');
  const { nodeRegistry, nodeExecutors } = await import('../nodes/index.js');
  const { defineNode } = await import('../nodes/types.js');
  const { QueueSystem, isPhysicalDisruptionBodyEventTask } = await import('./queue-system.js');

  if (!getAuthenticatedRuntimeId()) beginAuthenticatedRuntime();
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');
  fs.mkdirSync(path.join(root, 'etc', 'cognitive-graphs'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'etc', 'queue.json'), path.join(root, 'etc', 'queue.json'));
  if (!fs.existsSync(path.join(root, 'etc', 'agents.json'))) {
    fs.copyFileSync(path.join(repoRoot, 'etc', 'agents.json'), path.join(root, 'etc', 'agents.json'));
  }

  const username = 'env-supersede-disruption';
  if (!getUserByUsername(username)) {
    createUser(username, 'fixture-password', 'standard');
  }
  resetForegroundMindCache(username);

  const observedStatusesDuringRun: string[] = [];
  const probeGraphName = 'disruption-supersede-probe';
  const probeNodeId = 'test_disruption_supersede_probe_node';
  const probeNode = defineNode({
    id: probeNodeId,
    name: probeNodeId,
    category: 'utility',
    description: 'Records superseded execution status before body_event graph executes',
    inputs: [],
    outputs: [{ name: 'ok', type: 'boolean' }],
    execute: async (_inputs, context) => {
      const checkStore = openExecutionStore(context.username);
      try {
        for (const rec of checkStore.list(context.username)) {
          if (rec.definition.graphId === 'Environment Mode') {
            observedStatusesDuringRun.push(rec.status);
          }
        }
      } finally {
        checkStore.close();
      }
      return { ok: true };
    },
  });
  nodeRegistry.set(probeNode.id, probeNode);
  nodeExecutors.set(probeNode.id, probeNode.execute);
  fs.writeFileSync(
    path.join(root, 'etc', 'cognitive-graphs', `${probeGraphName}-mode.json`),
    JSON.stringify({
      version: '1.0',
      format: 'svelte-flow',
      name: 'Disruption Supersede Probe',
      cognitiveMode: 'environment',
      scheduler: {
        version: 1,
        activation: 'demand',
        skippedState: 'explicit',
        sideEffectOrder: 'serial-topological',
        maxLoopIterations: 5,
      },
      nodes: [{
        id: 'probe',
        type: 'genericNode',
        position: { x: 0, y: 0 },
        data: { label: 'probe', nodeType: probeNodeId, properties: {} },
      }],
      edges: [],
    }),
  );

  const seedActiveWalk = (system: InstanceType<typeof QueueSystem>, objective: string) => {
    const envDef = {
      graphId: 'Environment Mode',
      graphHash: `env-disruption-hash-${randomUUID()}`,
      runtimeVersion: 'langgraph-svelteflow-1:test',
      checkpointSchemaVersion: 1,
      nodeVersions: {
        environment_event_request: 'v1',
        embodied_tool_wait: 'v1',
      },
    };
    const objectiveId = `obj-${randomUUID()}`;
    const resumeEffectId = `eff-resume-${randomUUID()}`;
    const store = openExecutionStore(username);
    let executionId!: string;
    let resumeTaskId!: string;
    try {
      const record = store.enter(
        username,
        envDef,
        `walk-exec-${randomUUID()}`,
        {
          graph: { name: 'Environment Mode', cognitiveMode: 'environment' },
          context: {
            cognitiveMode: 'environment',
            origin: 'autonomy',
            robotOperatorContext: {
              sessionId: 'ainekio-01',
              stimulusAgent: 'robot-autonomy-controller',
              robotObserver: { triggerSource: 'autonomy' },
            },
            environmentObservation: {
              sessionId: 'ainekio-01',
              state: { body: { robotId: 'ainekio-v2' } },
            },
          },
        },
      );
      executionId = record.executionId;
      const lease = store.claim(executionId, envDef);
      try {
        store.db.transaction(() => {
          store.commitTransition(executionId, `cp-walk-${randomUUID()}`, {
            transitionId: `tx-walk-${randomUUID()}`,
            status: 'waiting',
            task: {
              objectiveId,
              executionId,
              completionCriteria: 'Walk to hallway',
              objective,
              instruction: objective,
              source: 'autonomy',
              decision: { outcome: 'continue', reason: 'Walking', objectiveComplete: false },
              selectedAction: { type: 'walk', direction: 'forward' },
              actionId: `act-${randomUUID()}`,
              actionStatus: 'dispatched',
              feedback: null,
              baselineFrame: null,
              updatedAt: new Date().toISOString(),
            },
            dispatches: [{
              effectId: resumeEffectId,
              kind: 'graph_resume',
              payload: { executionId },
            }],
          });
        }).immediate();
        store.settle(lease, 'waiting', 'action_result');
      } finally {
        store.release(lease);
      }
      const resumeTask = system.queue.enqueue(executionWorkInput(store, store.dispatch(resumeEffectId)));
      store.acknowledgeAdmission(resumeEffectId, resumeTask.id);
      resumeTaskId = resumeTask.id;
    } finally {
      store.close();
    }
    return { executionId, objectiveId, resumeTaskId };
  };

  const makeDisruptionTask = (kind: 'tipped' | 'rapid_movement' | 'servo_stall') => ({
    type: 'environment_observation' as const,
    handler: 'environment.observation',
    source: 'environment' as const,
    username,
    cognitiveMode: 'environment' as const,
    input: {
      graph: probeGraphName,
      observation: {
        id: `obs-${kind}-${randomUUID()}`,
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        sessionId: 'ainekio-01',
        timestamp: new Date().toISOString(),
        metadata: { perceptionEvent: 'body_event' },
        state: {
          bodyEvent: {
            name: 'body_event',
            event_id: `${kind}-ev-${randomUUID()}`,
            data: { kind },
          },
        },
      },
    },
    metadata: { producer: 'environment-bridge', sessionId: 'ainekio-01' },
  });

  const system = new QueueSystem();
  try {
    assert.equal(system.initialize(), true);

    // 1. Helper classification check
    for (const kind of ['tipped', 'rapid_movement', 'servo_stall'] as const) {
      assert.deepEqual(isPhysicalDisruptionBodyEventTask(makeDisruptionTask(kind)), {
        isPhysicalDisruption: true,
        kind,
        sessionId: 'ainekio-01',
      });
    }
    // Spoken human utterance carrying stale rapid_movement does NOT classify as physical disruption (voice turn owns it)
    const voiceWithStaleBody = {
      ...makeDisruptionTask('rapid_movement'),
      input: {
        ...makeDisruptionTask('rapid_movement').input,
        observation: {
          ...makeDisruptionTask('rapid_movement').input.observation,
          text: [{ id: 'v1', source: 'player', text: 'Stop!', timestamp: new Date().toISOString() }],
        },
      },
    };
    assert.equal(isPhysicalDisruptionBodyEventTask(voiceWithStaleBody).isPhysicalDisruption, false);

    // 2. Admission-time supersession via QueueSystem.enqueue (rapid_movement)
    const first = seedActiveWalk(system, 'Walk toward the doorway');
    const enqueuedDisruption = system.enqueue(makeDisruptionTask('rapid_movement'));
    assert.equal(enqueuedDisruption.state, 'queued');
    {
      const verifyStore = openExecutionStore(username);
      try {
        assert.equal(verifyStore.get(first.executionId).status, 'cancelled');
      } finally {
        verifyStore.close();
      }
      assert.equal(system.queue.getTask(first.resumeTaskId)?.state, 'cancelled');
      const foreground = readForegroundMindState(username);
      assert.equal(foreground.parkedObjectiveSummary?.executionId, first.executionId);
      assert.equal(foreground.parkedObjectiveSummary?.objectiveId, first.objectiveId);
      assert.equal(foreground.parkedObjectiveSummary?.objective, 'Walk toward the doorway');
      assert.equal(foreground.parkedObjectiveSummary?.reason, 'Interrupted by physical body event (rapid_movement)');
    }

    // 3. Execution-time supersession via ExecutionEngine environment.observation handler (tipped & servo_stall)
    for (const kind of ['tipped', 'servo_stall'] as const) {
      observedStatusesDuringRun.length = 0;
      const active = seedActiveWalk(system, `Explore hallway before ${kind}`);
      const directTask = system.queue.enqueue(makeDisruptionTask(kind));
      assert.ok(system.queue.claim(directTask.id));
      await (system.engine as unknown as { execute(work: typeof directTask): Promise<void> }).execute(directTask);
      assert.equal(system.queue.getTask(directTask.id)?.state, 'completed');

      const verifyStore = openExecutionStore(username);
      try {
        assert.equal(verifyStore.get(active.executionId).status, 'cancelled');
      } finally {
        verifyStore.close();
      }
      assert.equal(system.queue.getTask(active.resumeTaskId)?.state, 'cancelled');
      assert.ok(
        observedStatusesDuringRun.length > 0 && observedStatusesDuringRun.every(status => status === 'cancelled'),
        `Active Environment Mode executions must be cancelled before ${kind} body_event graph runs`,
      );
      const foreground = readForegroundMindState(username);
      assert.equal(foreground.parkedObjectiveSummary?.executionId, active.executionId);
      assert.equal(foreground.parkedObjectiveSummary?.objective, `Explore hallway before ${kind}`);
      assert.equal(foreground.parkedObjectiveSummary?.reason, `Interrupted by physical body event (${kind})`);
    }
  } finally {
    nodeRegistry.delete(probeNode.id);
    nodeExecutors.delete(probeNode.id);
    resetForegroundMindCache(username);
    await system.dispose();
  }
});

test('active human Environment Mode execution absorbs rapid_movement into its live event stream without cancellation and parks human objective on tipped/servo_stall preemption', async () => {
  const { randomUUID } = await import('node:crypto');
  const { beginAuthenticatedRuntime, getAuthenticatedRuntimeId } = await import('../auth/sessions.js');
  const { createUser, getUserByUsername } = await import('../auth/users.js');
  const { openExecutionStore } = await import('../durable-execution/storage.js');
  const { executionWorkInput } = await import('../durable-execution/coordinator-outbox.js');
  const { readForegroundMindState, resetForegroundMindCache } = await import('../subconscious-governor/foreground-mind.js');
  const { nodeRegistry, nodeExecutors } = await import('../nodes/index.js');
  const { defineNode } = await import('../nodes/types.js');
  const { QueueSystem } = await import('./queue-system.js');

  if (!getAuthenticatedRuntimeId()) beginAuthenticatedRuntime();
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');
  fs.mkdirSync(path.join(root, 'etc', 'cognitive-graphs'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'etc', 'queue.json'), path.join(root, 'etc', 'queue.json'));
  if (!fs.existsSync(path.join(root, 'etc', 'agents.json'))) {
    fs.copyFileSync(path.join(repoRoot, 'etc', 'agents.json'), path.join(root, 'etc', 'agents.json'));
  }

  const username = 'env-preserve-human-cat';
  if (!getUserByUsername(username)) {
    createUser(username, 'fixture-password', 'standard');
  }
  resetForegroundMindCache(username);

  let bodyGraphRuns = 0;
  const probeGraphName = 'human-rapid-movement-probe';
  const probeNodeId = 'test_human_rapid_movement_probe_node';
  const probeNode = defineNode({
    id: probeNodeId,
    name: probeNodeId,
    category: 'utility',
    description: 'Counts competing body_event graph executions',
    inputs: [],
    outputs: [{ name: 'ok', type: 'boolean' }],
    execute: async () => {
      bodyGraphRuns += 1;
      return { ok: true };
    },
  });
  nodeRegistry.set(probeNode.id, probeNode);
  nodeExecutors.set(probeNode.id, probeNode.execute);
  fs.writeFileSync(
    path.join(root, 'etc', 'cognitive-graphs', `${probeGraphName}-mode.json`),
    JSON.stringify({
      version: '1.0',
      format: 'svelte-flow',
      name: 'Human Rapid Movement Probe',
      cognitiveMode: 'environment',
      scheduler: {
        version: 1,
        activation: 'demand',
        skippedState: 'explicit',
        sideEffectOrder: 'serial-topological",',
        maxLoopIterations: 5,
      },
      nodes: [{
        id: 'probe',
        type: 'genericNode',
        position: { x: 0, y: 0 },
        data: { label: 'probe', nodeType: probeNodeId, properties: {} },
      }],
      edges: [],
    }).replace('"serial-topological",', '"serial-topological"'),
  );

  const seedActiveHumanTurn = (system: InstanceType<typeof QueueSystem>, userMessage: string, withTaskRow = true) => {
    const envDef = {
      graphId: 'Environment Mode',
      graphHash: `env-human-cat-hash-${randomUUID()}`,
      runtimeVersion: 'langgraph-svelteflow-1:test',
      checkpointSchemaVersion: 1,
      nodeVersions: {
        environment_event_request: 'v1',
        embodied_tool_wait: 'v1',
      },
    };
    const objectiveId = `obj-human-${randomUUID()}`;
    const resumeEffectId = `eff-human-resume-${randomUUID()}`;
    const store = openExecutionStore(username);
    let executionId!: string;
    let resumeTaskId!: string;
    try {
      const record = store.enter(
        username,
        envDef,
        `human-cat-exec-${randomUUID()}`,
        {
          graph: { name: 'Environment Mode', cognitiveMode: 'environment' },
          context: {
            cognitiveMode: 'environment',
            origin: 'human',
            userMessage,
            sessionId: 'ainekio-01',
            environmentObservation: {
              sessionId: 'ainekio-01',
              state: { body: { robotId: 'ainekio-p4-e6ebe5' } },
            },
          },
        },
        'critical',
      );
      executionId = record.executionId;
      const lease = store.claim(executionId, envDef);
      try {
        store.db.transaction(() => {
          store.commitTransition(executionId, `cp-human-${randomUUID()}`, {
            transitionId: `tx-human-${randomUUID()}`,
            status: 'waiting',
            ...(withTaskRow ? {
              task: {
                objectiveId,
                executionId,
                completionCriteria: userMessage,
                objective: userMessage,
                instruction: userMessage,
                source: 'user',
                decision: { outcome: 'continue', reason: 'Turning to prowl', objectiveComplete: false },
                selectedAction: { type: 'move', direction: 'left' },
                actionId: `act-${randomUUID()}`,
                actionStatus: 'dispatched',
                feedback: null,
                baselineFrame: null,
                updatedAt: new Date().toISOString(),
              },
            } : {}),
            dispatches: [{
              effectId: resumeEffectId,
              kind: 'graph_resume',
              payload: { executionId },
            }],
          });
        }).immediate();
        store.settle(lease, 'waiting', 'action_result');
      } finally {
        store.release(lease);
      }
      const resumeTask = system.queue.enqueue(executionWorkInput(store, store.dispatch(resumeEffectId)));
      store.acknowledgeAdmission(resumeEffectId, resumeTask.id);
      resumeTaskId = resumeTask.id;
    } finally {
      store.close();
    }
    return { executionId, objectiveId, resumeTaskId };
  };

  const makeBodyTask = (kind: 'rapid_movement' | 'tipped', eventId: string) => ({
    type: 'environment_observation' as const,
    handler: 'environment.observation',
    source: 'environment' as const,
    username,
    cognitiveMode: 'environment' as const,
    input: {
      graph: probeGraphName,
      observation: {
        id: `obs-${kind}-${randomUUID()}`,
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        sessionId: 'ainekio-01',
        timestamp: '2026-12-21T04:17:48.175Z',
        metadata: { perceptionEvent: 'body_event' },
        state: {
          bodyEvent: {
            name: 'body_event',
            event_id: eventId,
            data: { kind, rotation_dps: 190.94, tilt_degrees: 3.02 },
          },
        },
      },
    },
    metadata: { producer: 'environment-bridge', sessionId: 'ainekio-01' },
  });

  const system = new QueueSystem();
  try {
    assert.equal(system.initialize(), true);

    const catPrompt = 'please wander around pretending you are a cat and make meowing noises';
    const humanTurn = seedActiveHumanTurn(system, catPrompt, true);

    // 1. rapid_movement during active human turn -> delivered into live event stream, NOT cancelled, competing body_event graph skipped
    const rapidTask = system.enqueue(makeBodyTask('rapid_movement', 'rapid-cat-106'));
    assert.ok(system.queue.claim(rapidTask.id));
    await (system.engine as unknown as { execute(work: typeof rapidTask): Promise<void> }).execute(rapidTask);
    assert.equal(system.queue.getTask(rapidTask.id)?.state, 'completed');
    assert.equal(bodyGraphRuns, 0, 'rapid_movement absorbed by active human turn must not launch a competing reply graph');

    {
      const verifyStore = openExecutionStore(username);
      try {
        assert.equal(verifyStore.get(humanTurn.executionId).status, 'waiting', 'Active human execution must remain alive');
        const bodyEvents = verifyStore.events(humanTurn.executionId).filter(ev => ev.kind === 'body_event');
        assert.equal(bodyEvents.length, 1, 'rapid_movement must be recorded once on active human execution');
        assert.equal((bodyEvents[0]!.payload as any)?.kind, 'rapid_movement');
      } finally {
        verifyStore.close();
      }
      assert.equal(system.queue.getTask(humanTurn.resumeTaskId)?.state, 'queued', 'Human turn resume work must not be cancelled');
    }

    // 2. Hardware safety disruption (tipped) preempts active human turn AND parks human objective in ForegroundMind
    const tippedTask = system.enqueue(makeBodyTask('tipped', 'tipped-cat-1'));
    assert.equal(tippedTask.state, 'queued');
    {
      const verifyStore = openExecutionStore(username);
      try {
        assert.equal(verifyStore.get(humanTurn.executionId).status, 'cancelled');
      } finally {
        verifyStore.close();
      }
      const foreground = readForegroundMindState(username);
      assert.equal(foreground.parkedObjectiveSummary?.executionId, humanTurn.executionId);
      assert.equal(foreground.parkedObjectiveSummary?.objectiveId, humanTurn.objectiveId);
      assert.equal(foreground.parkedObjectiveSummary?.objective, catPrompt);
      assert.equal(foreground.parkedObjectiveSummary?.reason, 'Interrupted by physical body event (tipped)');
    }
  } finally {
    nodeRegistry.delete(probeNode.id);
    nodeExecutors.delete(probeNode.id);
    resetForegroundMindCache(username);
    await system.dispose();
  }
});

test('executeEnvironmentObservation drops unmatched external action receipts and empty observations without spawning a graph execution', async () => {
  const { randomUUID } = await import('node:crypto');
  const { beginAuthenticatedRuntime, getAuthenticatedRuntimeId } = await import('../auth/sessions.js');
  const { createUser, getUserByUsername } = await import('../auth/users.js');
  const { nodeRegistry, nodeExecutors } = await import('../nodes/index.js');
  const { defineNode } = await import('../nodes/types.js');
  const { executeEnvironmentObservation } = await import('./execution-engine-handlers.js');

  if (!getAuthenticatedRuntimeId()) beginAuthenticatedRuntime();
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');
  fs.mkdirSync(path.join(root, 'etc', 'cognitive-graphs'), { recursive: true });
  if (!fs.existsSync(path.join(root, 'etc', 'queue.json'))) {
    fs.copyFileSync(path.join(repoRoot, 'etc', 'queue.json'), path.join(root, 'etc', 'queue.json'));
  }
  const username = 'env-orphan-receipt-user';
  if (!getUserByUsername(username)) {
    createUser(username, 'fixture-password', 'standard');
  }

  let graphInvocations = 0;
  const probeGraphName = 'orphan-receipt-probe';
  const probeNodeId = 'test_orphan_receipt_probe_node';
  const probeNode = defineNode({
    id: probeNodeId,
    name: probeNodeId,
    category: 'utility',
    description: 'Counts graph executions for environment.observation stimulus gating',
    inputs: [],
    outputs: [{ name: 'ok', type: 'boolean' }],
    execute: async () => {
      graphInvocations += 1;
      return { ok: true };
    },
  });
  nodeRegistry.set(probeNode.id, probeNode);
  nodeExecutors.set(probeNode.id, probeNode.execute);
  fs.writeFileSync(
    path.join(root, 'etc', 'cognitive-graphs', `${probeGraphName}-mode.json`),
    JSON.stringify({
      version: '1.0',
      format: 'svelte-flow',
      name: 'Orphan Receipt Probe',
      cognitiveMode: 'environment',
      scheduler: {
        version: 1,
        activation: 'demand',
        skippedState: 'explicit',
        sideEffectOrder: 'serial-topological',
        maxLoopIterations: 5,
      },
      nodes: [{
        id: 'probe',
        type: 'genericNode',
        position: { x: 0, y: 0 },
        data: { label: 'probe', nodeType: probeNodeId, properties: {} },
      }],
      edges: [],
    }),
  );

  const manager = new UnifiedQueueManager();
  try {
    const unmatchedReceiptTask = manager.enqueue({
      type: 'environment_observation',
      handler: 'environment.observation',
      source: 'environment',
      username,
      cognitiveMode: 'environment',
      input: {
        graph: probeGraphName,
        actionContext: null,
        observation: {
          id: `obs-orphan-${randomUUID()}`,
          environmentId: 'ainekio',
          adapter: 'ainekio-gateway',
          sessionId: 'ainekio-01',
          timestamp: new Date().toISOString(),
          metadata: { actionId: 'qual-p4-hold-stop-b4fb33' },
          feedback: [{
            id: 'fb-qual-stop-b4fb33',
            timestamp: new Date().toISOString(),
            type: 'completed',
            message: 'stop',
            actionId: 'qual-p4-hold-stop-b4fb33',
          }],
        },
      },
    });
    const unmatchedRes = await executeEnvironmentObservation(
      unmatchedReceiptTask,
      new AbortController().signal,
      manager,
    );
    assert.equal(unmatchedRes.graphExecuted, false);
    assert.equal(unmatchedRes.ignoredReason, 'unmatched_action_receipt');
    assert.deepEqual(unmatchedRes.actionIds, ['qual-p4-hold-stop-b4fb33']);
    assert.equal(graphInvocations, 0, 'Unmatched external action receipt must never spawn a graph execution');

    const emptyObsTask = manager.enqueue({
      type: 'environment_observation',
      handler: 'environment.observation',
      source: 'environment',
      username,
      cognitiveMode: 'environment',
      input: {
        graph: probeGraphName,
        observation: {
          id: `obs-empty-${randomUUID()}`,
          environmentId: 'ainekio',
          adapter: 'ainekio-gateway',
          sessionId: 'ainekio-01',
          timestamp: new Date().toISOString(),
          text: [],
        },
      },
    });
    const emptyRes = await executeEnvironmentObservation(
      emptyObsTask,
      new AbortController().signal,
      manager,
    );
    assert.equal(emptyRes.graphExecuted, false);
    assert.equal(emptyRes.ignoredReason, 'empty_environment_observation');
    assert.equal(graphInvocations, 0, 'Empty environment.observation without stimulus must never spawn a graph execution');

    const wakeTask = manager.enqueue({
      type: 'environment_observation',
      handler: 'environment.observation',
      source: 'environment',
      username,
      cognitiveMode: 'environment',
      input: {
        graph: probeGraphName,
        observation: {
          id: `obs-wake-${randomUUID()}`,
          environmentId: 'ainekio',
          adapter: 'ainekio-gateway',
          sessionId: 'ainekio-01',
          timestamp: new Date().toISOString(),
          metadata: { perceptionEvent: 'body_event' },
          state: { bodyEvent: { name: 'body_event', event_id: 'wake-boot-1', data: { kind: 'wake', reason: 'boot' } } },
        },
      },
    });
    const wakeRes = await executeEnvironmentObservation(
      wakeTask,
      new AbortController().signal,
      manager,
    );
    assert.equal(wakeRes.graphExecuted, true);
    assert.equal(graphInvocations, 1, 'Genuine wake body_event observation must execute normally');
  } finally {
    nodeRegistry.delete(probeNode.id);
    nodeExecutors.delete(probeNode.id);
  }
});
