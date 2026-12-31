import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { execFileSync } from 'node:child_process'

import { CuratedMemorySaverNode, saveCuratedResults } from './curated-memory-saver.node.js'
import { CURATOR_RESPONSE_JSON_SCHEMA, CuratorLLMNode, parseCuratorResponse } from './curator-llm.node.js'
import { markCuratedResults, MemoryMarkerNode } from './memory-marker.node.js'
import { invalidateModelCache, migrateModelRegistry } from '../../models/model-resolver.js'
import { buildPersonaSummary } from '../../persona/persona-summary.js'
import { CURATOR_POLICY_VERSION, parseStoredCuratedMemory, type CuratedMemory, type CuratorItemResult, type EpisodicMemory } from './contracts.js'
import { assembleCuratorSources } from './source-assembler.js'
import { getDefaultPersonaCore } from '../../auth/identity.js'
import { episodicSourceHash, readCapturedEpisodicEvent } from '../../memory/memory.js'
import { setAuditEnabled } from '../../system/audit.js'
import { systemPaths, registerProfileStorageConfigGetter } from '../../storage/path-builder.js'
import { getProfileStorageConfig } from '../../auth/users.js'
import { encrypt, initializeEncryption, lockProfile } from '../../security/encryption.js'
import { curatedRecordFilename, readCuratedMemory, scanCuratedMemories, sourceCurationStatus } from './curated-store.js'
import { PersonaSummaryLoaderNode } from './persona-summary-loader.node.js'
import { UncuratedMemoryLoaderNode } from './uncurated-memory-loader.node.js'
import { withUserContext } from '../../storage/context.js'
import { createDefaultPersonaFacetConfig } from '../../persona/persona-facets.js'

setAuditEnabled(false)

const ROOT = path.resolve(import.meta.dirname, '../../../../..')
const CURATED_AT = '2026-08-24T20:00:00.000Z'

function profile(t: test.TestContext, encrypted = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-curator-'))
  const username = 'curator-test'
  const usersDb = systemPaths.usersDb
  systemPaths.usersDb = path.join(root, 'users.json')
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({ version: 1, users: [{
    id: 'curator-test-owner', username, role: 'owner', metadata: { profileStorage: {
      path: root, type: encrypted ? 'encrypted' : 'internal',
      ...(encrypted ? { encryption: { type: 'aes256' } } : {}),
    } },
  }] }))
  registerProfileStorageConfigGetter(getProfileStorageConfig)
  const key = encrypted ? initializeEncryption(root, 'synthetic-test-password').key : undefined
  const episodic = path.join(root, 'memory/episodic')
  const curatedDir = path.join(root, 'memory/curated/conversations')
  fs.mkdirSync(episodic, { recursive: true })
  t.after(() => {
    lockProfile(root)
    systemPaths.usersDb = usersDb
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, username, episodic, curatedDir, key }
}

function memory(id = 'memory-1'): EpisodicMemory {
  return {
    id,
    timestamp: '2026-08-24T19:00:00.000Z',
    content: 'The user asked a substantive question.',
    response: 'The assistant answered it clearly.',
    metadata: { cognitiveMode: 'dual' },
  }
}

function curated(id: string, suitableForTraining: boolean): CuratedMemory {
  return {
    id,
    originalTimestamp: '2026-08-24T19:00:00.000Z',
    conversationalEssence: suitableForTraining ? 'A useful exchange' : 'A rejected exchange',
    context: '',
    userMessage: suitableForTraining ? 'What should I do?' : undefined,
    assistantResponse: suitableForTraining ? 'Here is a clear answer.' : undefined,
    curatedAt: CURATED_AT,
    flags: suitableForTraining ? [] : ['low-quality'],
    suitableForTraining,
    rejectionReason: suitableForTraining ? undefined : 'The exchange was too short to train on.',
    cognitiveMode: 'dual',
    cognitiveModeSource: 'metadata',
    memoryType: 'conversation',
    sourceMemoryIds: [id],
    provenance: { policyVersion: CURATOR_POLICY_VERSION, kind: 'recorded-exchange',
      sourceHashes: { [id]: episodicSourceHash(memory(id)) } },
  }
}

test('Curator accepts only an explicit, structurally valid LLM decision', () => {
  const source = memory()
  const accepted = parseCuratorResponse(JSON.stringify({
    conversationalEssence: 'A useful exchange',
    userMessage: 'What should I do?',
    assistantResponse: 'Here is a clear answer.',
    suitableForTraining: true,
    flags: [],
  }), source, CURATED_AT)

  assert.equal(accepted.suitableForTraining, true)
  assert.equal(accepted.cognitiveMode, 'dual')
  assert.equal(accepted.cognitiveModeSource, 'metadata')
  assert.equal(accepted.curatedAt, CURATED_AT)

  const legacySource = { ...source, metadata: undefined }
  const legacy = parseCuratorResponse(JSON.stringify({
    conversationalEssence: 'A legacy exchange',
    userMessage: 'What should I do?',
    assistantResponse: 'Here is a clear answer.',
    suitableForTraining: true,
  }), legacySource, CURATED_AT)
  assert.equal(legacy.cognitiveMode, 'dual')
  assert.equal(legacy.cognitiveModeSource, 'legacy-default')

  const environment = parseCuratorResponse(JSON.stringify({
    conversationalEssence: 'An embodied conversation',
    userMessage: 'ignored rewrite',
    assistantResponse: 'ignored rewrite',
    suitableForTraining: true,
  }), {
    ...source,
    content: 'Please look to your left.',
    response: 'I can see the doorway.',
    metadata: { cognitiveMode: 'environment' },
  }, CURATED_AT)
  assert.equal(environment.cognitiveMode, 'environment')
  assert.equal(environment.userMessage, 'Please look to your left.')
  assert.equal(environment.assistantResponse, 'I can see the doorway.')

  assert.throws(
    () => parseCuratorResponse('{"conversationalEssence":"Missing decision"}', source),
    /suitableForTraining must be a boolean/,
  )
  assert.throws(
    () => parseCuratorResponse(JSON.stringify({
      conversationalEssence: 'Accepted but incomplete',
      suitableForTraining: true,
    }), { ...source, response: undefined }),
    /userMessage/,
  )
  assert.throws(
    () => parseCuratorResponse(JSON.stringify({
      conversationalEssence: 'Rejected without a reason',
      suitableForTraining: false,
    }), source),
    /rejectionReason/,
  )
  assert.throws(() => parseCuratorResponse('not-json', source), /not valid JSON/)
  assert.throws(
    () => parseCuratorResponse(JSON.stringify({
      conversationalEssence: 'Bad source mode',
      userMessage: 'What should I do?',
      assistantResponse: 'Here is a clear answer.',
      suitableForTraining: true,
    }), { ...source, metadata: { cognitiveMode: 'invalid' } }),
    /invalid cognitive mode/,
  )
})

test('Curator nodes preserve complete zero-work output contracts', async () => {
  const llm = await CuratorLLMNode.execute(
    { memories: { memories: [] }, personaSummary: 'Name: Test User' },
    { userId: 'test-user' },
    {},
  )
  assert.deepEqual(
    { count: llm.count, accepted: llm.acceptedCount, rejected: llm.rejectedCount, failed: llm.failedCount },
    { count: 0, accepted: 0, rejected: 0, failed: 0 },
  )

  const saver = await CuratedMemorySaverNode.execute(
    { curatedMemories: { curatedMemories: [] } },
    { userId: 'test-user' },
    {},
  )
  assert.deepEqual(saver.curatedMemories, [])
  assert.equal(saver.savedCount, 0)

  const marker = await MemoryMarkerNode.execute(
    { curatedMemories: { curatedMemories: saver.curatedMemories } },
    { userId: 'test-user' },
    {},
  )
  assert.deepEqual(
    { marked: marker.markedCount, alreadyMarked: marker.alreadyMarkedCount },
    { marked: 0, alreadyMarked: 0 },
  )
})

test('Curator persona context uses the canonical persona shape without fabricated fallback text', () => {
  const summary = buildPersonaSummary(getDefaultPersonaCore())

  assert.match(summary, /Name: MetaHuman/)
  assert.match(summary, /Core Values: autonomy, transparency, growth/)
  assert.doesNotMatch(summary, /\[object Object\]/)
  assert.doesNotMatch(summary, /Not specified|Various topics|Natural and conversational/)
})

test('durable Curator records fail closed while legacy mode provenance stays visible', () => {
  const stored = curated('stored', true)
  const parsed = parseStoredCuratedMemory(stored, 'test record')
  assert.equal(parsed.cognitiveMode, 'dual')
  assert.equal(parsed.cognitiveModeSource, 'metadata')
  assert.deepEqual(parsed.sourceMemoryIds, ['stored'])

  const environment = parseStoredCuratedMemory({ ...stored, cognitiveMode: 'environment' }, 'environment record')
  assert.equal(environment.cognitiveMode, 'environment')

  const { cognitiveMode, cognitiveModeSource, ...legacy } = stored
  const normalizedLegacy = parseStoredCuratedMemory(legacy, 'legacy record')
  assert.equal(normalizedLegacy.cognitiveMode, 'dual')
  assert.equal(normalizedLegacy.cognitiveModeSource, 'legacy-default')
  assert.throws(
    () => parseStoredCuratedMemory({ ...stored, cognitiveMode: 'unknown' }, 'bad record'),
    /invalid cognitiveMode/,
  )
  assert.throws(
    () => parseStoredCuratedMemory({ ...stored, assistantResponse: '' }, 'bad record'),
    /assistantResponse/,
  )
})

test('Curator assembles role-tagged conversation records into one exact exchange', () => {
  const userPath = '/tmp/user.json'
  const assistantPath = '/tmp/assistant.json'
  const assembly = assembleCuratorSources([
    {
      id: 'user-entry',
      timestamp: '2026-08-24T19:00:00.000Z',
      type: 'conversation',
      content: 'User: Please describe what you see.',
      path: userPath,
      metadata: { role: 'user', sessionId: 'robot-session', cognitiveMode: 'environment' },
    },
    {
      id: 'assistant-entry',
      timestamp: '2026-08-24T19:00:01.000Z',
      type: 'conversation',
      content: 'Assistant: I see a blue chair.',
      path: assistantPath,
      metadata: { role: 'assistant', sessionId: 'robot-session', cognitiveMode: 'environment' },
    },
  ])

  assert.equal(assembly.deferredPaths.length, 0)
  assert.equal(assembly.memories.length, 1)
  assert.equal(assembly.memories[0]?.content, 'Please describe what you see.')
  assert.equal(assembly.memories[0]?.response, 'I see a blue chair.')
  assert.deepEqual(assembly.memories[0]?.sourcePaths, [userPath, assistantPath])
  assert.deepEqual(assembly.memories[0]?.sourceMemoryIds, ['user-entry', 'assistant-entry'])
  assert.equal(assembly.memories[0]?.metadata?.cognitiveMode, 'environment')
})

test('Curator defers incomplete role-tagged conversations instead of synthesizing the missing side', () => {
  const assembly = assembleCuratorSources([{
    id: 'waiting-user',
    timestamp: '2026-08-24T19:00:00.000Z',
    type: 'conversation',
    content: 'Please wait for the answer.',
    path: '/tmp/waiting-user.json',
    metadata: { role: 'user', sessionId: 'waiting-session', cognitiveMode: 'environment' },
  }])

  assert.deepEqual(assembly.memories, [])
  assert.deepEqual(assembly.deferredPaths, ['/tmp/waiting-user.json'])
})

test('Curator pairs interleaved turns by their durable idempotency identity', () => {
  const common = {
    timestamp: '2026-08-24T19:00:00.000Z',
    type: 'conversation',
    metadata: { sessionId: 'shared-session', cognitiveMode: 'environment' },
  }
  const assembly = assembleCuratorSources([
    { ...common, id: 'u1', content: 'first question', path: '/tmp/u1.json', metadata: { ...common.metadata, role: 'user', idempotencyKey: 'turn-1:user' } },
    { ...common, id: 'u2', content: 'second question', path: '/tmp/u2.json', metadata: { ...common.metadata, role: 'user', idempotencyKey: 'turn-2:user' } },
    { ...common, id: 'a2', content: 'second answer', path: '/tmp/a2.json', metadata: { ...common.metadata, role: 'assistant', idempotencyKey: 'turn-2:assistant' } },
    { ...common, id: 'a1', content: 'first answer', path: '/tmp/a1.json', metadata: { ...common.metadata, role: 'assistant', idempotencyKey: 'turn-1:assistant' } },
  ])

  assert.equal(assembly.memories.length, 2)
  assert.deepEqual(
    assembly.memories.map(memory => [memory.content, memory.response]),
    [['first question', 'first answer'], ['second question', 'second answer']],
  )
})

test('Curator commits every source record in a durably saved conversation pair', t => {
  const { root: temporaryRoot, username, episodic } = profile(t)
  try {
    const sourcePaths = ['user', 'assistant'].map(id => {
      const sourcePath = path.join(episodic, `${id}.json`)
      fs.writeFileSync(sourcePath, `${JSON.stringify(memory(id), null, 2)}\n`)
      return sourcePath
    })
    const pair = curated('pair-record', true)
    pair.sourceMemoryIds = ['user', 'assistant']
    pair.provenance!.sourceHashes = Object.fromEntries(pair.sourceMemoryIds.map(id => [id, episodicSourceHash(memory(id))]))
    const result: CuratorItemResult = {
      success: true,
      disposition: 'accepted',
      curated: pair,
      originalMemoryPath: sourcePaths[0],
      originalMemoryPaths: sourcePaths,
      memoryId: pair.id,
    }

    assert.throws(() => markCuratedResults([result], username), /Cannot read Curator record/)
    assert.equal(JSON.parse(fs.readFileSync(sourcePaths[0]!, 'utf8')).metadata.curated, undefined)
    saveCuratedResults([result], username)
    const marked = markCuratedResults([result], username)
    assert.equal(marked.markedCount, 1)
    assert.equal(marked.sourceMarkedCount, 2)
    assert.equal(marked.markedPaths.length, 2)
    for (const sourcePath of sourcePaths) {
      const source = JSON.parse(fs.readFileSync(sourcePath, 'utf8'))
      assert.ok(source.metadata.curatorReviews[pair.id])
      assert.match(source.metadata.curatorReviews[pair.id].recordFile, /pair-record\.json$/)
    }
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true })
  }
})

test('Curator saves before marking, is idempotent, and leaves failed items retryable', t => {
  const { root: temporaryRoot, username, episodic: episodicDir, curatedDir } = profile(t)

  try {
    const sourcePaths = ['accepted', 'rejected', 'failed'].map(id => {
      const sourcePath = path.join(episodicDir, `${id}.json`)
      fs.writeFileSync(sourcePath, `${JSON.stringify(memory(id), null, 2)}\n`)
      return sourcePath
    })
    const results: CuratorItemResult[] = [
      {
        success: true,
        disposition: 'accepted',
        curated: curated('accepted', true),
        originalMemoryPath: sourcePaths[0],
        memoryId: 'accepted',
      },
      {
        success: true,
        disposition: 'rejected',
        curated: curated('rejected', false),
        originalMemoryPath: sourcePaths[1],
        memoryId: 'rejected',
      },
      {
        success: false,
        originalMemoryPath: sourcePaths[2],
        memoryId: 'failed',
        error: 'The model returned malformed JSON',
      },
    ]

    const firstSave = saveCuratedResults(results, username)
    const secondSave = saveCuratedResults(results, username)
    assert.equal(firstSave.savedCount, 2)
    assert.equal(secondSave.savedCount, 2)
    assert.equal(fs.readdirSync(curatedDir).filter(name => name.endsWith('.json')).length, 2)
    assert.equal(fs.readdirSync(curatedDir).some(name => name.endsWith('.tmp')), false)

    assert.throws(() => markCuratedResults(results, username), /left 1 memory record\(s\) retryable/)
    const acceptedSource = JSON.parse(fs.readFileSync(sourcePaths[0], 'utf8'))
    const rejectedSource = JSON.parse(fs.readFileSync(sourcePaths[1], 'utf8'))
    const failedSource = JSON.parse(fs.readFileSync(sourcePaths[2], 'utf8'))
    assert.equal(acceptedSource.metadata.curated, true)
    assert.equal(acceptedSource.metadata.curatorReviews.accepted.status, 'accepted')
    assert.equal(rejectedSource.metadata.curated, true)
    assert.equal(rejectedSource.metadata.curatorReviews.rejected.status, 'rejected')
    assert.equal(failedSource.metadata.curated, undefined)

    const retry = markCuratedResults(results.slice(0, 2), username)
    assert.equal(retry.markedCount, 0)
    assert.equal(retry.alreadyMarkedCount, 2)
    assert.equal(JSON.parse(fs.readFileSync(sourcePaths[0], 'utf8')).metadata.curatedAt, CURATED_AT)
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true })
  }
})

test('the maintained mobile build copies the canonical save-then-mark Curator graph', t => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-curator-mobile-build-'))
  t.after(() => fs.rmSync(output, { recursive: true, force: true }))
  execFileSync(process.execPath, [path.join(ROOT, 'apps/react-native/scripts/build-backend.mjs')], {
    cwd: ROOT, env: { ...process.env, METAHUMAN_MOBILE_NODE_PROJECT: output },
    timeout: 60000, stdio: 'pipe',
  })
  const canonicalPath = path.join(ROOT, 'etc', 'cognitive-graphs', 'curator-mode.json')
  const mobilePath = path.join(
    output,
    'etc',
    'cognitive-graphs',
    'curator-mode.json',
  )
  const canonicalText = fs.readFileSync(canonicalPath, 'utf8')
  assert.equal(fs.readFileSync(mobilePath, 'utf8'), canonicalText)

  const graph = JSON.parse(canonicalText)
  const nodeTypes = graph.nodes.map((node: any) => node.data.nodeType)
  assert.deepEqual(nodeTypes, [
    'uncurated_memory_loader',
    'persona_summary_loader',
    'curator_llm',
    'curated_memory_saver',
    'memory_marker',
  ])
  assert.ok(graph.edges.some((edge: any) => edge.source === '5' && edge.target === '8'))
  assert.equal(graph.edges.some((edge: any) => edge.target === '9'), false)
  assert.equal(nodeTypes.includes('training_pair_generator'), false)
  assert.equal(nodeTypes.includes('training_pair_appender'), false)
  assert.equal(nodeTypes.includes('audit_logger'), false)
})

test('encrypted Curator load, save, mark and reload use the same profile storage', async t => {
  const { username, root, episodic, key, curatedDir } = profile(t, true)
  const source = memory('encrypted-source')
  const sourcePath = path.join(episodic, 'source.json.enc')
  fs.writeFileSync(sourcePath, JSON.stringify(encrypt(JSON.stringify(source), key!)))
  const loaded = await UncuratedMemoryLoaderNode.execute({}, { userId: username }, {})
  assert.equal(loaded.count, 1)
  const reviewed = parseCuratorResponse(JSON.stringify({
    conversationalEssence: 'A synthetic fixture exchange', suitableForTraining: true,
  }), loaded.memories[0], CURATED_AT)
  const item: CuratorItemResult = { success: true, disposition: 'accepted', curated: reviewed,
    originalMemoryPath: sourcePath, memoryId: source.id }
  saveCuratedResults([item], username)
  assert.ok(fs.readdirSync(curatedDir).every(file => file.endsWith('.json.enc')))
  assert.doesNotMatch(fs.readFileSync(path.join(curatedDir, curatedRecordFilename(reviewed) + '.enc'), 'utf8'), /synthetic fixture/)
  assert.equal(markCuratedResults([item], username).markedCount, 1)
  const durable = readCapturedEpisodicEvent(username, sourcePath)
  assert.equal(durable.content, source.content)
  assert.equal(sourceCurationStatus(username, durable).current, true)
  assert.equal((await UncuratedMemoryLoaderNode.execute({}, { userId: username }, {})).count, 0)
  assert.equal([...scanCuratedMemories(username)][0]?.status, 'record')
  assert.equal(readCuratedMemory(username, curatedRecordFilename(reviewed)).provenance?.kind, 'recorded-exchange')
  lockProfile(root)
  await assert.rejects(() => UncuratedMemoryLoaderNode.execute({}, { userId: username }, {}), /locked/)
  assert.throws(() => saveCuratedResults([item], username), /locked/)
})

test('changed source content and missing or obsolete decisions require another review', async t => {
  const { username, episodic, curatedDir } = profile(t)
  const source = memory('changed-source')
  const sourcePath = path.join(episodic, 'source.json')
  fs.writeFileSync(sourcePath, JSON.stringify(source))
  const item: CuratorItemResult = { success: true, disposition: 'accepted', curated: curated(source.id, true),
    originalMemoryPath: sourcePath, memoryId: source.id }
  saveCuratedResults([item], username)
  fs.writeFileSync(sourcePath, JSON.stringify({ ...source, content: 'The source was edited while its review ran.' }))
  assert.throws(() => markCuratedResults([item], username), /Source changed/)
  fs.writeFileSync(sourcePath, JSON.stringify(source))
  markCuratedResults([item], username)
  const savedSource = readCapturedEpisodicEvent(username, sourcePath)
  assert.equal(sourceCurationStatus(username, savedSource).current, true)
  assert.equal(sourceCurationStatus(username, { ...savedSource, content: 'changed' }).reason, 'source-changed')
  assert.equal(sourceCurationStatus(username, { ...savedSource,
    metadata: { ...savedSource.metadata, curatorReviews: { [source.id]: { ...(savedSource.metadata!.curatorReviews as any)[source.id], policyVersion: 1 } } } }).reason, 'obsolete-policy')
  fs.writeFileSync(path.join(curatedDir, curatedRecordFilename(item.curated!)), '{bad json')
  assert.equal(sourceCurationStatus(username, savedSource).reason, 'invalid-record')
  assert.equal((await UncuratedMemoryLoaderNode.execute({}, { userId: username }, {})).count, 1)
})

test('feedback is a visible rejection and never a positive demonstration', async t => {
  const { username, episodic } = profile(t)
  const source = { ...memory('negative-feedback'), metadata: { cognitiveMode: 'dual', reinforcementSignal: -1 } }
  fs.writeFileSync(path.join(episodic, 'feedback.json'), JSON.stringify(source))
  const loaded = await UncuratedMemoryLoaderNode.execute({}, { userId: username }, {})
  assert.equal(loaded.count, 1)
  const reviewed = await CuratorLLMNode.execute({ memories: loaded, personaSummary: 'Synthetic persona' }, { userId: username }, {})
  assert.equal(reviewed.rejectedCount, 1)
  assert.equal(reviewed.failedCount, 0)
  assert.equal(reviewed.curatedMemories[0].curated.provenance.reinforcementSignal, -1)
  saveCuratedResults(reviewed.curatedMemories, username)
  assert.equal(markCuratedResults(reviewed.curatedMemories, username).rejectedCount, 1)
  assert.equal((await UncuratedMemoryLoaderNode.execute({}, { userId: username }, {})).count, 0)
})

test('Curator never pairs unrelated sessionless or reverse-ordered legacy messages', () => {
  const sources = [
    { ...memory('assistant'), type: 'conversation', timestamp: '2026-08-24T18:00:00.000Z', path: '/tmp/a.json', metadata: { role: 'assistant' } },
    { ...memory('user'), type: 'conversation', path: '/tmp/u.json', metadata: { role: 'user' } },
  ]
  assert.equal(assembleCuratorSources(sources).memories.length, 0)
  const legacy = sources.map(source => ({ ...source, metadata: { ...source.metadata, sessionId: 'legacy' } }))
  assert.equal(assembleCuratorSources(legacy).memories.length, 0)
  assert.equal(assembleCuratorSources(legacy).deferredPaths.length, 2)
})

test('PersonaSummaryLoaderNode resolves explicit username and falls back to core when activeFacet is inactive', async t => {
  const { root, username } = profile(t)
  const personaDir = path.join(root, 'persona')
  fs.mkdirSync(personaDir, { recursive: true })
  const core = {
    ...getDefaultPersonaCore(),
    identity: { ...getDefaultPersonaCore().identity, name: 'ExplicitCuratorTarget' },
  }
  fs.writeFileSync(path.join(personaDir, 'core.json'), JSON.stringify(core))
  fs.writeFileSync(
    path.join(personaDir, 'facets.json'),
    JSON.stringify({ ...createDefaultPersonaFacetConfig(), activeFacet: 'inactive' }),
  )

  // Even when ALS user context points to a different user, explicit context.username wins
  const result = await withUserContext({ username: 'ambient-other-user', userId: 'ambient-other-user', role: 'owner' }, () =>
    PersonaSummaryLoaderNode.execute({}, { username, userId: 'ambient-other-user' }, {}),
  )
  assert.match(String(result.personaSummary), /ExplicitCuratorTarget/)
})

test('scanCuratedMemories fails closed on locked profiles and symlinks, and writeCuratedMemory enforces 0600', t => {
  const { root, username, curatedDir } = profile(t, true)
  const item: CuratorItemResult = {
    success: true,
    disposition: 'accepted',
    curated: curated('enc-rec', true),
    originalMemoryPath: path.join(root, 'memory/episodic/src.json'),
    memoryId: 'enc-rec',
  }
  const saved = saveCuratedResults([item], username)
  assert.equal(fs.statSync(saved.savedPaths[0]!).mode & 0o777, 0o600)

  lockProfile(root)
  assert.throws(() => [...scanCuratedMemories(username)], /locked/i)

  const plain = profile(t, false)
  fs.mkdirSync(plain.curatedDir, { recursive: true })
  const outside = path.join(os.tmpdir(), `metahuman-curator-escape-${process.pid}.json`)
  fs.writeFileSync(outside, '{}')
  t.after(() => fs.rmSync(outside, { force: true }))
  fs.symlinkSync(outside, path.join(plain.curatedDir, '2026-08-24-escape.json'))
  assert.throws(() => [...scanCuratedMemories(plain.username)], /escapes its profile/)
})

test('Curator isolates conflicting-mode pairs, trims reply keys, strips unknown provenance keys, and isolates fast-reject poison pills', async () => {
  // Conflicting cognitive-mode pair does not crash the batch; valid pairs still assemble
  const assembly = assembleCuratorSources([
    {
      id: 'bad-u',
      timestamp: '2026-08-24T19:00:00.000Z',
      type: 'conversation',
      content: 'conflict user',
      path: '/tmp/bad-u.json',
      metadata: { role: 'user', idempotencyKey: '  conflict-1:user  ', cognitiveMode: 'dual' },
    },
    {
      id: 'bad-a',
      timestamp: '2026-08-24T19:00:01.000Z',
      type: 'conversation',
      content: 'conflict assistant',
      path: '/tmp/bad-a.json',
      metadata: { role: 'assistant', idempotencyKey: '  conflict-1:assistant  ', cognitiveMode: 'environment' },
    },
    {
      id: 'good-u',
      timestamp: '2026-08-24T19:01:00.000Z',
      type: 'conversation',
      content: 'trimmed user',
      path: '/tmp/good-u.json',
      metadata: { role: 'user', idempotencyKey: '  trimmed-key  ', cognitiveMode: 'environment' },
    },
    {
      id: 'good-a',
      timestamp: '2026-08-24T19:01:01.000Z',
      type: 'conversation',
      content: 'trimmed assistant',
      path: '/tmp/good-a.json',
      metadata: { role: 'assistant', inReplyTo: '  trimmed-key  ', cognitiveMode: 'environment' },
    },
  ])
  assert.equal(assembly.memories.length, 1)
  assert.equal(assembly.memories[0]?.content, 'trimmed user')
  assert.equal(assembly.errors.length, 1)
  assert.match(assembly.errors[0]!, /conflicting cognitive modes/)
  assert.equal(assembly.deferredPaths.includes('/tmp/bad-u.json'), true)
  assert.equal(assembly.deferredPaths.includes('/tmp/bad-a.json'), true)

  // Unknown extra provenance keys are stripped by parseStoredCuratedMemory
  const recordWithExtra = curated('strip-extra', true)
  const parsed = parseStoredCuratedMemory({
    ...recordWithExtra,
    provenance: { ...recordWithExtra.provenance!, extraMaliciousKey: 'drop-me' } as any,
  })
  assert.equal('extraMaliciousKey' in (parsed.provenance ?? {}), false)

  // Fast-reject feedback item with bad timestamp is isolated without crashing sibling items
  const badFeedback = {
    id: 'bad-feedback',
    timestamp: 'not-a-timestamp',
    content: 'bad feedback memory',
    path: '/tmp/bad-fb.json',
    metadata: { cognitiveMode: 'dual', reinforcementSignal: -1 },
  }
  const goodFeedback = {
    ...memory('good-feedback'),
    path: '/tmp/good-fb.json',
    metadata: { cognitiveMode: 'dual', reinforcementSignal: -1 },
  }
  const result = await CuratorLLMNode.execute(
    { memories: [badFeedback, goodFeedback], personaSummary: 'Synthetic persona' },
    { userId: 'curator-user' },
    {},
  )
  assert.equal(result.failedCount, 1)
  assert.equal(result.rejectedCount, 1)
  assert.equal(result.curatedMemories[0].success, false)
  assert.equal(result.curatedMemories[1].disposition, 'rejected')
})

test('C3-5B: profile training.json 0%-weight daydream is durably rejected without LLM calls and clears queue head-of-line', async t => {
  const { root, username, episodic } = profile(t)
  const etcDir = path.join(root, 'etc')
  fs.mkdirSync(etcDir, { recursive: true })
  fs.writeFileSync(path.join(etcDir, 'training.json'), JSON.stringify({
    data: {
      memoryTypes: {
        percentages: {
          conversation: 60,
          daydream: 0,
        },
      },
    },
  }))

  const daydreamSource: EpisodicMemory = {
    id: 'daydream-head-of-line',
    timestamp: '2026-09-29T10:00:00.000Z',
    type: 'daydream',
    content: 'A standalone imagined daydream monologue without an assistant reply.',
    metadata: { cognitiveMode: 'environment' },
  }
  fs.writeFileSync(path.join(episodic, 'daydream.json'), JSON.stringify(daydreamSource))

  const loaded = await UncuratedMemoryLoaderNode.execute({}, { userId: username }, {})
  assert.equal(loaded.count, 1)

  const reviewed = await CuratorLLMNode.execute(
    { memories: loaded, personaSummary: 'Synthetic persona' },
    { username, userId: username },
    {},
  )
  assert.equal(reviewed.success, true)
  assert.equal(reviewed.rejectedCount, 1)
  assert.equal(reviewed.failedCount, 0)
  const item = reviewed.curatedMemories[0]
  assert.equal(item.disposition, 'rejected')
  assert.equal(item.curated.suitableForTraining, false)
  assert.equal(item.curated.conversationalEssence, 'Excluded from positive SFT dataset by profile memory-type policy')
  assert.equal(item.curated.rejectionReason, 'Memory type "daydream" has 0% positive SFT allocation in training.json.')
  assert.deepEqual(item.curated.flags, ['excluded-memory-type'])

  saveCuratedResults(reviewed.curatedMemories, username)
  const marked = markCuratedResults(reviewed.curatedMemories, username)
  assert.equal(marked.rejectedCount, 1)
  assert.equal((await UncuratedMemoryLoaderNode.execute({}, { userId: username }, {})).count, 0)
})

test('C3-5B: CuratorLLMNode forwards strict two-branch CURATOR_RESPONSE_JSON_SCHEMA on callLLM', async t => {
  const { root, username, episodic } = profile(t)
  const capturedBodies: any[] = []
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({ data: [{ id: 'qwen3.5:9b' }] }))
      return
    }
    if (req.url === '/props') {
      res.end(JSON.stringify({ default_generation_settings: { n_ctx: 8192 } }))
      return
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    capturedBodies.push(JSON.parse(raw))
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant',
          content: JSON.stringify({
            conversationalEssence: 'User and companion discuss workshop tools.',
            userMessage: 'The user asked a substantive question.',
            assistantResponse: 'The assistant answered it clearly.',
            context: '',
            flags: [],
            suitableForTraining: true,
          }),
        },
        finish_reason: 'stop',
      }],
    }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as { port: number }
  const endpoint = `http://127.0.0.1:${address.port}`

  const etcDir = path.join(root, 'etc')
  fs.mkdirSync(etcDir, { recursive: true })
  fs.writeFileSync(path.join(etcDir, 'models.json'), JSON.stringify(migrateModelRegistry({
    version: '1.0.0',
    description: 'Curator schema fixture',
    defaults: { curator: 'local-curator' },
    models: {
      'local-curator': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        adapters: [],
        roles: ['curator'],
        capabilities: ['text'],
        description: 'Fixture curator model',
        options: { endpoint },
      },
    },
  } as any).registry))
  invalidateModelCache()
  t.after(async () => {
    invalidateModelCache()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })

  const convSource = memory('schema-check')
  fs.writeFileSync(path.join(episodic, 'conv.json'), JSON.stringify(convSource))
  const loaded = await UncuratedMemoryLoaderNode.execute({}, { userId: username }, {})
  assert.equal(loaded.count, 1)

  const reviewed = await CuratorLLMNode.execute(
    { memories: loaded, personaSummary: 'Synthetic persona' },
    { username, userId: username },
    {},
  )
  assert.equal(reviewed.success, true, JSON.stringify(reviewed.curatedMemories))
  assert.equal(reviewed.acceptedCount, 1)
  assert.equal(capturedBodies.length, 1)
  assert.equal(capturedBodies[0].response_format?.type, 'json_schema')
  assert.deepEqual(capturedBodies[0].response_format?.json_schema?.schema, CURATOR_RESPONSE_JSON_SCHEMA)

  const branches = CURATOR_RESPONSE_JSON_SCHEMA.anyOf as any[]
  assert.equal(branches.length, 2)
  const acceptedBranch = branches.find(b => b.properties?.suitableForTraining?.const === true)
  const rejectedBranch = branches.find(b => b.properties?.suitableForTraining?.const === false)
  assert.ok(acceptedBranch.required.includes('userMessage'))
  assert.ok(acceptedBranch.required.includes('assistantResponse'))
  assert.ok(acceptedBranch.required.includes('rejectionReason'))
  assert.deepEqual(acceptedBranch.required, rejectedBranch.required)
  assert.equal(acceptedBranch.properties.userMessage.minLength, 1)
  assert.equal(acceptedBranch.properties.assistantResponse.minLength, 1)
  assert.ok(rejectedBranch.required.includes('rejectionReason'))
  assert.equal(rejectedBranch.properties.rejectionReason.minLength, 1)
})

test('standalone companion memories lock assistantResponse verbatim, reject placeholder prompts, and invalidate corrupted stored synthetic records', t => {
  const { username, episodic, curatedDir } = profile(t)
  const dreamSource: EpisodicMemory = {
    id: 'evt-dream-verbatim',
    timestamp: '2026-10-15T03:00:00.000Z',
    type: 'dream',
    content: 'The picture developed in my hands while I fell through blue static.',
    metadata: { cognitiveMode: 'environment' },
  }
  const locked = parseCuratorResponse(JSON.stringify({
    conversationalEssence: 'A vivid dream about a developing photograph',
    userMessage: 'Did you remember any dreams from last night?',
    assistantResponse: 'This is a standalone creative writing piece in dream mode.',
    context: 'Dream record',
    flags: [],
    suitableForTraining: true,
  }), dreamSource, CURATED_AT)
  assert.equal(locked.provenance?.kind, 'synthetic-exchange')
  assert.equal(locked.userMessage, 'Did you remember any dreams from last night?')
  assert.equal(locked.assistantResponse, dreamSource.content)

  assert.throws(
    () => parseCuratorResponse(JSON.stringify({
      conversationalEssence: 'Placeholder prompt attempt',
      userMessage: 'None (standalone dream memory)',
      assistantResponse: dreamSource.content,
      suitableForTraining: true,
    }), dreamSource, CURATED_AT),
    /placeholder/i,
  )
  assert.throws(
    () => parseCuratorResponse(JSON.stringify({
      conversationalEssence: 'Verbatim prompt copy attempt',
      userMessage: dreamSource.content,
      assistantResponse: dreamSource.content,
      suitableForTraining: true,
    }), dreamSource, CURATED_AT),
    /copying source content verbatim/i,
  )

  const sourcePath = path.join(episodic, 'dream.json')
  fs.writeFileSync(sourcePath, JSON.stringify(dreamSource))
  const item: CuratorItemResult = {
    success: true,
    disposition: 'accepted',
    curated: locked,
    originalMemoryPath: sourcePath,
    memoryId: dreamSource.id,
  }
  saveCuratedResults([item], username)
  markCuratedResults([item], username)
  assert.equal(sourceCurationStatus(username, readCapturedEpisodicEvent(username, sourcePath)).current, true)

  // Simulate historical judge-text corruption in stored curated record
  const storedFile = path.join(curatedDir, curatedRecordFilename(locked))
  const corrupted = { ...JSON.parse(fs.readFileSync(storedFile, 'utf8')), assistantResponse: 'A vivid third-person summary.' }
  fs.writeFileSync(storedFile, JSON.stringify(corrupted, null, 2))
  const status = sourceCurationStatus(username, readCapturedEpisodicEvent(username, sourcePath))
  assert.equal(status.current, false)
  assert.equal(status.reason, 'decision-mismatch')
})

test('assembleCuratorSources subsumes mid-loop progressUpdate blurbs, preserves turn attribution, and groups userless autonomous utterances', () => {
  const embodiedTurn = {
    origin: 'conversation',
    stepCount: 2,
    objectiveStatus: 'completed',
    toolsExecuted: [
      { step: 1, tool: 'sense_environment', ok: true, frameId: 'frame-9' },
      { step: 2, tool: 'complete_or_park_objective', ok: true },
    ],
    hadPhysicalActionReceipt: false,
    hadVisualFrameReceipt: true,
  }
  const assembly = assembleCuratorSources([
    {
      id: 'u-mixed',
      timestamp: '2026-12-16T10:00:00.000Z',
      type: 'conversation',
      content: 'Look around and describe the room.',
      path: '/tmp/u-mixed.json',
      metadata: { role: 'user', idempotencyKey: 'turn-mixed:user', sessionId: 'ainekio-01', cognitiveMode: 'environment' },
    },
    {
      id: 'a-mixed-progress',
      timestamp: '2026-12-16T10:00:01.000Z',
      type: 'conversation',
      content: 'Let me take a quick look around first.',
      path: '/tmp/a-mixed-progress.json',
      metadata: { role: 'assistant', inReplyTo: 'turn-mixed:user', progressUpdate: true, sessionId: 'ainekio-01', cognitiveMode: 'environment' },
    },
    {
      id: 'a-mixed-final',
      timestamp: '2026-12-16T10:00:03.000Z',
      type: 'conversation',
      content: 'I see your workbench and soldering lamp.',
      path: '/tmp/a-mixed-final.json',
      metadata: {
        role: 'assistant',
        inReplyTo: 'turn-mixed:user',
        terminalReply: true,
        origin: 'conversation',
        objectiveStatus: 'completed',
        embodiedTurn,
        sessionId: 'ainekio-01',
        cognitiveMode: 'environment',
      },
    },
    {
      id: 'u-progress-only',
      timestamp: '2026-12-16T10:01:00.000Z',
      type: 'conversation',
      content: 'Walk forward half a meter.',
      path: '/tmp/u-prog.json',
      metadata: { role: 'user', idempotencyKey: 'turn-prog:user', sessionId: 'ainekio-01', cognitiveMode: 'environment' },
    },
    {
      id: 'a-prog-1',
      timestamp: '2026-12-16T10:01:01.000Z',
      type: 'conversation',
      content: 'Stepping forward now.',
      path: '/tmp/a-prog-1.json',
      metadata: { role: 'assistant', inReplyTo: 'turn-prog:user', progressUpdate: true, sessionId: 'ainekio-01', cognitiveMode: 'environment' },
    },
    {
      id: 'a-prog-2',
      timestamp: '2026-12-16T10:01:04.000Z',
      type: 'conversation',
      content: 'I walked forward half a meter and stopped cleanly.',
      path: '/tmp/a-prog-2.json',
      metadata: { role: 'assistant', inReplyTo: 'turn-prog:user', progressUpdate: true, sessionId: 'ainekio-01', cognitiveMode: 'environment' },
    },
    {
      id: 'auto-step-1',
      timestamp: '2026-12-16T10:02:00.000Z',
      type: 'conversation',
      content: 'Whoa, that was a jolt!',
      path: '/tmp/auto-1.json',
      metadata: {
        role: 'assistant',
        origin: 'body_event',
        source: 'autonomy',
        executionId: 'exec-bump-1',
        progressUpdate: true,
        idempotencyKey: 'exec-bump-1:step:1:assistant',
        cognitiveMode: 'environment',
      },
    },
    {
      id: 'auto-step-2',
      timestamp: '2026-12-16T10:02:03.000Z',
      type: 'conversation',
      content: 'All clear after that bump — I am steady on all four legs.',
      path: '/tmp/auto-2.json',
      metadata: {
        role: 'assistant',
        origin: 'body_event',
        source: 'autonomy',
        executionId: 'exec-bump-1',
        idempotencyKey: 'exec-bump-1:step:2:assistant',
        cognitiveMode: 'environment',
      },
    },
  ])

  assert.equal(assembly.deferredPaths.length, 0)
  assert.equal(assembly.memories.length, 3)

  const mixed = assembly.memories[0]!
  assert.equal(mixed.response, 'I see your workbench and soldering lamp.')
  assert.deepEqual(mixed.sourceMemoryIds, ['u-mixed', 'a-mixed-final', 'a-mixed-progress'])
  assert.deepEqual(mixed.metadata?.embodiedTurn, embodiedTurn)
  assert.equal(mixed.metadata?.terminalReply, true)

  const progOnly = assembly.memories[1]!
  assert.equal(progOnly.response, 'I walked forward half a meter and stopped cleanly.')
  assert.deepEqual(progOnly.sourceMemoryIds, ['u-progress-only', 'a-prog-2', 'a-prog-1'])

  const autoUnit = assembly.memories[2]!
  assert.equal(autoUnit.id, 'auto-step-2')
  assert.equal(autoUnit.content, 'All clear after that bump — I am steady on all four legs.')
  assert.equal(autoUnit.response, undefined)
  assert.deepEqual(autoUnit.sourceMemoryIds, ['auto-step-2', 'auto-step-1'])
})

test('CuratorLLMNode durably rejects unprompted autonomous and body_event conversation utterances without fabricating synthetic human prompts', async () => {
  const autoMemory: EpisodicMemory & { path: string } = {
    id: 'auto-body-event-1',
    timestamp: '2026-12-20T00:50:54.596Z',
    type: 'conversation',
    content: 'Greg! That was quite a tumble — my IMU just detected a 165 degree tilt.',
    path: '/tmp/auto-body-event-1.json',
    metadata: {
      role: 'assistant',
      origin: 'body_event',
      source: 'autonomy',
      cognitiveMode: 'environment',
    },
  }
  const reviewed = await CuratorLLMNode.execute(
    { memories: [autoMemory], personaSummary: 'Synthetic persona' },
    { username: 'curator-user', userId: 'curator-user' },
    {},
  )
  assert.equal(reviewed.success, true)
  assert.equal(reviewed.acceptedCount, 0)
  assert.equal(reviewed.rejectedCount, 1)
  assert.equal(reviewed.failedCount, 0)
  assert.equal(reviewed.curatedMemories[0].disposition, 'rejected')
  assert.deepEqual(reviewed.curatedMemories[0].curated.flags, ['unprompted-autonomous-utterance'])
})

test('UncuratedMemoryLoaderNode drains 0%-policy memory types without consuming LLM limit slots', async t => {
  const { root, username, episodic } = profile(t)
  const etcDir = path.join(root, 'etc')
  fs.mkdirSync(etcDir, { recursive: true })
  fs.writeFileSync(path.join(etcDir, 'training.json'), JSON.stringify({
    data: {
      memoryTypes: {
        percentages: {
          conversation: 80,
          inner_dialogue: 0,
        },
      },
    },
  }))

  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(path.join(episodic, `inner-${i}.json`), JSON.stringify({
      id: `inner-${i}`,
      timestamp: `2026-12-15T10:00:0${i}.000Z`,
      type: 'inner_dialogue',
      content: `Internal monologue ${i}`,
      metadata: { cognitiveMode: 'environment' },
    }))
  }
  for (let i = 0; i < 3; i++) {
    fs.writeFileSync(path.join(episodic, `conv-${i}.json`), JSON.stringify({
      ...memory(`conv-${i}`),
      timestamp: `2026-12-15T10:01:0${i}.000Z`,
    }))
  }

  const loaded = await UncuratedMemoryLoaderNode.execute({}, { userId: username, curatorLimit: 2 }, {})
  assert.equal(loaded.memories.filter((m: EpisodicMemory) => m.type === 'inner_dialogue').length, 5)
  assert.equal(loaded.memories.filter((m: EpisodicMemory) => m.type !== 'inner_dialogue').length, 2)
  assert.equal(loaded.hasMore, true)
})

test('Curator deterministically blocks operational dispatches, HTML markup, and refusals while re-admitting inner-life types upon Stage-3 graduation', async t => {
  const { root, username, episodic } = profile(t)
  const etcDir = path.join(root, 'etc')
  fs.mkdirSync(etcDir, { recursive: true })
  fs.writeFileSync(path.join(etcDir, 'training.json'), JSON.stringify({
    data: {
      memoryTypes: {
        percentages: {
          conversation: 60,
          inner_dialogue: 0,
          curiosity_question: 0,
          daydream: 0,
        },
      },
    },
  }))

  const curiosityMem: EpisodicMemory = {
    id: 'curiosity-requeue-1',
    timestamp: '2026-12-28T10:00:00.000Z',
    type: 'inner_dialogue',
    content: 'I wonder why the afternoon sun hits the eastern bookshelf first in winter.',
    tags: ['inner-curiosity'],
    metadata: { type: 'inner_question', dialogueSource: 'inner-curiosity' },
  }
  const htmlMem: EpisodicMemory = {
    id: 'polluted-html-1',
    timestamp: '2026-12-28T10:01:00.000Z',
    type: 'inner_dialogue',
    content: '<div class="privacy-boundary">Input does not constitute legitimate conversational intent.</div>',
    metadata: { type: 'inner_question', dialogueSource: 'inner-curiosity' },
  }
  const dispatchMem: EpisodicMemory = {
    id: 'polluted-dispatch-1',
    timestamp: '2026-12-28T10:02:00.000Z',
    type: 'inner_dialogue',
    content: 'Decide whether to inspect the table.',
    metadata: { type: 'autonomy_dispatch', source: 'robot-autonomy-controller' },
  }
  const refusalMem: EpisodicMemory = {
    id: 'polluted-refusal-1',
    timestamp: '2026-12-28T10:03:00.000Z',
    type: 'daydream',
    content: 'I cannot fulfill this request. As an AI language model, I do not daydream.',
    metadata: {},
  }
  for (const item of [curiosityMem, htmlMem, dispatchMem, refusalMem]) {
    fs.writeFileSync(path.join(episodic, `${item.id}.json`), JSON.stringify(item))
  }

  // Stage 1/2 (includePersonaSummary: true, 0% weights): all 4 fast-rejected without calling LLM
  const loadedStage1 = await UncuratedMemoryLoaderNode.execute({}, { userId: username }, {})
  assert.equal(loadedStage1.count, 4)
  const reviewedStage1 = await CuratorLLMNode.execute(
    { memories: loadedStage1, personaSummary: 'Synthetic persona' },
    { username, userId: username },
    {},
  )
  assert.equal(reviewedStage1.rejectedCount, 4)
  const byId = new Map<string, any>(reviewedStage1.curatedMemories.map((r: any) => [r.memoryId, r.curated]))
  assert.equal(byId.get('curiosity-requeue-1')?.memoryType, 'curiosity_question')
  assert.deepEqual(byId.get('curiosity-requeue-1')?.flags, ['excluded-memory-type'])
  assert.deepEqual(byId.get('polluted-html-1')?.flags, ['raw-html-markup'])
  assert.deepEqual(byId.get('polluted-dispatch-1')?.flags, ['operational-telemetry'])
  assert.deepEqual(byId.get('polluted-refusal-1')?.flags, ['refusal-or-policy-boilerplate'])

  saveCuratedResults(reviewedStage1.curatedMemories, username)
  markCuratedResults(reviewedStage1.curatedMemories, username)
  assert.equal((await UncuratedMemoryLoaderNode.execute({}, { userId: username }, {})).count, 0)

  // Graduate profile to Stage 3 (includePersonaSummary: false): genuine curiosity_question re-queues, polluted ones stay permanently rejected!
  const adapterPath = path.join(root, 'out', 'adapters', '2026-12-28', '2026-12-28T11-00-00-000Z', 'adapter', 'adapter.gguf')
  fs.writeFileSync(path.join(etcDir, 'models.json'), JSON.stringify({
    version: '1.0.0',
    description: 'Stage 3 fixture',
    globalSettings: { includePersonaSummary: false },
    defaults: { persona: 'llama-cpp-lora.graduated', autonomy: 'llama-cpp-lora.graduated' },
    models: {
      'llama-cpp-lora.graduated': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        roles: ['persona', 'autonomy'],
        adapters: [adapterPath],
        capabilities: ['text'],
        options: { endpoint: 'http://127.0.0.1:8080', lora: [{ path: adapterPath, scale: 1 }] },
        metadata: { trainingRunLabel: '2026-12-28T11-00-00-000Z', personaLoraPath: adapterPath },
      },
    },
  }))

  const loadedStage3 = await UncuratedMemoryLoaderNode.execute({}, { userId: username }, {})
  assert.deepEqual(loadedStage3.memories.map((m: EpisodicMemory) => m.id), ['curiosity-requeue-1'])
})
