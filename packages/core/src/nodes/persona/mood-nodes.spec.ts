import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after, mock } from 'node:test'

import { setAuditEnabled } from '../../system/audit.js'
import { initializeEncryption, lockProfile, unlockProfile } from '../../security/encryption.js'
import { getDefaultPersonaCore, savePersonaCore } from '../../auth/identity.js'
import { eventBus } from '../../infrastructure/event-bus/client.js'
import { registerProfileStorageConfigGetter, systemPaths } from '../../storage/path-builder.js'
import { createDefaultPersonaFacetConfig, loadPersonaFacetConfig, savePersonaFacetConfig } from '../../persona/persona-facets.js'
import { storageClient } from '../../storage/storage-client.js'
import { getProfileStorageConfig } from '../../auth/users.js'
import type { RouterCallOptions, RouterResponse } from '../../models/model-router.js'

setAuditEnabled(false)
eventBus.disconnect()

let nextModelContent = '{}'
const modelCalls: RouterCallOptions[] = []
const modelRouter = await import('../../models/model-router.js')
mock.module('../../models/model-router.js', {
  namedExports: {
    ...modelRouter,
    callLLM: async (options: RouterCallOptions): Promise<RouterResponse> => {
      modelCalls.push(options)
      return {
        content: nextModelContent,
        model: 'test-model',
        modelId: 'test-model',
        role: options.role,
        provider: 'test',
      }
    },
  },
})

const { MoodContextLoaderNode } = await import('./mood-context-loader.node.js')
const { MoodClassifierNode } = await import('./mood-classifier.node.js')
const { MoodPersonaSwitchNode } = await import('./mood-persona-switch.node.js')

after(() => {
  eventBus.disconnect()
  mock.restoreAll()
})

function setupEncryptedProfile(t: test.TestContext): { username: string; userId: string; root: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-mood-nodes-'))
  const root = path.join(base, 'alice')
  fs.mkdirSync(root, { recursive: true })
  const username = `mood-alice-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 10000)}`
  const userId = '11111111-2222-4333-8444-555555555555'
  const prevUsersDb = systemPaths.usersDb
  const prevRun = systemPaths.run
  const usersDb = path.join(base, 'users.json')
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: userId,
      username,
      role: 'owner',
      createdAt: '2026-01-01T00:00:00.000Z',
      metadata: {
        profileStorage: { path: root, type: 'encrypted', encryption: { type: 'aes256' } },
      },
    }],
  }))
  systemPaths.usersDb = usersDb
  systemPaths.run = path.join(base, 'run')
  registerProfileStorageConfigGetter(getProfileStorageConfig)
  initializeEncryption(root, 'mood-fixture-pass')

  const core = getDefaultPersonaCore()
  core.identity.name = 'AliceCore'
  savePersonaCore(core, new Date('2026-01-01T00:00:00.000Z'), username)

  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.writeFileSync(path.join(root, 'etc', 'models.json'), JSON.stringify({
    version: '1.0',
    description: 'Test model registry',
    models: {},
    defaults: {},
    globalSettings: { includePersonaSummary: true },
  }, null, 2))

  const workPersona = getDefaultPersonaCore()
  workPersona.identity.name = 'AliceWork'
  storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'work.json',
    data: JSON.stringify(workPersona, null, 2),
    encoding: 'utf8',
  })

  const config = createDefaultPersonaFacetConfig()
  config.facets.work = {
    name: 'Work',
    description: 'Focused engineering mode',
    personaFile: 'work.json',
    enabled: true,
  }
  savePersonaFacetConfig(username, config, 'test')

  t.after(() => {
    lockProfile(root)
    systemPaths.usersDb = prevUsersDb
    systemPaths.run = prevRun
    fs.rmSync(base, { recursive: true, force: true })
  })
  return { username, userId, root }
}

test('MoodContextLoaderNode reads AES-256 encrypted facet files, rejects locked profiles and unknown UUIDs', async t => {
  const { username, userId, root } = setupEncryptedProfile(t)
  assert.equal(fs.existsSync(path.join(root, 'persona', 'work.json.enc')), true)
  assert.equal(fs.existsSync(path.join(root, 'persona', 'work.json')), false)

  // Resolving via userId -> username works when registered, and reads encrypted facet files
  const loaded = await MoodContextLoaderNode.execute({}, { userId }, {})
  assert.equal(loaded.eligible, true)
  assert.equal(loaded.reviewContext.username, username)
  const workCandidate = loaded.reviewContext.candidates.find((c: { id: string }) => c.id === 'work')
  assert.equal(workCandidate?.personaSummary?.identity?.name, 'AliceWork')

  // Unknown raw UUID must never be used as username
  await assert.rejects(
    () => MoodContextLoaderNode.execute({}, { userId: '99999999-9999-4999-8999-999999999999' }, {}),
    /requires a user context/,
  )

  // Locked encrypted profile must fail instead of falling back to plaintext fs.readFileSync
  lockProfile(root)
  await assert.rejects(
    () => MoodContextLoaderNode.execute({}, { username }, {}),
    /locked/i,
  )
  unlockProfile(root, 'mood-fixture-pass')
})

test('MoodClassifierNode parses fenced or trailing-brace JSON and zeroes confidence for unknown facet IDs', async () => {
  const reviewContext = {
    username: 'alice',
    activeFacet: 'default',
    eligible: true,
    forceBaseline: false,
    settings: { baselineFacet: 'default', minimumConfidence: 0.7 },
    candidates: [
      { id: 'default', name: 'Default', description: '', usageHints: [], personaSummary: {} },
      { id: 'work', name: 'Work', description: '', usageHints: [], personaSummary: {} },
    ],
    buffers: { conversation: [], inner: [] },
  }

  // JSON followed by trailing prose containing another `{...}` block (breaks greedy /\{[\s\S]*\}/)
  nextModelContent = '{"selectedFacet":"work","detectedMood":"focused","confidence":0.92,"reason":"Deep technical discussion."}\nExtra note: {not json}'
  const parsedTrailing = await MoodClassifierNode.execute({ reviewContext }, { username: 'alice' }, {})
  assert.equal(parsedTrailing.selectedFacet, 'work')
  assert.equal(parsedTrailing.confidence, 0.92)

  // Fenced JSON
  nextModelContent = 'Here is the classification:\n```json\n{"selectedFacet":"work","detectedMood":"focused","confidence":0.85,"reason":"Coding."}\n```\nTrailing {braces}'
  const parsedFenced = await MoodClassifierNode.execute({ reviewContext }, { username: 'alice' }, {})
  assert.equal(parsedFenced.selectedFacet, 'work')
  assert.equal(parsedFenced.confidence, 0.85)

  // Unknown facet ID falls back to activeFacet with confidence 0 (never retaining model's 0.95)
  nextModelContent = '{"selectedFacet":"hallucinated-facet","detectedMood":"playful","confidence":0.95,"reason":"Invented."}'
  const unknown = await MoodClassifierNode.execute({ reviewContext }, { username: 'alice' }, {})
  assert.equal(unknown.selectedFacet, 'default')
  assert.equal(unknown.confidence, 0)
  assert.equal(unknown.decision.confidence, 0)
  assert.equal(unknown.decision.invalidSelection, 'hallucinated-facet')
})

test('MoodPersonaSwitchNode prefers review.username over raw userId and blocks NaN/out-of-range confidence', async t => {
  const { username } = setupEncryptedProfile(t)
  const reviewContext = {
    username,
    activeFacet: 'default',
    eligible: true,
    forceBaseline: false,
    settings: { baselineFacet: 'default', minimumConfidence: 0.7 },
    candidates: [
      { id: 'default', name: 'Default' },
      { id: 'work', name: 'Work' },
    ],
  }

  // NaN / invalid confidence must NOT bypass minimumConfidence
  for (const invalidConfidence of [Number.NaN, 'not-a-number', -0.1, 1.5, Number.POSITIVE_INFINITY, true]) {
    const skipped = await MoodPersonaSwitchNode.execute(
      {
        decision: { selectedFacet: 'work', detectedMood: 'focused', confidence: invalidConfidence, reason: 'Bad score' },
        reviewContext,
      },
      { userId: '00000000-0000-4000-8000-000000000099' },
      {},
    )
    assert.equal(skipped.changed, false, `Invalid confidence ${String(invalidConfidence)} must not switch persona`)
    assert.equal(skipped.result.skipped, true)
    assert.equal(skipped.result.confidence, 0)
  }
  assert.equal(loadPersonaFacetConfig(username).activeFacet, 'default')

  // Valid confidence switches facet using review.username even when context only has a raw UUID
  const switched = await MoodPersonaSwitchNode.execute(
    {
      decision: { selectedFacet: 'work', detectedMood: 'focused', confidence: 0.88, reason: 'Coding session' },
      reviewContext,
    },
    { userId: '00000000-0000-4000-8000-000000000099' },
    {},
  )
  assert.equal(switched.changed, true)
  assert.equal(switched.activeFacet, 'work')
  assert.equal(loadPersonaFacetConfig(username).activeFacet, 'work')
})

test('MoodContextLoaderNode stays eligible on Stage 3/4 Persona LoRA profiles (includePersonaSummary: false) while gating manually disabled persona', async t => {
  const { username, root } = setupEncryptedProfile(t)

  // Manually disabling includePersonaSummary WITHOUT an active Persona LoRA -> eligible: false
  storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'models.json',
    encoding: 'utf8',
    data: JSON.stringify({
      version: '1.0',
      description: 'Test model registry',
      models: {
        'base-persona': { id: 'base-persona', provider: 'llama-cpp', model: 'qwen3.5', roles: ['persona'] },
      },
      defaults: { persona: 'base-persona' },
      globalSettings: { includePersonaSummary: false },
    }, null, 2),
  })
  const withoutLora = await MoodContextLoaderNode.execute({}, { username }, {})
  assert.equal(withoutLora.eligible, false)
  assert.equal(withoutLora.reviewContext.personaDisabled, true)

  // Graduated Stage 3/4 Persona LoRA active on defaults.persona with includePersonaSummary: false -> eligible: true
  const adapterFile = path.join(root, 'out', 'adapters', '2026-12-20', '2026-12-20-persona', 'adapter.gguf')
  fs.mkdirSync(path.dirname(adapterFile), { recursive: true })
  fs.writeFileSync(adapterFile, 'gguf-fixture')
  storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'models.json',
    encoding: 'utf8',
    data: JSON.stringify({
      version: '1.0',
      description: 'Test model registry',
      models: {
        'graduated-persona': {
          id: 'graduated-persona',
          provider: 'llama-cpp',
          model: 'qwen3.5',
          roles: ['persona'],
          metadata: { trainingRunLabel: '2026-12-20-persona', personaLoraPath: adapterFile },
          options: { lora: [{ path: adapterFile, scale: 1.0 }] },
        },
      },
      defaults: { persona: 'graduated-persona' },
      globalSettings: { includePersonaSummary: false },
    }, null, 2),
  })
  const withLora = await MoodContextLoaderNode.execute({}, { username }, {})
  assert.equal(withLora.eligible, true, 'Graduated Stage 3/4 Persona LoRA profile must remain eligible for Mood reviews')
  assert.equal(withLora.reviewContext.personaDisabled, false)
})
