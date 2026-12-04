import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateExecutionLoopGuard, hashStepSignature } from './loop-detection.js'

test('evaluateExecutionLoopGuard blocks 3 identical non-progressing actions while allowing progressing walks', () => {
  const walkAction = { type: 'move', gait: 'walk', locomotionGoal: { kind: 'distance', direction: 'forward', metres: 1.0, tolerance: 0.1 } }
  const stalledEvents: any[] = [1, 2, 3].flatMap(seq => ([
    { eventId: `acc-${seq}`, executionId: 'exec-1', sequence: seq * 2 - 1, createdAt: seq, kind: 'action_accepted', actionId: `act-${seq}`, payload: { action: walkAction } },
    { eventId: `res-${seq}`, executionId: 'exec-1', sequence: seq * 2, createdAt: seq, kind: 'physical_result', actionId: `act-${seq}`, payload: { feedback: { type: 'failed', actionId: `act-${seq}` } } },
  ]))

  const blocked = evaluateExecutionLoopGuard(stalledEvents, null, 3)
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.repeatCount, 3)
  assert.equal(blocked.signature, hashStepSignature(walkAction))

  const progressingEvents: any[] = [1, 2, 3].flatMap(seq => ([
    { eventId: `acc-${seq}`, executionId: 'exec-2', sequence: seq * 2 - 1, createdAt: seq, kind: 'action_accepted', actionId: `act-${seq}`, payload: { action: walkAction } },
    { eventId: `res-${seq}`, executionId: 'exec-2', sequence: seq * 2, createdAt: seq, kind: 'physical_result', actionId: `act-${seq}`, payload: { feedback: { type: 'completed', actionId: `act-${seq}`, movedMetres: 0.9 } } },
  ]))
  assert.equal(evaluateExecutionLoopGuard(progressingEvents, null, 3).blocked, false)
})

test('evaluateExecutionLoopGuard blocks repeated identical continuation instructions only without physical progress', () => {
  const nextCont = {
    robotOperatorContext: { plannerDecision: { instruction: 'Turn left 45 degrees to search for cones' } },
  }
  const repeatedTriggers: any[] = [1, 2, 3].map(seq => ({
    eventId: `trig-${seq}`, executionId: 'exec-3', sequence: seq, createdAt: seq, kind: 'autonomy_trigger',
    payload: { robotOperatorContext: { plannerDecision: { instruction: 'Turn left 45 degrees to search for cones' } } },
  }))
  assert.equal(evaluateExecutionLoopGuard(repeatedTriggers, nextCont, 3).blocked, true)

  const brokenByProgress: any[] = [
    repeatedTriggers[0],
    repeatedTriggers[1],
    { eventId: 'acc-ok', executionId: 'exec-3', sequence: 3, createdAt: 3, kind: 'action_accepted', actionId: 'act-ok', payload: { action: { type: 'move' } } },
    { eventId: 'res-ok', executionId: 'exec-3', sequence: 4, createdAt: 4, kind: 'physical_result', actionId: 'act-ok', payload: { feedback: { type: 'completed', movedMetres: 0.5 } } },
    repeatedTriggers[2],
  ]
  assert.equal(evaluateExecutionLoopGuard(brokenByProgress, nextCont, 3).blocked, false)
})

test('evaluateExecutionLoopGuard handles real action_accepted without payload.action and real EnvironmentFeedback progress', () => {
  // Real action_accepted events carry { feedback } with no payload.action;
  // hashStepSignature(undefined) must never throw, and missing action payloads must not collide.
  assert.equal(typeof hashStepSignature(undefined), 'string')
  const acceptOnlyEvents: any[] = [1, 2, 3].map(seq => ({
    eventId: `accepted:fb-${seq}`,
    executionId: 'exec-real-accept-only',
    sequence: seq,
    createdAt: seq,
    kind: 'action_accepted',
    actionId: `act-${seq}`,
    payload: { feedback: { id: `fb-${seq}`, actionId: `act-${seq}`, type: 'accepted', timestamp: `2026-12-01T00:00:0${seq}Z`, message: 'Accepted' } },
  }))
  assert.equal(evaluateExecutionLoopGuard(acceptOnlyEvents, null, 3).blocked, false)

  // Real production sequence: action_accepted has only { feedback }, physical_result carries { action, feedback }
  // with distinct per-dispatch id/createdAt/timing fields.
  const baseMove = {
    type: 'move',
    direction: 'forward',
    gait: 'walk',
    locomotionGoal: { kind: 'distance', direction: 'forward', metres: 0.5, tolerance: 0.1 },
  }
  const stalledRealEvents: any[] = [1, 2, 3].flatMap(seq => ([
    {
      eventId: `accepted:fb-${seq}`,
      executionId: 'exec-real-stalled',
      sequence: seq * 2 - 1,
      createdAt: seq,
      kind: 'action_accepted',
      actionId: `act-${seq}`,
      payload: { feedback: { id: `fb-acc-${seq}`, actionId: `act-${seq}`, type: 'accepted', timestamp: `2026-12-01T00:00:0${seq}Z`, message: 'Accepted' } },
    },
    {
      eventId: `fb-res-${seq}`,
      executionId: 'exec-real-stalled',
      sequence: seq * 2,
      createdAt: seq,
      kind: 'physical_result',
      actionId: `act-${seq}`,
      payload: {
        action: { ...baseMove, id: `act-${seq}`, createdAt: `2026-12-01T00:00:0${seq}Z`, timing: { version: 1, queueEnteredAt: `2026-12-01T00:00:0${seq}Z` } },
        feedback: {
          id: `fb-res-${seq}`,
          actionId: `act-${seq}`,
          type: 'completed',
          timestamp: `2026-12-01T00:00:1${seq}Z`,
          message: 'Finished with zero displacement',
          data: { progress: { movedMetres: 0.01, stalled: true } },
        },
      },
    },
  ]))
  const blocked = evaluateExecutionLoopGuard(stalledRealEvents, null, 3)
  assert.equal(blocked.blocked, true)
  assert.equal(blocked.repeatCount, 3)
  assert.equal(blocked.signature, hashStepSignature(baseMove))

  // Real completed rotation progress in feedback.data.progress.turnedDegrees prevents false blocking.
  const progressingTurnEvents: any[] = [1, 2, 3].flatMap(seq => ([
    {
      eventId: `accepted:turn-${seq}`,
      executionId: 'exec-real-turn',
      sequence: seq * 2 - 1,
      createdAt: seq,
      kind: 'action_accepted',
      actionId: `turn-${seq}`,
      payload: { feedback: { id: `fb-turn-acc-${seq}`, actionId: `turn-${seq}`, type: 'accepted', timestamp: `2026-12-01T00:00:0${seq}Z`, message: 'Accepted' } },
    },
    {
      eventId: `fb-turn-res-${seq}`,
      executionId: 'exec-real-turn',
      sequence: seq * 2,
      createdAt: seq,
      kind: 'physical_result',
      actionId: `turn-${seq}`,
      payload: {
        action: { type: 'move', id: `turn-${seq}`, createdAt: `2026-12-01T00:00:0${seq}Z`, locomotionGoal: { kind: 'relativeTurn', degrees: 45, tolerance: 5 } },
        feedback: {
          id: `fb-turn-res-${seq}`,
          actionId: `turn-${seq}`,
          type: 'completed',
          timestamp: `2026-12-01T00:00:1${seq}Z`,
          message: 'Turned 45 deg',
          data: { progress: { turnedDegrees: 44.5 } },
        },
      },
    },
  ]))
  assert.equal(evaluateExecutionLoopGuard(progressingTurnEvents, null, 3).blocked, false)
})
