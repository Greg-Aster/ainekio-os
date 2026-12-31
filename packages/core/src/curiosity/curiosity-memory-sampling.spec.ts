import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { encrypt, initializeEncryption, lockProfile } from '../security/encryption.js'
import { registerProfileStorageConfigGetter, systemPaths } from '../storage/path-builder.js'
import { getProfileStorageConfig } from '../auth/users.js'
import {
  sampleCuriosityMemories,
  selectCuriosityMemories,
  type CuriosityMemoryEvidence,
} from './curiosity-memory-sampling.js'

const NOW = Date.parse('2026-08-28T12:00:00.000Z')

function memory(id: string, daysOld: number, content = `Memory content for ${id}`): CuriosityMemoryEvidence {
  return {
    __memoryId: id,
    id,
    timestamp: new Date(NOW - daysOld * 86_400_000).toISOString(),
    type: 'observation',
    content,
  }
}

test('bounded curiosity sampling reads only the newest candidate window and reports unusable records', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'curiosity-sampling-'))
  const username = `curiosity-sampling-${process.pid}`
  const episodic = path.join(root, 'memory', 'episodic', '2026', '08', '28')
  fs.mkdirSync(episodic, { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: root, type: 'internal' }
    : undefined)

  fs.writeFileSync(path.join(episodic, 'evt-010.json'), JSON.stringify({
    id: 'evt-010', timestamp: '2026-08-28T10:00:00.000Z', type: 'observation', content: 'A useful recent memory.',
  }))
  fs.writeFileSync(path.join(episodic, 'evt-009.json'), JSON.stringify({
    id: 'evt-009', timestamp: '2026-08-28T09:00:00.000Z', type: 'inner_dialogue', content: 'Generated recursion.',
  }))
  fs.writeFileSync(path.join(episodic, 'evt-008.json'), '{malformed')
  fs.writeFileSync(path.join(episodic, 'evt-007.json'), JSON.stringify({
    id: 'evt-007', timestamp: '2026-08-28T07:00:00.000Z', type: 'observation', content: 'x'.repeat(1_000),
  }))
  fs.writeFileSync(path.join(episodic, 'evt-006.json'), JSON.stringify({
    id: 'evt-006', timestamp: '2026-08-28T06:00:00.000Z', type: 'observation', content: 'Outside the bounded window.',
  }))

  const result = await sampleCuriosityMemories({
    username,
    sampleSize: 2,
    candidateLimit: 4,
    maxFileBytes: 300,
    now: NOW,
    random: () => 0,
  })

  assert.deepEqual(result.memories.map(item => item.id), ['evt-010'])
  assert.equal(result.diagnostics.filesConsidered, 4)
  assert.equal(result.diagnostics.filesRead, 3)
  assert.equal(result.diagnostics.skippedGenerated, 1)
  assert.equal(result.diagnostics.skippedMalformed, 1)
  assert.equal(result.diagnostics.skippedOversize, 1)
})

test('curiosity selection is distinct and validates resource limits', async () => {
  const selected = selectCuriosityMemories(
    [memory('one', 0), memory('two', 1), memory('three', 2)],
    3,
    14,
    NOW,
    () => 0,
  )
  assert.equal(selected.length, 3)
  assert.equal(new Set(selected.map(item => item.id)).size, 3)

  await assert.rejects(
    sampleCuriosityMemories({ username: 'test', sampleSize: 0 }),
    /sampleSize must be a positive integer/,
  )
  await assert.rejects(
    sampleCuriosityMemories({ username: 'test', sampleSize: 5, candidateLimit: 2 }),
    /candidateLimit must be at least sampleSize/,
  )
  assert.throws(
    () => selectCuriosityMemories([memory('one', 0)], 1, 14, NOW, () => 1),
    /random source/,
  )
})

test('curiosity sampling preserves recorded speaker, source and mode without inventing missing attribution', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'curiosity-attribution-'))
  const username = `curiosity-attribution-${process.pid}`
  const episodic = path.join(root, 'memory', 'episodic')
  fs.mkdirSync(episodic, { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)
  const records = [
    { id: 'assistant', timestamp: '2026-08-28T10:00:00.000Z', type: 'conversation', content: 'An expressive description, not a measurement.',
      metadata: { role: 'assistant', source: 'conversation', cognitiveMode: 'environment' } },
    { id: 'user', timestamp: '2026-08-28T09:00:00.000Z', type: 'conversation', content: 'A separate statement from the person.',
      metadata: { role: 'user', source: 'conversation', cognitiveMode: 'dual' } },
    { id: 'unattributed', timestamp: '2026-08-28T08:00:00.000Z', type: 'observation', content: 'An older unattributed record.' },
  ]
  for (const record of records) fs.writeFileSync(path.join(episodic, `${record.id}.json`), JSON.stringify(record))
  const sampled = await sampleCuriosityMemories({ username, sampleSize: 3, now: NOW, random: () => 0 })
  for (const record of records) {
    const selected = sampled.memories.find(item => item.id === record.id)
    assert.deepEqual(selected, { __memoryId: record.id, id: record.id, timestamp: record.timestamp,
      type: record.type, content: record.content, ...record.metadata })
  }
})

test('curiosity sampling retains complete selected content including original whitespace', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'curiosity-complete-content-'))
  const username = `curiosity-complete-content-${process.pid}`
  const episodic = path.join(root, 'memory', 'episodic')
  fs.mkdirSync(episodic, { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)
  const content = `  ${'Earlier evidence. '.repeat(300)}\nThe final sentence attributes this to a historical assistant statement.\n `
  fs.writeFileSync(path.join(episodic, 'record.json'), JSON.stringify({ id: 'complete-record',
    timestamp: '2026-08-28T10:00:00.000Z', type: 'conversation', content }))
  const sampled = await sampleCuriosityMemories({ username, sampleSize: 1, now: NOW, random: () => 0 })
  assert.equal(sampled.memories[0].content, content)
  assert.equal(Object.hasOwn(sampled.diagnostics, 'truncatedContent'), false)
})

test('curiosity sampling decrypts AES-256 .json.enc memories, fails closed when locked, and does not starve 2026/ behind tool-invocations/', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'curiosity-encrypted-'))
  const username = `curiosity-enc-${process.pid}`
  const origUsersDb = systemPaths.usersDb
  systemPaths.usersDb = path.join(root, 'users.json')
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'curiosity-owner',
      username,
      role: 'owner',
      metadata: { profileStorage: { path: root, type: 'encrypted', encryption: { type: 'aes256' } } },
    }],
  }))
  registerProfileStorageConfigGetter(getProfileStorageConfig)
  const { key } = initializeEncryption(root, 'curiosity-secret')
  t.after(() => {
    lockProfile(root)
    systemPaths.usersDb = origUsersDb
    fs.rmSync(root, { recursive: true, force: true })
  })

  const writeEnc = (rel: string, payload: Record<string, unknown>) => {
    const full = path.join(root, 'memory', 'episodic', rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, JSON.stringify(encrypt(JSON.stringify(payload), key)))
  }

  // Flood tool-invocations/ (alphabetically > "2026")
  for (let i = 1; i <= 10; i++) {
    writeEnc(`tool-invocations/2026/08/28/evt-tool-${String(i).padStart(2, '0')}.json.enc`, {
      id: `evt-tool-${i}`,
      timestamp: `2026-08-28T08:${String(i).padStart(2, '0')}:00.000Z`,
      type: 'tool_invocation',
      content: `Tool execution ${i}`,
    })
  }
  writeEnc('2026/08/28/evt-conv-1.json.enc', {
    id: 'evt-conv-1',
    timestamp: '2026-08-28T10:00:00.000Z',
    type: 'conversation',
    content: 'We talked about building a greenhouse in the backyard.',
    metadata: { role: 'user', source: 'conversation' },
  })

  // While unlocked: decrypts .json.enc and visits 2026/08/28 ahead of tool-invocations/
  const unlocked = await sampleCuriosityMemories({
    username,
    sampleSize: 1,
    candidateLimit: 3,
    now: NOW,
    random: () => 0,
  })
  assert.equal(unlocked.memories.length, 1)
  assert.equal(unlocked.memories[0].id, 'evt-conv-1')
  assert.match(unlocked.memories[0].content, /greenhouse/)

  // While locked: fails closed instead of reading or returning empty
  lockProfile(root)
  await assert.rejects(
    () => sampleCuriosityMemories({ username, sampleSize: 1, candidateLimit: 3, now: NOW, random: () => 0 }),
    /locked/i,
  )
})
