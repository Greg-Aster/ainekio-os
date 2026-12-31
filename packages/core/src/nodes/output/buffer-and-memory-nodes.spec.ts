import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { setAuditEnabled } from '../../system/audit.js'
import { withUserContext } from '../../storage/context.js'
import { loadBufferForUser } from '../../buffers/conversation-buffer.js'
import { initializeEncryption, lockProfile } from '../../security/encryption.js'
import { eventBus } from '../../infrastructure/event-bus/client.js'
import { getProfilePaths, registerProfileStorageConfigGetter, systemPaths } from '../../storage/path-builder.js'
import { readForegroundMindState } from '../../subconscious-governor/foreground-mind.js'
import { getProfileStorageConfig } from '../../auth/users.js'
import { SemanticSearchNode } from '../context/semantic-search.node.js'
import { InnerDialogueSaverNode } from '../cognitive/inner-dialogue-saver.node.js'
import { MemoryRouterNode } from '../memory/memory-router.node.js'
import { ConversationBufferNode, prepareConversationEntries } from './conversation-buffer.node.js'
import { InnerDialogueBufferNode } from './inner-dialogue-buffer.node.js'
import { MemoryCaptureNode } from './memory-capture.node.js'
import { SystemBufferNode } from './system-buffer.node.js'
import { TTSNode } from './tts.node.js'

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
  assert.equal(sysResult.saved, true)
  assert.equal(sysResult.savedCount, 1)
  assert.equal(sysResult.entries.length, 1)
  assert.equal(sysResult.entries[0].meta.idempotencyKey, 'sys-event-1')
  assert.equal(sysResult.entries[0].timestamp, Date.parse(sysTimestamp))
  assert.equal(loadBufferForUser(alice, 'system').messages[0].meta.idempotencyKey, 'sys-event-1')

  const multiSysResult = await SystemBufferNode.execute(
    {
      events: [
        { content: 'Dispatch 1', timestamp: sysTimestamp },
        { content: 'Dispatch 2', timestamp: sysTimestamp },
      ],
    },
    { userId: aliceId, idempotencyKey: 'sys-batch-1' },
    { source: 'robot-autonomy-controller', eventType: 'autonomy_dispatch', tags: ['autonomy'] },
  )
  assert.equal(multiSysResult.persisted, true)
  assert.equal(multiSysResult.savedCount, 2)
  assert.deepEqual(
    multiSysResult.entries.map((entry: any) => entry.meta.idempotencyKey),
    ['sys-batch-1:0', 'sys-batch-1:1'],
  )
  assert.equal(multiSysResult.entries[0].meta.source, 'robot-autonomy-controller')
  assert.equal(multiSysResult.entries[0].meta.type, 'autonomy_dispatch')
})

test('C1: InnerDialogueBufferNode sanitizes unsafe displayColor across properties, metadata, and explicit entry.meta', async t => {
  const { alice } = setupTwoProfiles(t)

  const safeOut = await InnerDialogueBufferNode.execute(
    { text: 'Safe color thought', metadata: { displayColor: '#3b82f6' } },
    { username: alice },
    {},
  )
  assert.equal(safeOut.persisted, true)
  assert.equal(safeOut.entries[0].meta.displayColor, '#3b82f6')

  const unsafeProp = await InnerDialogueBufferNode.execute(
    { text: 'Injected prop color' },
    { username: alice },
    { displayColor: 'red; background: url(https://evil.invalid/x)' },
  )
  assert.equal(unsafeProp.persisted, true)
  assert.equal(unsafeProp.entries[0].meta.displayColor, undefined)

  const unsafeMeta = await InnerDialogueBufferNode.execute(
    { text: 'Injected metadata color', metadata: { displayColor: 'expression(alert(1))', source: 'reflection' } },
    { username: alice },
    {},
  )
  assert.equal(unsafeMeta.entries[0].meta.displayColor, undefined)
  assert.equal(unsafeMeta.entries[0].meta.source, 'reflection')

  const unsafeEntry = await InnerDialogueBufferNode.execute(
    { entry: { content: 'Injected explicit entry color', meta: { displayColor: '#fff; color: red', origin: 'autonomy' } } },
    { username: alice },
    {},
  )
  assert.equal(unsafeEntry.entries[0].meta.displayColor, undefined)
  assert.equal(unsafeEntry.entries[0].meta.origin, 'autonomy')
})

test('C3: InnerDialogueSaverNode propagates explicit/resolved username and rejects raw unknown UUID', async t => {
  const { alice, bob, aliceId, bobId } = setupTwoProfiles(t)

  await assert.rejects(
    () => InnerDialogueSaverNode.execute(
      { entries: [{ role: 'reasoning', content: 'Must not create UUID profile' }] },
      { userId: '99999999-9999-4999-8999-999999999999', recordPersonaMemory: true },
      {},
    ),
    /authenticated username/i,
  )

  // Under Bob's ALS, explicit context.username = alice must write to Alice's episodic dir, not Bob's
  await withUserContext({ userId: bobId, username: bob, role: 'standard' }, async () => {
    const saved = await InnerDialogueSaverNode.execute(
      { entries: [{ role: 'reasoning', content: 'Private thought for Alice', timestamp: Date.parse('2026-10-06T12:00:00.000Z') }] },
      { username: alice, userId: aliceId, recordPersonaMemory: true },
      {},
    )
    assert.equal(saved.saved, true)
    assert.equal(saved.savedCount, 1)
  })
  assert.equal(jsonFiles(getProfilePaths(alice).episodic).length, 1)
  assert.equal(jsonFiles(getProfilePaths(bob).episodic).length, 0)

  // Registered userId without username resolves via getUser(userId)
  const resolved = await InnerDialogueSaverNode.execute(
    { entries: [{ role: 'reflection', content: 'Resolved via userId', timestamp: Date.parse('2026-10-06T12:01:00.000Z') }] },
    { userId: aliceId, recordPersonaMemory: true },
    {},
  )
  assert.equal(resolved.saved, true)
  assert.equal(jsonFiles(getProfilePaths(alice).episodic).length, 2)
})

test('M4: TTSNode does not treat a raw unknown UUID userId as a username', async () => {
  const res = await TTSNode.execute(
    { text: 'Hello' },
    { userId: '99999999-9999-4999-8999-999999999999' },
    {},
  )
  assert.equal(res.queued, false)
  assert.match(res.reason, /No authenticated user/i)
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

  // M6: Cache entry without matching username must NOT be reused across profiles
  const controller = new AbortController()
  controller.abort(new DOMException('Abort uncached search', 'AbortError'))
  for (const badPackage of [
    { query: 'gardening', topK: 10, threshold: 0, memories: [{ content: 'Leaked', score: 0.99 }] },
    { username: 'bob', query: 'gardening', topK: 10, threshold: 0, memories: [{ content: 'Bob private', score: 0.99 }] },
  ]) {
    await assert.rejects(
      () => SemanticSearchNode.execute(
        { query: 'gardening' },
        { username: 'alice', abortSignal: controller.signal, contextPackage: badPackage },
        {},
      ),
      /AbortError|Abort uncached search/,
      'Cache hit must require exact cached username match before bypassing live search',
    )
  }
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

test('ConversationBufferNode skips disk buffer writes for guest sessions and read-only emulation', async t => {
  const { base, alice } = setupTwoProfiles(t)
  const guestRoot = path.join(base, 'guest')
  fs.mkdirSync(guestRoot, { recursive: true })
  const users = JSON.parse(fs.readFileSync(systemPaths.usersDb, 'utf-8'))
  users.users.push({
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    username: 'guest',
    role: 'guest',
    createdAt: '2026-01-01T00:00:00.000Z',
    metadata: { profileStorage: { path: guestRoot, type: 'internal' } },
  })
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify(users))

  const byUsername = await ConversationBufferNode.execute(
    { userMessage: 'Hello from guest', response: 'Welcome guest' },
    { username: 'guest' },
    {},
  )
  assert.equal(byUsername.persisted, false)
  assert.equal(byUsername.skipped, true)
  assert.deepEqual(byUsername.entries, [])
  assert.equal(byUsername.reason, 'Guest sessions are read-only')
  assert.equal(byUsername.response, 'Welcome guest')
  assert.equal(fs.existsSync(path.join(guestRoot, 'state', 'conversation-buffer-conversation.json')), false)

  const byRole = await ConversationBufferNode.execute(
    { userMessage: 'Guest role message' },
    { username: alice, userRole: 'guest' },
    {},
  )
  assert.equal(byRole.persisted, false)
  assert.equal(byRole.skipped, true)
  assert.deepEqual(byRole.entries, [])
  assert.equal(byRole.reason, 'Guest sessions are read-only')

  const byReadOnlyEmulation = await ConversationBufferNode.execute(
    { userMessage: 'Emulation read-only message', response: 'Emulated reply' },
    { username: alice, cognitiveMode: 'emulation', allowMemoryWrites: false },
    {},
  )
  assert.equal(byReadOnlyEmulation.persisted, false)
  assert.equal(byReadOnlyEmulation.skipped, true)
  assert.deepEqual(byReadOnlyEmulation.entries, [])
  assert.equal(byReadOnlyEmulation.reason, 'Guest sessions are read-only')
  assert.equal(byReadOnlyEmulation.response, 'Emulated reply')
  assert.equal(loadBufferForUser(alice, 'conversation').messages.length, 0)

  for (const mode of ['environment', 'dual', 'agent'] as const) {
    const byDisallowedWrites = await ConversationBufferNode.execute(
      { response: `Phantom replay assistant turn in ${mode}` },
      { username: alice, cognitiveMode: mode, allowMemoryWrites: false },
      {},
    )
    assert.equal(byDisallowedWrites.persisted, false, `allowMemoryWrites=false must skip disk persistence in ${mode} mode`)
    assert.equal(byDisallowedWrites.skipped, true)
    assert.deepEqual(byDisallowedWrites.entries, [])
    assert.equal(byDisallowedWrites.response, `Phantom replay assistant turn in ${mode}`)
  }
  assert.equal(loadBufferForUser(alice, 'conversation').messages.length, 0)
})

test('ConversationBufferNode strips raw Big Brother result blobs from meta, routes terminal mode, and stamps embodied meta.body', async t => {
  const { alice } = setupTwoProfiles(t)

  // 1. Direct terminal Big Brother reply routes to terminal buffer without copying raw result blob into meta
  const hugeRawAudit = 'RAW AUDIT OUTPUT\n'.repeat(500)
  const termRes = await ConversationBufferNode.execute(
    {
      response: 'Concise formatted summary of the audit.',
      metadata: {
        taskId: 'task-bb-1',
        effectId: 'eff-bb-1',
        inReplyTo: 'terminal-direct:sub-1:user',
        request: 'Audit graph-executor',
        state: 'completed',
        result: hugeRawAudit,
      },
    },
    {
      username: alice,
      conversationBufferMode: 'terminal',
      environmentConversationMetadata: {
        source: 'big-brother-tools',
        channel: 'terminal',
        directTerminal: true,
      },
    },
    {},
  )
  assert.equal(termRes.persisted, true)
  const termEntries = loadBufferForUser(alice, 'terminal').messages
  assert.equal(termEntries.length, 1)
  assert.equal(termEntries[0]!.meta?.source, 'big-brother-tools')
  assert.equal(termEntries[0]!.meta?.directTerminal, true)
  assert.equal(termEntries[0]!.meta?.channel, 'terminal')
  assert.equal(termEntries[0]!.meta?.taskId, 'task-bb-1')
  assert.equal(termEntries[0]!.meta?.state, 'completed')
  assert.equal(termEntries[0]!.meta?.result, undefined, 'Raw toolWork.result blob must not be copied into buffer entry meta')
  assert.equal(loadBufferForUser(alice, 'conversation').messages.length, 0)

  // 2. Embodied turns stamp meta.body onto conversation and inner buffers; plain web chat stays untagged
  const physicalObs = {
    id: 'obs-hw-1',
    sessionId: 'ainekio-01',
    environmentId: 'attic-studio',
    timestamp: '2026-12-19T12:00:00.000Z',
    state: { body: { robotId: 'hw-1', simulated: false } },
  }
  await ConversationBufferNode.execute(
    { userMessage: 'Look at the desk', response: 'I see a soldering iron on the desk.' },
    { username: alice, sessionId: 'ainekio-01', environmentObservation: physicalObs },
    {},
  )
  await InnerDialogueBufferNode.execute(
    { text: 'Noticing Greg near the physical workbench.' },
    { username: alice, sessionId: 'ainekio-01', environmentObservation: physicalObs },
    { role: 'reflection' },
  )
  await ConversationBufferNode.execute(
    { userMessage: 'Plain web chat turn', response: 'Plain web chat reply' },
    { username: alice, sessionId: 'web-chat-1' },
    {},
  )

  const convEntries = loadBufferForUser(alice, 'conversation').messages
  assert.equal(convEntries.length, 4)
  assert.deepEqual(convEntries[0]!.meta?.body, {
    robotId: 'hw-1',
    environmentSessionId: 'ainekio-01',
    environmentId: 'attic-studio',
    isSimulated: false,
  })
  assert.deepEqual(convEntries[1]!.meta?.body, {
    robotId: 'hw-1',
    environmentSessionId: 'ainekio-01',
    environmentId: 'attic-studio',
    isSimulated: false,
  })
  assert.equal(convEntries[2]!.meta?.body, undefined)
  assert.equal(convEntries[3]!.meta?.body, undefined)

  const innerEntries = loadBufferForUser(alice, 'inner').messages
  assert.equal(innerEntries.length, 1)
  assert.deepEqual(innerEntries[0]!.meta?.body, {
    robotId: 'hw-1',
    environmentSessionId: 'ainekio-01',
    environmentId: 'attic-studio',
    isSimulated: false,
  })
})

test('Slice 3B: InnerDialogueBufferNode and InnerDialogueSaverNode preserve agent vs user source on role:thought and protect ForegroundMind from user compose thoughts', async t => {
  const { alice } = setupTwoProfiles(t)

  // 1. Companion inner thought updates ForegroundMind.activeInnerThread with source='agent'
  const agentThought = 'I wonder what is behind the bookshelf near the window.'
  const agentAdmission = await InnerDialogueBufferNode.execute(
    {
      entries: [{
        role: 'thought',
        content: agentThought,
        meta: {
          dialogueSource: 'environment-mode',
          source: 'agent',
          type: 'inner_thought',
          idempotencyKey: 'agent-thought-1',
        },
      }],
    },
    { username: alice, recordPersonaMemory: true, memoryTimestamp: '2026-12-29T23:55:00.000Z' },
    {},
  )
  assert.equal(agentAdmission.entries[0]?.meta?.source, 'agent')
  assert.equal(agentAdmission.entries[0]?.meta?.type, 'inner_thought')
  await InnerDialogueSaverNode.execute({ entries: agentAdmission.entries }, { username: alice, recordPersonaMemory: true }, {})
  assert.equal(readForegroundMindState(alice).activeInnerThread, agentThought)

  // 2. Train-of-thought single-text admission defaults role:'thought' source to 'agent'
  const totThought = 'The quiet room leaves space to connect earlier observations about light and shadow.'
  const totAdmission = await InnerDialogueBufferNode.execute(
    { text: totThought },
    { username: alice, idempotencyKey: 'tot-exec-1', memoryTimestamp: '2026-12-29T23:55:30.000Z' },
    { role: 'thought', dialogueSource: 'train-of-thought', tags: ['train-of-thought', 'inner'] },
  )
  assert.equal(totAdmission.entry?.meta?.source, 'agent')
  await InnerDialogueSaverNode.execute({ entries: totAdmission.entries }, { username: alice, recordPersonaMemory: true }, {})
  assert.equal(readForegroundMindState(alice).activeInnerThread, totThought)

  // 3. Human composeTarget='inner' user_thought defaults source to 'user' and never overwrites activeInnerThread
  const userThought = 'Greg typed a private inner message here.'
  const userAdmission = await InnerDialogueBufferNode.execute(
    {
      text: userThought,
      metadata: { type: 'user_thought', idempotencyKey: 'user-thought-1' },
    },
    { username: alice, recordPersonaMemory: true, memoryTimestamp: '2026-12-29T23:56:00.000Z' },
    { role: 'thought', dialogueSource: 'user-thought', tags: ['user-thought', 'inner'] },
  )
  assert.equal(userAdmission.entry?.meta?.source, 'user')
  await InnerDialogueSaverNode.execute({ entries: userAdmission.entries }, { username: alice, recordPersonaMemory: true }, {})
  assert.equal(
    readForegroundMindState(alice).activeInnerThread,
    totThought,
    'User composeTarget="inner" thought must not overwrite companion ForegroundMindState.activeInnerThread',
  )
})
