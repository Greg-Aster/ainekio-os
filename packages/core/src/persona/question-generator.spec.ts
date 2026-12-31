import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'

import { setAuditEnabled } from '../system/audit.js'
import { withUserContext } from '../storage/context.js'
import { initializeEncryption, lockProfile } from '../security/encryption.js'
import { eventBus } from '../infrastructure/event-bus/client.js'
import { registerProfileStorageConfigGetter, systemPaths } from '../storage/path-builder.js'
import { storageClient } from '../storage/storage-client.js'
import { getProfileStorageConfig } from '../auth/users.js'
import type { Session } from './session-manager.js'
import { selectPersonaInterviewCategory } from './session-manager.js'
import {
  extractPersonaFromSession,
  extractPersonaFromTranscript,
} from './extractor.js'
import {
  evaluatePersonaInterviewCompletion,
  generateNextQuestion,
  loadPersonaInterviewConfig,
  normalizePersonaInterviewConfig,
  parsePersonaInterviewConfig,
} from './question-generator.js'

setAuditEnabled(false)
eventBus.disconnect()

function createConfigFixture(
  t: TestContext,
  options: { username?: string; fallbackReadonly?: boolean } = {},
) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-qgen-spec-'))
  const root = path.join(base, 'profile')
  fs.mkdirSync(root, { recursive: true })
  const username = options.username ?? 'qgen-owner'
  const userId = `user-${username}`
  const prevUsersDb = systemPaths.usersDb
  const usersDb = path.join(base, 'users.json')
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: userId,
      username,
      role: 'owner',
      metadata: {
        profileStorage: options.fallbackReadonly
          ? { path: path.join(base, 'missing-drive'), type: 'external', fallbackBehavior: 'readonly' }
          : { path: root, type: 'internal' },
      },
    }],
  }))
  systemPaths.usersDb = usersDb
  registerProfileStorageConfigGetter(getProfileStorageConfig)
  t.after(() => {
    eventBus.disconnect()
    systemPaths.usersDb = prevUsersDb
    fs.rmSync(base, { recursive: true, force: true })
  })
  return { root, username, userId }
}

const rawConfig = {
  version: '1.0.0',
  description: 'Persona interview',
  maxQuestionsPerSession: 15,
  requireMinimumAnswers: 7,
  categories: ['values', 'goals', 'style', 'biography', 'current_focus'],
  categoryDescriptions: {
    values: 'Core principles',
    goals: 'Aspirations',
    style: 'Communication preferences',
    biography: 'Formative experiences',
    current_focus: 'Current priorities',
  },
  interviewer: { corePhilosophy: 'Be curious.', tone: 'Warm and clear' },
  privacyGuidelines: ['Do not request private identifiers.'],
  interviewingTechniques: { openEndedQuestions: true, avoidJudgment: true },
  sessionDefaults: {
    minAnswerLength: 20,
    maxAnswerLength: 2_000,
    targetCategoryCompletionPercentage: 80,
  },
}

const session: Session = {
  sessionId: 'session-a',
  userId: 'account-a',
  username: 'profile-a',
  status: 'active',
  createdAt: '2026-09-04T00:00:00.000Z',
  updatedAt: '2026-09-04T00:00:00.000Z',
  questions: [],
  answers: [],
  categoryCoverage: {
    values: 50,
    goals: 0,
    style: 0,
    biography: 50,
    current_focus: 0,
  },
}

test('normalizes one bounded canonical persona interview policy', () => {
  const config = parsePersonaInterviewConfig({
    ...rawConfig,
    baselineQuestions: [{ id: 'legacy' }],
    sessionDefaults: { ...rawConfig.sessionDefaults, autoSaveInterval: 30_000 },
  })
  assert.equal('baselineQuestions' in config, false)
  assert.equal('autoSaveInterval' in config.sessionDefaults, false)
  assert.equal(config.sessionDefaults.maxAnswerLength, 2_000)
})

test('migrates the former split policy into the canonical profile configuration', () => {
  const systemDefault = parsePersonaInterviewConfig({ ...rawConfig, version: '1.1.0' })
  const legacy = {
    ...rawConfig,
    version: '1.0.0',
    baselineQuestions: [{ id: 'legacy' }],
  }
  delete (legacy as Partial<typeof legacy>).interviewer
  const migrated = normalizePersonaInterviewConfig(legacy, systemDefault)
  assert.equal(migrated.version, '1.1.0')
  assert.deepEqual(migrated.interviewer, systemDefault.interviewer)
  assert.equal('baselineQuestions' in migrated, false)
})

test('rejects invalid limits and deterministically selects the least-covered category', () => {
  assert.throws(
    () => parsePersonaInterviewConfig({
      ...rawConfig,
      sessionDefaults: { ...rawConfig.sessionDefaults, minAnswerLength: 0 },
    }),
    /minAnswerLength/,
  )
  const config = parsePersonaInterviewConfig(rawConfig)
  assert.equal(selectPersonaInterviewCategory(session, config), 'goals')
})

test('does not complete while a generated question is still unanswered', () => {
  const config = parsePersonaInterviewConfig({
    ...rawConfig,
    maxQuestionsPerSession: 1,
    requireMinimumAnswers: 1,
    categories: ['values'],
    sessionDefaults: {
      ...rawConfig.sessionDefaults,
      targetCategoryCompletionPercentage: 50,
    },
  })
  const pending: Session = {
    ...session,
    questions: [{ id: 'q1', prompt: 'What matters?', category: 'values' }],
    answers: [],
    categoryCoverage: { ...session.categoryCoverage, values: 0 },
  }
  assert.equal(evaluatePersonaInterviewCompletion(pending, config).isComplete, false)

  const answered: Session = {
    ...pending,
    answers: [{ questionId: 'q1', content: 'Autonomy matters.', capturedAt: '2026-09-04T00:01:00.000Z' }],
    categoryCoverage: { ...pending.categoryCoverage, values: 50 },
  }
  const completed = evaluatePersonaInterviewCompletion(answered, config)
  assert.equal(completed.isComplete, true)
  assert.equal(completed.message, 'Maximum questions reached.')
})

test('generateNextQuestion and loadPersonaInterviewConfig reject guests and remove activeProfile fallback', async () => {
  await withUserContext(
    { userId: session.userId, username: 'guest', role: 'guest', activeProfile: session.username },
    async () => {
      await assert.rejects(generateNextQuestion(session), /owning authenticated user context/)
      await assert.rejects(loadPersonaInterviewConfig(session.username), /Guest users cannot access/)
    },
  )

  await withUserContext(
    { userId: session.userId, username: 'viewer-guest', role: 'guest', activeProfile: session.username },
    async () => {
      await assert.rejects(generateNextQuestion(session), /owning authenticated user context/)
      await assert.rejects(loadPersonaInterviewConfig(session.username), /Guest users cannot access/)
    },
  )

  await withUserContext(
    { userId: session.userId, username: 'other-user', role: 'standard', activeProfile: session.username },
    async () => {
      await assert.rejects(generateNextQuestion(session), /owning authenticated user context/)
      await assert.rejects(loadPersonaInterviewConfig(session.username), /owning authenticated user context/)
    },
  )

  await assert.rejects(loadPersonaInterviewConfig('guest'), /Guest users cannot access/)
})

test('generateNextQuestion honors AbortSignal before loading or executing the graph', async () => {
  const controller = new AbortController()
  controller.abort(new Error('question generation cancelled'))
  await withUserContext(
    { userId: session.userId, username: session.username, role: 'owner' },
    async () => {
      await assert.rejects(
        generateNextQuestion(session, controller.signal),
        /question generation cancelled/,
      )
    },
  )
})

test('extractor rejects guests, ignores activeProfile fallback, and honors AbortSignal', async () => {
  const transcript = [{ role: 'user' as const, content: 'I care about clarity and reliability.' }]
  const sessionInput = {
    questions: [{ id: 'q1', prompt: 'What do you value?' }],
    answers: [{ questionId: 'q1', content: 'Clarity and reliability.' }],
  }

  await withUserContext(
    { userId: 'guest-1', username: 'guest', role: 'guest', activeProfile: 'profile-a' },
    async () => {
      await assert.rejects(extractPersonaFromTranscript(transcript), /Guest users cannot run persona extraction/)
      await assert.rejects(extractPersonaFromSession(sessionInput), /Guest users cannot run persona extraction/)
    },
  )

  await withUserContext(
    { userId: 'guest-2', username: 'guest-viewer', role: 'guest', activeProfile: 'profile-a' },
    async () => {
      await assert.rejects(extractPersonaFromTranscript(transcript), /Guest users cannot run persona extraction/)
    },
  )

  const controller = new AbortController()
  controller.abort(new Error('extraction aborted by caller'))
  await withUserContext(
    { userId: 'owner-1', username: 'profile-a', role: 'owner', activeProfile: 'other-profile' },
    async () => {
      await assert.rejects(
        extractPersonaFromTranscript(transcript, controller.signal),
        /extraction aborted by caller/,
      )
      await assert.rejects(
        extractPersonaFromSession(sessionInput, controller.signal),
        /extraction aborted by caller/,
      )
    },
  )
})

test('extractor routes execution to activeUser.username rather than activeUser.activeProfile', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-extractor-owner-'))
  const lockedRoot = path.join(base, 'locked-owner')
  const otherRoot = path.join(base, 'unlocked-other')
  fs.mkdirSync(lockedRoot, { recursive: true })
  fs.mkdirSync(otherRoot, { recursive: true })
  const prevUsersDb = systemPaths.usersDb
  const usersDb = path.join(base, 'users.json')
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [
      {
        id: 'owner-1',
        username: 'locked-owner',
        role: 'owner',
        metadata: { profileStorage: { path: lockedRoot, type: 'encrypted', encryption: { type: 'aes256' } } },
      },
      {
        id: 'other-1',
        username: 'unlocked-other',
        role: 'standard',
        metadata: { profileStorage: { path: otherRoot, type: 'internal' } },
      },
    ],
  }))
  systemPaths.usersDb = usersDb
  registerProfileStorageConfigGetter(getProfileStorageConfig)
  initializeEncryption(lockedRoot, 'extractor-test-password')
  lockProfile(lockedRoot)
  t.after(() => {
    eventBus.disconnect()
    lockProfile(lockedRoot)
    systemPaths.usersDb = prevUsersDb
    fs.rmSync(base, { recursive: true, force: true })
  })

  await withUserContext(
    { userId: 'owner-1', username: 'locked-owner', role: 'owner', activeProfile: 'unlocked-other' },
    async () => {
      await assert.rejects(
        extractPersonaFromTranscript([{ role: 'user', content: 'I value clarity.' }]),
        /locked/i,
      )
    },
  )
})

test('loadPersonaInterviewConfig does not write on JSON key-order difference or read-only fallback', async t => {
  const { root, username } = createConfigFixture(t, { username: 'keyorder-owner' })
  const etcDir = path.join(root, 'etc')
  fs.mkdirSync(etcDir, { recursive: true })

  // Write the exact semantic config with intentionally reversed key order at top and nested levels.
  const reordered = {
    sessionDefaults: {
      targetCategoryCompletionPercentage: 80,
      maxAnswerLength: 2_000,
      minAnswerLength: 20,
    },
    interviewingTechniques: { avoidJudgment: true, openEndedQuestions: true },
    privacyGuidelines: ['Do not request private identifiers.'],
    interviewer: { tone: 'Warm and clear', corePhilosophy: 'Be curious.' },
    categoryDescriptions: {
      current_focus: 'Current priorities',
      biography: 'Formative experiences',
      style: 'Communication preferences',
      goals: 'Aspirations',
      values: 'Core principles',
    },
    categories: ['values', 'goals', 'style', 'biography', 'current_focus'],
    requireMinimumAnswers: 7,
    maxQuestionsPerSession: 15,
    description: 'Persona interview',
    version: '1.0.0',
  }
  fs.writeFileSync(path.join(etcDir, 'persona-generator.json'), JSON.stringify(reordered, null, 2))

  let writeCalls = 0
  const origWrite = storageClient.write
  t.mock.method(storageClient, 'write', async (req: Parameters<typeof origWrite>[0]) => {
    writeCalls++
    return origWrite(req)
  })

  const loaded = await loadPersonaInterviewConfig(username)
  assert.equal(loaded.maxQuestionsPerSession, 15)
  assert.equal(writeCalls, 0, 'semantically identical config with different key order must not trigger a write')

  // Real legacy 1.0.0 config (missing interviewer) on writable profile migrates once and then stops writing.
  const legacy: Record<string, unknown> = { ...rawConfig, version: '1.0.0' }
  delete legacy.interviewer
  fs.writeFileSync(path.join(etcDir, 'persona-generator.json'), JSON.stringify(legacy, null, 2))
  const migrated = await loadPersonaInterviewConfig(username)
  assert.ok(migrated.interviewer.corePhilosophy.length > 0)
  assert.equal(writeCalls, 1, 'legacy migration should persist once')
  await loadPersonaInterviewConfig(username)
  assert.equal(writeCalls, 1, 'subsequent read after migration must not write again')

  // Read-only fallback profile must not attempt any writes when config is missing or needs normalization.
  const fallback = createConfigFixture(t, { username: 'fallback-qgen', fallbackReadonly: true })
  const fallbackConfig = await loadPersonaInterviewConfig(fallback.username)
  assert.ok(fallbackConfig.categories.length > 0)
  assert.equal(writeCalls, 1, 'fallback read with missing config must never invoke storageClient.write')

  // Legacy 1.0.0 config read while usingFallback is true must normalize in memory without writing.
  fs.writeFileSync(path.join(etcDir, 'persona-generator.json'), JSON.stringify(legacy, null, 2))
  const origResolvePath = storageClient.resolvePath
  t.mock.method(storageClient, 'resolvePath', (req: Parameters<typeof origResolvePath>[0]) => ({
    ...origResolvePath(req),
    usingFallback: true,
  }))
  const fallbackNormalized = await loadPersonaInterviewConfig(username)
  assert.ok(fallbackNormalized.interviewer.corePhilosophy.length > 0)
  assert.equal(writeCalls, 1, 'legacy migration in fallback mode must not invoke storageClient.write')
})
