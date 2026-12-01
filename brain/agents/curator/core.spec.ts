import assert from 'node:assert/strict'
import test from 'node:test'

import { buildCuratorGraphContext, loadCuratorGraph, normalizeCuratorOptions, parseCuratorArgs } from './core.js'

test('Curator CLI options are strict and expose bounded batch controls', () => {
  assert.deepEqual(
    parseCuratorArgs(['--username', 'test-user', '--all', '--limit=25', '--max-batches', '4', '--temperature', '0.2']),
    {
      username: 'test-user',
      singleUser: false,
      all: true,
      limit: 25,
      maxBatches: 4,
      temperature: 0.2,
    },
  )
  assert.equal(parseCuratorArgs([], 'trigger-user').username, 'trigger-user')
  assert.throws(() => parseCuratorArgs(['--unknown']), /Unknown curator option/)
  assert.throws(() => parseCuratorArgs(['--limit', '0']), /between 1 and 500/)
  assert.throws(() => parseCuratorArgs(['--temperature', '1.1']), /between 0 and 1/)
  assert.throws(() => normalizeCuratorOptions({ username: '../escape' }), /Invalid username format/)
})

test('Curator passes runtime options via context without mutating canonical graph nodes', async () => {
  const graph = await loadCuratorGraph()
  const loader = graph.nodes.find(node => node.data.nodeType === 'uncurated_memory_loader')
  const llm = graph.nodes.find(node => node.data.nodeType === 'curator_llm')
  assert.equal(loader?.data.properties.limit, 20)
  assert.equal(llm?.data.properties.temperature, 0.3)
  assert.equal(graph.nodes.some(node => node.data.nodeType === 'training_pair_appender'), false)

  const context = buildCuratorGraphContext('test-user', {
    limit: 7,
    temperature: 0.1,
    cutoff: '2026-11-27T00:00:00.000Z',
  })
  assert.equal(context.userId, 'test-user')
  assert.equal(context.username, 'test-user')
  assert.equal(context.curatorLimit, 7)
  assert.equal(context.curatorTemperature, 0.1)
  assert.equal(context.curatorCutoff, '2026-11-27T00:00:00.000Z')
})
