import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  getProfileStorageConfig,
  registerProfileStorageConfigGetter,
  setAuditEnabled,
  systemPaths,
} from '@metahuman/core'
import { initializeEncryption, lockProfile } from '@metahuman/core/encryption'
import {
  createProfileResearchStore,
  parseCuriosityResearcherArgs,
  processResearchQueue,
  run,
  runCycle,
  type CuriosityResearchDependencies,
  type CuriosityResearchRecord,
  type CuriosityResearchStore,
  type PendingCuriosityQuestion,
} from './core.js'

setAuditEnabled(false)

const NOW = '2026-08-24T22:00:00.000Z'

function memoryStore(): { store: CuriosityResearchStore; records: Map<string, CuriosityResearchRecord> } {
  const records = new Map<string, CuriosityResearchRecord>()
  const store: CuriosityResearchStore = {
    async listFilenames() {
      return [...records.keys()].sort()
    },
    async readRecord(filename) {
      return records.get(filename) ?? null
    },
    writeRecord(filename, record) {
      records.set(filename, record)
    },
  }
  return { store, records }
}

function question(id: string, askedAt = '2026-08-24T20:00:00.000Z', username = 'test-user'): PendingCuriosityQuestion {
  return {
    id,
    question: 'What patterns connect this question to prior memories?',
    askedAt,
    status: 'pending',
    seedMemories: ['evt-seed'],
    username,
  }
}

function dependencies(overrides: Partial<CuriosityResearchDependencies> = {}): CuriosityResearchDependencies {
  return {
    researchQuestion: async () => ({
      topics: ['memory patterns', 'curiosity'],
      sourceMemoryIds: ['evt-related'],
      sourceResearchIds: [],
      summary: 'The available memory supports one grounded connection.',
    }),
    captureLearning: () => ({ eventId: 'evt-research', filePath: '/tmp/evt-research.json' }),
    auditCompletion: () => {},
    now: () => NOW,
    ...overrides,
  }
}

test('C2: Curiosity Researcher CLI arguments reject cross-user override, duplicates, unknown flags, and invalid usernames', async () => {
  assert.deepEqual(parseCuriosityResearcherArgs([], 'test-user'), { username: 'test-user' })
  assert.deepEqual(parseCuriosityResearcherArgs(['--username=test-user'], 'test-user'), { username: 'test-user' })
  assert.deepEqual(parseCuriosityResearcherArgs(['--username=other-user']), { username: 'other-user' })
  assert.throws(
    () => parseCuriosityResearcherArgs(['--username=other-user'], 'test-user'),
    /conflicts with the triggering user/i,
  )
  assert.throws(
    () => parseCuriosityResearcherArgs(['--username=a', '--username=a']),
    /Duplicate curiosity-researcher option/i,
  )
  assert.throws(() => parseCuriosityResearcherArgs(['--single-user']), /Unknown curiosity-researcher option/)
  assert.throws(() => parseCuriosityResearcherArgs(['--username', '../escape']), /Invalid username format/)

  const conflictOpt = await run(
    { username: 'alice', dataDir: '/tmp' },
    { options: { username: 'bob' } },
  )
  assert.equal(conflictOpt.success, false)
  assert.match(conflictOpt.error || '', /conflicts with the triggering user/i)

  const conflictArg = await run(
    { username: 'alice', dataDir: '/tmp' },
    { args: ['--username=bob'] },
  )
  assert.equal(conflictArg.success, false)
  assert.match(conflictArg.error || '', /conflicts with the triggering user/i)
})

test('scheduled cycle reports user-resolution failures instead of exiting successfully', async () => {
  const result = await runCycle({ username: 'definitely-missing-curiosity-user' })
  assert.equal(result.success, false)
  assert.equal(result.usersProcessed, 0)
  assert.equal(result.researchCompleted, 0)
  assert.match(result.errors.join('\n'), /No explicit or active authenticated user found/)
})

test('research queue commits one typed finding and is idempotent', async () => {
  const { store, records } = memoryStore()
  const questionId = 'cur-q-1787600000000-abc123'
  const firstQuestion = question(questionId)

  let researchCalls = 0
  let captureCalls = 0
  let priorResearchCount = 0
  const deps = dependencies({
    researchQuestion: async (_question, _username, priorResearch) => {
      researchCalls++
      priorResearchCount = priorResearch.length
      return {
        topics: ['memory patterns'],
        sourceMemoryIds: ['evt-related'],
        sourceResearchIds: priorResearch.map(record => record.id),
        summary: 'A durable grounded finding.',
      }
    },
    captureLearning: () => {
      captureCalls++
      return { eventId: 'evt-research', filePath: '/tmp/evt-research.json' }
    },
  })

  assert.equal(await processResearchQueue([firstQuestion], store, 'test-user', deps), 1)
  const record = records.get(`${questionId}.json`)
  assert.ok(record)
  assert.equal(record.status, 'completed')
  assert.equal(record.questionId, questionId)
  if (record.status === 'completed') assert.equal(record.memoryEventId, 'evt-research')
  assert.deepEqual(record.sourceMemoryIds, ['evt-related'])

  const secondQuestionId = 'cur-q-1787600000002-ghi789'
  const secondQuestion = question(secondQuestionId, '2026-08-24T20:00:02.000Z')
  assert.equal(await processResearchQueue([firstQuestion, secondQuestion], store, 'test-user', deps), 1)
  assert.equal(priorResearchCount, 1)
  const secondRecord = records.get(`${secondQuestionId}.json`)
  assert.ok(secondRecord)
  assert.deepEqual(secondRecord.sourceResearchIds, [`curiosity-research:${questionId}`])

  assert.equal(await processResearchQueue([firstQuestion, secondQuestion], store, 'test-user', deps), 0)
  assert.equal(researchCalls, 2)
  assert.equal(captureCalls, 2)
})

test('a failed memory capture leaves prepared research retryable without another LLM call', async () => {
  const { store, records } = memoryStore()
  const questionId = 'cur-q-1787600000001-def456'
  const pendingQuestion = question(questionId)

  await assert.rejects(
    processResearchQueue([pendingQuestion], store, 'test-user', dependencies({
      captureLearning: () => {
        throw new Error('capture unavailable')
      },
    })),
    /capture unavailable/,
  )
  assert.equal(records.get(`${questionId}.json`)?.status, 'prepared')

  let researchCalls = 0
  assert.equal(await processResearchQueue([pendingQuestion], store, 'test-user', dependencies({
    researchQuestion: async () => {
      researchCalls++
      throw new Error('research should not repeat')
    },
  })), 1)
  assert.equal(researchCalls, 0)
  assert.equal(records.get(`${questionId}.json`)?.status, 'completed')
})

test('C1: curiosity research store encrypts records via storageClient (0o600, .enc, no .backups) and fails closed when locked', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'curiosity-researcher-aes-'))
  const profileRoot = path.join(base, 'vault')
  fs.mkdirSync(profileRoot, { recursive: true })
  const username = `curiosity-aes-${process.pid}-${Date.now()}`
  const prevUsersDb = systemPaths.usersDb
  const prevRun = systemPaths.run
  systemPaths.usersDb = path.join(base, 'users.json')
  systemPaths.run = path.join(base, 'run')
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'uid-curiosity-aes',
      username,
      role: 'owner',
      metadata: { profileStorage: { path: profileRoot, type: 'encrypted', encryption: { type: 'aes256' } } },
    }],
  }))
  registerProfileStorageConfigGetter(getProfileStorageConfig)
  initializeEncryption(profileRoot, 'curiosity-aes-secret')
  t.after(() => {
    lockProfile(profileRoot)
    systemPaths.usersDb = prevUsersDb
    systemPaths.run = prevRun
    fs.rmSync(base, { recursive: true, force: true })
  })

  const store = createProfileResearchStore(username)
  const qid = 'cur-q-1787600000009-enc001'
  const secretFinding = 'PRIVATE_CURIOSITY_FINDING_TOKEN_XYZ'
  const processed = await processResearchQueue(
    [question(qid, '2026-08-24T20:00:00.000Z', username)],
    store,
    username,
    dependencies({
      researchQuestion: async () => ({
        topics: ['private topic'],
        sourceMemoryIds: ['evt-1'],
        sourceResearchIds: [],
        summary: secretFinding,
      }),
    }),
  )
  assert.equal(processed, 1)

  const researchDir = path.join(profileRoot, 'memory', 'curiosity', 'research')
  const encPath = path.join(researchDir, `${qid}.json.enc`)
  const plainPath = path.join(researchDir, `${qid}.json`)
  assert.equal(fs.existsSync(encPath), true, 'encrypted profile must write .json.enc')
  assert.equal(fs.existsSync(plainPath), false, 'encrypted profile must not write plaintext .json')
  assert.equal(fs.existsSync(path.join(researchDir, '.backups')), false, 'must not write plaintext .backups/*.bak')
  assert.equal(fs.statSync(encPath).mode & 0o777, 0o600)
  assert.doesNotMatch(fs.readFileSync(encPath, 'utf8'), new RegExp(secretFinding))

  const roundTrip = await store.readRecord(`${qid}.json`)
  assert.equal(roundTrip?.summary, secretFinding)

  // Locked profile fails closed
  lockProfile(profileRoot)
  await assert.rejects(
    processResearchQueue([question(qid, '2026-08-24T20:00:00.000Z', username)], store, username, dependencies()),
    /locked/i,
  )
})
