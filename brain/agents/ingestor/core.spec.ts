import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  acquireLock,
  getProfileStorageConfig,
  profileMemoryResetLockName,
  registerProfileStorageConfigGetter,
  setAuditEnabled,
  storageClient,
  systemPaths,
  type CaptureResult,
} from '@metahuman/core'
import { initializeEncryption, lockProfile } from '@metahuman/core/encryption'
import {
  MAX_CHUNKS_PER_FILE,
  MAX_FILE_BYTES,
  chunkText,
  parseIngestorOptions,
  processInbox,
  run,
  runIngestor,
  type IngestorDependencies,
  type IngestorInboxStorage,
} from './core.js'

setAuditEnabled(false)
const NOW = new Date('2026-08-27T12:00:00.000Z')

function temporaryInbox(): { root: string; inbox: string; archive: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-ingestor-'))
  const inbox = path.join(root, 'inbox')
  const archive = path.join(inbox, '_archive')
  fs.mkdirSync(inbox, { recursive: true })
  return { root, inbox, archive }
}

function captureResult(content: string, eventId: string, deduplicated = false): CaptureResult {
  return {
    eventId,
    filePath: deduplicated ? `/memory/${eventId}.json` : `/memory/${eventId}-${content.length}.json`,
    encrypted: false,
    timestamp: NOW.toISOString(),
    eventType: 'observation',
    bytesWritten: deduplicated ? 0 : Buffer.byteLength(content),
    deduplicated,
  }
}

function createDiskInboxStorage(
  paths: { inbox: string; archive: string },
  overrides: Partial<IngestorInboxStorage> = {},
): IngestorInboxStorage {
  return {
    assertReady() {},
    async listFiles() {
      if (!fs.existsSync(paths.inbox)) return []
      return fs.readdirSync(paths.inbox, { withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => entry.name)
        .sort((left, right) => left.localeCompare(right))
    },
    async readFile(fileName) {
      const target = path.join(paths.inbox, fileName)
      const stat = fs.statSync(target)
      if (!stat.isFile()) throw new Error(`${fileName} is not a regular file`)
      if (stat.size > MAX_FILE_BYTES) {
        throw new Error(`${fileName} exceeds the ${MAX_FILE_BYTES}-byte ingestion limit`)
      }
      return { data: fs.readFileSync(target), mtime: stat.mtime }
    },
    async archiveFile(fileName, archiveRelativePath, sourceHash) {
      const source = path.join(paths.inbox, fileName)
      const destination = path.join(paths.inbox, archiveRelativePath)
      const current = fs.readFileSync(source)
      if (createHash('sha256').update(current).digest('hex') !== sourceHash) {
        throw new Error(`${fileName} changed while it was being ingested`)
      }
      fs.mkdirSync(path.dirname(destination), { recursive: true })
      fs.renameSync(source, destination)
    },
    ...overrides,
  }
}

function dependencies(
  paths: { inbox: string; archive: string },
  overrides: Partial<IngestorDependencies> = {},
): IngestorDependencies {
  let sequence = 0
  return {
    captureEvent: content => captureResult(content, `evt-${++sequence}`),
    inboxStorage: createDiskInboxStorage(paths),
    recordAction: () => {},
    now: () => NOW,
    ...overrides,
  }
}

test('ingestor options reject legacy, unknown, non-positive, and excessive values', () => {
  assert.deepEqual(parseIngestorOptions(['--limit=3', '--max-chars=4000']), { limit: 3, maxChars: 4000 })
  assert.throws(() => parseIngestorOptions(['--single-user']), /Unknown ingestor option/)
  assert.throws(() => parseIngestorOptions(['--limit=0']), /positive integer/)
  assert.throws(() => parseIngestorOptions(['--max-chars=-1']), /positive integer/)
  assert.throws(() => parseIngestorOptions([], { limit: Number.NaN }), /positive integer/)
})

test('chunkText is bounded and cannot loop for invalid sizes', () => {
  assert.deepEqual(chunkText('abcdef', 3), ['abc', 'def'])
  assert.throws(() => chunkText('abc', 0), /positive integer/)
  assert.throws(() => chunkText('abc', -1), /positive integer/)
  assert.throws(() => chunkText('x'.repeat(MAX_CHUNKS_PER_FILE + 1), 1), /maximum/)
})

test('a valid text file returns explicit chunks and is archived once', async t => {
  const paths = temporaryInbox()
  t.after(() => fs.rmSync(paths.root, { recursive: true, force: true }))
  const source = path.join(paths.inbox, 'notes.txt')
  fs.writeFileSync(source, 'abcdef')

  const first = await processInbox({ maxChars: 3 }, dependencies(paths))
  assert.equal(first.success, true)
  assert.equal(first.filesDiscovered, 1)
  assert.equal(first.filesProcessed, 1)
  assert.equal(first.filesFailed, 0)
  assert.equal(first.chunksCreated, 2)
  assert.deepEqual(first.outcomes[0].chunks.map(chunk => chunk.status), ['created', 'created'])
  assert.equal(fs.existsSync(source), false)
  assert.match(first.outcomes[0].archivePath || '', /^_archive\/2026-08-27\/notes\.[a-f0-9]{12}\.txt$/)

  const repeated = await processInbox({}, dependencies(paths))
  assert.equal(repeated.success, true)
  assert.equal(repeated.filesDiscovered, 0)
  assert.equal(repeated.filesProcessed, 0)
})

test('malformed, binary, unsupported, and oversized files fail without capture or archive', async t => {
  const paths = temporaryInbox()
  t.after(() => fs.rmSync(paths.root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(paths.inbox, 'bad.json'), '{broken')
  fs.writeFileSync(path.join(paths.inbox, 'binary.txt'), Buffer.from([0, 1, 2, 3]))
  fs.writeFileSync(path.join(paths.inbox, 'document.pdf'), 'not a parsed PDF')
  fs.writeFileSync(path.join(paths.inbox, 'large.txt'), Buffer.alloc(MAX_FILE_BYTES + 1, 97))
  let captures = 0

  const result = await processInbox({}, dependencies(paths, {
    captureEvent: content => {
      captures++
      return captureResult(content, `evt-${captures}`)
    },
  }))

  assert.equal(result.success, false)
  assert.equal(result.filesDiscovered, 4)
  assert.equal(result.filesProcessed, 0)
  assert.equal(result.filesFailed, 4)
  assert.equal(captures, 0)
  assert.match(result.errors.join('\n'), /malformed JSON/)
  assert.match(result.errors.join('\n'), /binary data/)
  assert.match(result.errors.join('\n'), /unsupported extension \.pdf/)
  assert.match(result.errors.join('\n'), /exceeds the 1000000-byte ingestion limit/)
})

test('a partial capture fails the job and preserves completed chunk outcomes for retry', async t => {
  const paths = temporaryInbox()
  t.after(() => fs.rmSync(paths.root, { recursive: true, force: true }))
  const source = path.join(paths.inbox, 'partial.txt')
  fs.writeFileSync(source, 'abcdef')
  let calls = 0

  const result = await processInbox({ maxChars: 3 }, dependencies(paths, {
    captureEvent: content => {
      calls++
      if (calls === 2) throw new Error('capture unavailable')
      return captureResult(content, 'evt-first')
    },
  }))

  assert.equal(result.success, false)
  assert.equal(result.filesProcessed, 0)
  assert.equal(result.filesFailed, 1)
  assert.deepEqual(result.outcomes[0].chunks.map(chunk => chunk.status), ['created', 'failed'])
  assert.match(result.errors[0], /capture unavailable/)
  assert.equal(fs.existsSync(source), true)
})

test('archive failure retries stable chunk identities without creating duplicate memories', async t => {
  const paths = temporaryInbox()
  t.after(() => fs.rmSync(paths.root, { recursive: true, force: true }))
  const source = path.join(paths.inbox, 'retry.md')
  fs.writeFileSync(source, 'abcdef')
  const captured = new Map<string, string>()
  let created = 0
  const capture: IngestorDependencies['captureEvent'] = (content, options) => {
    const key = options?.idempotencyKey
    if (!key) throw new Error('Expected an idempotency key')
    const existing = captured.get(key)
    if (existing) return captureResult(content, existing, true)
    const eventId = `evt-stable-${++created}`
    captured.set(key, eventId)
    return captureResult(content, eventId)
  }

  const first = await processInbox({ maxChars: 3 }, dependencies(paths, {
    captureEvent: capture,
    inboxStorage: createDiskInboxStorage(paths, {
      archiveFile: async () => { throw new Error('archive unavailable') },
    }),
  }))
  assert.equal(first.success, false)
  assert.equal(first.chunksCreated, 2)
  assert.match(first.errors[0], /archive unavailable/)
  assert.equal(fs.existsSync(source), true)

  const second = await processInbox({ maxChars: 3 }, dependencies(paths, { captureEvent: capture }))
  assert.equal(second.success, true)
  assert.equal(second.chunksCreated, 0)
  assert.equal(second.chunksDeduplicated, 2)
  assert.equal(created, 2)
  assert.equal(fs.existsSync(source), false)
})

test('invalid run limits fail before inbox discovery', async () => {
  const paths = temporaryInbox()
  try {
    await assert.rejects(() => processInbox({ limit: 0 }, dependencies(paths)), /positive integer/)
    await assert.rejects(() => processInbox({ maxChars: -1 }, dependencies(paths)), /positive integer/)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

test('runIngestor rejects an unknown profile instead of fabricating owner identity', async () => {
  const result = await runIngestor({ username: 'definitely-missing-ingestor-profile' })
  assert.equal(result.success, false)
  assert.equal(result.filesProcessed, 0)
  assert.match(result.errors.join('\n'), /authenticated profile/)
})

test('processInbox stops before remaining files when aborted in the outer loop', async t => {
  const paths = temporaryInbox()
  t.after(() => fs.rmSync(paths.root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(paths.inbox, 'a.txt'), 'first')
  fs.writeFileSync(path.join(paths.inbox, 'b.txt'), 'second')
  const controller = new AbortController()
  const capturedFiles: string[] = []

  const result = await processInbox({ signal: controller.signal }, dependencies(paths, {
    captureEvent: (content, opts) => {
      capturedFiles.push(String(opts?.metadata?.sourceFile))
      controller.abort(new DOMException('Stopped after first file', 'AbortError'))
      return captureResult(content, `evt-${capturedFiles.length}`)
    },
  }))

  assert.deepEqual(capturedFiles, ['a.txt'])
  assert.equal(fs.existsSync(path.join(paths.inbox, 'b.txt')), true)
  assert.equal(result.outcomes.length, 1)
})

test('mobile run rejects empty username and runIngestor rejects guest profiles', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-ingestor-auth-'))
  const prevUsersDb = systemPaths.usersDb
  const usersDb = path.join(base, 'users.json')
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [
      { id: 'guest-id', username: 'guest', role: 'guest', createdAt: NOW.toISOString() },
    ],
  }))
  systemPaths.usersDb = usersDb
  t.after(() => {
    systemPaths.usersDb = prevUsersDb
    fs.rmSync(base, { recursive: true, force: true })
  })

  const emptyMobile = await run({ username: '', dataDir: base }, {})
  assert.equal(emptyMobile.success, false)
  assert.match(emptyMobile.error || '', /explicit non-empty authenticated username/i)

  const guestResult = await runIngestor({ username: 'guest' })
  assert.equal(guestResult.success, false)
  assert.match(guestResult.errors.join('\n'), /Guest profiles cannot run inbox ingestion/i)
})

test('ingestor handles AES-256 encrypted inbox uploads, locked profiles, and memory reset locks via storageClient', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-ingestor-aes-'))
  const profileRoot = path.join(base, 'alice')
  fs.mkdirSync(profileRoot, { recursive: true })
  const username = `ingestor-aes-${process.pid}-${Date.now()}`
  const prevUsersDb = systemPaths.usersDb
  const prevRun = systemPaths.run
  const prevFetch = globalThis.fetch
  const usersDb = path.join(base, 'users.json')
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [
      {
        id: 'alice-id',
        username,
        role: 'owner',
        createdAt: NOW.toISOString(),
        metadata: { profileStorage: { path: profileRoot, type: 'encrypted', encryption: { type: 'aes256' } } },
      },
    ],
  }))
  systemPaths.usersDb = usersDb
  systemPaths.run = path.join(base, 'run')
  globalThis.fetch = async () => new Response(JSON.stringify({ task: { id: 'idx' } }), { status: 200 })
  registerProfileStorageConfigGetter(getProfileStorageConfig)
  initializeEncryption(profileRoot, 'ingestor-aes-pass')
  t.after(() => {
    lockProfile(profileRoot)
    systemPaths.usersDb = prevUsersDb
    systemPaths.run = prevRun
    globalThis.fetch = prevFetch
    fs.rmSync(base, { recursive: true, force: true })
  })

  const upload = await storageClient.write({
    username,
    category: 'memory',
    subcategory: 'inbox',
    relativePath: 'secret-note.txt',
    data: Buffer.from('Encrypted journal entry from onboarding.', 'utf8'),
  })
  assert.equal(upload.success, true)
  assert.equal(fs.existsSync(path.join(profileRoot, 'memory', 'inbox', 'secret-note.txt.enc')), true)

  // Memory-reset lock blocks ingestor before scanning/mutating
  const resetLock = acquireLock(profileMemoryResetLockName(username), { exitOnSignal: false })
  try {
    const blockedByReset = await runIngestor({ username })
    assert.equal(blockedByReset.success, false)
    assert.match(blockedByReset.errors.join('\n'), /resetting its memory/i)
    assert.equal(fs.existsSync(path.join(profileRoot, 'memory', 'inbox', 'secret-note.txt.enc')), true)
  } finally {
    resetLock.release()
  }

  // Unlocked AES-256 profile decrypts upload, captures encrypted memory, archives encrypted copy, deletes source
  const ingested = await runIngestor({ username })
  assert.equal(ingested.success, true, `Unexpected ingestor errors: ${ingested.errors.join('; ')}`)
  assert.equal(ingested.filesProcessed, 1)
  assert.equal(ingested.chunksCreated, 1)
  assert.equal(fs.existsSync(path.join(profileRoot, 'memory', 'inbox', 'secret-note.txt.enc')), false)
  const archiveRel = ingested.outcomes[0]?.archivePath
  assert.ok(archiveRel)
  assert.equal(fs.existsSync(path.join(profileRoot, 'memory', 'inbox', `${archiveRel}.enc`)), true)
  assert.equal(fs.existsSync(path.join(profileRoot, 'memory', 'inbox', archiveRel)), false)

  // Locked AES-256 profile fails before scanning
  lockProfile(profileRoot)
  const lockedResult = await runIngestor({ username })
  assert.equal(lockedResult.success, false)
  assert.match(lockedResult.errors.join('\n'), /locked/i)
})

test('H1: ingestor rejects symlinked inbox directories, symlinked archive directories, and symlinked inbox files', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-ingestor-symlink-'))
  const profileRoot = path.join(base, 'alice')
  const outsideDir = path.join(base, 'outside')
  fs.mkdirSync(path.join(profileRoot, 'memory'), { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  const outsideSecret = path.join(outsideDir, 'secret.txt')
  fs.writeFileSync(outsideSecret, 'OUTSIDE_SECRET_DATA')

  const username = `ingestor-sym-${process.pid}-${Date.now()}`
  const prevUsersDb = systemPaths.usersDb
  const prevRun = systemPaths.run
  const prevFetch = globalThis.fetch
  const usersDb = path.join(base, 'users.json')
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [
      {
        id: 'alice-sym-id',
        username,
        role: 'owner',
        createdAt: NOW.toISOString(),
        metadata: { profileStorage: { path: profileRoot, type: 'internal' } },
      },
    ],
  }))
  systemPaths.usersDb = usersDb
  systemPaths.run = path.join(base, 'run')
  globalThis.fetch = async () => new Response(JSON.stringify({ task: { id: 'idx' } }), { status: 200 })
  registerProfileStorageConfigGetter(getProfileStorageConfig)
  t.after(() => {
    systemPaths.usersDb = prevUsersDb
    systemPaths.run = prevRun
    globalThis.fetch = prevFetch
    fs.rmSync(base, { recursive: true, force: true })
  })

  // 1. Symlinked inbox directory pointing outside profile root
  fs.symlinkSync(outsideDir, path.join(profileRoot, 'memory', 'inbox'))
  const symDirResult = await runIngestor({ username })
  assert.equal(symDirResult.success, false)
  assert.match(symDirResult.errors.join('\n'), /symbolic link/i)
  assert.equal(fs.readFileSync(outsideSecret, 'utf8'), 'OUTSIDE_SECRET_DATA')

  // 2. Real inbox directory containing a symlinked leaf file
  fs.unlinkSync(path.join(profileRoot, 'memory', 'inbox'))
  fs.mkdirSync(path.join(profileRoot, 'memory', 'inbox'), { recursive: true })
  fs.symlinkSync(outsideSecret, path.join(profileRoot, 'memory', 'inbox', 'linked.txt'))
  const symFileResult = await runIngestor({ username })
  assert.equal(symFileResult.success, false)
  assert.match(symFileResult.errors.join('\n'), /symbolic link/i)
  assert.equal(fs.readFileSync(outsideSecret, 'utf8'), 'OUTSIDE_SECRET_DATA')

  // 3. Symlinked inbox/_archive pointing outside profile root prevents archive write escape
  fs.unlinkSync(path.join(profileRoot, 'memory', 'inbox', 'linked.txt'))
  fs.writeFileSync(path.join(profileRoot, 'memory', 'inbox', 'legit.txt'), 'Legit note content')
  fs.symlinkSync(outsideDir, path.join(profileRoot, 'memory', 'inbox', '_archive'))
  const symArchiveResult = await runIngestor({ username })
  assert.equal(symArchiveResult.success, false)
  assert.match(symArchiveResult.errors.join('\n'), /symbolic link/i)
  assert.deepEqual(fs.readdirSync(outsideDir), ['secret.txt'])
})
