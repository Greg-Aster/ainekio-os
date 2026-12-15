import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

const repoRoot = path.resolve(import.meta.dirname, '../../..')
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-env-training-curator-'))
process.env.METAHUMAN_ROOT = tempRoot
globalThis.fetch = async () => { throw new Error('Curator spec must not call a real model') }

fs.mkdirSync(path.join(tempRoot, 'etc', 'cognitive-graphs'), { recursive: true })
fs.copyFileSync(
  path.join(repoRoot, 'etc', 'cognitive-graphs', 'environment-training-curator-mode.json'),
  path.join(tempRoot, 'etc', 'cognitive-graphs', 'environment-training-curator-mode.json'),
)
fs.mkdirSync(path.join(tempRoot, 'persona'), { recursive: true })
fs.writeFileSync(
  path.join(tempRoot, 'persona', 'users.json'),
  JSON.stringify({
    version: 1,
    users: [
      { id: 'user-curator-owner', username: 'curator-owner', passwordHash: 'test', role: 'owner', createdAt: '2026-10-01T00:00:00Z' },
      { id: 'user-other-profile', username: 'other-profile', passwordHash: 'test', role: 'standard', createdAt: '2026-10-01T00:00:00Z' },
    ],
  }),
  'utf8',
)

const { eventBus } = await import('@metahuman/core/event-bus')
eventBus.disconnect()
const { nodeExecutors } = await import('@metahuman/core/nodes')
const {
  hasEnvironmentTrainingExecution,
  readEnvironmentTrainingProposal,
  runGraph,
  setAuditEnabled,
  validateSvelteFlowGraph,
  withUserContext,
} = await import('@metahuman/core')
setAuditEnabled(false)

const { parseEnvironmentTrainingCuratorArgs, run } = await import('./core.js')

after(() => {
  eventBus.disconnect()
  fs.rmSync(tempRoot, { recursive: true, force: true })
})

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

test('environment-training-curator skips retention-pruned executions and rejects cross-profile executions', async () => {
  const owner = 'curator-owner'
  const other = 'other-profile'
  const minimalGraph = validateSvelteFlowGraph({
    version: '1.0',
    format: 'svelte-flow',
    name: 'Durable Execution Fixture',
    scheduler: {
      version: 1,
      activation: 'demand',
      skippedState: 'explicit',
      sideEffectOrder: 'serial-topological',
      maxLoopIterations: 0,
    },
    nodes: [
      { id: 'input', type: 'inputNode', position: { x: 0, y: 0 }, data: { nodeType: 'user_input', label: 'Input', properties: {} } },
    ],
    edges: [],
  })

  const liveState = await withUserContext({ userId: 'user-curator-owner', username: owner, role: 'owner' }, () =>
    runGraph({ graph: minimalGraph, context: { username: owner, userId: 'user-curator-owner', userMessage: 'Please wave.' } }),
  )
  assert.equal(liveState.status, 'completed', liveState.error?.stack)
  assert.ok(liveState.executionId)
  const liveExecutionId = liveState.executionId
  const prunedExecutionId = '752d444c-16fe-4d47-aeae-14c709f0320b'

  assert.equal(hasEnvironmentTrainingExecution(owner, liveExecutionId), true)
  assert.equal(hasEnvironmentTrainingExecution(owner, prunedExecutionId), false)

  // Copy owner's execution store into another profile to verify cross-profile ownership enforcement.
  fs.cpSync(
    path.join(tempRoot, 'profiles', owner, 'state', 'sessions'),
    path.join(tempRoot, 'profiles', other, 'state', 'sessions'),
    { recursive: true },
  )
  assert.throws(
    () => hasEnvironmentTrainingExecution(other, liveExecutionId),
    /Execution belongs to another profile/,
  )

  const prunedCandidate = {
    id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    sourceDigest: 'digest-pruned',
    specialist: 'intent' as const,
    executionId: prunedExecutionId,
    checkpointNamespace: '',
    nodeId: 'fast-triage',
    graphHash: 'hash-1',
    recordedAt: '2026-09-01T00:00:00.000Z',
    system: 'Routing system instructions',
    user: 'Current user message: Please wave.',
    observedOutput: '{"route":"one_shot_action","needsMemory":false,"needsToolUse":false}',
  }
  const liveCandidate = {
    id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    sourceDigest: 'digest-live',
    specialist: 'intent' as const,
    executionId: liveExecutionId,
    checkpointNamespace: '',
    nodeId: 'fast-triage',
    graphHash: 'hash-1',
    recordedAt: '2026-10-25T12:00:00.000Z',
    system: 'Routing system instructions',
    user: 'Current user message: Please wave.',
    observedOutput: '{"route":"one_shot_action","needsMemory":false,"needsToolUse":false}',
  }

  const ownerBankDir = path.join(tempRoot, 'profiles', owner, 'memory', 'training', 'environment-action-selector')
  fs.mkdirSync(ownerBankDir, { recursive: true })
  fs.writeFileSync(
    path.join(ownerBankDir, 'rolling-bank.json'),
    JSON.stringify({ version: 1, candidates: [prunedCandidate, liveCandidate] }),
    'utf8',
  )

  const otherBankDir = path.join(tempRoot, 'profiles', other, 'memory', 'training', 'environment-action-selector')
  fs.mkdirSync(otherBankDir, { recursive: true })
  fs.writeFileSync(
    path.join(otherBankDir, 'rolling-bank.json'),
    JSON.stringify({ version: 1, candidates: [liveCandidate] }),
    'utf8',
  )

  const previousModelRouter = nodeExecutors.get('model_router')!
  const originalLog = console.log
  const loggedLines: string[] = []
  nodeExecutors.set('model_router', async () => ({
    response: JSON.stringify({ verdict: 'correct', reason: 'Live execution evidence verified.' }),
  }))
  console.log = (...args: unknown[]) => {
    loggedLines.push(args.map(String).join(' '))
  }
  try {
    await run({ username: owner, limit: 1 })
    assert.equal(readEnvironmentTrainingProposal(owner, 'decision', prunedCandidate.id), null)
    assert.equal(readEnvironmentTrainingProposal(owner, 'decision', liveCandidate.id)?.verdict, 'correct')
    assert.deepEqual(
      JSON.parse(loggedLines.at(-1) ?? '{}'),
      { username: owner, attempted: 1, proposalsSaved: 1, skippedPruned: 1 },
    )

    await assert.rejects(
      run({ username: other, limit: 1 }),
      /Execution belongs to another profile/,
    )
  } finally {
    nodeExecutors.set('model_router', previousModelRouter)
    console.log = originalLog
  }
})
