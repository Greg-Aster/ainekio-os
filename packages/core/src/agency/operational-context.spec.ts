import assert from 'node:assert/strict'
import test from 'node:test'
import { projectDesireExecutionEvidence } from './operational-context.js'
import type { ExecutionEvent, ExecutionObjective, ExecutionRecord } from '../durable-execution/types.js'

const record: ExecutionRecord = {
  executionId: 'execution-1', username: 'profile-a', status: 'waiting', waitingReason: 'receipt',
  definition: { graphId: 'Environment', graphHash: 'hash', runtimeVersion: 'v1', checkpointSchemaVersion: 1, nodeVersions: {} },
  checkpointVersion: 1, lastSequence: 2, lastProcessedSequence: 2,
  createdAt: 10, updatedAt: 30, cancelledAt: null, owner: null, ownerGeneration: 0, leaseUntil: null,
}
const event = (kind: string, payload: unknown, sequence = 1): ExecutionEvent => ({
  executionId: record.executionId, eventId: `event-${sequence}`, kind, sequence, createdAt: 20 + sequence, payload,
})

test('execution evidence retains original request separately from wrong selected program and command receipt', () => {
  const events = [event('physical_result', { action: { type: 'requestMotion', description: 'act surprised' }, feedback: { type: 'completed', message: 'done', actionId: 'command-1' } })]
  const result = projectDesireExecutionEvidence(record,
    { context: { userMessage: 'Please stretch', userMessageEntry: { role: 'user', content: 'Please stretch', timestamp: 10 } } }, null, events,
    [{ namespace: 'child-1', checkpointId: 'checkpoint-2', nodes: [['tool-wait', {
      status: 'completed', definition: { type: 'embodied_tool_wait' }, startTime: 15, endTime: 18,
      outputs: {
        taskDecision: { objective: 'React with surprise', objectiveComplete: false },
        terminalFeedback: { type: 'completed', message: 'done', actionId: 'command-1' },
        done: false,
      },
    }]] }])
  assert.equal(result.admittedInput.userMessage, 'Please stretch')
  assert.deepEqual(result.selections[0].taskDecision, { objective: 'React with surprise', objectiveComplete: false })
  assert.equal(result.status, 'waiting')
  assert.equal(result.task, null, 'absent overall objective is not synthesized from command completion')
  assert.deepEqual(result.events, events)
  assert.equal(result.selections[0].checkpointId, 'checkpoint-2')
})

test('autonomous instruction keeps its source while selections retain temporal occurrence order', () => {
  const node = (startTime: number, type: string, outputs: Record<string, unknown>) => ({
    namespace: 'child', checkpointId: `checkpoint-${startTime}`, nodes: [[`node-${startTime}`, {
      status: 'completed', definition: { type }, startTime, outputs,
    }]] as Array<[string, { status: string; definition: { type: string }; startTime: number; outputs: Record<string, unknown> }]>,
  })
  const result = projectDesireExecutionEvidence(record, { context: {} }, null, [], [
    node(40, 'embodied_tool_wait', { taskDecision: { outcome: 'wait' }, done: false }),
    node(10, 'environment_event_request', { message: 'Inspect the window', plannerDecision: { source: 'autonomy', reason: 'Glare' } }),
    node(20, 'embodied_tool_dispatch', { speechText: 'Checking the glare near the window.' }),
  ])
  assert.equal(result.admittedInput.userMessage, undefined)
  assert.equal(result.instructions[0].message, 'Inspect the window')
  assert.deepEqual(result.instructions[0].plannerDecision, { source: 'autonomy', reason: 'Glare' })
  assert.deepEqual(result.selections.map(item => item.startedAt), [20, 40])
})

test('receipt projection preserves uncertain outcomes and frame identity without image bytes', () => {
  const events = [event('physical_result', { feedback: { type: 'outcome_unknown', actionId: 'action-1' },
    frame: { id: 'frame-1', timestamp: '2026-10-15T00:00:00Z', mimeType: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,bytes' } })]
  const result = projectDesireExecutionEvidence(record, {}, null, events, [])
  const payload = result.events[0].payload as typeof events[0]['payload'] & { feedback: { type: string }; frame: Record<string, unknown> }
  assert.equal(payload.feedback.type, 'outcome_unknown')
  assert.equal(payload.frame.id, 'frame-1')
  assert.equal(payload.frame.timestamp, '2026-10-15T00:00:00Z')
  assert.equal('dataUrl' in payload.frame, false)
  assert.equal(result.events[0].eventId, 'event-1')
})

test('execution evidence strips duplicate expressionLibrary from per-execution observations while retaining capabilities', () => {
  const events = [event('observation_received', {
    environmentObservation: {
      id: 'obs-1',
      timestamp: '2026-11-25T17:00:00Z',
      capabilities: {
        movement: true,
        actions: ['move', 'speak'],
        expressionLibrary: [{ name: 'happy', label: 'Happy' }],
      },
      state: { adapterConnected: true },
    },
  })]
  const result = projectDesireExecutionEvidence(record, {}, null, events, [])
  const obs = (result.events[0].payload as any).environmentObservation
  assert.equal(obs.capabilities.movement, true)
  assert.deepEqual(obs.capabilities.actions, ['move', 'speak'])
  assert.equal('expressionLibrary' in obs.capabilities, false)

  const floodEvents = [
    event('observation_received', { environmentObservation: { id: 'obs-start', timestamp: '2026-11-25T17:00:00Z', state: { adapterConnected: true } } }, 1),
    ...Array.from({ length: 40 }, (_, idx) => event('perception_received', { sessionId: 'robot-1', locomotionMeasurement: { yaw: { available: true, degrees: idx, observedAt: '2026-11-25T17:00:01Z' } } }, idx + 2)),
    ...Array.from({ length: 40 }, (_, idx) => event('resume_result', { effectId: `eff-${idx}`, result: { done: false } }, idx + 42)),
    event('observation_received', { environmentObservation: { id: 'obs-heartbeat', timestamp: '2026-11-25T17:00:02Z', state: { adapterConnected: true } } }, 82),
    event('physical_result', { action: { type: 'move' }, feedback: { id: 'fb-1', actionId: 'a-1', type: 'completed' } }, 83),
    event('observation_received', { environmentObservation: { id: 'obs-end', timestamp: '2026-11-25T17:00:03Z', state: { adapterConnected: true } } }, 84),
  ]
  const projectedFlood = projectDesireExecutionEvidence(record, {}, null, floodEvents, [])
  assert.equal(projectedFlood.events.some(e => e.kind === 'resume_result'), false, 'internal loop wakeups must not bloat Desire evidence')
  assert.equal(projectedFlood.events.filter(e => e.kind === 'perception_received').length, 1, 'only final perception state is needed in Desire evidence')
  assert.equal(projectedFlood.events.filter(e => e.kind === 'physical_result').length, 1, 'all physical receipts remain intact')
  assert.deepEqual(
    projectedFlood.events.filter(e => e.kind === 'observation_received').map(e => e.eventId),
    ['event-1', 'event-84'],
  )

  const duplicateReceiptEvents: ExecutionEvent[] = [
    { ...event('action_accepted', { feedback: { actionId: 'ui-face-1', type: 'accepted', data: { command: 'faceExpression' } } }, 1), actionId: 'ui-face-1' },
    { ...event('physical_result', { action: { type: 'faceExpression', expression: 'confused', displayToken: 'tok-1' }, feedback: { actionId: 'ui-face-1', type: 'completed' } }, 2), actionId: 'ui-face-1' },
    { ...event('work_result', { result: { state: 'completed', result: { deliveryStatus: 'completed', feedback: { actionId: 'ui-face-1', type: 'completed' } } } }, 3) },
    { ...event('action_accepted', { feedback: { actionId: 'move-1', type: 'accepted' } }, 4), actionId: 'move-1' },
    { ...event('physical_result', { action: { type: 'move', direction: 'walk' }, feedback: { actionId: 'move-1', type: 'completed' } }, 5), actionId: 'move-1' },
    { ...event('work_result', { result: { state: 'completed', result: { deliveryStatus: 'completed', feedback: { actionId: 'move-1', type: 'completed' } } } }, 6) },
    { ...event('action_accepted', { feedback: { actionId: 'inflight-2', type: 'accepted' } }, 7), actionId: 'inflight-2' },
  ]
  const deduped = projectDesireExecutionEvidence(record, {}, null, duplicateReceiptEvents, [])
  assert.deepEqual(
    deduped.events.map(e => `${e.kind}:${e.actionId ?? ''}`),
    ['physical_result:move-1', 'action_accepted:inflight-2'],
    'superseded action_accepted/work_result wrappers and transient displayToken chrome are omitted while real receipts and in-flight actions survive',
  )
})

test('checkpoint projection retains repeated occurrences without decoding unrelated state or pending writes', async () => {
  const { ExecutionStore } = await import('../durable-execution/store.js')
  const { ExecutionCheckpointer } = await import('../durable-execution/checkpointer.js')
  const store = new ExecutionStore(':memory:')
  try {
    const execution = store.create('profile-a', record.definition)
    const lease = store.claim(execution.executionId, record.definition)
    const saver = new ExecutionCheckpointer(store, lease)
    let config: import('../durable-execution/checkpointer.js').CheckpointConfig = { configurable: { thread_id: execution.executionId } }
    const node = (startTime: number) => ({ definition: { type: 'environment_task_planner' },
      status: 'completed', startTime, endTime: startTime + 1,
      inputs: { frame: 'unrelated image'.repeat(1000) },
      outputs: { program: { steps: [{ command: `move-${startTime}` }] }, modelMessages: 'unneeded prompt'.repeat(1000) } })
    for (const [id, startTime] of [['001', 10], ['002', 10], ['003', 20]] as const) {
      config = await saver.put(config, { v: 4, id, ts: new Date().toISOString(),
        channel_values: { nodeEntries: [['task', node(startTime)], ['vision', {
          definition: { type: 'vision' }, status: 'completed', outputs: { image: 'pixels'.repeat(2000) },
        }]], contextSnapshot: { image: 'context pixels'.repeat(2000) } },
        channel_versions: {}, versions_seen: {},
      }, { source: 'loop', step: 0, parents: {} })
    }
    await saver.putWrites(config, [['pending', { image: 'pending pixels'.repeat(2000) }]], 'worker')
    const decode = store.decodeDocument.bind(store)
    const paths: Array<readonly (string | number)[]> = []
    store.decodeDocument = (value, path = []) => { paths.push(path); return decode(value, path) }
    const snapshots = await saver.completedNodeOccurrences({ environment_task_planner: ['program'] })
    assert.deepEqual(snapshots.map(snapshot => snapshot.checkpointId), ['003', '002'])
    assert.deepEqual(snapshots.map(snapshot => snapshot.nodes[0][1].outputs.program.steps[0].command), ['move-20', 'move-10'])
    assert.equal(paths.filter(path => path.at(-1) === 'program').length, 2, 'unchanged occurrence output decoded once')
    assert.ok(paths.every(path => path.length > 0 && path[2] === 'nodeEntries'))
    assert.ok(paths.every(path => !path.includes('inputs') && !path.includes('modelMessages') && !path.includes('contextSnapshot')))
  } finally { store.close() }
})

test('execution evidence omits steering ticks, captureImage, vision-read/cancel plumbing, embeddings, telemetry blobs, and silent dispatches without truncating genuine semantics', () => {
  const events: ExecutionEvent[] = [
    {
      ...event('observation_received', {
        environmentObservation: {
          id: 'obs-start',
          timestamp: '2026-12-09T10:00:00Z',
          capabilities: {
            movement: true,
            actions: ['move', 'stop'],
            expressionLibrary: [{ name: 'happy' }],
            locomotion: { maxSpeed: 1, programSteps: [{ step: 1 }] },
          },
          state: {
            adapterConnected: true,
            body: { batteryPct: 88 },
            spatialCuriosity: { sectors: [{ id: 0 }] },
            freestyleMovement: { active: false },
            gateway: { connected: true, uptimeSec: 120 },
            recognition: { faces: [] },
            perception: { objects: [] },
            activeMovementUpdates: [{ vx: 0.2 }],
            locomotionMeasurement: { yaw: { degrees: 12 } },
          },
        },
      }, 1),
      actionId: 'steer-1',
    },
    // (a) Continuous steering velocity-tick chrome + matching wrapper on same actionId
    { ...event('action_accepted', { feedback: { actionId: 'steer-1', type: 'accepted' } }, 2), actionId: 'steer-1' },
    { ...event('physical_result', { action: { type: 'move', movementUpdate: true }, feedback: { actionId: 'steer-1', type: 'acknowledged' } }, 3), eventId: 'update:steer-1:acknowledged', actionId: 'steer-1' },
    { ...event('physical_result', { action: { type: 'move' }, feedback: { actionId: 'steer-2', type: 'acknowledged', data: { movementUpdate: true } } }, 4), actionId: 'steer-2' },
    { ...event('work_result', { result: { state: 'completed', result: { action: { type: 'move', movementUpdate: true }, feedback: { actionId: 'steer-3', type: 'acknowledged' } } } }, 5), actionId: 'steer-3' },
    { ...event('work_result', { result: { state: 'completed', result: { feedback: { actionId: 'steer-4', type: 'acknowledged', data: { movementUpdate: true } } } } }, 6), actionId: 'steer-4' },
    // (b) Internal camera frame-capture chrome
    { ...event('action_accepted', { action: { type: 'captureImage' }, feedback: { actionId: 'cap-1', type: 'accepted' } }, 7), actionId: 'cap-1' },
    { ...event('physical_result', { action: { type: 'captureImage' }, feedback: { actionId: 'cap-1', type: 'completed' } }, 8), actionId: 'cap-1' },
    { ...event('work_result', { result: { state: 'completed', result: { feedback: { actionId: 'cap-2', type: 'completed', data: { command: 'captureImage' } } } } }, 9), actionId: 'cap-2' },
    // (c) Internal step-loop vision-read & lease-cleanup work_result plumbing
    event('work_result', { handler: 'environment.visual-read', result: { state: 'completed', result: { spatialCuriosity: { sectors: [1, 2] } } } }, 10),
    event('work_result', { handler: 'environment.cancel-owned-work', result: { state: 'completed', result: { cancelled: 1 } } }, 11),
    event('work_result', { result: { state: 'completed', result: { vision: { operation: 'markInspected' }, spatialCuriosity: { sectors: [1] } } } }, 12),
    event('work_result', { result: { state: 'completed', result: { vision: { operation: 'freshPerception' } } } }, 13),
    event('work_result', { result: { state: 'completed', result: { vision: { operation: 'pointRanges' } } } }, 14),
    event('work_result', { result: { state: 'completed', result: { vision: { operation: 'curiositySectors' } } } }, 15),
    // (d) Genuine semantic work_result containing raw numeric embeddings
    event('work_result', {
      handler: 'memory.search',
      result: {
        state: 'completed',
        result: {
          matches: [
            {
              id: 'mem-1',
              text: 'User asked about solar sensors',
              content: 'User asked about solar sensors',
              timestamp: '2026-12-09T09:50:00Z',
              role: 'user',
              source: 'conversation',
              score: 0.91,
              tags: ['solar', 'sensors'],
              vector: [0.12, -0.34, 0.56],
              embedding: [0.78, 0.91],
            },
          ],
          embeddings: [0.1, 0.2, 0.3],
        },
      },
    }, 16),
    // Discrete semantic move, stop, and requestMotion receipts + >24 total genuine physical_result receipts (30 total)
    { ...event('physical_result', { action: { type: 'move', direction: 'forward' }, feedback: { actionId: 'move-discrete', type: 'completed' } }, 17), actionId: 'move-discrete' },
    { ...event('physical_result', { action: { type: 'stop' }, feedback: { actionId: 'stop-discrete', type: 'completed' } }, 18), actionId: 'stop-discrete' },
    { ...event('physical_result', { action: { type: 'requestMotion', description: 'wave hello' }, feedback: { actionId: 'motion-discrete', type: 'completed' } }, 19), actionId: 'motion-discrete' },
    ...Array.from({ length: 27 }, (_, idx) => ({
      ...event('physical_result', {
        action: { type: 'move', direction: 'step', stepIndex: idx },
        feedback: { actionId: `step-${idx}`, type: 'completed' },
      }, 20 + idx),
      actionId: `step-${idx}`,
    })),
  ]

  // (f) Silent vs spoken embodied_tool_dispatch + >24 embodied_tool_wait checkpoints (30 waits + 2 spoken dispatches)
  const checkpoints = [
    {
      namespace: 'child',
      checkpointId: 'cp-silent-empty',
      nodes: [['dispatch-silent-1', {
        status: 'completed', definition: { type: 'embodied_tool_dispatch' }, startTime: 5, endTime: 6,
        outputs: { speechText: '' },
      }]] as Array<[string, any]>,
    },
    {
      namespace: 'child',
      checkpointId: 'cp-silent-ws',
      nodes: [['dispatch-silent-2', {
        status: 'completed', definition: { type: 'embodied_tool_dispatch' }, startTime: 7, endTime: 8,
        outputs: { speechText: '   ' },
      }]] as Array<[string, any]>,
    },
    {
      namespace: 'child',
      checkpointId: 'cp-silent-undef',
      nodes: [['dispatch-silent-3', {
        status: 'completed', definition: { type: 'embodied_tool_dispatch' }, startTime: 9, endTime: 10,
        outputs: {},
      }]] as Array<[string, any]>,
    },
    {
      namespace: 'child',
      checkpointId: 'cp-spoken-2',
      nodes: [['dispatch-spoken-2', {
        status: 'completed', definition: { type: 'embodied_tool_dispatch' }, startTime: 500, endTime: 501,
        outputs: { speechText: 'All done checking the room.' },
      }]] as Array<[string, any]>,
    },
    ...Array.from({ length: 30 }, (_, idx) => ({
      namespace: 'child',
      checkpointId: `cp-wait-${idx}`,
      nodes: [[`wait-${idx}`, {
        status: 'completed', definition: { type: 'embodied_tool_wait' }, startTime: 100 + idx * 10, endTime: 105 + idx * 10,
        outputs: { taskDecision: { step: idx }, done: idx === 29 },
      }]] as Array<[string, any]>,
    })),
    {
      namespace: 'child',
      checkpointId: 'cp-spoken-1',
      nodes: [['dispatch-spoken-1', {
        status: 'completed', definition: { type: 'embodied_tool_dispatch' }, startTime: 50, endTime: 51,
        outputs: { speechText: 'Starting the room check.' },
      }]] as Array<[string, any]>,
    },
  ]

  const result = projectDesireExecutionEvidence(record, {}, null, events, checkpoints)

  // Boundary observation preserved even when carrying a steering actionId, with telemetry blobs stripped
  const obsEvents = result.events.filter(e => e.kind === 'observation_received')
  assert.equal(obsEvents.length, 1)
  const obs = (obsEvents[0].payload as any).environmentObservation
  assert.equal(obs.capabilities.movement, true)
  assert.equal('expressionLibrary' in obs.capabilities, false)
  assert.equal('programSteps' in obs.capabilities.locomotion, false)
  assert.deepEqual(obs.state, { adapterConnected: true, body: { batteryPct: 88 } })

  // Zero steering ticks, captureImage, or vision-read/cancel plumbing remain (including action_accepted wrappers sharing steer-1)
  assert.equal(result.events.some(e => typeof e.eventId === 'string' && e.eventId.startsWith('update:')), false)
  assert.equal(
    result.events
      .filter(e => e.kind !== 'observation_received')
      .some(e => ['steer-1', 'steer-2', 'steer-3', 'steer-4', 'cap-1', 'cap-2'].includes(e.actionId ?? '')),
    false,
  )
  assert.equal(result.events.filter(e => e.kind === 'work_result').length, 1)

  // Retained work_result preserves all semantic fields and strips numeric embedding vectors
  const memWork = result.events.find(e => e.kind === 'work_result')!.payload as any
  assert.equal(memWork.handler, 'memory.search')
  assert.equal('embeddings' in memWork.result.result, false)
  const match = memWork.result.result.matches[0]
  assert.deepEqual(match, {
    id: 'mem-1',
    text: 'User asked about solar sensors',
    content: 'User asked about solar sensors',
    timestamp: '2026-12-09T09:50:00Z',
    role: 'user',
    source: 'conversation',
    score: 0.91,
    tags: ['solar', 'sensors'],
  })

  // ALL 30 genuine physical_result receipts (including move, stop, requestMotion, and 27 steps) retained without truncation
  const physicalResults = result.events.filter(e => e.kind === 'physical_result')
  assert.equal(physicalResults.length, 30)
  assert.ok(physicalResults.some(e => e.actionId === 'move-discrete'))
  assert.ok(physicalResults.some(e => e.actionId === 'stop-discrete'))
  assert.ok(physicalResults.some(e => e.actionId === 'motion-discrete'))
  assert.equal(physicalResults.at(-1)?.actionId, 'step-26')

  // Silent dispatches omitted; ALL 30 embodied_tool_wait + 2 spoken dispatches retained in chronological order without truncation
  assert.equal(result.selections.length, 32)
  assert.equal(result.selections[0].speechText, 'Starting the room check.')
  assert.equal(result.selections.at(-1)?.speechText, 'All done checking the room.')
  assert.equal(result.selections.filter(s => s.nodeType === 'embodied_tool_wait').length, 30)
  for (let i = 1; i < result.selections.length; i += 1) {
    assert.ok(Number(result.selections[i].startedAt) >= Number(result.selections[i - 1].startedAt))
  }
})

test('execution evidence omits null-decision intermediate embodied_tool_wait checkpoints while retaining decision-bearing and terminal ones', () => {
  const checkpoints = [
    {
      namespace: 'child',
      checkpointId: 'cp-wait-null-1',
      nodes: [['wait-null-1', {
        status: 'completed',
        definition: { type: 'embodied_tool_wait' },
        startTime: 10,
        endTime: 11,
        outputs: { taskDecision: null, done: false, finalReply: '' },
      }]] as Array<[string, any]>,
    },
    {
      namespace: 'child',
      checkpointId: 'cp-wait-null-2',
      nodes: [['wait-null-2', {
        status: 'completed',
        definition: { type: 'embodied_tool_wait' },
        startTime: 20,
        endTime: 21,
        outputs: { taskDecision: undefined, objectiveCommitted: false, terminalStatus: '', done: false },
      }]] as Array<[string, any]>,
    },
    {
      namespace: 'child',
      checkpointId: 'cp-wait-decision',
      nodes: [['wait-decision', {
        status: 'completed',
        definition: { type: 'embodied_tool_wait' },
        startTime: 30,
        endTime: 31,
        outputs: { taskDecision: { objective: 'Inspect corner', status: 'in_progress' }, done: false },
      }]] as Array<[string, any]>,
    },
    {
      namespace: 'child',
      checkpointId: 'cp-wait-committed',
      nodes: [['wait-committed', {
        status: 'completed',
        definition: { type: 'embodied_tool_wait' },
        startTime: 40,
        endTime: 41,
        outputs: { taskDecision: null, objectiveCommitted: true, done: true },
      }]] as Array<[string, any]>,
    },
    {
      namespace: 'child',
      checkpointId: 'cp-wait-terminal-status',
      nodes: [['wait-terminal-status', {
        status: 'completed',
        definition: { type: 'embodied_tool_wait' },
        startTime: 50,
        endTime: 51,
        outputs: { taskDecision: null, terminalStatus: 'completed', done: true },
      }]] as Array<[string, any]>,
    },
  ]

  const result = projectDesireExecutionEvidence(record, {}, null, [], checkpoints)
  assert.deepEqual(
    result.selections.map(s => s.checkpointId),
    ['cp-wait-decision', 'cp-wait-committed', 'cp-wait-terminal-status'],
  )
})
