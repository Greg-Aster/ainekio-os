import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveBodyEventGraph } from './body-events.js'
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
