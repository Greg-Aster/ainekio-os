import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-work-lifecycle-'));
process.env.METAHUMAN_ROOT = root;
globalThis.fetch = async () => { throw new Error('Network is forbidden in work lifecycle tests'); };
const { setAuditEnabled } = await import('../audit.js');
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
    const { createUser, getUserByUsername } = await import('../users.js');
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

test('chat-work-handler buffers split-chunk SSE error frames and enforces authoritative live user resolution', async () => {
  const { spawnSync } = await import('node:child_process');
  const chatRoot = fs.mkdtempSync(path.join(root, 'chat-handler-'));
  const handlerUrl = JSON.stringify(new URL('./chat-work-handler.ts', import.meta.url).href);
  const personaChatUrl = JSON.stringify(new URL('../api/handlers/persona-chat.ts', import.meta.url).href);
  const usersUrl = JSON.stringify(new URL('../users.ts', import.meta.url).href);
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
        let capturedRequest = null;
        mock.module(${personaChatUrl}, {
          namedExports: {
            handlePersonaChat: async (req) => {
              capturedRequest = req;
              async function* splitErrorStream() {
                yield 'data: {"type":"token","data":{"text":"hi"}}\\n\\n';
                yield 'data: {"type":"er';
                yield 'ror","data":{"message":"Split SSE failure"}}\\n\\n';
              }
              return { status: 200, stream: splitErrorStream() };
            },
          },
        });
        const { executeChatWork } = await import(${handlerUrl});
        const ctx = { signal: new AbortController().signal, emit: () => {}, enqueue: () => { throw new Error('unused'); } };

        // 1. Missing user must be rejected
        await assert.rejects(
          () => executeChatWork('persona', { id: 't1', handler: 'chat.persona', username: 'ghost', input: {} }, ctx),
          /Chat work user does not exist: ghost/,
        );

        // 2. Mismatched metadata.requestUser.username must be rejected
        await assert.rejects(
          () => executeChatWork('persona', {
            id: 't2', handler: 'chat.persona', username: 'live-chat-user',
            input: {}, metadata: { requestUser: { username: 'other-user', role: 'owner' } },
          }, ctx),
          /requestUser mismatch/,
        );

        // 3. Split-chunk SSE error is detected and live user id/role override spoofed metadata.requestUser.role
        await assert.rejects(
          () => executeChatWork('persona', {
            id: 't3', handler: 'chat.persona', username: 'live-chat-user',
            input: { personaChat: { message: 'hello' } },
            metadata: { requestUser: { username: 'live-chat-user', userId: 'forged', role: 'owner' } },
          }, ctx),
          /Split SSE failure/,
        );
        assert.equal(capturedRequest.user.userId, liveUser.id);
        assert.equal(capturedRequest.user.role, 'standard');
        console.log('CHAT_HANDLER_OK');
      `,
    ], { env: { ...process.env, METAHUMAN_ROOT: chatRoot }, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    assert.match(child.stdout, /CHAT_HANDLER_OK/);
  } finally {
    fs.rmSync(chatRoot, { recursive: true, force: true });
  }
});
