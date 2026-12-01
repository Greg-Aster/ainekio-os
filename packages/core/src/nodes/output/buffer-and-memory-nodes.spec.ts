import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { setAuditEnabled } from '../../audit.js'
import { withUserContext } from '../../context.js'
import { loadBufferForUser } from '../../conversation-buffer.js'
import { initializeEncryption, lockProfile } from '../../encryption.js'
import { eventBus } from '../../infrastructure/event-bus/client.js'
import { getProfilePaths, registerProfileStorageConfigGetter, systemPaths } from '../../path-builder.js'
import { getProfileStorageConfig } from '../../users.js'
import { SemanticSearchNode } from '../context/semantic-search.node.js'
import { MemoryRouterNode } from '../memory/memory-router.node.js'
import { ConversationBufferNode, prepareConversationEntries } from './conversation-buffer.node.js'
import { DisplayBufferNode } from './display-buffer.node.js'
import { InnerDialogueBufferNode } from './inner-dialogue-buffer.node.js'
import { MemoryCaptureNode } from './memory-capture.node.js'
import { SystemBufferNode } from './system-buffer.node.js'

setAuditEnabled(false)
eventBus.disconnect()

function jsonFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const target = path.join(directory, entry.name)
    if (entry.isDirectory()) return jsonFiles(target)
    return entry.isFile() && entry.name.endsWith('.json') ? [target] : []
  })
}

function setupTwoProfiles(t: test.TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-buffer-memory-nodes-'))
  const aliceRoot = path.join(base, 'alice')
  const bobRoot = path.join(base, 'bob')
  fs.mkdirSync(aliceRoot, { recursive: true })
  fs.mkdirSync(bobRoot, { recursive: true })
  const alice = `alice-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 10000)}`
  const bob = `bob-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 10000)}`
  const aliceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const bobId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const prevUsersDb = systemPaths.usersDb
  const prevRun = systemPaths.run
  const prevFetch = globalThis.fetch
  const prevEmit = eventBus.emit.bind(eventBus)
  const usersDb = path.join(base, 'users.json')
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [
      { id: aliceId, username: alice, role: 'owner', createdAt: '2026-01-01T00:00:00.000Z', metadata: { profileStorage: { path: aliceRoot, type: 'internal' } } },
      { id: bobId, username: bob, role: 'standard', createdAt: '2026-01-01T00:00:00.000Z', metadata: { profileStorage: { path: bobRoot, type: 'internal' } } },
    ],
  }))
  systemPaths.usersDb = usersDb
  systemPaths.run = path.join(base, 'run')
  globalThis.fetch = async () => new Response(JSON.stringify({ task: { id: 'idx' } }), { status: 200 })
  eventBus.emit = () => {}
  registerProfileStorageConfigGetter(getProfileStorageConfig)
  t.after(() => {
    eventBus.emit = prevEmit
    globalThis.fetch = prevFetch
    systemPaths.usersDb = prevUsersDb
    systemPaths.run = prevRun
    fs.rmSync(base, { recursive: true, force: true })
  })
  return { base, alice, bob, aliceId, bobId, aliceRoot, bobRoot }
}

test('MemoryCaptureNode rejects raw unknown UUID and writes to explicit username even under mismatched ALS', async t => {
  const { alice, bob, aliceId, bobId } = setupTwoProfiles(t)

  await assert.rejects(
    () => MemoryCaptureNode.execute(
      { entry: { role: 'user', content: 'Must not use raw UUID' } },
      { userId: '99999999-9999-4999-8999-999999999999', recordPersonaMemory: true },
      {},
    ),
    /authenticated username/i,
  )

  // Under Bob's ALS, explicit context.username = alice must still write into Alice's profile
  await withUserContext({ userId: bobId, username: bob, role: 'standard' }, async () => {
    const saved = await MemoryCaptureNode.execute(
      { entry: { role: 'user', content: 'Targeted to Alice', timestamp: Date.parse('2026-10-05T12:00:00.000Z') } },
      { username: alice, userId: aliceId, recordPersonaMemory: true },
      {},
    )
    assert.equal(saved.saved, true)
  })

  assert.equal(jsonFiles(getProfilePaths(alice).episodic).length, 1)
  assert.equal(jsonFiles(getProfilePaths(bob).episodic).length, 0)

  // Registered userId without username resolves cleanly to Alice via getUser(userId)
  const byUserId = await MemoryCaptureNode.execute(
    { entry: { role: 'assistant', content: 'Resolved via userId', timestamp: Date.parse('2026-10-05T12:01:00.000Z') } },
    { userId: aliceId, recordPersonaMemory: true },
    {},
  )
  assert.equal(byUserId.saved, true)
  assert.equal(jsonFiles(getProfilePaths(alice).episodic).length, 2)
})

test('ConversationBufferNode assigns distinct keys/indices across pendingInstructionTurns and gives caller idempotencyKey precedence', async t => {
  const { alice } = setupTwoProfiles(t)

  // Raw unknown UUID must be skipped cleanly instead of creating a UUID-named profile path
  const rawUuid = await ConversationBufferNode.execute(
    { userMessage: 'Ignored' },
    { userId: '99999999-9999-4999-8999-999999999999' },
    {},
  )
  assert.equal(rawUuid.persisted, false)
  assert.equal(rawUuid.skipped, true)

  // Precedence: explicit entry.meta.idempotencyKey > context.idempotencyKey > graphExecution.occurrenceId
  const preparedExplicit = prepareConversationEntries(
    { entry: { role: 'user', content: 'Explicit', meta: { idempotencyKey: 'explicit-k' } } },
    { idempotencyKey: 'caller-k', graphExecution: { occurrenceId: 'exec-k' } },
  )
  assert.equal(preparedExplicit[0].meta.idempotencyKey, 'explicit-k')

  const preparedCaller = prepareConversationEntries(
    { userMessage: 'Caller key wins over occurrenceId' },
    { idempotencyKey: 'caller-k', graphExecution: { occurrenceId: 'exec-k' } },
  )
  assert.equal(preparedCaller[0].meta.idempotencyKey, 'caller-k:user')

  // Multiple pendingInstructionTurns without per-turn keys must NOT be dropped as duplicates
  const turns = [
    { userMessage: 'First queued turn' },
    { userMessage: 'Second queued turn' },
    { userMessage: 'Third queued turn' },
  ]
  const admitted = await ConversationBufferNode.execute(
    { userMessage: 'Third queued turn' },
    {
      username: alice,
      idempotencyKey: 'batch-1',
      pendingInstructionTurns: turns,
      memoryTimestamp: '2026-10-10T10:00:00.000Z',
    },
    {},
  )
  assert.equal(admitted.persisted, true)
  assert.equal(admitted.messageCount, 3)
  assert.equal(admitted.entries.length, 3)
  assert.deepEqual(
    admitted.entries.map((entry: { meta: { idempotencyKey: string } }) => entry.meta.idempotencyKey),
    ['batch-1:user:0', 'batch-1:user:1', 'batch-1:user:2'],
  )
  const stored = loadBufferForUser(alice, 'conversation').messages
  assert.deepEqual(stored.map(m => m.content), ['First queued turn', 'Second queued turn', 'Third queued turn'])
})

test('InnerDialogueBufferNode and SystemBufferNode resolve usernames cleanly and SystemBufferNode propagates identity/timestamp/entries', async t => {
  const { alice, aliceId } = setupTwoProfiles(t)

  const innerUuid = await InnerDialogueBufferNode.execute(
    { text: 'Should be skipped' },
    { userId: '99999999-9999-4999-8999-999999999999' },
    {},
  )
  assert.equal(innerUuid.persisted, false)

  const innerResolved = await InnerDialogueBufferNode.execute(
    { text: 'Resolved via registered userId' },
    { userId: aliceId },
    {},
  )
  assert.equal(innerResolved.persisted, true)
  assert.equal(loadBufferForUser(alice, 'inner').messages.length, 1)

  const sysTimestamp = '2026-10-11T09:00:00.000Z'
  const sysResult = await SystemBufferNode.execute(
    { event: { content: 'Maintenance complete', timestamp: sysTimestamp } },
    { userId: aliceId, idempotencyKey: 'sys-event-1' },
    {},
  )
  assert.equal(sysResult.persisted, true)
  assert.equal(sysResult.entries.length, 1)
  assert.equal(sysResult.entries[0].meta.idempotencyKey, 'sys-event-1')
  assert.equal(sysResult.entries[0].timestamp, Date.parse(sysTimestamp))
  assert.equal(loadBufferForUser(alice, 'system').messages[0].meta.idempotencyKey, 'sys-event-1')
})

test('DisplayBufferNode handles circular triggers, falls back to buffer on signal-only objects, and propagates locked-profile errors', async t => {
  const { base, alice, aliceRoot } = setupTwoProfiles(t)
  // Seed assistant response in Alice's conversation buffer
  await ConversationBufferNode.execute(
    { response: 'Latest assistant reply from buffer.' },
    { username: alice },
    {},
  )

  // Circular reference must not throw
  const circular: Record<string, unknown> = { label: 'loop' }
  circular.self = circular
  const circularOut = await DisplayBufferNode.execute({ trigger: circular }, { username: alice }, {})
  assert.equal(circularOut.triggered, true)
  assert.match(circularOut.display, /\[Circular\]/)

  // Empty and signal-only objects trigger buffer fallback instead of stringifying "{}" / '{"completed": true}'
  for (const signalObj of [{}, { completed: true }, { persisted: true, skipped: false }]) {
    const fallbackOut = await DisplayBufferNode.execute({ trigger: signalObj }, { username: alice }, {})
    assert.equal(fallbackOut.display, 'Latest assistant reply from buffer.')
  }

  // Locked AES-256 profile error must propagate from loadBufferForUser
  const lockedRoot = path.join(base, 'locked-user')
  fs.mkdirSync(lockedRoot, { recursive: true })
  const lockedUser = `locked-${process.pid}-${Date.now()}`
  const users = JSON.parse(fs.readFileSync(systemPaths.usersDb, 'utf8'))
  users.users.push({
    id: 'locked-id',
    username: lockedUser,
    role: 'standard',
    createdAt: '2026-01-01T00:00:00.000Z',
    metadata: { profileStorage: { path: lockedRoot, type: 'encrypted', encryption: { type: 'aes256' } } },
  })
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify(users))
  initializeEncryption(lockedRoot, 'locked-pass')
  lockProfile(lockedRoot)

  await assert.rejects(
    () => DisplayBufferNode.execute({ trigger: { completed: true } }, { username: lockedUser }, {}),
    /locked/i,
  )
  assert.ok(aliceRoot)
})

test('SemanticSearchNode honors threshold 0, validates username before cache, and checks cached query scope', async () => {
  // Missing username must fail even when contextPackage.memories is present
  await assert.rejects(
    () => SemanticSearchNode.execute(
      { query: 'gardening' },
      { contextPackage: { query: 'gardening', memories: [{ content: 'Secret', score: 0.9 }] } },
      {},
    ),
    /authenticated profile username/i,
  )

  // threshold: 0 must not fall back to 0.6
  const zeroThreshold = await SemanticSearchNode.execute(
    { query: 'gardening' },
    {
      username: 'alice',
      contextPackage: {
        username: 'alice',
        query: 'gardening',
        topK: 10,
        threshold: 0,
        memories: [
          { content: 'Low score match', score: 0.1 },
          { content: 'Zero score match', score: 0 },
        ],
      },
    },
    { threshold: 0, topK: 5 },
  )
  assert.equal(zeroThreshold.fromCache, true)
  assert.equal(zeroThreshold.memories.length, 2)

  // Default threshold filters out low scores even from cache
  const defaultThreshold = await SemanticSearchNode.execute(
    { query: 'gardening' },
    {
      username: 'alice',
      contextPackage: {
        username: 'alice',
        query: 'gardening',
        topK: 10,
        threshold: 0,
        memories: [
          { content: 'High score match', score: 0.9 },
          { content: 'Low score match', score: 0.1 },
        ],
      },
    },
    {},
  )
  assert.equal(defaultThreshold.fromCache, true)
  assert.equal(defaultThreshold.memories.length, 1)
  assert.equal(defaultThreshold.memories[0].content, 'High score match')
})

test('MemoryRouterNode guards missing graphExecution, trims whitespace queries, and aligns topK default with schema', async () => {
  assert.equal(MemoryRouterNode.properties?.topK, MemoryRouterNode.propertySchemas?.topK.default)
  assert.equal(MemoryRouterNode.properties?.topK, 8)

  const blank = await MemoryRouterNode.execute(
    { userMessage: '   \n\t  ', orchestratorHints: { needsMemory: true } },
    { username: 'alice' },
    {},
  )
  assert.equal(blank.searchPerformed, false)
  assert.equal(blank.reason, 'no_query')

  await assert.rejects(
    () => MemoryRouterNode.execute(
      { userMessage: 'find keys', orchestratorHints: { needsMemory: true } },
      { username: 'alice' },
      { dispatch: true },
    ),
    /requires an active graphExecution context/i,
  )
})
