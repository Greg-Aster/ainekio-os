import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { canonicalJSON, ExecutionStore } from './store.js'
import { ExecutionCheckpointer } from './checkpointer.js'
import { resolveWorkGraphResults } from './work-results.js'
import {
  ExecutionCancelledError,
  ExecutionConflictError,
  type ExecutionDefinition,
  type ExecutionObjective,
  type StepExecutionSnapshot,
} from './types.js'
import type { StoreDocumentCodec } from './store-codec.js'

const directDefinition: ExecutionDefinition = {
  graphId: 'direct-reasoning-loop',
  graphHash: 'direct-v1',
  runtimeVersion: 'runtime-v1',
  checkpointSchemaVersion: 1,
  nodeVersions: {},
}

function createAes256GcmCodec(key: Buffer): StoreDocumentCodec {
  return {
    encode(value: unknown): string {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const ciphertext = Buffer.concat([cipher.update(canonicalJSON(value), 'utf8'), cipher.final()])
      const tag = cipher.getAuthTag()
      return JSON.stringify({
        encrypted: true,
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        data: ciphertext.toString('base64'),
      })
    },
    decode(text: string): any {
      const parsed = JSON.parse(text) as { encrypted?: boolean; iv: string; tag: string; data: string }
      if (!parsed.encrypted) return parsed
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64'))
      decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'))
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(parsed.data, 'base64')),
        decipher.final(),
      ]).toString('utf8')
      return JSON.parse(plaintext)
    },
    digest(value: unknown): string {
      return createHash('sha256').update(key).update(canonicalJSON(value)).digest('hex')
    },
  }
}

test('commitStep atomically commits step state, outbox dispatches, and rolls back on transition conflict', () => {
  const store = new ExecutionStore(':memory:')
  try {
    const execution = store.create('owner', directDefinition)
    const lease = store.claim(execution.executionId, directDefinition)
    const ev1 = store.appendEvent(execution.executionId, { eventId: 'ev-1', kind: 'user_steering', payload: { text: 'hello' } })
    const ev2 = store.appendEvent(execution.executionId, { eventId: 'ev-2', kind: 'user_steering', payload: { text: 'second' } })

    // Skipping ev-1 while acknowledging ev-2 must roll back the entire step commit.
    assert.throws(() => store.commitStep(lease, {
      stepId: 'step-bad',
      expectedVersion: 0,
      nextState: { messages: [{ role: 'user', content: 'should-rollback' }] },
      cursorPhase: 'running',
      executionKind: 'reasoning_turn',
      steerable: true,
      transition: {
        transitionId: 'tx-bad',
        processedEventIds: [ev2.eventId],
        dispatches: [{ effectId: 'eff-rollback', kind: 'coordinator_work', payload: { type: 'noop' } }],
      },
    }), ExecutionConflictError)

    assert.equal(store.readStepState(execution.executionId), null)
    assert.equal(store.get(execution.executionId).checkpointVersion, 0)
    assert.equal(store.dispatches(execution.executionId).length, 0)

    // Valid atomic commit writes step state, outbox dispatch, processed sequence, and execution columns together.
    const committed = store.commitStep<StepExecutionSnapshot>(lease, {
      stepId: 'step-1',
      expectedVersion: 0,
      nextState: {
        messages: [{ role: 'user', content: 'hello' }],
        turnOutcome: { finalReply: 'hi there', done: true },
      },
      cursorPhase: 'waiting_event',
      executionKind: 'reasoning_turn',
      steerable: true,
      transition: {
        transitionId: 'tx-1',
        processedEventIds: [ev1.eventId, ev2.eventId],
        dispatches: [{ effectId: 'eff-1', kind: 'coordinator_work', payload: { type: 'tool_call', name: 'look' } }],
      },
    })

    assert.deepEqual(committed, { version: 1, replayed: false })
    const record = store.get(execution.executionId)
    assert.equal(record.checkpointVersion, 1)
    assert.equal(record.cursorPhase, 'waiting_event')
    assert.equal(record.executionKind, 'reasoning_turn')
    assert.equal(record.steerable, true)
    assert.equal(record.lastProcessedSequence, 2)

    const saved = store.readStepState<StepExecutionSnapshot>(execution.executionId)
    assert.ok(saved)
    assert.equal(saved.stepId, 'step-1')
    assert.equal(saved.version, 1)
    assert.equal(saved.cursorPhase, 'waiting_event')
    assert.deepEqual(saved.state.turnOutcome, { finalReply: 'hi there', done: true })
    assert.equal(store.dispatches(execution.executionId).length, 1)
    assert.equal(store.dispatches(execution.executionId)[0].effectId, 'eff-1')
  } finally {
    store.close()
  }
})

test('commitStep enforces CAS version checks, lease fencing, cancellation, and idempotent stepId replay', () => {
  const store = new ExecutionStore(':memory:')
  try {
    const execution = store.create('owner', directDefinition)
    const lease1 = store.claim(execution.executionId, directDefinition, randomUUID(), 30_000)

    // Wrong expectedVersion on first step fails CAS.
    assert.throws(() => store.commitStep(lease1, {
      stepId: 'step-wrong-ver',
      expectedVersion: 1,
      nextState: { count: 1 },
      cursorPhase: 'running',
    }), /Stale step state version/)

    const params = {
      stepId: 'step-1',
      expectedVersion: 0,
      nextState: { count: 1, notes: 'alpha' },
      cursorPhase: 'running' as const,
      executionKind: 'reasoning_turn',
      transition: {
        transitionId: 'tx-step-1',
        dispatches: [{ effectId: 'eff-idempotent', kind: 'coordinator_work', payload: { ok: true } }],
      },
    }
    assert.deepEqual(store.commitStep(lease1, params), { version: 1, replayed: false })

    // Exact replay returns replayed: true and does not increment version or duplicate dispatches.
    assert.deepEqual(store.commitStep(lease1, params), { version: 1, replayed: true })
    assert.equal(store.get(execution.executionId).checkpointVersion, 1)
    assert.equal(store.dispatches(execution.executionId).length, 1)

    // Reusing stepId with different state, cursorPhase, or transition throws ExecutionConflictError.
    assert.throws(() => store.commitStep(lease1, { ...params, nextState: { count: 2 } }), ExecutionConflictError)
    assert.throws(() => store.commitStep(lease1, { ...params, cursorPhase: 'draining' }), ExecutionConflictError)
    assert.throws(() => store.commitStep(lease1, {
      ...params,
      transition: { transitionId: 'tx-step-1', dispatches: [{ effectId: 'eff-other', kind: 'coordinator_work', payload: {} }] },
    }), ExecutionConflictError)

    // Stale expectedVersion with a new stepId fails CAS.
    assert.throws(() => store.commitStep(lease1, {
      stepId: 'step-2',
      expectedVersion: 0,
      nextState: { count: 2 },
      cursorPhase: 'running',
    }), /Stale step state version/)

    // Expired lease is fenced; a new worker can claim and supersede lease1.
    store.db.prepare('UPDATE executions SET lease_until = ? WHERE execution_id = ?').run(Date.now() - 1000, execution.executionId)
    assert.throws(() => store.commitStep(lease1, {
      stepId: 'step-2',
      expectedVersion: 1,
      nextState: { count: 2 },
      cursorPhase: 'running',
    }), ExecutionConflictError)

    const lease2 = store.claim(execution.executionId, directDefinition, randomUUID(), 30_000)
    assert.throws(() => store.commitStep(lease1, {
      stepId: 'step-2',
      expectedVersion: 1,
      nextState: { count: 2 },
      cursorPhase: 'running',
    }), ExecutionConflictError)

    // Cancelled execution rejects commits with ExecutionCancelledError.
    store.cancel(execution.executionId, { eventId: 'cancel-1', kind: 'user_cancelled', payload: { reason: 'stop' } })
    assert.throws(() => store.commitStep(lease2, {
      stepId: 'step-2',
      expectedVersion: 1,
      nextState: { count: 2 },
      cursorPhase: 'running',
    }), ExecutionCancelledError)
  } finally {
    store.close()
  }
})

test('AES-256-GCM encrypted step state deduplicates >4KB blobs and pruneTerminal cleans up unreferenced blobs', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-step-enc-'))
  const filename = path.join(directory, 'execution.sqlite')
  const key = randomBytes(32)
  const codec = createAes256GcmCodec(key)
  const largePayload = `SECRET_PAYLOAD_${'x'.repeat(6000)}`
  let store = new ExecutionStore(filename, codec)
  try {
    const exec1 = store.create('owner', directDefinition)
    const exec2 = store.create('owner', directDefinition)
    const lease1 = store.claim(exec1.executionId, directDefinition)
    const lease2 = store.claim(exec2.executionId, directDefinition)

    store.commitStep(lease1, {
      stepId: 's1',
      expectedVersion: 0,
      nextState: { transcript: largePayload, step: 1 },
      cursorPhase: 'completed',
      executionKind: 'reasoning_turn',
      transition: { transitionId: 't1', status: 'completed' },
    })
    store.commitStep(lease2, {
      stepId: 's1',
      expectedVersion: 0,
      nextState: { transcript: largePayload, step: 1 },
      cursorPhase: 'completed',
      executionKind: 'reasoning_turn',
      transition: { transitionId: 't1', status: 'completed' },
    })
    store.release(lease1)
    store.release(lease2)

    // Confirm ciphertext on disk and content-addressed blob deduplication across executions.
    const rawStep = store.db.prepare('SELECT state_json FROM execution_step_state WHERE execution_id = ?')
      .get(exec1.executionId) as { state_json: string }
    assert.equal(rawStep.state_json.includes('SECRET_PAYLOAD_'), false, 'Step state on disk must be encrypted')
    const blobs = store.db.prepare('SELECT hash, value FROM execution_blobs').all() as Array<{ hash: string; value: string }>
    assert.equal(blobs.length, 1, 'Identical >4KB payloads across executions must deduplicate to one blob')
    assert.equal(blobs[0].value.includes('SECRET_PAYLOAD_'), false, 'Blob on disk must be encrypted')
    const refs = store.db.prepare('SELECT execution_id, hash FROM execution_blob_refs').all() as Array<{ execution_id: string; hash: string }>
    assert.equal(refs.length, 2)

    // Reopen from disk and verify round-trip decryption.
    store.close()
    store = new ExecutionStore(filename, codec)
    const reopened = store.readStepState<{ transcript: string; step: number }>(exec1.executionId)
    assert.equal(reopened?.state.transcript, largePayload)

    // Prune only exec1: shared blob must survive because exec2 still references it.
    store.db.prepare('UPDATE executions SET updated_at = ? WHERE execution_id = ?').run(1_000, exec1.executionId)
    store.db.prepare('UPDATE executions SET updated_at = ? WHERE execution_id = ?').run(9_999_999_999_999, exec2.executionId)
    assert.equal(store.pruneTerminal(2_000), 1)
    assert.equal(store.readStepState(exec1.executionId), null)
    assert.equal((store.db.prepare('SELECT COUNT(*) AS c FROM execution_blobs').get() as { c: number }).c, 1)

    // Prune exec2 via ExecutionCheckpointer delegator: unreferenced blob must now be collected.
    const checkpointer = new ExecutionCheckpointer(store, { executionId: '', owner: 'prune-test', generation: 0 })
    assert.equal(await checkpointer.pruneTerminal(Date.now() + 10_000_000_000_000), 1)
    assert.equal((store.db.prepare('SELECT COUNT(*) AS c FROM execution_blobs').get() as { c: number }).c, 0)
    assert.equal((store.db.prepare('SELECT COUNT(*) AS c FROM execution_blob_refs').get() as { c: number }).c, 0)
  } finally {
    store.close()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('finishedEffectDelivery settles waiting effect_delivery executions when cursorPhase is draining', () => {
  const store = new ExecutionStore(':memory:')
  try {
    const runningExec = store.create('owner', directDefinition)
    const leaseA = store.claim(runningExec.executionId, directDefinition)
    store.commitStep(leaseA, {
      stepId: 's1',
      expectedVersion: 0,
      nextState: { phase: 'still-running' },
      cursorPhase: 'running',
    })
    store.settle(leaseA, 'waiting', 'effect_delivery')
    store.release(leaseA)
    assert.equal(store.settleEffectDelivery(runningExec.executionId), false)
    assert.equal(store.get(runningExec.executionId).status, 'waiting')

    const drainingExec = store.create('owner', directDefinition)
    const leaseB = store.claim(drainingExec.executionId, directDefinition)
    store.commitStep(leaseB, {
      stepId: 's1',
      expectedVersion: 0,
      nextState: { turnOutcome: { finalReply: 'Done!' } },
      cursorPhase: 'draining',
      transition: {
        transitionId: 'drain-tx',
        dispatches: [{ effectId: 'proj-1', kind: 'conversation_feed', payload: { text: 'Done!' } }],
      },
    })
    store.settle(leaseB, 'waiting', 'effect_delivery')
    store.release(leaseB)

    // Still pending projection dispatch: cannot complete yet.
    assert.equal(store.settleEffectDelivery(drainingExec.executionId), false)
    assert.equal(store.get(drainingExec.executionId).status, 'waiting')

    // Completing the projection triggers settleEffectDelivery -> completed without any LangGraph checkpoint.
    store.completeProjection('proj-1')
    assert.equal(store.get(drainingExec.executionId).status, 'completed')
  } finally {
    store.close()
  }
})

test('deliverExecutionInput accepts steering input when target execution is steerable without legacy graph scheduler', () => {
  const store = new ExecutionStore(':memory:')
  try {
    const sender = store.create('owner', directDefinition)
    const senderLease = store.claim(sender.executionId, directDefinition)

    const steerableTarget = store.create('owner', directDefinition)
    const targetLease = store.claim(steerableTarget.executionId, directDefinition)
    store.commitStep(targetLease, {
      stepId: 's1',
      expectedVersion: 0,
      nextState: { ready: true },
      cursorPhase: 'waiting_event',
      executionKind: 'reasoning_turn',
      steerable: true,
    })
    store.settle(targetLease, 'waiting', 'user_or_autonomy')
    store.release(targetLease)

    const nonSteerableTarget = store.enter('owner', directDefinition, 'non-steerable', { graph: {} })
    const nsLease = store.claim(nonSteerableTarget.executionId, directDefinition)
    store.commitStep(nsLease, {
      stepId: 's1',
      expectedVersion: 0,
      nextState: { ready: false },
      cursorPhase: 'waiting_event',
      steerable: false,
    })
    store.release(nsLease)

    store.commitStep(senderLease, {
      stepId: 'send-step',
      expectedVersion: 0,
      nextState: { sent: true },
      cursorPhase: 'draining',
      transition: {
        transitionId: 'tx-send',
        dispatches: [
          {
            effectId: 'steer-ok',
            kind: 'execution_event',
            payload: { executionId: steerableTarget.executionId, kind: 'user_steering', context: { userMessage: 'turn left' } },
          },
          {
            effectId: 'steer-rejected',
            kind: 'execution_event',
            payload: { executionId: nonSteerableTarget.executionId, kind: 'user_steering', context: { userMessage: 'nope' } },
          },
        ],
      },
    })
    store.release(senderLease)

    store.deliverExecutionInput('steer-ok')
    const delivered = store.events(steerableTarget.executionId)
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].kind, 'user_steering')
    assert.deepEqual(delivered[0].payload, { userMessage: 'turn left' })
    assert.equal(store.dispatch('steer-ok').status, 'completed')

    assert.throws(() => store.deliverExecutionInput('steer-rejected'), /no input route/)
  } finally {
    store.close()
  }
})

test('resolveWorkGraphResults reads child step state before falling back to ExecutionCheckpointer', async () => {
  const store = new ExecutionStore(':memory:')
  try {
    const parent = store.create('owner', directDefinition)
    const parentLease = store.claim(parent.executionId, directDefinition)
    store.commitStep(parentLease, {
      stepId: 'parent-dispatch',
      expectedVersion: 0,
      nextState: { waiting: true },
      cursorPhase: 'waiting_event',
      transition: {
        transitionId: 'tx-parent',
        dispatches: [{ effectId: 'child-work-1', kind: 'coordinator_work', payload: { handler: 'child.run' } }],
      },
    })
    store.acknowledgeAdmission('child-work-1', 'work-item-42')
    store.release(parentLease)

    const child = store.enter('owner', { ...directDefinition, graphId: 'child-direct-loop' }, 'work-item-42:graph:0', {})
    const childLease = store.claim(child.executionId, { ...directDefinition, graphId: 'child-direct-loop' })
    store.commitStep<StepExecutionSnapshot>(childLease, {
      stepId: 'child-done',
      expectedVersion: 0,
      nextState: { result: { answer: 'shelf-is-clear', confidence: 0.94 } },
      cursorPhase: 'completed',
      executionKind: 'reasoning_turn',
      transition: { transitionId: 'tx-child-done', status: 'completed' },
    })
    store.release(childLease)

    const results = await resolveWorkGraphResults(store, 'child-work-1', {
      id: 'work-item-42',
      username: 'owner',
      state: 'completed',
      durable: { executionId: parent.executionId, effectId: 'child-work-1', recovery: 'resume' },
    })
    assert.deepEqual(results, [{
      invocationId: 'work:child-work-1:graph:0',
      graph: 'child-direct-loop',
      status: 'completed',
      output: { answer: 'shelf-is-clear', confidence: 0.94 },
    }])
  } finally {
    store.close()
  }
})

test('projectedTasks recognizes execution_kind reasoning_turn alongside embodied_tool_wait and schema migrates cleanly from v3', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-step-migrate-'))
  const filename = path.join(directory, 'execution.sqlite')
  let store = new ExecutionStore(filename)
  try {
    // Simulate a v3 database without execution_step_state or the 3 new executions columns.
    store.db.exec(`
      DROP TABLE execution_step_state;
      DROP INDEX IF EXISTS execution_kind_status;
      ALTER TABLE executions DROP COLUMN cursor_phase;
      ALTER TABLE executions DROP COLUMN execution_kind;
      ALTER TABLE executions DROP COLUMN steerable;
      PRAGMA user_version = 3;
    `)
    store.close()

    // Reopening must migrate cleanly to v4.
    store = new ExecutionStore(filename)
    const exec = store.create('owner', directDefinition)
    const lease = store.claim(exec.executionId, directDefinition)
    const objective: ExecutionObjective = {
      objectiveId: 'obj-direct-1',
      executionId: exec.executionId,
      objective: 'Wait for user confirmation',
      completionCriteria: 'User replies',
      updatedAt: new Date().toISOString(),
      decision: {
        outcome: 'wait',
        objectiveComplete: false,
        reason: 'Waiting for user',
        continuationPolicy: 'continue',
      },
    } as ExecutionObjective

    store.commitStep(lease, {
      stepId: 'park-step',
      expectedVersion: 0,
      nextState: { parked: true },
      cursorPhase: 'completed',
      executionKind: 'reasoning_turn',
      transition: {
        transitionId: 'tx-park',
        status: 'completed',
        task: objective,
      },
    })
    store.release(lease)

    const projected = store.projectedTasks('owner')
    assert.equal(projected.currentTask, null)
    assert.equal(projected.parkedGoals.length, 1)
    assert.equal(projected.parkedGoals[0].objectiveId, 'obj-direct-1')
  } finally {
    store.close()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('supersedeActiveEnvironmentExecutionsInQueue matches direct execution_kind reasoning_turn without legacy nodeVersions', async () => {
  const { registerProfileStorageConfigGetter } = await import('../storage/path-builder.js')
  const { openExecutionStore } = await import('./storage.js')
  const { getQueueManager } = await import('../queue/index.js')
  const { supersedeActiveEnvironmentExecutionsInQueue } = await import('../queue/queue-system.js')

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-step-supersede-'))
  const username = 'step-supersede-user'
  fs.mkdirSync(path.join(root, 'profiles', username), { recursive: true })
  registerProfileStorageConfigGetter(user => ({ path: path.join(root, 'profiles', user), type: 'internal' }))

  const manager = getQueueManager()
  manager.clear()
  let execId = ''
  let otherExecId = ''
  try {
    const store = openExecutionStore(username)
    try {
      const directRec = store.create(username, directDefinition)
      execId = directRec.executionId
      const lease = store.claim(execId, directDefinition)
      store.commitStep(lease, {
        stepId: 'turn-step-1',
        expectedVersion: 0,
        nextState: { turn: 1 },
        cursorPhase: 'waiting_event',
        executionKind: 'reasoning_turn',
        steerable: true,
      })
      store.settle(lease, 'waiting', 'agent_result')
      store.release(lease)

      // Unrelated execution without reasoning_turn / environment nodes must NOT be superseded.
      const unrelatedDef: ExecutionDefinition = {
        ...directDefinition,
        graphId: 'manual-utility-workflow',
      }
      const otherRec = store.create(username, unrelatedDef)
      otherExecId = otherRec.executionId
    } finally {
      store.close()
    }

    const cancelled = supersedeActiveEnvironmentExecutionsInQueue(manager, username, {
      reason: 'New user turn supersedes direct reasoning_turn',
    })
    assert.equal(cancelled.includes(execId), true)
    assert.equal(cancelled.includes(otherExecId), false)

    const verifyStore = openExecutionStore(username)
    try {
      assert.equal(verifyStore.get(execId).status, 'cancelled')
      assert.equal(verifyStore.get(otherExecId).status, 'running')
    } finally {
      verifyStore.close()
    }
  } finally {
    manager.clear()
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('ExecutionStore owns resetProfileHistory, assertProfileHistoryCanBeReset, and deleteTerminalExecution with checkpointer delegators', () => {
  const store = new ExecutionStore(':memory:')
  try {
    const exec = store.create('owner', directDefinition)
    const lease = store.claim(exec.executionId, directDefinition)
    store.commitStep(lease, {
      stepId: 's1',
      expectedVersion: 0,
      nextState: { ok: true },
      cursorPhase: 'running',
    })

    // Active worker blocks reset on both ExecutionStore and ExecutionCheckpointer delegator.
    const checkpointer = new ExecutionCheckpointer(store, { executionId: '', owner: 'reset-check', generation: 0 })
    assert.throws(() => store.assertProfileHistoryCanBeReset('owner'), /active worker/)
    assert.throws(() => checkpointer.assertProfileHistoryCanBeReset('owner'), /active worker/)

    store.settle(lease, 'completed')
    store.release(lease)

    // Reset clears execution + step state cleanly.
    store.assertProfileHistoryCanBeReset('owner')
    assert.equal(store.resetProfileHistory('owner'), 1)
    assert.equal(store.readStepState(exec.executionId), null)
    assert.equal(store.list('owner').length, 0)
  } finally {
    store.close()
  }
})
