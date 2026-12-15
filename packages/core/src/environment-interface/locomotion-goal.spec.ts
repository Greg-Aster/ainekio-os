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

  // 3. Left relativeTurn: leg-sweep hazard at +60° @ 0.17m pauses left turn, while turning RIGHT away from it is permitted
  const leftTurnGoal = normalizeLocomotionGoal({ kind: 'relativeTurn', degrees: 60, tolerance: 3 })
  const rightTurnGoal = normalizeLocomotionGoal({ kind: 'relativeTurn', degrees: -60, tolerance: 3 })
  const yawStart = { yaw: { ...evidence, source: 'imu', degrees: 0, uncertaintyDegrees: null } }
  const leftFlankRing = makeRing([{ centerBearingDeg: 60, distanceMetres: 0.17, ageSeconds: 1.5, inCurrentFov: false }])
  const leftTurnOnPos = evaluateLocomotionGoal(
    leftTurnGoal,
    { ...yawStart, position: { ...start.position!, egocentricObstacleRing: leftFlankRing } as any },
    yawStart,
  )
  assert.equal(leftTurnOnPos.reached, false)
  assert.equal(leftTurnOnPos.forward, 0)
  assert.equal(leftTurnOnPos.turn, 0)
  assert.match(leftTurnOnPos.reason!, /left flank.*0\.17m.*bearing=\+60°.*inCurrentFov=false/)

  // Also supports top-level measurement.egocentricObstacleRing
  const leftTurnTopLevel = evaluateLocomotionGoal(
    leftTurnGoal,
    { ...yawStart, egocentricObstacleRing: leftFlankRing } as any,
    yawStart,
  )
  assert.equal(leftTurnTopLevel.turn, 0)
  assert.match(leftTurnTopLevel.reason!, /left flank.*0\.17m.*bearing=\+60°.*inCurrentFov=false/)

  // Turning right (away from +60° obstacle) remains allowed
  const rightTurnAway = evaluateLocomotionGoal(
    rightTurnGoal,
    { ...yawStart, egocentricObstacleRing: leftFlankRing } as any,
    yawStart,
  )
  assert.equal(rightTurnAway.reached, false)
  assert.equal(rightTurnAway.reason, undefined)
  assert.ok(rightTurnAway.turn! < 0)

  // Obstacle at +60° @ 0.24m (>= 0.20m leg-sweep threshold) does not pause an in-place turn
  const safeFlankRing = makeRing([{ centerBearingDeg: 60, distanceMetres: 0.24, ageSeconds: 1.0, inCurrentFov: false }])
  const safeLeftTurn = evaluateLocomotionGoal(
    leftTurnGoal,
    { ...yawStart, egocentricObstacleRing: safeFlankRing } as any,
    yawStart,
  )
  assert.equal(safeLeftTurn.reason, undefined)
  assert.ok(safeLeftTurn.turn! > 0)

  // Right relativeTurn pauses on -60° (and 300° wrapped -> -60°) leg-sweep hazard < 0.20m
  const rightFlankRing = makeRing([{ centerBearingDeg: -60, distanceMetres: 0.16, ageSeconds: null, inCurrentFov: true }])
  const rightTurnPaused = evaluateLocomotionGoal(
    rightTurnGoal,
    { ...yawStart, egocentricObstacleRing: rightFlankRing } as any,
    yawStart,
  )
  assert.equal(rightTurnPaused.turn, 0)
  assert.match(rightTurnPaused.reason!, /right flank.*0\.16m.*bearing=-60°.*inCurrentFov=true/)

  const wrappedRightRing = {
    schema: 'ainekio-egocentric-ring-v1',
    available: true,
    sectors: [{ sector: 10, centerBearingDeg: 300, distanceMetres: 0.18, ageSeconds: 0.8, inCurrentFov: false }],
  }
  const wrappedRightHazard = summarizeEgocentricRingHazard(wrappedRightRing, 'turn_right')!
  assert.equal(wrappedRightHazard.arc, 'right_flank')
  assert.equal(wrappedRightHazard.centerBearingDeg, -60)
})
