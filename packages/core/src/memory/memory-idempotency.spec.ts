import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { setAuditEnabled } from '../system/audit.js'
import { withUserContext } from '../storage/context.js'
import { captureEventWithDetails, clearMemoryCaptureCache } from './memory.js'
import { registerProfileStorageConfigGetter } from '../storage/path-builder.js'

setAuditEnabled(false)

test('captureEventWithDetails persists producer idempotency across repeated calls', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-memory-idempotency-'))
  const username = `memory-idempotency-${process.pid}`
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: root, type: 'internal' }
    : undefined)

  const first = await withUserContext(
    { userId: 'user-idempotency', username, role: 'owner' },
    () => captureEventWithDetails('Stable imported content', {
      type: 'observation',
      timestamp: '2026-08-27T10:00:00.000Z',
      idempotencyKey: 'ingestor:stable-test-key',
      tags: ['ingested', 'inbox'],
      metadata: { cognitiveMode: 'emulation' },
    }),
  )
  const second = await withUserContext(
    { userId: 'user-idempotency', username, role: 'owner' },
    () => captureEventWithDetails('Stable imported content', {
      type: 'observation',
      timestamp: '2026-08-27T10:00:00.000Z',
      idempotencyKey: 'ingestor:stable-test-key',
      tags: ['ingested', 'inbox'],
      metadata: { cognitiveMode: 'emulation' },
    }),
  )

  assert.equal(first.deduplicated, undefined)
  assert.equal(second.deduplicated, true)
  assert.equal(second.eventId, first.eventId)
  assert.equal(second.filePath, first.filePath)
  assert.equal(fs.existsSync(first.filePath), true)
  assert.match(first.eventId, /^evt-idempotent-[a-f0-9]{24}$/)

  await assert.rejects(withUserContext(
    { userId: 'user-idempotency', username, role: 'owner' },
    () => captureEventWithDetails('Changed content cannot replace the stable capture', {
      type: 'observation',
      timestamp: '2026-08-27T10:00:00.000Z',
      idempotencyKey: 'ingestor:stable-test-key',
      metadata: { cognitiveMode: 'emulation' },
    }),
  ), /conflict/i)
  assert.equal(JSON.parse(fs.readFileSync(first.filePath, 'utf8')).content, 'Stable imported content')
})

test('idempotent memory capture rejects unstable identity inputs', () => {
  assert.throws(
    () => captureEventWithDetails('content', { idempotencyKey: '   ' }),
    /non-empty string/,
  )
  assert.throws(
    () => captureEventWithDetails('content', { idempotencyKey: 'stable', timestamp: 'not-a-date' }),
    /valid stable timestamp/,
  )
  assert.throws(
    () => captureEventWithDetails('content', { idempotencyKey: 'stable' }),
    /valid stable timestamp/,
  )
})

test('distinct durable producer identities persist identical content within and across profiles', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-memory-producer-identity-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const usernames = [`producer-source-${process.pid}`, `producer-target-${process.pid}`]
  for (const username of usernames) fs.mkdirSync(path.join(root, username))
  registerProfileStorageConfigGetter(candidate => usernames.includes(candidate)
    ? { path: path.join(root, candidate), type: 'internal' }
    : undefined)

  const capture = (username: string, key: string) => withUserContext(
    { userId: `user-${username}`, username, role: 'owner' },
    () => captureEventWithDetails('Repeated observation with independent durable identity', {
      type: 'observation', timestamp: '2026-08-27T10:00:00.000Z',
      idempotencyKey: key, metadata: { cognitiveMode: 'emulation' },
    }),
  )
  const source = await capture(usernames[0], 'source:event-1')
  const distinctEvent = await capture(usernames[0], 'source:event-2')
  const imported = await capture(usernames[1], 'profile-sync:source:event-1')
  for (const result of [source, distinctEvent, imported]) {
    assert.notEqual(result.deduplicated, true)
    assert.ok(result.filePath)
    assert.equal(fs.existsSync(result.filePath), true)
  }
  assert.notEqual(source.eventId, distinctEvent.eventId)
  assert.notEqual(source.filePath, imported.filePath)
  const repeat = await capture(usernames[1], 'profile-sync:source:event-1')
  assert.equal(repeat.deduplicated, true)
  assert.equal(repeat.filePath, imported.filePath)
  assert.equal(repeat.eventId, imported.eventId)
})

test('captureEventWithDetails uses UTC date directories, honors explicit timestamp without idempotencyKey, and supports explicit username', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-memory-utc-explicit-'))
  const explicitUser = `explicit-user-${process.pid}`
  const ambientUser = `ambient-user-${process.pid}`
  fs.mkdirSync(path.join(root, explicitUser), { recursive: true })
  fs.mkdirSync(path.join(root, ambientUser), { recursive: true })
  t.after(() => {
    clearMemoryCaptureCache(explicitUser)
    clearMemoryCaptureCache(ambientUser)
    fs.rmSync(root, { recursive: true, force: true })
  })
  registerProfileStorageConfigGetter(candidate =>
    candidate === explicitUser || candidate === ambientUser
      ? { path: path.join(root, candidate), type: 'internal' }
      : undefined,
  )

  // Midnight UTC (which is previous day in UTC-8 local time) must write to UTC YYYY/MM/DD
  const utcResult = captureEventWithDetails('Backdated event via explicit username without ALS', {
    username: explicitUser,
    type: 'observation',
    timestamp: '2026-10-15T00:30:00.000Z',
    metadata: { cognitiveMode: 'emulation' },
  })
  assert.equal(utcResult.timestamp, '2026-10-15T00:30:00.000Z')
  assert.ok(
    utcResult.filePath.includes(path.join(explicitUser, 'memory', 'episodic', '2026', '10', '15')),
    `Expected UTC date path 2026/10/15 under explicitUser, got: ${utcResult.filePath}`,
  )
  const saved = JSON.parse(fs.readFileSync(utcResult.filePath, 'utf8'))
  assert.equal(saved.timestamp, '2026-10-15T00:30:00.000Z')

  // Explicit username overrides a different ambient ALS context without bleeding ambient userId
  const overrideResult = await withUserContext(
    { userId: 'ambient-id', username: ambientUser, role: 'owner' },
    () => captureEventWithDetails('Explicit target overrides ambient user', {
      username: explicitUser,
      type: 'observation',
      timestamp: '2026-10-16T01:00:00.000Z',
      metadata: { cognitiveMode: 'emulation' },
    }),
  )
  assert.ok(overrideResult.filePath.startsWith(path.join(root, explicitUser)))
  const overrideSaved = JSON.parse(fs.readFileSync(overrideResult.filePath, 'utf8'))
  assert.equal(overrideSaved.userId, undefined)

  // Invalid explicit username or invalid timestamp fails closed
  assert.throws(
    () => captureEventWithDetails('Bad user', { username: 'anonymous' }),
    /authenticated username/i,
  )
  assert.throws(
    () => captureEventWithDetails('Bad date', { username: explicitUser, timestamp: 'not-a-timestamp' }),
    /valid date string/i,
  )
})

test('idempotent capture resists TOCTOU overwrite on EEXIST race and reconciles conflict or duplicate cleanly', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-memory-toctou-'))
  const username = `toctou-user-${process.pid}`
  t.after(() => {
    clearMemoryCaptureCache(username)
    fs.rmSync(root, { recursive: true, force: true })
  })
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: root, type: 'internal' }
    : undefined)

  const original = captureEventWithDetails('First winner content', {
    username,
    type: 'observation',
    timestamp: '2026-08-27T10:00:00.000Z',
    idempotencyKey: 'race-key-1',
    metadata: { cognitiveMode: 'emulation' },
  })

  // Simulate a TOCTOU race where the pre-check existsSync misses the concurrently created target file
  const realExistsSync = fs.existsSync
  let missedOnce = false
  t.mock.method(fs, 'existsSync', (candidate: fs.PathLike) => {
    if (!missedOnce && String(candidate) === original.filePath) {
      missedOnce = true
      return false
    }
    return realExistsSync(candidate)
  })

  // Matching concurrent writer receives deduplicated result without overwriting
  const racingDuplicate = captureEventWithDetails('First winner content', {
    username,
    type: 'observation',
    timestamp: '2026-08-27T10:00:00.000Z',
    idempotencyKey: 'race-key-1',
    metadata: { cognitiveMode: 'emulation' },
  })
  assert.equal(missedOnce, true)
  assert.equal(racingDuplicate.deduplicated, true)
  assert.equal(racingDuplicate.filePath, original.filePath)

  // Conflicting concurrent writer fails with conflict and MUST NOT overwrite original file
  missedOnce = false
  assert.throws(
    () => captureEventWithDetails('Conflicting racer content', {
      username,
      type: 'observation',
      timestamp: '2026-08-27T10:00:00.000Z',
      idempotencyKey: 'race-key-1',
      metadata: { cognitiveMode: 'emulation' },
    }),
    /conflicts/i,
  )
  assert.equal(JSON.parse(fs.readFileSync(original.filePath, 'utf8')).content, 'First winner content')
})

test('recent-content deduplication expires after 24h TTL even when cache size is small', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-memory-dedup-ttl-'))
  const username = `dedup-ttl-${process.pid}`
  t.after(() => {
    clearMemoryCaptureCache(username)
    fs.rmSync(root, { recursive: true, force: true })
  })
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: root, type: 'internal' }
    : undefined)

  let fakeNow = Date.parse('2026-08-27T10:00:00.000Z')
  t.mock.method(Date, 'now', () => fakeNow)

  const first = captureEventWithDetails('Daily recurring observation', {
    username,
    type: 'observation',
    metadata: { cognitiveMode: 'emulation' },
  })
  assert.notEqual(first.deduplicated, true)

  // Within TTL -> deduplicated
  fakeNow += 60_000
  const withinTtl = captureEventWithDetails('Daily recurring observation', {
    username,
    type: 'observation',
    metadata: { cognitiveMode: 'emulation' },
  })
  assert.equal(withinTtl.deduplicated, true)

  // Past 24h TTL -> entry expires and new capture succeeds
  fakeNow += 24 * 60 * 60 * 1000
  const afterTtl = captureEventWithDetails('Daily recurring observation', {
    username,
    type: 'observation',
    metadata: { cognitiveMode: 'emulation' },
  })
  assert.notEqual(afterTtl.deduplicated, true)
  assert.ok(afterTtl.filePath && fs.existsSync(afterTtl.filePath))
})

test('idempotent replay finds legacy local-date persisted records when UTC date differs from local date', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-memory-legacy-local-'))
  const username = `legacy-local-${process.pid}`
  t.after(() => {
    clearMemoryCaptureCache(username)
    fs.rmSync(root, { recursive: true, force: true })
  })
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: root, type: 'internal' }
    : undefined)

  // Pick a timestamp whose local calendar date differs from UTC date when TZ != UTC
  const sampleOffset = new Date('2026-10-15T00:30:00.000Z').getTimezoneOffset()
  const isoTimestamp = sampleOffset >= 0 ? '2026-10-15T00:30:00.000Z' : '2026-10-15T23:30:00.000Z'
  const d = new Date(isoTimestamp)
  const localDir = path.join(
    root,
    'memory',
    'episodic',
    String(d.getFullYear()),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  )
  const key = 'legacy-local-replay-key'
  const digest = crypto.createHash('sha256').update(key).digest('hex')
  const eventId = `evt-idempotent-${digest.slice(0, 24)}`
  const legacyFile = path.join(localDir, `${eventId}.json`)
  fs.mkdirSync(localDir, { recursive: true })
  fs.writeFileSync(
    legacyFile,
    JSON.stringify({
      id: eventId,
      timestamp: isoTimestamp,
      content: 'Previously saved under local date',
      type: 'observation',
      entities: [],
      tags: [],
      importance: 0.5,
      links: [],
      metadata: { cognitiveMode: 'emulation', idempotencyKeyHash: digest },
    }, null, 2),
  )

  const replay = captureEventWithDetails('Previously saved under local date', {
    username,
    type: 'observation',
    timestamp: isoTimestamp,
    idempotencyKey: key,
    metadata: { cognitiveMode: 'emulation' },
  })
  assert.equal(replay.deduplicated, true)
  assert.equal(replay.filePath, legacyFile)
})
