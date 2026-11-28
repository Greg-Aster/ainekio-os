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
