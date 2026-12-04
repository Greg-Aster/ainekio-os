import assert from 'node:assert/strict'
import test from 'node:test'

import { parseEnvironmentTrainingCuratorArgs, run } from './core.js'

test('environment-training-curator CLI parsing is strict and supports = syntax', () => {
  assert.deepEqual(
    parseEnvironmentTrainingCuratorArgs(['--username=alice', '--bank=decision', '--limit=25', '--force']),
    { username: 'alice', bank: 'decision', limit: 25, force: true },
  )
  assert.deepEqual(
    parseEnvironmentTrainingCuratorArgs(['--limit', '5'], 'bob'),
    { username: 'bob', bank: 'decision', limit: 5, force: false },
  )
  assert.equal(parseEnvironmentTrainingCuratorArgs(['--username', 'bob'], 'bob').username, 'bob')
  assert.throws(() => parseEnvironmentTrainingCuratorArgs(['--unknown-flag']), /Unknown argument/)
  assert.throws(() => parseEnvironmentTrainingCuratorArgs(['--username', '--force']), /requires a username/)
  assert.throws(() => parseEnvironmentTrainingCuratorArgs(['--username=../escape']), /Invalid username format/)
  assert.throws(() => parseEnvironmentTrainingCuratorArgs(['--bank=other']), /--bank must be decision/)
  assert.throws(() => parseEnvironmentTrainingCuratorArgs(['--limit=0']), /1\.\.100|between 1 and 100/)
  assert.throws(() => parseEnvironmentTrainingCuratorArgs(['--limit=1.5']), /integer/)
})

test('environment-training-curator rejects cross-user --username overrides against MH_TRIGGER_USERNAME', async () => {
  for (const args of [
    ['--username', 'owner-user'],
    ['--username=owner-user'],
    ['--user', 'owner-user'],
    ['--user=owner-user'],
  ]) {
    assert.throws(() => parseEnvironmentTrainingCuratorArgs(args, 'standard-user'), /cannot override/)
  }

  const previous = process.env.MH_TRIGGER_USERNAME
  process.env.MH_TRIGGER_USERNAME = 'standard-user'
  try {
    await assert.rejects(run({ username: 'owner-user' }), /cannot override/)
  } finally {
    if (previous === undefined) delete process.env.MH_TRIGGER_USERNAME
    else process.env.MH_TRIGGER_USERNAME = previous
  }
})
