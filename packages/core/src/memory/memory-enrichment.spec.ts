import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { setAuditEnabled } from '../system/audit.js'
import { encrypt, initializeEncryption, lockProfile } from '../security/encryption.js'
import {
  episodicSourceHash,
  matchesEpisodicSourceHash,
  scanEpisodicMemoryRecords,
  updateEpisodicMemoryMetadata,
  type EpisodicEvent,
} from './memory.js'
import { registerProfileStorageConfigGetter } from '../storage/path-builder.js'

setAuditEnabled(false)

function event(id: string): EpisodicEvent {
  return {
    id,
    timestamp: '2026-08-29T12:00:00.000Z',
    content: 'The user is planning a garden project.',
    type: 'observation',
    tags: ['inbox'],
    entities: [],
    metadata: { cognitiveMode: 'agent' },
  }
}

const organizerMetadata = {
  processed: true as const,
  processedAt: '2026-08-29T12:01:00.000Z',
  organizerStatus: 'updated' as const,
}

function profile(t: test.TestContext): { username: string; episodic: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-memory-enrichment-'))
  const username = `memory-enrichment-${process.pid}-${Date.now()}-${Math.random()}`
  const episodic = path.join(root, 'memory', 'episodic')
  fs.mkdirSync(episodic, { recursive: true })
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: root, type: 'internal' }
    : undefined)
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { username, episodic }
}

test('Core scans and atomically updates one validated episodic record', t => {
  const { username, episodic } = profile(t)
  const directory = path.join(episodic, '2026', '08')
  const filePath = path.join(directory, 'memory.json')
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify({ ...event('evt-one'), preservedField: 'keep-me' }))

  const outcomes = [...scanEpisodicMemoryRecords(username)]
  assert.equal(outcomes.length, 1)
  assert.equal(outcomes[0].status, 'record')
  if (outcomes[0].status !== 'record') return
  assert.equal(outcomes[0].record.relativePath, path.join('2026', '08', 'memory.json'))

  const updated = updateEpisodicMemoryMetadata({
    username,
    relativePath: outcomes[0].record.relativePath,
    expectedId: 'evt-one',
    tags: ['inbox', 'garden'],
    entities: ['Community Garden'],
    metadata: {
      ...organizerMetadata,
      model: 'test-model',
    },
  })

  assert.equal(updated.encrypted, false)
  const durable = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  assert.deepEqual(durable.tags, ['inbox', 'garden'])
  assert.deepEqual(durable.entities, ['Community Garden'])
  assert.equal(durable.metadata.processed, true)
  assert.equal(durable.preservedField, 'keep-me')
  assert.equal(fs.readdirSync(path.join(directory, '.backups')).length, 1)
})

test('Core reports malformed, oversized, and locked encrypted records explicitly', t => {
  const { username, episodic } = profile(t)
  fs.writeFileSync(path.join(episodic, 'bad.json'), '{broken')
  fs.writeFileSync(path.join(episodic, 'large.json'), JSON.stringify(event('evt-large')) + ' '.repeat(200))
  fs.writeFileSync(path.join(episodic, 'locked.json.enc'), '{}')
  fs.writeFileSync(path.join(episodic, 'wrong-types.json'), JSON.stringify({
    id: 1,
    timestamp: '2026-08-29T12:00:00.000Z',
    content: 'x',
  }))
  fs.writeFileSync(path.join(episodic, 'ignored.bin'), Buffer.from([0, 1, 2]))

  const outcomes = [...scanEpisodicMemoryRecords(username, { maxFileSizeBytes: 150 })]
  assert.equal(outcomes.length, 4)
  assert.equal(outcomes.every(outcome => outcome.status === 'failed'), true)
  const errors = outcomes.map(outcome => outcome.status === 'failed' ? outcome.error : '').join('\n')
  assert.match(errors, /Unexpected token|Expected property name|JSON/)
  assert.match(errors, /exceeds 150 bytes/)
  assert.match(errors, /unavailable while the profile is locked/)
  assert.match(errors, /requires string id, timestamp, and content fields/)
})

test('Core scans encrypted episodic records through the unlocked profile owner', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-memory-enrichment-encrypted-'))
  const username = `memory-enrichment-encrypted-${process.pid}-${Date.now()}`
  const episodic = path.join(root, 'memory', 'episodic')
  fs.mkdirSync(episodic, { recursive: true })
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: root, type: 'encrypted', encryption: { type: 'aes256' } }
    : undefined)
  const { key } = initializeEncryption(root, 'test-password')
  t.after(() => {
    lockProfile(root)
    fs.rmSync(root, { recursive: true, force: true })
  })

  fs.writeFileSync(
    path.join(episodic, 'memory.json.enc'),
    JSON.stringify(encrypt(JSON.stringify(event('evt-encrypted')), key)),
  )

  const outcomes = [...scanEpisodicMemoryRecords(username)]
  assert.equal(outcomes.length, 1)
  assert.equal(outcomes[0].status, 'record')
  if (outcomes[0].status !== 'record') return
  assert.equal(outcomes[0].record.encrypted, true)
  assert.equal(outcomes[0].record.event.id, 'evt-encrypted')
})

test('Core rejects invalid bounds, path traversal, and stale record identity', t => {
  const { username, episodic } = profile(t)
  fs.writeFileSync(path.join(episodic, 'memory.json'), JSON.stringify(event('evt-stable')))

  assert.throws(
    () => [...scanEpisodicMemoryRecords(username, { maxFileSizeBytes: 0 })],
    /positive integer/,
  )
  assert.throws(
    () => [...scanEpisodicMemoryRecords(username, { maxFiles: 0 })],
    /maximum file count must be a positive integer/,
  )
  assert.throws(
    () => updateEpisodicMemoryMetadata({
      username,
      relativePath: '../memory.json',
      expectedId: 'evt-stable',
      tags: [],
      entities: [],
      metadata: organizerMetadata,
    }),
    /escapes its profile root/,
  )
  assert.throws(
    () => updateEpisodicMemoryMetadata({
      username,
      relativePath: 'memory.json',
      expectedId: 'evt-replaced',
      tags: [],
      entities: [],
      metadata: organizerMetadata,
    }),
    /identity changed/,
  )
  assert.throws(
    () => updateEpisodicMemoryMetadata({
      username,
      relativePath: 'memory.json',
      expectedId: 'evt-stable',
      tags: [],
      entities: [],
      metadata: { ...organizerMetadata, cognitiveMode: 'dual' } as any,
    }),
    /outside the Organizer contract/,
  )
})

test('Core can bound a newest-first episodic scan for finite agents', t => {
  const { username, episodic } = profile(t)
  for (const [file, id] of [
    ['2026-08-27.json', 'evt-oldest'],
    ['2026-08-28.json', 'evt-middle'],
    ['2026-08-29.json', 'evt-newest'],
  ]) {
    fs.writeFileSync(path.join(episodic, file), JSON.stringify(event(id)))
  }

  const outcomes = [...scanEpisodicMemoryRecords(username, {
    maxFiles: 2,
    newestFirst: true,
  })]
  assert.equal(outcomes.length, 2)
  assert.deepEqual(outcomes.map(outcome => outcome.status === 'record' ? outcome.record.event.id : ''), [
    'evt-newest',
    'evt-middle',
  ])
})

test('Curator can mark only the source revision it reviewed and preserves its content', t => {
  const { username, episodic } = profile(t)
  const original = event('evt-curation')
  const file = path.join(episodic, 'memory.json')
  fs.writeFileSync(file, JSON.stringify(original))
  const sourceHash = episodicSourceHash(original)
  const update = {
    username, relativePath: 'memory.json', expectedId: original.id,
    metadata: {
      curated: true as const, curatedAt: '2026-09-09T12:00:00.000Z',
      curatorRecordId: original.id, curatorRecordFile: '2026-08-29-evt-curation.json',
      curatorSourceHash: sourceHash, curatorPolicyVersion: 2,
      curationStatus: 'accepted' as const,
    },
  }
  const result = updateEpisodicMemoryMetadata(update)
  assert.equal(result.event.content, original.content)
  assert.deepEqual(result.event.tags, original.tags)
  assert.equal(episodicSourceHash(result.event), sourceHash)
  assert.equal(updateEpisodicMemoryMetadata(update).event.metadata?.curated, true)
  assert.throws(() => updateEpisodicMemoryMetadata({ ...update, tags: ['changed'] } as any), /Curator contract/)
  assert.throws(() => updateEpisodicMemoryMetadata({
    ...update, metadata: { ...update.metadata, cognitiveMode: 'dual' },
  } as any), /Curator contract/)
  fs.writeFileSync(file, JSON.stringify({ ...original, content: 'An edited source needs another review.' }))
  assert.throws(() => updateEpisodicMemoryMetadata(update), /source changed after Curator review/)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).metadata.curated, undefined)
})

test('newest-first episodic scan prioritizes 2026/ dated dirs over category subtrees like tool-invocations', t => {
  const { username, episodic } = profile(t)
  const write = (rel: string, id: string, type = 'conversation') => {
    const full = path.join(episodic, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, JSON.stringify({ ...event(id), type }))
  }

  // Many tool invocations (same day + older day) and reflections that sort alphabetically > "2026"
  for (let i = 1; i <= 10; i++) {
    write(`tool-invocations/2026/08/29/evt-tool-${String(i).padStart(2, '0')}.json`, `evt-tool-today-${i}`, 'tool_invocation')
    write(`tool-invocations/2025/01/01/evt-old-tool-${String(i).padStart(2, '0')}.json`, `evt-tool-old-${i}`, 'tool_invocation')
  }
  write('reflections/2026/08/29/evt-ref-1.json', 'evt-ref-today', 'reflection')
  write('dreams/2026/08/28/evt-dream-1.json', 'evt-dream-yesterday', 'dream')
  write('2026/08/29/evt-conv-1.json', 'evt-conv-today-1', 'conversation')
  write('2026/08/29/evt-conv-2.json', 'evt-conv-today-2', 'conversation')
  write('2026/08/28/evt-conv-0.json', 'evt-conv-yesterday', 'conversation')

  const outcomes = [...scanEpisodicMemoryRecords(username, { newestFirst: true, maxFiles: 3 })]
  assert.equal(outcomes.length, 3)
  assert.deepEqual(
    outcomes.map(o => (o.status === 'record' ? o.record.event.id : '')),
    ['evt-conv-today-2', 'evt-conv-today-1', 'evt-ref-today'],
  )
})

test('scanEpisodicMemoryRecords fails fast when an AES-256 encrypted profile is locked', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-memory-locked-scan-'))
  const username = `memory-locked-scan-${process.pid}-${Date.now()}`
  const episodic = path.join(root, 'memory', 'episodic')
  fs.mkdirSync(episodic, { recursive: true })
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: root, type: 'encrypted', encryption: { type: 'aes256' } }
    : undefined)
  const { key } = initializeEncryption(root, 'test-password')
  t.after(() => {
    lockProfile(root)
    fs.rmSync(root, { recursive: true, force: true })
  })

  // Write both encrypted and stray plaintext records
  fs.writeFileSync(
    path.join(episodic, 'secret.json.enc'),
    JSON.stringify(encrypt(JSON.stringify(event('evt-secret')), key)),
  )
  fs.writeFileSync(
    path.join(episodic, 'stray-plain.json'),
    JSON.stringify(event('evt-plain')),
  )

  lockProfile(root)
  assert.throws(
    () => [...scanEpisodicMemoryRecords(username)],
    /locked/i,
    'Locked encrypted profile must fail fast rather than reading plaintext or per-file errors',
  )
})

test('Organizer tag, entity, and model enrichment preserves Curator episodicSourceHash', t => {
  const { username, episodic } = profile(t)
  const raw: EpisodicEvent = {
    id: 'evt-curated-before-organizer',
    timestamp: '2026-12-16T12:00:00.000Z',
    content: 'Look around the proving lab.',
    type: 'conversation',
    tags: [],
    entities: [],
    metadata: { cognitiveMode: 'environment', role: 'user', sessionId: 'ainekio-01' },
  }
  const file = path.join(episodic, 'conv.json')
  fs.writeFileSync(file, JSON.stringify(raw))
  const hashBeforeOrganizer = episodicSourceHash(raw)

  const afterCuration = updateEpisodicMemoryMetadata({
    username,
    relativePath: 'conv.json',
    expectedId: raw.id,
    metadata: {
      curated: true,
      curatedAt: '2026-12-16T12:05:00.000Z',
      curatorRecordId: raw.id,
      curatorRecordFile: '2026-12-16-evt-curated-before-organizer.json',
      curatorSourceHash: hashBeforeOrganizer,
      curatorPolicyVersion: 2,
      curationStatus: 'accepted',
    },
  })

  const afterOrganizer = updateEpisodicMemoryMetadata({
    username,
    relativePath: 'conv.json',
    expectedId: raw.id,
    tags: ['lab', 'vision'],
    entities: ['Ainekio Proving Lab'],
    metadata: {
      ...organizerMetadata,
      model: 'local-organizer-model',
    },
  })

  assert.equal(episodicSourceHash(afterCuration.event), hashBeforeOrganizer)
  assert.equal(episodicSourceHash(afterOrganizer.event), hashBeforeOrganizer)
  assert.equal(matchesEpisodicSourceHash(afterOrganizer.event, hashBeforeOrganizer), true)
})
