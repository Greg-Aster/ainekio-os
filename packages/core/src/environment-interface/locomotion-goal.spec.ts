import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeLocomotionGoal, evaluateLocomotionGoal, summarizeDepthSpatialClearance, trackLocomotionProgress } from './active-task.js'
import type { EnvironmentLocomotionMeasurement } from './types.js'
import { buildEnvironmentSelectorJsonSchema, validateEnvironmentSelectorOutput } from './task-selection.js'

const observedAt = new Date().toISOString()
const evidence = { available: true, source: 'calibrated-ground-plane', robotId: 'robot', referenceId: 'reference', observedAt }
const start: EnvironmentLocomotionMeasurement = { position: { ...evidence, xMetres: 2, yMetres: 3, headingDegrees: 90, uncertaintyMetres: .03 } }
test('distance uses initial body heading and current position in the same measured reference', () => {
  const goal = normalizeLocomotionGoal({ kind: 'distance', direction: 'forward', metres: 1, tolerance: .05 })
  assert.equal(evaluateLocomotionGoal(goal, start).reached, false)
  const measured = { position: { ...start.position!, yMetres: 4 } }
  const result = evaluateLocomotionGoal(goal, measured, start)
  assert.equal(result.reached, true)
  assert.equal(result.progress.targetY, 4)
  assert.equal(evaluateLocomotionGoal(goal, { position: { ...measured.position, referenceId: 'new-calibration' } }, start).reached, false)
  assert.match(evaluateLocomotionGoal(goal, {}, start).reason!, /unavailable/)
  assert.throws(() => normalizeLocomotionGoal({ kind: 'distance', direction: 'forward', metres: 10, tolerance: 10 }), /Invalid locomotionGoal/)
  assert.throws(() => normalizeLocomotionGoal({ kind: 'relativeTurn', degrees: 45, tolerance: 45 }), /Invalid locomotionGoal/)
})
test('relative turn uses accumulated orientation with its own reference independently of camera calibration', () => {
  const initial = { yaw: { ...evidence, source: 'imu', degrees: 350, uncertaintyDegrees: null } }
  const goal = normalizeLocomotionGoal({ kind: 'relativeTurn', degrees: 450, tolerance: 2 })
  const far = evaluateLocomotionGoal(goal, { yaw: { ...initial.yaw, degrees: 440 } }, initial)
  assert.equal(far.reached, false)
  assert.equal(far.turn, 100)
  const near = evaluateLocomotionGoal(goal, { yaw: { ...initial.yaw, degrees: 780 } }, initial)
  assert.equal(near.reached, false)
  assert.equal(near.turn, 25, 'proportional turn deceleration prevents full-speed gait coast overshoot near target')
  const arrived = evaluateLocomotionGoal(goal, { yaw: { ...initial.yaw, degrees: 800 } }, initial)
  assert.equal(arrived.reached, true)
  assert.equal(arrived.turn, 0)
  assert.match(evaluateLocomotionGoal(goal, { yaw: { ...initial.yaw, referenceId: 'reboot' } }, initial).reason!, /reference/)
})
test('metric proximity requires exact selected ground point; follow relationship never claims endpoint completion', () => {
  const target = { frameId: 'frame', frameTimestamp: observedAt, box: { x: .2, y: .2, width: .4, height: .5 }, trackId: 'track', groundContact: { x: .4, y: .7 } }
  const approach = normalizeLocomotionGoal({ kind: 'approach', target, proximity: { kind: 'metric', metres: 1, tolerance: .1 } })
  assert.throws(() => normalizeLocomotionGoal({ ...approach, target: { ...target, groundContact: undefined } }), /ground contact/)
  const measurement = { target: { ...evidence, frameId: 'current', trackId: 'track', groundContact: target.groundContact, rangeMetres: 1, uncertaintyMetres: .05 } }
  assert.equal(evaluateLocomotionGoal(approach, measurement).reached, true)
  assert.equal(evaluateLocomotionGoal({ ...approach, kind: 'follow', endingCondition: 'Explicit termination' } as any, measurement).reached, false)
  assert.match(evaluateLocomotionGoal(approach, { target: { ...measurement.target, trackId: 'other' } }).reason!, /unavailable/)
})
test('stale measurements never establish arrival and unknown uncertainty remains unknown', () => {
  const goal = normalizeLocomotionGoal({ kind: 'relativeTurn', degrees: 20, tolerance: 1 })
  const initial = { yaw: { ...evidence, degrees: 0, uncertaintyDegrees: null } }
  const current = { yaw: { ...initial.yaw, degrees: 20, expiresAt: new Date(0).toISOString() } }
  assert.equal(evaluateLocomotionGoal(goal, current, initial).reached, false)
  assert.equal(current.yaw.uncertaintyDegrees, null)
})
test('schema requires locomotionGoal on move while retaining description-based gestures', () => {
  const schema = buildEnvironmentSelectorJsonSchema({ actions: ['move', 'requestMotion', 'captureImage'],
    locomotion: { commands: ['walk', 'w'], goalKinds: ['distance', 'relativeTurn', 'approach', 'follow', 'visual'] } })
  const visit = (value: any): any[] => !value || typeof value !== 'object' ? [] : [value, ...Object.values(value).flatMap(visit)]
  const objects = visit(schema)
  assert.equal(objects.some(v => v.properties?.command), false)
  assert.ok(objects.some(v => v.properties?.type?.enum?.includes('requestMotion') && v.required?.includes('description')))
  for (const node of objects.filter(v => v.properties?.type?.enum?.includes('move') || v.properties?.type?.const === 'move')) {
    assert.ok(node.required?.includes('locomotionGoal'))
    const keys = Object.keys(node.properties)
    const ordered = ['gait', 'speed', 'continuous', 'lateral', 'forward', 'turn', 'locomotionGoal']
    for (let i = 1; i < ordered.length; i += 1) {
      assert.ok(keys.indexOf(ordered[i - 1]) < keys.indexOf(ordered[i]),
        `expected ${ordered[i - 1]} before ${ordered[i]} for llama.cpp GBNF property order`)
    }
  }
})

test('missing or nonfinite numeric measurements are unavailable rather than endless steering', () => {
  const goal = normalizeLocomotionGoal({ kind: 'distance', direction: 'forward', metres: 1, tolerance: .1 })
  for (const xMetres of [NaN, Infinity, undefined]) {
    assert.match(evaluateLocomotionGoal(goal, { position: { ...start.position!, xMetres } } as any, start).reason!, /unavailable/)
  }
  const turn = normalizeLocomotionGoal({ kind: 'relativeTurn', degrees: 90, tolerance: 2 })
  assert.match(evaluateLocomotionGoal(turn, { yaw: { ...evidence, degrees: NaN, uncertaintyDegrees: null } }).reason!, /unavailable/)
})

test('backward distance preserves reverse traversal without adding a half-turn', () => {
  const goal = normalizeLocomotionGoal({ kind: 'distance', direction: 'back', metres: 1, tolerance: .05 })
  const progress = evaluateLocomotionGoal(goal, start)
  assert.equal(progress.forward, -100)
  assert.equal(progress.turn, 0)
  assert.ok(Math.abs(Number(progress.progress.targetX) - 2) < 1e-12)
  assert.equal(progress.progress.targetY, 2)
  const endpoint = { position: { ...start.position!, yMetres: 2 } }
  assert.equal(evaluateLocomotionGoal(goal, endpoint, start).reached, true)
})

test('Crab projects endpoint correction into body axes and reverses measured overshoot', () => {
  const goal = normalizeLocomotionGoal({ kind: 'distance', direction: 'left', metres: 1, tolerance: .05 })
  const initial: EnvironmentLocomotionMeasurement = { position: { ...evidence, xMetres: 0, yMetres: 0, headingDegrees: 0, uncertaintyMetres: null } }
  const evaluate = (xMetres: number, yMetres: number, headingDegrees = 0) => evaluateLocomotionGoal(goal,
    { position: { ...initial.position!, xMetres, yMetres, headingDegrees } }, initial, Date.now(), 'crab')
  assert.ok(Math.abs(evaluate(0, 0).forward!) < 1e-12)
  assert.equal(evaluate(0, 0).lateral, 100)
  assert.equal(evaluate(0, 1.2).lateral, -100)
  assert.equal(evaluate(0, 1.2).reached, false)
  const displaced = evaluate(.5, .5)
  assert.ok(displaced.forward! < 0 && displaced.lateral! > 0)
  assert.ok(Math.abs(Math.hypot(displaced.forward!, displaced.lateral!) - 100) < 1e-10)
  assert.equal(displaced.turn, 0)
  assert.ok(evaluate(0, 0, 90).forward! > 99)
  assert.ok(Math.abs(evaluate(0, 0, 90).lateral!) < 1e-12)
  assert.equal(evaluate(0, 1).reached, true)
})

test('Crab body projection stays within the transport percentage range at floating point boundaries', () => {
  const dx = 7 / 97, dy = 7 / 113
  const headingDegrees = Math.atan2(dy, dx) * 180 / Math.PI
  const position = { ...evidence, xMetres: 0, yMetres: 0, headingDegrees, uncertaintyMetres: null }
  const goal = normalizeLocomotionGoal({ kind: 'distance', direction: 'forward', metres: Math.hypot(dx, dy), tolerance: .001 })
  const result = evaluateLocomotionGoal(goal, { position }, { position }, Date.now(), 'crab')
  assert.equal(result.forward, 100)
  assert.ok(Math.abs(result.lateral!) <= 100)
})

test('MoGe depthSpatial corridor range permits open 0.45m step and halts forward walk before wall with openTurnDirection', () => {
  const goal = normalizeLocomotionGoal({ kind: 'distance', direction: 'forward', metres: 0.45, tolerance: 0.08 })
  const makeGrid = (center: number, left: number, right: number) => {
    const values = new Array(64).fill(0.8)
    for (const r of [2, 3, 4]) {
      for (const c of [0, 1, 2]) values[r * 8 + c] = left
      for (const c of [2, 3, 4, 5]) values[r * 8 + c] = center
      for (const c of [5, 6, 7]) values[r * 8 + c] = right
    }
    return { schema: 'ainekio-depth-grid-v1', available: true, rows: 8, columns: 8, values, valid: new Array(64).fill(true) }
  }
  const openPos = { ...start.position!, depthSpatial: makeGrid(0.85, 0.72, 1.25) } as any
  const openEval = evaluateLocomotionGoal(goal, { position: openPos }, start)
  assert.equal(openEval.reached, false)
  assert.equal(openEval.reason, undefined)
  assert.equal(openEval.forward, 100)
  assert.equal((openEval.progress.clearance as any).openTurnDirection, 'right')

  const blockedPos = { ...start.position!, depthSpatial: makeGrid(0.22, 1.15, 0.34) } as any
  const blockedSummary = summarizeDepthSpatialClearance(blockedPos)!
  assert.equal(blockedSummary.openTurnDirection, 'left')
  const blockedEval = evaluateLocomotionGoal(goal, { position: blockedPos }, start)
  assert.equal(blockedEval.reached, false)
  assert.equal(blockedEval.forward, 0)
  assert.match(blockedEval.reason!, /Forward path blocked at 0\.22m.*suggestedTurn=left/)
})

test('trackLocomotionProgress ignores duplicate frames, resets on metric progress, and flags stalled progress after 4 fresh samples over 5.5s', () => {
  const goal = normalizeLocomotionGoal({ kind: 'distance', direction: 'forward', metres: 0.45, tolerance: 0.08 })
  const baseMs = Date.parse('2026-11-12T19:00:00.000Z')
  const stepSample = (frameCounter: number, offsetMs: number, yMetres: number, stalledJoints = 0) => {
    const measurement: EnvironmentLocomotionMeasurement = {
      position: { ...start.position!, yMetres, frameCounter, frameId: `frame-${frameCounter}`, observedAt: new Date(baseMs + offsetMs).toISOString() } as any,
      yaw: { ...evidence, source: 'body-imu', degrees: 0, uncertaintyDegrees: null, imu: { joint_feedback: { stalled_joints: stalledJoints } } } as any,
    }
    const evalRes = evaluateLocomotionGoal(goal, measurement, start, baseMs + offsetMs)
    return { measurement, evalRes, nowMs: baseMs + offsetMs }
  }

  const s0 = stepSample(1, 0, 3.0)
  let tracked = trackLocomotionProgress(goal, s0.evalRes.progress, s0.measurement, undefined, s0.nowMs)
  assert.equal(tracked.stalledReason, undefined)

  // Duplicate read of frame-1 does not increment stalledSamples
  tracked = trackLocomotionProgress(goal, s0.evalRes.progress, s0.measurement, tracked.tracker, s0.nowMs + 500)
  assert.equal(tracked.tracker?.stalledSamples, 0)

  // Genuine progress (+6 cm) resets tracker
  const s1 = stepSample(2, 1000, 3.06)
  tracked = trackLocomotionProgress(goal, s1.evalRes.progress, s1.measurement, tracked.tracker, s1.nowMs)
  assert.equal(tracked.tracker?.stalledSamples, 0)

  // Stays open through the 3.2s autonomous-unsnag window (< 5.5s), then flags stalled progress once >= 5.5s
  for (const [fc, dt] of [[3, 2400], [4, 3800], [5, 5200]] as const) {
    const stuck = stepSample(fc, dt, 3.065, 4)
    tracked = trackLocomotionProgress(goal, stuck.evalRes.progress, stuck.measurement, tracked.tracker, stuck.nowMs)
    assert.equal(tracked.stalledReason, undefined)
  }
  const finalStuck = stepSample(6, 6600, 3.065, 4)
  tracked = trackLocomotionProgress(goal, finalStuck.evalRes.progress, finalStuck.measurement, tracked.tracker, finalStuck.nowMs)
  assert.match(tracked.stalledReason!, /Locomotion progress stalled \(4 consecutive measurements.*stalledJointsMask=4/)
})

test('selector output requires move direction and relativeTurn degrees sign to agree', () => {
  const decision = {
    objective: 'Turn 90 degrees.',
    completionCriteria: 'Attributed yaw estimates establish the requested relative turn.',
    outcome: 'act',
    reason: 'Requested turn.',
    continuationPolicy: 'none',
    requiredCompletionBasis: 'environment_state',
  }
  const makePayload = (direction: string, degrees: number) => JSON.stringify({
    taskDecision: decision,
    program: {
      steps: [{
        kind: 'action',
        action: { type: 'move', direction, locomotionGoal: { kind: 'relativeTurn', degrees, tolerance: 3 }, gait: 'walk', speed: 100, continuous: true },
      }],
    },
  })
  assert.equal(validateEnvironmentSelectorOutput(makePayload('right', -90), undefined, [], false).valid, true)
  assert.equal(validateEnvironmentSelectorOutput(makePayload('left', 90), undefined, [], false).valid, true)
  assert.equal(validateEnvironmentSelectorOutput(makePayload('right', 90), undefined, [], false).valid, false)
  assert.equal(validateEnvironmentSelectorOutput(makePayload('left', -90), undefined, [], false).valid, false)
})


test('approach locomotion steers locally toward openTurnDirection when center obstacle is <0.30m and halts only when boxed in', () => {
  const goal = normalizeLocomotionGoal({
    kind: 'approach',
    target: { frameId: 'f1', frameTimestamp: observedAt, box: { x: 0.4, y: 0.3, width: 0.2, height: 0.2 }, trackId: 'cone-1' },
    proximity: { kind: 'imageRelative', boxHeight: 0.55, tolerance: 0.04 },
  })
  const makeGrid = (center: number, left: number, right: number) => {
    const values = new Array(64).fill(0.9)
    for (const r of [2, 3, 4]) {
      for (const c of [0, 1, 2]) values[r * 8 + c] = left
      for (const c of [2, 3, 4, 5]) values[r * 8 + c] = center
      for (const c of [5, 6, 7]) values[r * 8 + c] = right
    }
    return { schema: 'ainekio-depth-grid-v1', available: true, rows: 8, columns: 8, values, valid: new Array(64).fill(true) }
  }
  const target = {
    available: true,
    source: 'visual-tracking' as const,
    robotId: 'robot',
    referenceId: 'ref',
    frameId: 'f1',
    trackId: 'cone-1',
    observedAt,
    boxHeight: 0.22,
    horizontalOffset: 0.0,
    uncertaintyMetres: null,
  }
  const steerable = evaluateLocomotionGoal(goal, {
    target,
    position: { ...start.position!, depthSpatial: makeGrid(0.21, 0.95, 0.25) } as any,
  })
  assert.equal(steerable.reached, false)
  assert.equal(steerable.reason, undefined)
  assert.equal(steerable.forward, 25)
  assert.equal(steerable.turn, 70)
  assert.equal((steerable.progress as any).obstacleAvoidanceTurn, 'left')

  const boxedIn = evaluateLocomotionGoal(goal, {
    target,
    position: { ...start.position!, depthSpatial: makeGrid(0.18, 0.22, 0.19) } as any,
  })
  assert.equal(boxedIn.reached, false)
  assert.equal(boxedIn.forward, 0)
  assert.equal(boxedIn.turn, 0)
  assert.match(boxedIn.reason!, /Forward path blocked at 0\.18m/)
})

test('heading error stays within [-180, 180] across ±180° reverse wrap and ±720° unwrapped headings (H3)', () => {
  const reverseGoal = normalizeLocomotionGoal({ kind: 'distance', direction: 'back', metres: 1, tolerance: 0.05 })
  // Robot at heading 355°, moving backward (target bearing -175°): robot drifted +10° to 345° -> headingError should be +10°, not -350°!
  const reverseStart: EnvironmentLocomotionMeasurement = {
    position: { ...evidence, xMetres: 0, yMetres: 0, headingDegrees: 355, uncertaintyMetres: 0.02 },
  }
  const reverseDrifted: EnvironmentLocomotionMeasurement = {
    position: { ...evidence, xMetres: 0, yMetres: 0, headingDegrees: 345, uncertaintyMetres: 0.02 },
  }
  const revEval = evaluateLocomotionGoal(reverseGoal, reverseDrifted, reverseStart)
  assert.ok(Math.abs(revEval.turn! - 10) < 1e-6, `Expected gentle +10° correction, got ${revEval.turn}`)
  assert.ok(revEval.forward! < -90, `Expected reverse forward command near -100, got ${revEval.forward}`)

  // Multi-turn unwrapped IMU headings (+720° and -720°) aligned with target must command ~0 turn and full speed
  const forwardGoal = normalizeLocomotionGoal({ kind: 'distance', direction: 'forward', metres: 1, tolerance: 0.05 })
  for (const unwrapped of [720, -720, 1085, -1075]) {
    const startMulti: EnvironmentLocomotionMeasurement = {
      position: { ...evidence, xMetres: 0, yMetres: 0, headingDegrees: unwrapped, uncertaintyMetres: 0.02 },
    }
    const multiFwd = evaluateLocomotionGoal(forwardGoal, startMulti, startMulti)
    assert.ok(Math.abs(multiFwd.turn!) < 1e-6, `Expected 0 turn at heading ${unwrapped}°, got ${multiFwd.turn}`)
    assert.ok(Math.abs(multiFwd.forward! - 100) < 1e-6, `Expected +100 forward at heading ${unwrapped}°, got ${multiFwd.forward}`)

    const multiBack = evaluateLocomotionGoal(reverseGoal, startMulti, startMulti)
    assert.ok(Math.abs(multiBack.turn!) < 1e-6, `Expected 0 reverse turn at heading ${unwrapped}°, got ${multiBack.turn}`)
    assert.ok(Math.abs(multiBack.forward! + 100) < 1e-6, `Expected -100 reverse at heading ${unwrapped}°, got ${multiBack.forward}`)
  }
})

test('approach locomotion clamps out-of-range horizontalOffset and guards non-finite values (M9)', () => {
  const goal = normalizeLocomotionGoal({
    kind: 'approach',
    target: { frameId: 'f1', frameTimestamp: observedAt, box: { x: 0.4, y: 0.3, width: 0.2, height: 0.2 }, trackId: 'cone-1' },
    proximity: { kind: 'imageRelative', boxHeight: 0.55, tolerance: 0.04 },
  })
  const baseTarget = {
    available: true,
    source: 'visual-tracking' as const,
    robotId: 'robot',
    referenceId: 'ref',
    frameId: 'f1',
    trackId: 'cone-1',
    observedAt,
    boxHeight: 0.22,
    uncertaintyMetres: null,
  }
  assert.equal(evaluateLocomotionGoal(goal, { target: { ...baseTarget, horizontalOffset: Number.NaN } }).turn, 0)
  assert.equal(evaluateLocomotionGoal(goal, { target: { ...baseTarget, horizontalOffset: Number.POSITIVE_INFINITY } }).turn, 0)
  assert.equal(evaluateLocomotionGoal(goal, { target: { ...baseTarget, horizontalOffset: 2.5 } }).turn, 100)
  assert.equal(evaluateLocomotionGoal(goal, { target: { ...baseTarget, horizontalOffset: -3.2 } }).turn, -100)
})

test('selector output preserves full-length model-authored reason and objective without silent truncation (M10)', () => {
  const longReason = 'R'.repeat(700)
  const longObjective = 'O'.repeat(1_300)
  const parsed = validateEnvironmentSelectorOutput(JSON.stringify({
    response: '',
    program: null,
    taskDecision: {
      objective: longObjective,
      completionCriteria: 'Verified full text preserved.',
      outcome: 'observe',
      reason: longReason,
      continuationPolicy: 'none',
      requiredCompletionBasis: 'visual_observation',
    },
  }))
  assert.equal(parsed.valid, true, parsed.errors.join('; '))
  assert.equal(parsed.value?.taskDecision?.reason, longReason)
  assert.equal(parsed.value?.taskDecision?.objective, longObjective)
})
