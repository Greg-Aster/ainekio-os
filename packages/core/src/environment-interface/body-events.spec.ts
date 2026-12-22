import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compactBodyEventForEnvelope, resolveBodyEventGraph } from './body-events.js'
import { buildToolLoopInitialUserMessage } from './tool-loop.js'
import type { EnvironmentObservation } from './types.js'

const observation = (kind?: string): EnvironmentObservation => ({
  sessionId: 'fixture-body', environmentId: 'fixture', adapter: 'ainekio-gateway',
  timestamp: '2026-10-19T15:00:00Z', capabilities: { actions: [] },
  state: { bodyEvent: { name: 'body_event', event_id: 'fixture-event', data: { kind } } },
})

test('all reported body events route into unified Environment Mode', () => {
  for (const kind of ['tipped', 'rapid_movement', 'servo_stall', 'wake', 'boot', 'request', 'unknown', undefined]) {
    assert.equal(resolveBodyEventGraph(observation(kind)), 'environment')
  }
  const request = observation('request')
  request.text = [{ id: 'fixture-request', source: 'player', text: 'I tipped it and shook it.', timestamp: request.timestamp }]
  assert.equal(resolveBodyEventGraph(request), 'environment', 'Request wording routes to unified Environment Mode')
})

test('wake events across boot and sleep reasons route into unified Environment Mode', () => {
  const boot = observation('wake')
  boot.state = { bodyEvent: { data: { kind: 'wake', reason: 'boot' } } }
  assert.equal(resolveBodyEventGraph(boot), 'environment')
  boot.state = { bodyEvent: { data: { kind: 'wake', reason: 'sleep' } } }
  assert.equal(resolveBodyEventGraph(boot), 'environment')
})

test('compactBodyEventForEnvelope strips raw 12-servo ADC/mV/sampled_us blobs while preserving attributed dynamics, attitude, stance, and named faulted joints', () => {
  const bloatedRapidMovement = {
    t: 'event',
    name: 'body_event',
    robot_id: 'ainekio-p4-e6ebe5',
    epoch: 1,
    event_id: 'dafd544349334f40b206277d5c1c09a3',
    data: {
      kind: 'rapid_movement',
      rotation_dps: 245.678,
      acceleration_change_g: 1.432,
      joint_mask: 88,
      joints: [
        { id: 3, name: 'rear_right_shoulder', signal_millivolts: 1587, raw_adc: 1920, reasons: ['below_calibration'] },
      ],
      imu: {
        boot_id: 4042879802,
        timestamp_us: 219461487,
        age_us: 2477,
        accepted_samples: 45012,
        orientation_wxyz: [1, 0, 0, 0],
        acceleration_m_s2: [-0.29, 0.34, 9.88],
        angular_rate_rad_s: [0.01, -0.02, 0.0],
        joint_feedback: {
          sampled_us: new Array(12).fill(219460000),
          raw_adc: new Array(12).fill(2048),
          signal_millivolts: new Array(12).fill(1650),
          filtered_model_deg: [0, -5.8, -61.8, 0, -5.8, -61.8, 0, -5.8, -61.8, 0, -5.8, -61.8],
          commanded_model_deg: [0, -5.8, -61.8, 0, -5.8, -61.8, 0, -5.8, -61.8, 0, -5.8, -61.8],
          velocity_deg_s: new Array(12).fill(0.4),
        },
      },
    },
  }
  const compacted = compactBodyEventForEnvelope(bloatedRapidMovement) as any
  assert.equal(compacted.event_id, 'dafd544349334f40b206277d5c1c09a3')
  assert.equal(compacted.kind, 'rapid_movement')
  assert.equal(compacted.data.kind, 'rapid_movement')
  assert.equal(compacted.data.rotation_dps, 245.68)
  assert.equal(compacted.data.acceleration_change_g, 1.43)
  assert.equal(compacted.data.stance, 'stand')
  assert.deepEqual(compacted.data.attitude, { roll_deg: 0, pitch_deg: 0, yaw_deg: 0 })
  assert.deepEqual(compacted.data.faulted_joints, [{ id: 3, name: 'rear_right_shoulder', reasons: ['below_calibration'] }])
  assert.equal('imu' in compacted.data, false)
  assert.equal(JSON.stringify(compacted).includes('raw_adc'), false)
  assert.equal(JSON.stringify(compacted).includes('signal_millivolts'), false)
  assert.equal(JSON.stringify(compacted).includes('sampled_us'), false)

  const userEnvelope = buildToolLoopInitialUserMessage({
    origin: 'body_event',
    request: 'Body event: rapid_movement',
    bodyEvent: bloatedRapidMovement,
    timestamp: '2026-12-22T22:36:09.594Z',
  })
  assert.ok(userEnvelope.length < 700, `Expected compact body_event envelope (< 700 chars), got ${userEnvelope.length}`)
})
