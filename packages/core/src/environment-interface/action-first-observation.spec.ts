import assert from 'node:assert/strict'
import test from 'node:test'

import { getQueueManager } from '../queue/index.js'
import { environmentObservationNeedsCognition } from '../api/handlers/environment-bridge.js'
import {
  enqueueEnvironmentAction,
  recordEnvironmentActionResult,
  sanitizeEnvironmentBridgeObservation,
} from './store.js'

test('image acquisition and motion use distinct resources without artificial dispatch deadlines', () => {
  const manager = getQueueManager()
  const originalState = manager.exportState()
  try {
    manager.clear()
    const queuedAt = new Date().toISOString()
    const imageRequest = enqueueEnvironmentAction({
      type: 'captureImage',
      sessionId: 'robot-1',
      createdAt: queuedAt,
    })
    const imageTask = manager.findTask(task => task.input?.id === imageRequest.id)
    assert.equal(imageTask?.resource, 'environment-camera:robot-1')
    assert.equal(imageTask?.deadline, undefined)

    manager.clear()
    const controlQueuedAt = new Date().toISOString()
    const controlRequest = enqueueEnvironmentAction({
      type: 'requestMotion',
      description: 'model-authored-motion',
      sessionId: 'robot-1',
      createdAt: controlQueuedAt,
    })
    const controlTask = manager.findTask(task => task.input?.id === controlRequest.id)
    assert.equal(controlTask?.resource, 'environment:robot-1')
    assert.equal(controlTask?.deadline, undefined)
  } finally {
    manager.importState(originalState)
  }
})

test('completed robot actions do not synthesize a workflow-specific recapture', () => {
  const manager = getQueueManager()
  const originalState = manager.exportState()
  try {
    manager.clear()
    const action = enqueueEnvironmentAction({
      type: 'requestMotion',
      description: 'model-authored-motion',
      sessionId: 'robot-1',
      metadata: {
        robotObserver: {
          cycleId: 'observer-cycle',
          step: 2,
          triggerSource: 'autonomy',
          graph: 'environment',
          requestedBy: 'environment-perception',
        },
      },
    }, { username: 'owner', source: 'autonomy' })
    manager.claim(action.id, 'environment-adapter:robot-1')

    const completed = recordEnvironmentActionResult({
      id: 'observer-action-complete',
      timestamp: new Date().toISOString(),
      type: 'completed',
      message: 'done',
      actionId: action.id,
    })
    assert.equal('postActionObservation' in (completed ?? {}), false)
    assert.equal(manager.getAllTasks().some(task => task.input.type === 'captureImage'), false)
  } finally {
    manager.importState(originalState)
  }
})

test('a failed autonomous observation capture returns to its autonomy graph for revision', () => {
  const manager = getQueueManager()
  const originalState = manager.exportState()
  try {
    manager.clear()
    const capture = enqueueEnvironmentAction({
      type: 'captureImage',
      sessionId: 'robot-1',
      metadata: {
        robotObserver: {
          cycleId: 'autonomy-failed-capture',
          step: 1,
          triggerSource: 'autonomy',
          requestedBy: 'robot-autonomy-controller',
          graph: 'environment',
          instruction: 'Observe the environment and choose the next autonomous action.',
        },
      },
    }, {
      username: 'owner',
      source: 'autonomy',
      correlationId: 'autonomy-failed-capture',
    })
    const observation = sanitizeEnvironmentBridgeObservation({
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      sessionId: 'robot-1',
      timestamp: new Date().toISOString(),
      capabilities: { actions: ['captureImage'], visual: true },
      feedback: [{
        id: 'capture-expired',
        timestamp: new Date().toISOString(),
        type: 'expired',
        message: 'capture expired',
        actionId: capture.id,
      }],
    })
    assert.equal(environmentObservationNeedsCognition(observation), true)
  } finally {
    manager.importState(originalState)
  }
})
