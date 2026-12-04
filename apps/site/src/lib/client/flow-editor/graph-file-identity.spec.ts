import assert from 'node:assert/strict'
import test from 'node:test'
import {
  cognitiveModeGraphName,
  normalizeGraphFileName,
  overwritesDifferentGraph,
  saveDialogFileName,
} from './graph-file-identity'

test('the current loaded filename remains the default save target', () => {
  assert.equal(
    saveDialogFileName('environment-mode', 'Environment Mode'),
    'environment-mode',
  )
})

test('a new graph derives a safe filename from its display name', () => {
  assert.equal(saveDialogFileName('', 'Mood Persona Review (Draft)'), 'mood-persona-review-draft')
  assert.equal(normalizeGraphFileName('My Graph.JSON'), 'my-graph-json')
})

test('only an existing graph other than the loaded graph needs overwrite confirmation', () => {
  const known = ['environment-mode', 'robot-autonomy-executor']
  assert.equal(overwritesDifferentGraph('environment-mode', 'environment-mode', known), false)
  assert.equal(overwritesDifferentGraph('environment-mode', 'new-workflow', known), false)
  assert.equal(overwritesDifferentGraph('environment-mode', 'robot-autonomy-executor', known), true)
})

test('cognitive modes map to canonical graph filenames without 404ing in agent or emulation modes', () => {
  assert.equal(cognitiveModeGraphName('environment'), 'environment-mode')
  assert.equal(cognitiveModeGraphName('dual'), 'dual-mode')
  assert.equal(cognitiveModeGraphName('agent'), 'dual-mode')
  assert.equal(cognitiveModeGraphName('emulation'), 'dual-mode')
  assert.equal(cognitiveModeGraphName(' AGENT '), 'dual-mode')
  assert.equal(cognitiveModeGraphName(null), null)
  assert.equal(cognitiveModeGraphName(undefined), null)
  assert.equal(cognitiveModeGraphName(''), null)
  assert.equal(cognitiveModeGraphName('unknown-mode'), null)
})
