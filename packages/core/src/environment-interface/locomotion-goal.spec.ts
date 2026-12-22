import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeLocomotionGoal, evaluateLocomotionGoal, summarizeDepthSpatialClearance, summarizeEgocentricRingHazard, effectiveForwardClearanceMetres, trackLocomotionProgress } from './active-task.js'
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

test('Crab projects remaining 1D along-track travel into body axes and stops cleanly on overshoot', () => {
  const goal = normalizeLocomotionGoal({ kind: 'distance', direction: 'left', metres: 1, tolerance: .05 })
  const initial: EnvironmentLocomotionMeasurement = { position: { ...evidence, xMetres: 0, yMetres: 0, headingDegrees: 0, uncertaintyMetres: null } }
  const evaluate = (xMetres: number, yMetres: number, headingDegrees = 0) => evaluateLocomotionGoal(goal,
    { position: { ...initial.position!, xMetres, yMetres, headingDegrees } }, initial, Date.now(), 'crab')
  assert.ok(Math.abs(evaluate(0, 0).forward!) < 1e-12)
  assert.equal(evaluate(0, 0).lateral, 100)
  const overshot = evaluate(0, 1.2)
  assert.equal(overshot.reached, true)
  assert.equal(overshot.forward, 0)
  assert.equal(overshot.lateral, 0)
  assert.equal(overshot.turn, 0)
  assert.ok(Math.abs(Number(overshot.progress.alongTrackMetres) - 1.2) < 1e-12)
  assert.equal(overshot.progress.remainingMetres, 0)
  const displaced = evaluate(.5, .5)
  assert.equal(displaced.reached, false)
  assert.ok(Math.abs(displaced.forward!) < 1e-12)
  assert.equal(displaced.lateral, 100)
  assert.equal(displaced.turn, 0)
  assert.ok(Math.abs(Number(displaced.progress.alongTrackMetres) - .5) < 1e-12)
  assert.ok(Math.abs(Number(displaced.progress.crossTrackMetres) + .5) < 1e-12)
  assert.ok(evaluate(0, 0, 90).forward! > 99)
  assert.ok(Math.abs(evaluate(0, 0, 90).lateral!) < 1e-12)
  const arrived = evaluate(0, 1)
  assert.equal(arrived.reached, true)
  assert.equal(arrived.forward, 0)
  assert.equal(arrived.lateral, 0)
  assert.equal(arrived.turn, 0)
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

test('trackLocomotionProgress ignores duplicate frames, resets on metric progress, and flags stalled progress after 4 fresh samples over 3.5s', () => {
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

  // Genuine progress (+6 cm) resets tracker at offsetMs = 1000
  const s1 = stepSample(2, 1000, 3.06)
  tracked = trackLocomotionProgress(goal, s1.evalRes.progress, s1.measurement, tracked.tracker, s1.nowMs)
  assert.equal(tracked.tracker?.stalledSamples, 0)

  // Stays open below 4 samples / 3.5s, then flags stalled progress at 4 samples >= 3.5s
  for (const [fc, dt] of [[3, 1900], [4, 2800], [5, 3700]] as const) {
    const stuck = stepSample(fc, dt, 3.065, 4)
    tracked = trackLocomotionProgress(goal, stuck.evalRes.progress, stuck.measurement, tracked.tracker, stuck.nowMs)
    assert.equal(tracked.stalledReason, undefined)
  }
  const finalStuck = stepSample(6, 4500, 3.065, 4)
  tracked = trackLocomotionProgress(goal, finalStuck.evalRes.progress, finalStuck.measurement, tracked.tracker, finalStuck.nowMs)
  assert.match(tracked.stalledReason!, /Locomotion progress stalled \(4 consecutive measurements over 3\.5s without progress.*stalledJointsMask=4/)

  // 4 samples arriving in < 3.5s do not fire prematurely
  let fastTracked = trackLocomotionProgress(goal, s1.evalRes.progress, s1.measurement, undefined, s1.nowMs)
  for (const [fc, dt] of [[10, 1700], [11, 2400], [12, 3100], [13, 4400]] as const) {
    const fastStuck = stepSample(fc, dt, 3.065, 0)
    fastTracked = trackLocomotionProgress(goal, fastStuck.evalRes.progress, fastStuck.measurement, fastTracked.tracker, fastStuck.nowMs)
    assert.equal(fastTracked.stalledReason, undefined)
  }
  const fastTriggered = stepSample(14, 4500, 3.065, 0)
  fastTracked = trackLocomotionProgress(goal, fastTriggered.evalRes.progress, fastTriggered.measurement, fastTracked.tracker, fastTriggered.nowMs)
  assert.match(fastTracked.stalledReason!, /Locomotion progress stalled \(5 consecutive measurements over 3\.5s without progress/)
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


test('approach locomotion halts cleanly and reports Forward path blocked whenever forward clearance is <0.30m (no hardcoded avoidance detour)', () => {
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
  const openSideBlocked = evaluateLocomotionGoal(goal, {
    target,
    position: { ...start.position!, depthSpatial: makeGrid(0.21, 0.95, 0.25) } as any,
  })
  assert.equal(openSideBlocked.reached, false)
  assert.equal(openSideBlocked.forward, 0)
  assert.equal(openSideBlocked.turn, 0)
  assert.equal((openSideBlocked.progress as any).obstacleAvoidanceTurn, undefined)
  assert.match(openSideBlocked.reason!, /Forward path blocked at 0\.21m.*suggestedTurn=left/)

  const boxedIn = evaluateLocomotionGoal(goal, {
    target,
    position: { ...start.position!, depthSpatial: makeGrid(0.18, 0.22, 0.19) } as any,
  })
  assert.equal(boxedIn.reached, false)
  assert.equal(boxedIn.forward, 0)
  assert.equal(boxedIn.turn, 0)
  assert.equal((boxedIn.progress as any).obstacleAvoidanceTurn, undefined)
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

test('C16: calibrated 3D body-frame floor-plane projection passes real open floors (frame 491 & e112d3a5) while blocking thin legs and wide low boxes', () => {
  const goal = normalizeLocomotionGoal({ kind: 'distance', direction: 'forward', metres: 0.5, tolerance: 0.08 })
  const cameraToBody = [
    [0, 0, 1, 0.10502882385],
    [-1, 0, 0, 0],
    [0, -1, 0, -0.01390969849],
    [0, 0, 0, 1],
  ]
  const makeCalibratedGrid = (rows: number[][], f = 274.16345) => {
    const values = rows.flat()
    assert.equal(values.length, 64)
    return {
      schema: 'ainekio-depth-grid-v1',
      available: true,
      rows: 8,
      columns: 8,
      imageSize: [640, 480],
      cameraMatrix: [
        [f, 0, 320],
        [0, f, 240],
        [0, 0, 1],
      ],
      cameraToBody,
      values,
      valid: new Array(64).fill(true),
    }
  }

  // 1. Real physical V2 frame 491 (1b2a067d): wide-open 3.7m room with close flat floor in rows 6..7 (0.104m..0.208m)
  const frame491Rows = [
    [6.1, 5.8, 5.5, 5.4, 5.3, 5.2, 5.0, 4.8],
    [4.9, 4.7, 4.5, 4.4, 4.3, 4.2, 4.0, 3.9],
    [3.8, 3.7, 3.6, 3.5, 3.4, 3.3, 3.2, 3.1],
    [2.9, 2.8, 2.7, 2.6, 2.5, 2.4, 2.3, 2.2],
    [1.9, 1.85, 1.8, 1.75, 1.7, 1.68, 1.65, 1.6],
    [0.430, 0.424, 0.415, 0.400, 0.384, 0.371, 0.359, 0.349],
    [0.208, 0.203, 0.195, 0.189, 0.183, 0.178, 0.174, 0.172],
    [0.128, 0.120, 0.115, 0.111, 0.107, 0.106, 0.105, 0.104],
  ]
  const frame491Pos = { ...start.position!, depthSpatial: makeCalibratedGrid(frame491Rows, 274.16345) } as any
  const frame491Clearance = summarizeDepthSpatialClearance(frame491Pos)!
  assert.equal(frame491Clearance.nearFloorMetres, null, 'Flat open floor in frame 491 must not produce a near-floor obstacle block')
  assert.ok(frame491Clearance.centerMetres >= 1.6, `Expected open centerMetres >= 1.6m, got ${frame491Clearance.centerMetres}`)
  assert.equal(effectiveForwardClearanceMetres(frame491Clearance), frame491Clearance.centerMetres)
  const frame491Eval = evaluateLocomotionGoal(goal, { position: frame491Pos }, start)
  assert.equal(frame491Eval.reason, undefined)
  assert.equal(frame491Eval.forward, 100)

  // 2. Real physical V2 e112d3a5: wide-open room with MoGe-2 scale factor (~1.8x), row 7 at 0.284..0.297m
  const e112Rows = [
    [5.2, 5.1, 5.0, 4.9, 4.9, 5.0, 5.1, 5.2],
    [4.4, 4.3, 4.2, 4.1, 4.1, 4.2, 4.3, 4.4],
    [3.3, 3.2, 3.1, 3.0, 3.0, 3.1, 3.2, 3.3],
    [2.4, 2.3, 2.2, 2.1, 2.1, 2.2, 2.3, 2.4],
    [1.6, 1.55, 1.5, 1.48, 1.48, 1.5, 1.55, 1.6],
    [0.505, 0.508, 0.510, 0.511, 0.510, 0.509, 0.512, 0.514],
    [0.382, 0.385, 0.387, 0.388, 0.387, 0.388, 0.390, 0.392],
    [0.284, 0.289, 0.294, 0.293, 0.291, 0.294, 0.295, 0.297],
  ]
  const e112Pos = { ...start.position!, depthSpatial: makeCalibratedGrid(e112Rows, 276.428) } as any
  const e112Clearance = summarizeDepthSpatialClearance(e112Pos)!
  assert.equal(e112Clearance.nearFloorMetres, null, 'Flat open floor in e112d3a5 must not block forward walk')
  assert.equal(evaluateLocomotionGoal(goal, { position: e112Pos }, start).forward, 100)

  // 3. Pitched nose-down (8°) + rolled (10°) flat open floor stays unblocked
  const fx = 274.16345
  const hCam = 0.14
  const pitchRad = (8 * Math.PI) / 180
  const rollRad = (10 * Math.PI) / 180
  const tiltedRows: number[][] = []
  for (let r = 0; r < 8; r += 1) {
    const rowVals: number[] = []
    const v = ((r + 0.5) / 8) * 480
    for (let c = 0; c < 8; c += 1) {
      if (r < 4) {
        rowVals.push(3.0)
        continue
      }
      const u = ((c + 0.5) / 8) * 640
      const nx = (u - 320) / fx
      const ny = (v - 240) / fx
      // Floor plane normal in camera frame under pitch & roll
      const denom = ny * Math.cos(pitchRad) * Math.cos(rollRad) + nx * Math.sin(rollRad) + Math.sin(pitchRad) * Math.cos(rollRad)
      rowVals.push(denom > 0.05 ? Number((hCam / denom).toFixed(4)) : 3.0)
    }
    tiltedRows.push(rowVals)
  }
  const tiltedPos = { ...start.position!, depthSpatial: makeCalibratedGrid(tiltedRows, fx) } as any
  assert.equal(summarizeDepthSpatialClearance(tiltedPos)!.nearFloorMetres, null, 'Pitched+rolled flat floor must remain open')

  // 4. Single-column thin chair/table leg in col 3 at 0.20m across rows 5..6 against e112d3a5 floor -> BLOCKS at 0.20m
  const thinLegRows = e112Rows.map(row => [...row])
  thinLegRows[5][3] = 0.20
  thinLegRows[6][3] = 0.20
  const thinLegPos = { ...start.position!, depthSpatial: makeCalibratedGrid(thinLegRows, 276.428) } as any
  const thinLegClearance = summarizeDepthSpatialClearance(thinLegPos)!
  assert.equal(thinLegClearance.nearFloorMetres, 0.20)
  const thinLegEval = evaluateLocomotionGoal(goal, { position: thinLegPos }, start)
  assert.equal(thinLegEval.forward, 0)
  assert.match(thinLegEval.reason!, /Forward path blocked at 0\.20m/)

  // 5. Wide low box/step across ALL columns of rows 5..7 at 0.20m (open upper rows 0..4) -> BLOCKS at 0.20m
  const wideBoxRows = frame491Rows.map((row, idx) => (idx >= 5 ? new Array(8).fill(0.20) : [...row]))
  const wideBoxPos = { ...start.position!, depthSpatial: makeCalibratedGrid(wideBoxRows, 274.16345) } as any
  const wideBoxClearance = summarizeDepthSpatialClearance(wideBoxPos)!
  assert.equal(wideBoxClearance.nearFloorMetres, 0.20)
  const wideBoxEval = evaluateLocomotionGoal(goal, { position: wideBoxPos }, start)
  assert.equal(wideBoxEval.forward, 0)
  assert.match(wideBoxEval.reason!, /Forward path blocked at 0\.20m/)

  // 6. Single noisy speckle cell on flat floor does NOT false-halt
  const speckleRows = e112Rows.map(row => [...row])
  speckleRows[6][3] = 0.12
  const specklePos = { ...start.position!, depthSpatial: makeCalibratedGrid(speckleRows, 276.428) } as any
  assert.equal(summarizeDepthSpatialClearance(specklePos)!.nearFloorMetres, null)
})

test('C17: Physical Test 2 forward 0.50m overshoot with lateral sway completes cleanly without reverse-spin homing (926e9e09)', () => {
  const goal = normalizeLocomotionGoal({ kind: 'distance', direction: 'forward', metres: 0.50, tolerance: 0.10 })
  const origin: EnvironmentLocomotionMeasurement = {
    position: { ...evidence, xMetres: 0, yMetres: 0, headingDegrees: 0, uncertaintyMetres: 0.02 },
  }
  const step0 = evaluateLocomotionGoal(goal, origin, origin)
  assert.equal(step0.reached, false)
  assert.equal(step0.forward, 100)
  assert.equal(step0.turn, 0)
  assert.equal(step0.progress.alongTrackMetres, 0)
  assert.equal(step0.progress.crossTrackMetres, 0)
  assert.equal(step0.progress.remainingMetres, 0.50)

  const midStride = evaluateLocomotionGoal(
    goal,
    { position: { ...origin.position!, xMetres: 0.364, yMetres: 0.118, headingDegrees: 4 } },
    origin,
  )
  assert.equal(midStride.reached, false)
  assert.ok(midStride.forward! > 0, `Forward step must stay strictly positive before completion, got ${midStride.forward}`)
  assert.equal(midStride.turn, -4)
  assert.ok(Math.abs(Number(midStride.progress.alongTrackMetres) - 0.364) < 1e-9)
  assert.ok(Math.abs(Number(midStride.progress.crossTrackMetres) - 0.118) < 1e-9)
  assert.ok(Math.abs(Number(midStride.progress.remainingMetres) - 0.136) < 1e-9)

  // Single-frame overshoot past 0.50m with 14.1 cm lateral sway completes cleanly instead of reverse-homing
  const overshot = evaluateLocomotionGoal(
    goal,
    { position: { ...origin.position!, xMetres: 0.660, yMetres: 0.141, headingDegrees: 5 } },
    origin,
  )
  assert.equal(overshot.reached, true)
  assert.equal(overshot.forward, 0)
  assert.equal(overshot.turn, 0)
  assert.ok(Math.abs(Number(overshot.progress.alongTrackMetres) - 0.660) < 1e-9)
  assert.ok(Math.abs(Number(overshot.progress.crossTrackMetres) - 0.141) < 1e-9)
  assert.equal(overshot.progress.remainingMetres, 0)

  // Large heading perturbation never inverts forward sign and clamps turn to [-60, 60]
  const largeDrift = evaluateLocomotionGoal(
    goal,
    { position: { ...origin.position!, xMetres: 0.20, yMetres: 0.05, headingDegrees: 120 } },
    origin,
  )
  assert.equal(largeDrift.reached, false)
  assert.equal(largeDrift.forward, 35)
  assert.equal(largeDrift.turn, -60)
})

test('C17: Physical Test 5 backup 0.20m overshoot with lateral sway completes cleanly without reversing forward (0ef915fc)', () => {
  const goal = normalizeLocomotionGoal({ kind: 'distance', direction: 'back', metres: 0.20, tolerance: 0.05 })
  const origin: EnvironmentLocomotionMeasurement = {
    position: { ...evidence, xMetres: 0, yMetres: 0, headingDegrees: 0, uncertaintyMetres: 0.02 },
  }
  const step0 = evaluateLocomotionGoal(goal, origin, origin)
  assert.equal(step0.reached, false)
  assert.equal(step0.forward, -100)
  assert.equal(step0.turn, 0)

  const midBack = evaluateLocomotionGoal(
    goal,
    { position: { ...origin.position!, xMetres: -0.15, yMetres: 0.04, headingDegrees: -12 } },
    origin,
  )
  assert.equal(midBack.reached, false)
  assert.ok(midBack.forward! < 0, `Backup step must stay strictly negative before completion, got ${midBack.forward}`)
  assert.equal(midBack.turn, 12)
  assert.ok(Math.abs(Number(midBack.progress.alongTrackMetres) - 0.15) < 1e-9)
  assert.ok(Math.abs(Number(midBack.progress.crossTrackMetres) + 0.04) < 1e-9)

  // Overshooting 0.20m back to 0.25m with 7 cm sway completes cleanly with zero forward/turn
  const overshot = evaluateLocomotionGoal(
    goal,
    { position: { ...origin.position!, xMetres: -0.25, yMetres: 0.07, headingDegrees: -6 } },
    origin,
  )
  assert.equal(overshot.reached, true)
  assert.equal(overshot.forward, 0)
  assert.equal(overshot.turn, 0)
  assert.ok(Math.abs(Number(overshot.progress.alongTrackMetres) - 0.25) < 1e-9)
  assert.equal(overshot.progress.remainingMetres, 0)
})

test('C17: non-crab left/right distance aligns heading to travel axis and never emits negative forward', () => {
  const leftGoal = normalizeLocomotionGoal({ kind: 'distance', direction: 'left', metres: 0.50, tolerance: 0.05 })
  const origin: EnvironmentLocomotionMeasurement = {
    position: { ...evidence, xMetres: 0, yMetres: 0, headingDegrees: 0, uncertaintyMetres: 0.02 },
  }
  const initialEval = evaluateLocomotionGoal(leftGoal, origin, origin)
  assert.equal(initialEval.reached, false)
  assert.equal(initialEval.forward, 35)
  assert.equal(initialEval.turn, 60)

  const alignedEval = evaluateLocomotionGoal(
    leftGoal,
    { position: { ...origin.position!, xMetres: 0, yMetres: 0.20, headingDegrees: 90 } },
    origin,
  )
  assert.equal(alignedEval.reached, false)
  assert.equal(alignedEval.forward, 100)
  assert.equal(alignedEval.turn, 0)

  const doneEval = evaluateLocomotionGoal(
    leftGoal,
    { position: { ...origin.position!, xMetres: 0.10, yMetres: 0.52, headingDegrees: 90 } },
    origin,
  )
  assert.equal(doneEval.reached, true)
  assert.equal(doneEval.forward, 0)
  assert.equal(doneEval.turn, 0)
})

test('P1B: dense cellMinValues + cellMinPixels catch a single-cell thin chair leg while keeping open floors passable and legacy grids unchanged', () => {
  const goal = normalizeLocomotionGoal({ kind: 'distance', direction: 'forward', metres: 0.5, tolerance: 0.08 })
  const cameraToBody = [
    [0, 0, 1, 0.10502882385],
    [-1, 0, 0, 0],
    [0, -1, 0, -0.01390969849],
    [0, 0, 0, 1],
  ]
  const f = 276.428
  const cameraMatrix = [
    [f, 0, 320],
    [0, f, 240],
    [0, 0, 1],
  ]

  // 1. Uncalibrated dense grid: single thin chair leg at cellMinValues[3 * 8 + 3] = 0.22 while center values are all 2.40m
  const values = new Array<number>(64).fill(2.40)
  const cellMinValues = new Array<number>(64).fill(2.40)
  cellMinValues[3 * 8 + 3] = 0.22
  const valid = new Array<boolean>(64).fill(true)
  const cellMinValid = new Array<boolean>(64).fill(true)
  const denseUncalibratedPos = {
    ...start.position!,
    depthSpatial: {
      schema: 'ainekio-depth-grid-v1',
      available: true,
      rows: 8,
      columns: 8,
      values,
      valid,
      cellMinValues,
      cellMinValid,
    },
  } as any
  const denseUncalClearance = summarizeDepthSpatialClearance(denseUncalibratedPos)!
  assert.equal(denseUncalClearance.centerMetres, 0.22)
  assert.ok(effectiveForwardClearanceMetres(denseUncalClearance) <= 0.22)
  const denseUncalEval = evaluateLocomotionGoal(goal, { position: denseUncalibratedPos }, start)
  assert.equal(denseUncalEval.reached, false)
  assert.equal(denseUncalEval.forward, 0)
  assert.equal(denseUncalEval.turn, 0)
  assert.match(denseUncalEval.reason!, /Forward path blocked at 0\.22m/)

  // 1b. Legacy grid WITHOUT cellMinValues ignores single outlier at [3, 3] = 0.22 (backwards compatibility)
  const legacyValues = new Array<number>(64).fill(2.40)
  legacyValues[3 * 8 + 3] = 0.22
  const legacySingleOutlierPos = {
    ...start.position!,
    depthSpatial: {
      schema: 'ainekio-depth-grid-v1',
      available: true,
      rows: 8,
      columns: 8,
      values: legacyValues,
      valid,
    },
  } as any
  assert.equal(summarizeDepthSpatialClearance(legacySingleOutlierPos)!.centerMetres, 2.40)
  assert.equal(evaluateLocomotionGoal(goal, { position: legacySingleOutlierPos }, start).forward, 100)

  // 2. Calibrated dense grid with cellMinPixels:
  //    (a) Flat open floor where each lower-row cell minimum sits at the bottom of the cell stays open (nearFloorMetres === null)
  const hCam = 0.14
  const floorValues: number[] = []
  const floorMinValues: number[] = []
  const floorSamplePixels: Array<[number, number]> = []
  const floorMinPixels: Array<[number, number]> = []
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 8; c += 1) {
      const uCenter = ((c + 0.5) / 8) * 640
      const vCenter = ((r + 0.5) / 8) * 480
      const vBottom = ((r + 0.95) / 8) * 480
      floorSamplePixels.push([uCenter, vCenter])
      if (r >= 5) {
        floorMinPixels.push([uCenter, vBottom])
        floorValues.push((hCam * f) / (vCenter - 240))
        floorMinValues.push((hCam * f) / (vBottom - 240))
      } else {
        floorMinPixels.push([uCenter, vCenter])
        floorValues.push(2.40)
        floorMinValues.push(2.40)
      }
    }
  }
  const openDenseCalibratedPos = {
    ...start.position!,
    depthSpatial: {
      schema: 'ainekio-depth-grid-v1',
      available: true,
      rows: 8,
      columns: 8,
      imageSize: [640, 480],
      cameraMatrix,
      cameraToBody,
      values: floorValues,
      valid,
      samplePixels: floorSamplePixels,
      cellMinValues: floorMinValues,
      cellMinValid,
      cellMinPixels: floorMinPixels,
    },
  } as any
  const openDenseClearance = summarizeDepthSpatialClearance(openDenseCalibratedPos)!
  assert.equal(openDenseClearance.nearFloorMetres, null, 'Flat open floor projected through cellMinPixels must not false-block')
  assert.equal(openDenseClearance.centerMetres, 2.40)
  assert.equal(evaluateLocomotionGoal(goal, { position: openDenseCalibratedPos }, start).forward, 100)

  //    (b) Single-cell thin chair leg in calibrated corridor cell [3, 3] = 0.22 (even when center valid[3*8+3] is false but cellMinValid[3*8+3] is true)
  const calLegMinValues = [...floorMinValues]
  calLegMinValues[3 * 8 + 3] = 0.22
  const sparseValid = [...valid]
  sparseValid[3 * 8 + 3] = false
  const calLegPos = {
    ...start.position!,
    depthSpatial: {
      ...openDenseCalibratedPos.depthSpatial,
      valid: sparseValid,
      cellMinValues: calLegMinValues,
      cellMinValid: new Array<boolean>(64).fill(true),
    },
  } as any
  const calLegClearance = summarizeDepthSpatialClearance(calLegPos)!
  assert.equal(calLegClearance.centerMetres, 0.22)
  assert.ok(effectiveForwardClearanceMetres(calLegClearance) <= 0.22)
  assert.equal(evaluateLocomotionGoal(goal, { position: calLegPos }, start).forward, 0)

  //    (c) Single-cell low obstacle/leg in near-floor row 5 col 3 protruding at 0.21m
  const lowLegMinValues = [...floorMinValues]
  lowLegMinValues[5 * 8 + 3] = 0.21
  const lowLegPos = {
    ...start.position!,
    depthSpatial: {
      ...openDenseCalibratedPos.depthSpatial,
      cellMinValues: lowLegMinValues,
    },
  } as any
  const lowLegClearance = summarizeDepthSpatialClearance(lowLegPos)!
  assert.equal(lowLegClearance.nearFloorMetres, 0.21)
  assert.ok(effectiveForwardClearanceMetres(lowLegClearance) <= 0.21)
  const lowLegEval = evaluateLocomotionGoal(goal, { position: lowLegPos }, start)
  assert.equal(lowLegEval.forward, 0)
  assert.match(lowLegEval.reason!, /Forward path blocked at 0\.21m/)
})

test('P1B: egocentricObstacleRing blind-spot protection halts forward, reverse, and swept-flank turns with factual attribution', () => {
  const makeRing = (
    overrides: Array<{ centerBearingDeg: number; distanceMetres: number | null; ageSeconds: number | null; inCurrentFov: boolean }>,
  ) => {
    const defaultBearings = [0, 30, 60, 90, 120, 150, 180, -150, -120, -90, -60, -30]
    const sectors = defaultBearings.map((bearing, idx) => {
      const hit = overrides.find(item => item.centerBearingDeg === bearing)
      return {
        sector: idx,
        centerBearingDeg: bearing,
        distanceMetres: hit ? hit.distanceMetres : 2.0,
        ageSeconds: hit ? hit.ageSeconds : 0.5,
        inCurrentFov: hit ? hit.inCurrentFov : Math.abs(bearing) <= 30,
      }
    })
    return {
      schema: 'ainekio-egocentric-ring-v1',
      available: true,
      sectors,
    }
  }
  const openDepthGrid = {
    schema: 'ainekio-depth-grid-v1',
    available: true,
    rows: 8,
    columns: 8,
    values: new Array<number>(64).fill(2.4),
    valid: new Array<boolean>(64).fill(true),
  }

  // 1. Forward walk: remembered obstacle dropped below vertical FOV blind spot (bearing 0°, 0.24m, inCurrentFov=false)
  const fwdGoal = normalizeLocomotionGoal({ kind: 'distance', direction: 'forward', metres: 0.5, tolerance: 0.05 })
  const frontBlindRing = makeRing([{ centerBearingDeg: 0, distanceMetres: 0.24, ageSeconds: 2.0, inCurrentFov: false }])
  const fwdPos = { ...start.position!, depthSpatial: openDepthGrid, egocentricObstacleRing: frontBlindRing } as any
  const frontHazard = summarizeEgocentricRingHazard(fwdPos, 'forward')!
  assert.equal(frontHazard.arc, 'front')
  assert.equal(frontHazard.centerBearingDeg, 0)
  assert.equal(frontHazard.distanceMetres, 0.24)
  assert.equal(frontHazard.inCurrentFov, false)
  const fwdEval = evaluateLocomotionGoal(fwdGoal, { position: fwdPos }, start)
  assert.equal(fwdEval.reached, false)
  assert.equal(fwdEval.forward, 0)
  assert.equal(fwdEval.turn, 0)
  assert.match(fwdEval.reason!, /Forward path blocked.*0\.24m.*bearing=0°.*inCurrentFov=false/)

  // Stale ring sector (ageSeconds > 12) does not block
  const staleFrontRing = makeRing([{ centerBearingDeg: 0, distanceMetres: 0.20, ageSeconds: 15.0, inCurrentFov: false }])
  assert.equal(summarizeEgocentricRingHazard({ ...start.position!, egocentricObstacleRing: staleFrontRing } as any, 'forward'), null)
  const staleFwdEval = evaluateLocomotionGoal(fwdGoal, { position: { ...start.position!, depthSpatial: openDepthGrid, egocentricObstacleRing: staleFrontRing } as any }, start)
  assert.equal(staleFwdEval.forward, 100)
  assert.equal(staleFwdEval.reason, undefined)

  // 2. Backward walk: remembered rear obstacle (bearing 180°, 0.24m, inCurrentFov=false) halts cleanly
  const backGoal = normalizeLocomotionGoal({ kind: 'distance', direction: 'back', metres: 0.4, tolerance: 0.05 })
  const rearRing = makeRing([{ centerBearingDeg: 180, distanceMetres: 0.24, ageSeconds: 3.5, inCurrentFov: false }])
  const backPos = { ...start.position!, depthSpatial: openDepthGrid, egocentricObstacleRing: rearRing } as any
  const backEval = evaluateLocomotionGoal(backGoal, { position: backPos }, start)
  assert.equal(backEval.reached, false)
  assert.equal(backEval.forward, 0)
  assert.equal(backEval.turn, 0)
  assert.match(backEval.reason!, /Rear path blocked.*0\.24m.*bearing=180°.*inCurrentFov=false/)

  // 3. Left relativeTurn: pure-turn leg-sweep hazard (±55°..±125° < 0.15m) at +60° @ 0.13m pauses left turn, while turning RIGHT away from it is permitted
  const leftTurnGoal = normalizeLocomotionGoal({ kind: 'relativeTurn', degrees: 60, tolerance: 3 })
  const rightTurnGoal = normalizeLocomotionGoal({ kind: 'relativeTurn', degrees: -60, tolerance: 3 })
  const yawStart = { yaw: { ...evidence, source: 'imu', degrees: 0, uncertaintyDegrees: null } }
  const leftFlankRing = makeRing([{ centerBearingDeg: 60, distanceMetres: 0.13, ageSeconds: 1.5, inCurrentFov: false }])
  const leftTurnOnPos = evaluateLocomotionGoal(
    leftTurnGoal,
    { ...yawStart, position: { ...start.position!, egocentricObstacleRing: leftFlankRing } as any },
    yawStart,
  )
  assert.equal(leftTurnOnPos.reached, false)
  assert.equal(leftTurnOnPos.forward, 0)
  assert.equal(leftTurnOnPos.turn, 0)
  assert.match(leftTurnOnPos.reason!, /left flank.*0\.13m.*bearing=\+60°.*inCurrentFov=false/)

  // Also supports top-level measurement.egocentricObstacleRing
  const leftTurnTopLevel = evaluateLocomotionGoal(
    leftTurnGoal,
    { ...yawStart, egocentricObstacleRing: leftFlankRing } as any,
    yawStart,
  )
  assert.equal(leftTurnTopLevel.turn, 0)
  assert.match(leftTurnTopLevel.reason!, /left flank.*0\.13m.*bearing=\+60°.*inCurrentFov=false/)

  // Turning right (away from +60° obstacle) remains allowed
  const rightTurnAway = evaluateLocomotionGoal(
    rightTurnGoal,
    { ...yawStart, egocentricObstacleRing: leftFlankRing } as any,
    yawStart,
  )
  assert.equal(rightTurnAway.reached, false)
  assert.equal(rightTurnAway.reason, undefined)
  assert.ok(rightTurnAway.turn! < 0)

  // Obstacle at +60° @ 0.17m (>= 0.15m pure-turn leg-sweep threshold) or forward-corner wall at -45° @ 0.14m (outside ±55°..±125°) does NOT trap an in-place turn
  const safeFlankRing = makeRing([{ centerBearingDeg: 60, distanceMetres: 0.17, ageSeconds: 1.0, inCurrentFov: false }])
  const safeLeftTurn = evaluateLocomotionGoal(
    leftTurnGoal,
    { ...yawStart, egocentricObstacleRing: safeFlankRing } as any,
    yawStart,
  )
  assert.equal(safeLeftTurn.reason, undefined)
  assert.ok(safeLeftTurn.turn! > 0)

  const cornerEscapeRing = makeRing([{ centerBearingDeg: -45, distanceMetres: 0.14, ageSeconds: 0.4, inCurrentFov: true }])
  const cornerEscapeTurn = evaluateLocomotionGoal(
    rightTurnGoal,
    { ...yawStart, egocentricObstacleRing: cornerEscapeRing } as any,
    yawStart,
  )
  assert.equal(cornerEscapeTurn.reason, undefined)
  assert.ok(cornerEscapeTurn.turn! < 0)

  // Right relativeTurn pauses on -60° (and 300° wrapped -> -60°) leg-sweep hazard < 0.15m
  const rightFlankRing = makeRing([{ centerBearingDeg: -60, distanceMetres: 0.12, ageSeconds: null, inCurrentFov: true }])
  const rightTurnPaused = evaluateLocomotionGoal(
    rightTurnGoal,
    { ...yawStart, egocentricObstacleRing: rightFlankRing } as any,
    yawStart,
  )
  assert.equal(rightTurnPaused.turn, 0)
  assert.match(rightTurnPaused.reason!, /right flank.*0\.12m.*bearing=-60°.*inCurrentFov=true/)

  const wrappedRightRing = {
    schema: 'ainekio-egocentric-ring-v1',
    available: true,
    sectors: [{ sector: 10, centerBearingDeg: 300, distanceMetres: 0.14, ageSeconds: 0.8, inCurrentFov: false }],
  }
  const wrappedRightHazard = summarizeEgocentricRingHazard(wrappedRightRing, 'turn_right')!
  assert.equal(wrappedRightHazard.arc, 'right_flank')
  assert.equal(wrappedRightHazard.centerBearingDeg, -60)
})

test('261e0411 incident replay: IMU-leveled spatial clearance + foot-support ground plane halts low-wide box before 0.30m and trackLocomotionProgress halts >40° rotational-slip yaw twist', () => {
  const walkGoal = normalizeLocomotionGoal({ kind: 'distance', direction: 'forward', metres: 1.5, tolerance: 0.08 })
  const K = [[319.24627685546875, 0, 320], [0, 319.24627685546875, 240], [0, 0, 1]]
  const T = [[0, 0, 1, 0.10502882385], [-1, 0, 0, 0], [0, -1, 0, -0.01390969849], [0, 0, 0, 1]]
  const allTrue = new Array<boolean>(64).fill(true)

  // 1. Verbatim recorded fc=173 & fc=199 low-box frames from ainekio-p4-e6ebe5 (previously 0.304m and 0.321m -> missed <0.30m cutoff)
  const fc173Pos: any = {
    available: true,
    source: 'moge2-imu-landmark-odometry',
    robotId: 'ainekio-p4-e6ebe5',
    referenceId: 'fbee8e7ff70a43bb9ec6503995a5ad86',
    frameCounter: 173,
    frameId: 'ainekio-camera-a40fa315-ainekio-p4-e6ebe5-5-173',
    observedAt: '2026-12-22T20:52:26.942530+00:00',
    expiresAt: '2026-12-22T20:52:29.442530+00:00',
    xMetres: 1.1253,
    yMetres: -0.1778,
    headingDegrees: -9.883,
    attitude: { available: true, orientation_wxyz: [0.961629, 0.077922, 0.100165, -0.243239] },
    depthSpatial: {
      schema: 'ainekio-depth-grid-v1',
      available: true,
      rows: 8,
      columns: 8,
      imageSize: [640, 480],
      cameraMatrix: K,
      cameraToBody: T,
      values: [2.6296, 2.8123, 2.7421, 2.5238, 2.4606, 2.0813, 2.0621, 2.0891, 3.3129, 4.2984, 4.4494, 3.8856, 3.0994, 1.8686, 2.118, 2.1164, 3.4306, 5.2807, 5.4332, 6.5484, 2.4571, 1.9624, 1.8101, 2.1381, 0.8844, 0.7774, 0.7481, 0.7698, 0.7153, 0.6673, 0.6369, 0.6237, 0.422, 0.4174, 0.4234, 0.4301, 0.4288, 0.4266, 0.4228, 0.427, 0.359, 0.3576, 0.3606, 0.3654, 0.3679, 0.3686, 0.3708, 0.3718, 0.3272, 0.3234, 0.3288, 0.3371, 0.3414, 0.3444, 0.3457, 0.3471, 0.3086, 0.3083, 0.3143, 0.3225, 0.3275, 0.3315, 0.3327, 0.3372],
      valid: allTrue,
      cellMinValues: [2.2493, 2.3271, 2.2257, 2.133, 1.7164, 1.6322, 1.7435, 1.9083, 2.2164, 3.3355, 3.0112, 2.9533, 1.7686, 1.6875, 1.2959, 1.2722, 1.9827, 3.1704, 3.063, 3.1548, 1.845, 1.3603, 1.3539, 1.2716, 0.487, 0.483, 0.4851, 0.4977, 0.4932, 0.4866, 0.4785, 0.4762, 0.3849, 0.3833, 0.3849, 0.3912, 0.3902, 0.3898, 0.3891, 0.3913, 0.3394, 0.3383, 0.3396, 0.3451, 0.3536, 0.355, 0.3547, 0.3561, 0.3142, 0.3143, 0.3163, 0.3244, 0.3316, 0.3362, 0.3376, 0.3394, 0.2991, 0.301, 0.3039, 0.3113, 0.3185, 0.3251, 0.3267, 0.3308],
      cellMinValid: allTrue,
      cellMinPixels: [[0, 0], [159, 0], [239, 0], [319, 0], [399, 5], [464, 0], [480, 59], [639, 0], [0, 105], [80, 60], [210, 60], [319, 60], [399, 60], [464, 60], [559, 90], [589, 116], [0, 179], [141, 179], [220, 153], [240, 168], [399, 120], [467, 176], [496, 136], [594, 120], [79, 239], [147, 239], [160, 239], [319, 239], [399, 239], [479, 239], [559, 239], [572, 239], [79, 299], [131, 299], [160, 299], [240, 299], [371, 299], [478, 299], [492, 299], [560, 299], [10, 359], [111, 359], [160, 359], [240, 359], [320, 359], [454, 359], [493, 359], [582, 359], [0, 419], [99, 419], [160, 419], [240, 419], [320, 419], [400, 419], [523, 419], [560, 419], [1, 479], [89, 479], [160, 479], [240, 479], [320, 479], [400, 479], [480, 479], [569, 479]],
    },
  }
  const fc173Clearance = summarizeDepthSpatialClearance(fc173Pos)!
  assert.ok(fc173Clearance.nearFloorMetres !== null && fc173Clearance.nearFloorMetres < 0.30, `fc=173 expected <0.30m nearFloorMetres, got ${fc173Clearance.nearFloorMetres}`)
  const fc173Eval = evaluateLocomotionGoal(
    walkGoal,
    { position: fc173Pos },
    { position: { ...fc173Pos, xMetres: 1.0, yMetres: -0.18 } },
    Date.parse(fc173Pos.observedAt) + 50,
  )
  assert.equal(fc173Eval.forward, 0)
  assert.match(fc173Eval.reason!, /Forward path blocked at 0\.25m/)

  const fc199Pos: any = {
    ...fc173Pos,
    frameCounter: 199,
    frameId: 'ainekio-camera-a40fa315-ainekio-p4-e6ebe5-5-199',
    observedAt: '2026-12-22T20:52:48.054300+00:00',
    expiresAt: '2026-12-22T20:52:50.554300+00:00',
    xMetres: 1.8609,
    yMetres: -0.0226,
    headingDegrees: 33.7,
    attitude: { available: true, orientation_wxyz: [0.983807, 0.043715, 0.112844, 0.13221] },
    depthSpatial: {
      ...fc173Pos.depthSpatial,
      values: [0.8366, 1.4003, 1.6513, 1.6305, 1.4501, 1.6345, 1.1443, 0.8848, 0.9107, 1.4142, 1.2145, 2.1291, 1.985, 2.024, 1.1859, 0.9349, 0.7743, 1.2467, 1.2532, 2.0546, 2.6372, 2.6878, 1.2983, 1.0184, 0.7643, 0.9498, 1.265, 1.8907, 2.7882, 2.4477, 1.2683, 0.9537, 0.6787, 0.6742, 0.6893, 0.6622, 0.6256, 0.5908, 0.5609, 0.5289, 0.5161, 0.5102, 0.5033, 0.487, 0.4702, 0.4511, 0.4338, 0.4192, 0.4383, 0.4312, 0.4209, 0.4091, 0.3964, 0.3825, 0.373, 0.3606, 0.3893, 0.3809, 0.3705, 0.3608, 0.351, 0.3427, 0.3329, 0.3232],
      cellMinValues: [0.7461, 1.1078, 1.4442, 1.3531, 1.2895, 1.3068, 1.0154, 0.7837, 0.7281, 1.1115, 1.2017, 1.7454, 1.663, 1.6667, 1.0488, 0.8386, 0.7023, 0.8413, 1.2252, 1.3843, 2.186, 1.831, 1.1233, 0.941, 0.6985, 0.8404, 0.9428, 0.8819, 0.8075, 0.7401, 0.6707, 0.6096, 0.5788, 0.5787, 0.5703, 0.543, 0.517, 0.4965, 0.4744, 0.4573, 0.4685, 0.4603, 0.4536, 0.4371, 0.4225, 0.4068, 0.394, 0.3831, 0.4104, 0.3997, 0.3881, 0.3783, 0.3646, 0.3559, 0.3473, 0.3367, 0.3648, 0.3555, 0.3448, 0.3366, 0.3282, 0.3213, 0.3128, 0.3016],
      cellMinPixels: [[0, 59], [80, 0], [160, 0], [319, 0], [362, 0], [401, 0], [559, 35], [639, 38], [0, 119], [80, 60], [192, 94], [319, 60], [384, 60], [400, 60], [559, 60], [639, 60], [0, 179], [80, 179], [189, 120], [240, 171], [320, 179], [479, 160], [559, 120], [639, 120], [0, 187], [80, 187], [160, 239], [319, 239], [399, 239], [479, 239], [559, 239], [639, 239], [0, 299], [124, 299], [239, 299], [319, 299], [399, 299], [479, 299], [559, 299], [639, 299], [0, 359], [159, 359], [239, 359], [319, 359], [399, 359], [479, 359], [559, 359], [639, 359], [79, 419], [159, 419], [239, 419], [319, 419], [399, 419], [479, 419], [559, 419], [639, 419], [1, 479], [159, 479], [239, 479], [319, 479], [399, 479], [479, 479], [558, 479], [639, 479]],
    },
  }
  const fc199Eval = evaluateLocomotionGoal(
    walkGoal,
    { position: fc199Pos },
    { position: { ...fc199Pos, xMetres: 1.5945, yMetres: -0.1845, headingDegrees: -9.13 } },
    Date.parse(fc199Pos.observedAt) + 50,
  )
  assert.equal(fc199Eval.forward, 0)
  assert.match(fc199Eval.reason!, /Forward path blocked at 0\.26m/)

  // 2. Wide low box spanning ALL 8 columns (c=0..7) in rows 5..7 at 0.24m forward range (5 cm tall box top at zBody = -0.065m above -0.115m foot plane):
  //    Previously computeRowFloorBaseline fit its 25th-percentile baseline to the box itself (nearFloorMetres = null)!
  const wideBoxVals: number[] = []
  const wideBoxPxs: Array<[number, number]> = []
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 8; c += 1) {
      const u = ((c + 0.5) / 8) * 640
      const v = ((r + 0.5) / 8) * 480
      wideBoxPxs.push([u, v])
      if (r >= 5) {
        // Flat top of a 5 cm tall wide box (zBody = -0.065m -> yCam = 0.0511m -> zOpt = yCam * fy / (v - cy), clamped to [0.18, 0.27])
        const zOpt = Math.max(0.18, Math.min(0.27, (0.0511 * 319.24627685546875) / (v - 240)))
        wideBoxVals.push(zOpt)
      } else {
        wideBoxVals.push(2.20)
      }
    }
  }
  const wideBoxPos: any = {
    ...fc173Pos,
    attitude: { available: true, orientation_wxyz: [1, 0, 0, 0] },
    depthSpatial: {
      schema: 'ainekio-depth-grid-v1',
      available: true,
      rows: 8,
      columns: 8,
      imageSize: [640, 480],
      cameraMatrix: K,
      cameraToBody: T,
      values: wideBoxVals,
      valid: allTrue,
      cellMinValues: wideBoxVals,
      cellMinValid: allTrue,
      cellMinPixels: wideBoxPxs,
    },
  }
  const wideBoxClearance = summarizeDepthSpatialClearance(wideBoxPos)!
  assert.ok(wideBoxClearance.nearFloorMetres !== null && wideBoxClearance.nearFloorMetres < 0.30,
    `8-column wide low box above foot-support ground plane must not become its own floor baseline; got ${wideBoxClearance.nearFloorMetres}`)

  // 3. Verbatim 261e0411 rotational-slip trajectory (fc=191 -> fc=196 -> fc=198):
  //    Visual odometry drifted xMetres 1.5945 -> 1.7687 -> 1.8841 while body twisted yaw -28.249° -> +0.833° -> +20.326° (+48.6° twist).
  const initial261: EnvironmentLocomotionMeasurement = {
    position: {
      available: true,
      source: 'moge2-imu-landmark-odometry',
      robotId: 'ainekio-p4-e6ebe5',
      referenceId: 'fbee8e7ff70a43bb9ec6503995a5ad86',
      frameCounter: 191,
      frameId: 'fc-191',
      observedAt: '2026-12-22T20:52:40.636Z',
      xMetres: 1.5945,
      yMetres: -0.1845,
      headingDegrees: -9.13,
      uncertaintyMetres: null,
    } as any,
    yaw: {
      available: true,
      source: 'body-imu',
      robotId: 'ainekio-p4-e6ebe5',
      referenceId: 'yaw-ref-5',
      degrees: -28.249,
      uncertaintyDegrees: null,
      observedAt: '2026-12-22T20:52:40.636Z',
    },
  }
  const eval191 = evaluateLocomotionGoal(walkGoal, initial261, initial261, Date.parse('2026-12-22T20:52:40.700Z'))
  let stall = trackLocomotionProgress(walkGoal, eval191.progress, initial261, undefined, Date.parse('2026-12-22T20:52:40.700Z'), initial261, 'walk')
  assert.equal(stall.stalledReason, undefined)

  // At fc=196 (+29.1° yaw twist, >20°), apparent xMetres drift (1.5945 -> 1.7687) must NOT reset stalledSamples to 0
  const meas196: EnvironmentLocomotionMeasurement = {
    position: { ...initial261.position!, frameCounter: 196, frameId: 'fc-196', observedAt: '2026-12-22T20:52:44.917Z', xMetres: 1.7687, yMetres: -0.1873, headingDegrees: -3.178 } as any,
    yaw: { ...initial261.yaw!, degrees: 0.833, observedAt: '2026-12-22T20:52:44.917Z' },
  }
  const eval196 = evaluateLocomotionGoal(walkGoal, meas196, initial261, Date.parse('2026-12-22T20:52:44.950Z'))
  stall = trackLocomotionProgress(walkGoal, eval196.progress, meas196, stall.tracker, Date.parse('2026-12-22T20:52:44.950Z'), initial261, 'walk')
  assert.equal(stall.tracker?.stalledSamples, 1, 'Rotational slip during >20° yaw twist must not reset progress stall counter')

  // At fc=198 (+48.6° yaw twist, >40°), straight walk halts immediately with uncommanded yaw deflection
  const meas198: EnvironmentLocomotionMeasurement = {
    position: { ...initial261.position!, frameCounter: 198, frameId: 'fc-198', observedAt: '2026-12-22T20:52:46.945Z', xMetres: 1.8841, yMetres: -0.1333, headingDegrees: 23.28 } as any,
    yaw: { ...initial261.yaw!, degrees: 20.326, observedAt: '2026-12-22T20:52:46.945Z' },
  }
  const eval198 = evaluateLocomotionGoal(walkGoal, meas198, initial261, Date.parse('2026-12-22T20:52:47.000Z'))
  stall = trackLocomotionProgress(walkGoal, eval198.progress, meas198, stall.tracker, Date.parse('2026-12-22T20:52:47.000Z'), initial261, 'walk')
  assert.match(stall.stalledReason!, /uncommanded yaw deflection of \+48\.6° exceeded 40° straight-walk limit/)
})
