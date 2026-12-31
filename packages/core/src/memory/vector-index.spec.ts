import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { setAuditEnabled } from '../system/audit.js'
import {
  changePassword,
  encryptDirectory,
  initializeEncryption,
  lockProfile as lockAesProfile,
  unlockProfile as unlockAesProfile,
} from '../security/encryption.js'
import { acquireLock, profileMemoryResetLockName } from '../system/locks.js'
import { registerProfileStorageConfigGetter, systemPaths } from '../storage/path-builder.js'
import { ROOT } from '../storage/paths.js'
import { storageClient } from '../storage/storage-client.js'
import { createUser, getProfileStorageConfig, updateProfileStorage } from '../auth/users.js'
import {
  appendEventToIndex,
  clearIndexCache,
  decideMemoryIndexRefresh,
  getIndexStatus,
  indexFilePath,
  loadIndex,
  MemoryIndexIncompatibleError,
  MemoryIndexReconciliationQueuedError,
  MemoryIndexUnavailableError,
  queryIndex,
  queryIndexWithReconciliation,
  refreshMemoryIndex,
  removeEventFromIndex,
  saveIndex,
  upsertEventInIndex,
  type MemoryIndexStatus,
} from './vector-index.js'

setAuditEnabled(false)

const now = Date.parse('2026-08-24T12:00:00.000Z')

function status(createdAt: string): MemoryIndexStatus {
  return {
    exists: true,
    model: 'test-embedder',
    provider: 'test',
    items: 3,
    dimensions: 4,
    createdAt,
  }
}

test('memory index refreshes when missing, stale, or explicitly forced', () => {
  assert.deepEqual(decideMemoryIndexRefresh({ exists: false }, {}, now), {
    refresh: true,
    reason: 'missing',
  })
  assert.deepEqual(decideMemoryIndexRefresh(status('2026-08-22T12:00:00.000Z'), {}, now), {
    refresh: true,
    reason: 'stale',
  })
  assert.deepEqual(decideMemoryIndexRefresh(status('2026-08-24T11:30:00.000Z'), { force: true }, now), {
    refresh: true,
    reason: 'forced',
  })
  assert.deepEqual(decideMemoryIndexRefresh({ exists: false, reason: 'legacy' }, {}, now), {
    refresh: true,
    reason: 'legacy',
  })
  assert.deepEqual(decideMemoryIndexRefresh({ exists: false, reason: 'corrupt' }, {}, now), {
    refresh: true,
    reason: 'corrupt',
  })
})

test('memory index refresh skips a recent complete index', () => {
  assert.deepEqual(decideMemoryIndexRefresh(status('2026-08-24T11:30:00.000Z'), {}, now), {
    refresh: false,
    reason: 'recent',
  })
})

test('memory index refresh treats invalid timestamps as stale and rejects invalid age limits', () => {
  assert.deepEqual(decideMemoryIndexRefresh(status('not-a-date'), {}, now), {
    refresh: true,
    reason: 'stale',
  })
  assert.throws(
    () => decideMemoryIndexRefresh(status('2026-08-24T11:30:00.000Z'), { maxAgeHours: -1 }, now),
    /maxAgeHours/,
  )
})

test('memory index refresh rejects unsafe usernames before resolving profile storage', async () => {
  await assert.rejects(
    refreshMemoryIndex({ username: '../other-profile' }),
    /valid username/,
  )
})

test('memory index inspection distinguishes missing, legacy, and corrupt profile indexes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-vector-index-status-'))
  const username = `vector-index-${process.pid}`
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: root, type: 'internal' }
    : undefined)
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  assert.deepEqual(getIndexStatus(undefined, username), {
    exists: false,
    reason: 'missing',
  })

  const canonicalPath = indexFilePath(undefined, username)
  assert.equal(fs.existsSync(path.dirname(canonicalPath)), false, 'Read-only status/path checks must not create index directories')
  fs.mkdirSync(path.dirname(canonicalPath), { recursive: true })
  const legacyPath = path.join(path.dirname(canonicalPath), 'embeddings-nomic-embed-text.json')
  fs.writeFileSync(legacyPath, JSON.stringify({
    meta: {
      model: 'nomic-embed-text',
      provider: 'ollama',
      createdAt: '2025-11-21T04:20:13.070Z',
      items: 1,
      dimensions: 768,
    },
    data: [],
  }))

  const legacyStatus = getIndexStatus(undefined, username)
  assert.equal(legacyStatus.exists, false)
  if (legacyStatus.exists) return
  assert.equal(legacyStatus.reason, 'legacy')
  assert.equal(legacyStatus.legacyIndexes?.[0]?.fileName, 'embeddings-nomic-embed-text.json')
  await assert.rejects(
    queryIndex('memory query', { username }),
    error => error instanceof MemoryIndexUnavailableError && error.status.reason === 'legacy',
  )

  fs.writeFileSync(canonicalPath, '{broken')
  const corruptStatus = getIndexStatus(undefined, username)
  assert.equal(corruptStatus.exists, false)
  if (corruptStatus.exists) return
  assert.equal(corruptStatus.reason, 'corrupt')
  assert.equal(corruptStatus.legacyIndexes?.length, 1)
})

test('the Core index remains the only maintained semantic-memory implementation', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'brain', 'services', 'memory-service.ts')), false)
  assert.equal(fs.existsSync(path.join(ROOT, 'brain', 'services', 'semantic-search-service.ts')), false)
  const memorySource = fs.readFileSync(path.join(ROOT, 'packages', 'core', 'src', 'memory.ts'), 'utf8')
  const vectorSource = fs.readFileSync(path.join(ROOT, 'packages', 'core', 'src', 'vector-index.ts'), 'utf8')
  assert.doesNotMatch(memorySource, /memory-service-client|brain\/services\/(?:memory|semantic-search)-service/)
  assert.match(vectorSource, /scanEpisodicMemoryRecords\(username\)/)
  assert.doesNotMatch(vectorSource, /localhost:11434|nomic-embed-text/)
})

test('profile search queues one visible reconciliation for unavailable and incompatible indexes', async () => {
  const submissions: Array<Record<string, any>> = []
  const submitRefresh = async (input: Record<string, any>) => {
    submissions.push(input)
    return { id: `rebuild-${submissions.length}` }
  }

  await assert.rejects(
    queryIndexWithReconciliation('memory query', {
      username: 'profile-one',
      reconciliationSource: 'memory-router',
    }, {
      query: async () => {
        throw new MemoryIndexUnavailableError({ exists: false, reason: 'legacy' })
      },
      submitRefresh,
    }),
    error => error instanceof MemoryIndexReconciliationQueuedError
      && error.taskId === 'rebuild-1'
      && /queued as rebuild-1/.test(error.message),
  )
  await assert.rejects(
    queryIndexWithReconciliation('memory query', {
      username: 'profile-one',
      reconciliationSource: 'semantic-search-node',
    }, {
      query: async () => { throw new MemoryIndexIncompatibleError() },
      submitRefresh,
    }),
    error => error instanceof MemoryIndexReconciliationQueuedError
      && error.taskId === 'rebuild-2',
  )

  assert.deepEqual(submissions, [
    {
      username: 'profile-one',
      source: 'system',
      force: false,
      metadata: { producer: 'memory-router', reason: 'MEMORY_INDEX_UNAVAILABLE' },
    },
    {
      username: 'profile-one',
      source: 'system',
      force: true,
      metadata: { producer: 'semantic-search-node', reason: 'MEMORY_INDEX_INCOMPATIBLE' },
    },
  ])
})

test('AES-256 profile vector index encrypts SQLite rows at rest, fails closed when locked, and evicts cache on lock/rekey', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-vector-aes-'))
  const username = `vector-aes-${process.pid}`
  const profileDir = path.join(root, 'profiles', username)
  fs.mkdirSync(profileDir, { recursive: true })

  const prevUsersDb = systemPaths.usersDb
  const prevProfiles = systemPaths.profiles
  systemPaths.usersDb = path.join(root, 'users.json')
  systemPaths.profiles = path.join(root, 'profiles')
  registerProfileStorageConfigGetter(getProfileStorageConfig)

  const user = createUser(username, 'secret-login-pass', 'owner')
  initializeEncryption(profileDir, 'vault-pass-1')
  updateProfileStorage(user.id, {
    path: profileDir,
    type: 'encrypted',
    encryption: { type: 'aes256', unlocked: true },
  })

  t.after(() => {
    clearIndexCache()
    lockAesProfile(profileDir)
    systemPaths.usersDb = prevUsersDb
    systemPaths.profiles = prevProfiles
    registerProfileStorageConfigGetter(getProfileStorageConfig)
    fs.rmSync(root, { recursive: true, force: true })
  })

  const secretText = 'Top secret AES-256 episodic memory payload 98765'
  saveIndex({
    meta: { model: 'fixture-embed', provider: 'llama-cpp', createdAt: '2026-10-14T00:00:00Z', items: 1, dimensions: 2 },
    data: [{
      id: 'evt-secret-1',
      path: path.join(profileDir, 'memory', 'episodic', '2026', 'evt-secret-1.json'),
      type: 'episodic',
      memoryType: 'conversation',
      timestamp: '2026-10-14T00:00:00Z',
      text: secretText,
      vector: [1, 0],
    }],
  }, undefined, username)

  // Raw SQLite documents must be AES-256 encrypted, never plaintext
  const dbPath = indexFilePath(undefined, username)
  const rawDb = new Database(dbPath, { readonly: true })
  try {
    const metaRow = rawDb.prepare('SELECT document FROM index_meta WHERE id=1').get() as { document: string }
    const itemRow = rawDb.prepare('SELECT document FROM index_items WHERE id=?').get('evt-secret-1') as { document: string }
    assert.equal(metaRow.document.includes('fixture-embed'), false, 'index_meta must not store plaintext on AES-256 profile')
    assert.equal(itemRow.document.includes(secretText), false, 'index_items must not store plaintext on AES-256 profile')
    assert.ok(JSON.parse(metaRow.document).encrypted?.ciphertext)
    assert.ok(JSON.parse(itemRow.document).encrypted?.ciphertext)
  } finally {
    rawDb.close()
  }

  // Unlocked read populates in-memory indexCache
  const loaded = loadIndex(undefined, username)
  assert.equal(loaded?.data[0]?.text, secretText)

  // encryptDirectory must skip row-encrypted memory/index/*.sqlite* while encrypting other memory files
  const plainNote = path.join(profileDir, 'memory', 'episodic', 'plain.json')
  fs.mkdirSync(path.dirname(plainNote), { recursive: true })
  fs.writeFileSync(plainNote, JSON.stringify({ note: 'encrypt me' }))
  const key = (await import('../security/encryption.js')).getCachedKey(profileDir)!
  await encryptDirectory(path.join(profileDir, 'memory'), key)
  assert.equal(fs.existsSync(dbPath), true, 'encryptDirectory must keep SQLite index in place')
  assert.equal(fs.existsSync(`${dbPath}.enc`), false, 'encryptDirectory must not wrap SQLite index into .sqlite.enc')
  assert.equal(fs.existsSync(`${plainNote}.enc`), true, 'encryptDirectory must still encrypt non-index memory files')

  // Locking the profile must evict indexCache and fail closed on loadIndex, getIndexStatus, queryIndex, saveIndex, removeEventFromIndex
  lockAesProfile(profileDir)
  assert.throws(() => loadIndex(undefined, username), /Profile is locked/)
  assert.throws(() => getIndexStatus(undefined, username), /Profile is locked/)
  await assert.rejects(() => queryIndex('secret', { username }), /Profile is locked/)
  assert.throws(() => saveIndex(loaded!, undefined, username), /Profile is locked/)
  assert.throws(() => removeEventFromIndex('evt-secret-1', username), /Profile is locked/)

  // Unlocking with the original password restores access
  assert.equal(unlockAesProfile(profileDir, 'vault-pass-1'), true)
  assert.equal(loadIndex(undefined, username)?.data[0]?.text, secretText)

  // Rotating encryption password changes key fingerprint, evicting stale cache and failing decryption of old-key SQLite rows
  await changePassword(profileDir, 'vault-pass-1', 'vault-pass-2')
  assert.throws(
    () => loadIndex(undefined, username),
    /Unsupported state|unable to authenticate|decrypt/i,
    'Cache must be evicted when key fingerprint changes',
  )
})

test('vector index blocks writes during read-only fallback and memory reset lock, handles corrupt SQLite JSON, and validates time ranges', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-vector-guards-'))
  const username = `vector-guards-${process.pid}`
  const profileDir = path.join(root, 'profiles', username)
  const missingCustom = path.join(root, 'unmounted-external-drive')
  const prevRun = systemPaths.run
  systemPaths.run = path.join(root, 'run')
  fs.mkdirSync(profileDir, { recursive: true })

  t.after(() => {
    clearIndexCache()
    systemPaths.run = prevRun
    registerProfileStorageConfigGetter(getProfileStorageConfig)
    fs.rmSync(root, { recursive: true, force: true })
  })

  // 1. Read-only fallback mode blocks writes and does not create index directories on read
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: missingCustom, type: 'external', fallbackBehavior: 'readonly' }
    : undefined)
  assert.equal(getIndexStatus(undefined, username).exists, false)
  assert.equal(fs.existsSync(path.dirname(indexFilePath(undefined, username))), false)
  assert.throws(
    () => saveIndex({
      meta: { model: 'm', provider: 'p', createdAt: new Date().toISOString(), items: 0, dimensions: 2 },
      data: [],
    }, undefined, username),
    /read-only fallback mode/,
  )
  await assert.rejects(
    () => refreshMemoryIndex({ username, force: true }),
    /read-only fallback mode/,
  )

  // 2. Active memory reset lock blocks writes
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: profileDir, type: 'internal' }
    : undefined)
  const resetLock = acquireLock(profileMemoryResetLockName(username), { exitOnSignal: false })
  try {
    assert.throws(
      () => saveIndex({
        meta: { model: 'm', provider: 'p', createdAt: new Date().toISOString(), items: 0, dimensions: 2 },
        data: [],
      }, undefined, username),
      /resetting its memory/,
    )
    await assert.rejects(() => refreshMemoryIndex({ username, force: true }), /resetting its memory/)
  } finally {
    resetLock.release()
  }

  // 3. Valid index + invalid memoryTimeRange throws clean validation error instead of silently returning []
  saveIndex({
    meta: { model: 'm', provider: 'p', createdAt: new Date().toISOString(), items: 1, dimensions: 2 },
    data: [{ id: 'evt-1', path: '/tmp/a.json', type: 'episodic', timestamp: '2026-10-14T00:00:00Z', text: 'hello', vector: [1, 0] }],
  }, undefined, username)
  await assert.rejects(
    () => queryIndex('hello', { username, memoryTimeRange: { from: 'not-a-valid-date' } }),
    /Invalid memoryTimeRange\.from/,
  )
  await assert.rejects(
    () => queryIndex('hello', { username, memoryTimeRange: { before: 'also-invalid' } }),
    /Invalid memoryTimeRange\.before/,
  )

  // 4. Corrupt JSON inside SQLite rows returns null / { exists: false, reason: 'corrupt' } cleanly
  const dbPath = indexFilePath(undefined, username)
  const db = new Database(dbPath)
  try {
    db.prepare('UPDATE index_items SET document = ? WHERE id = ?').run('{corrupt-json', 'evt-1')
  } finally {
    db.close()
  }
  clearIndexCache()
  assert.equal(loadIndex(undefined, username), null)
  assert.deepEqual(getIndexStatus(undefined, username), { exists: false, reason: 'corrupt' })
})

test('vector index rebuild reads AES-256 tasks/functions/curated, preserves concurrent appends, and syncs upsert/remove', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-vector-rebuild-'))
  const username = `vector-rebuild-${process.pid}`
  const profileDir = path.join(root, 'profiles', username)
  fs.mkdirSync(path.join(profileDir, 'etc'), { recursive: true })

  const prevUsersDb = systemPaths.usersDb
  const prevProfiles = systemPaths.profiles
  const prevRun = systemPaths.run
  systemPaths.usersDb = path.join(root, 'users.json')
  systemPaths.profiles = path.join(root, 'profiles')
  systemPaths.run = path.join(root, 'run')
  registerProfileStorageConfigGetter(getProfileStorageConfig)

  const user = createUser(username, 'secret-login-pass', 'owner')
  initializeEncryption(profileDir, 'rebuild-pass-1')
  updateProfileStorage(user.id, {
    path: profileDir,
    type: 'encrypted',
    encryption: { type: 'aes256', unlocked: true },
  })

  // Write encrypted task, function, and curated records via storageClient (creates .json.enc at rest)
  assert.equal(storageClient.writeSync({
    username,
    category: 'memory',
    subcategory: 'tasks',
    relativePath: 'active/task-1.json',
    data: JSON.stringify({ id: 'task-1', title: 'Encrypted Task', description: 'Check AES task indexing', tags: ['aes'] }),
  }).success, true)
  assert.equal(storageClient.writeSync({
    username,
    category: 'memory',
    subcategory: 'functions',
    relativePath: 'verified/fn-1.json',
    data: JSON.stringify({ id: 'fn-1', title: 'Encrypted Function', summary: 'Indexes encrypted function', tags: ['fn'] }),
  }).success, true)
  assert.equal(storageClient.writeSync({
    username,
    category: 'memory',
    subcategory: 'semantic',
    relativePath: 'curated/doc-1.meta.json',
    data: JSON.stringify({ title: 'Encrypted Curated Doc', abstract: 'Curated abstract', tags: ['curated'] }),
  }).success, true)
  assert.equal(storageClient.writeSync({
    username,
    category: 'memory',
    subcategory: 'semantic',
    relativePath: 'curated/doc-1.highlights.json',
    data: JSON.stringify(['Key highlight from encrypted store']),
  }).success, true)

  let injectedConcurrentAppend = false
  const server = http.createServer(async (req, res) => {
    const url = req.url || ''
    if (url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok' }))
      return
    }
    if (url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'fixture-embed-model' }] }))
      return
    }
    if (url === '/v1/embeddings') {
      let body = ''
      for await (const chunk of req) body += chunk
      const parsed = JSON.parse(body || '{}')
      const text = String(parsed.input || '')
      if (!injectedConcurrentAppend && text.includes('Encrypted Task')) {
        injectedConcurrentAppend = true
        await appendEventToIndex({
          id: 'evt-concurrent-during-rebuild',
          timestamp: '2026-10-20T00:00:00Z',
          content: 'Captured while full rebuild was running',
          type: 'observation',
          path: path.join(profileDir, 'memory', 'episodic', '2026', 'evt-concurrent.json'),
        }, { username })
      }
      const vec = text.includes('Updated content') ? [0, 1] : [1, 0]
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ embedding: vec }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const endpoint = `http://127.0.0.1:${address.port}`

  // Configure profile-local embedder route pointing to the local test server
  const templateRegistry = JSON.parse(fs.readFileSync(path.join(ROOT, 'etc', 'models.json'), 'utf8'))
  templateRegistry.models[templateRegistry.defaults.embedder] = {
    ...templateRegistry.models[templateRegistry.defaults.embedder],
    provider: 'llama-cpp',
    model: 'fixture-embed-model',
    options: { endpoint, dimensions: 2 },
  }
  fs.writeFileSync(path.join(profileDir, 'etc', 'models.json'), JSON.stringify(templateRegistry, null, 2))

  // Seed existing index with same model/provider/dimensions so concurrent append during rebuild is compatible
  saveIndex({
    meta: { model: 'fixture-embed-model', provider: 'llama-cpp', createdAt: '2026-01-01T00:00:00Z', items: 1, dimensions: 2 },
    data: [{ id: 'stale-deleted-item', path: '/stale.json', type: 'episodic', text: 'stale', vector: [0, 1] }],
  }, undefined, username)

  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()))
    clearIndexCache()
    lockAesProfile(profileDir)
    systemPaths.usersDb = prevUsersDb
    systemPaths.profiles = prevProfiles
    systemPaths.run = prevRun
    registerProfileStorageConfigGetter(getProfileStorageConfig)
    fs.rmSync(root, { recursive: true, force: true })
  })

  const refresh = await refreshMemoryIndex({ username, force: true, source: 'spec' })
  assert.equal(refresh.rebuilt, true)
  const rebuilt = loadIndex(undefined, username)!
  const rebuiltIds = rebuilt.data.map(item => item.id).sort()
  assert.deepEqual(rebuiltIds, [
    'cur-doc-1',
    'evt-concurrent-during-rebuild',
    'fn-1',
    'task-1',
  ], 'Rebuild must index encrypted tasks/functions/curated, prune stale items, and preserve concurrent appends')
  assert.equal(rebuilt.meta.items, 4)

  // Verify upsertEventInIndex updates an existing item in-place and updates cache
  assert.equal(await upsertEventInIndex({
    id: 'evt-concurrent-during-rebuild',
    timestamp: '2026-10-20T01:00:00Z',
    content: 'Updated content after edit',
    type: 'observation',
    path: path.join(profileDir, 'memory', 'episodic', '2026', 'evt-concurrent.json'),
  }, { username }), true)
  const afterUpsert = loadIndex(undefined, username)!
  assert.equal(afterUpsert.data.length, 4)
  const updatedItem = afterUpsert.data.find(item => item.id === 'evt-concurrent-during-rebuild')
  assert.equal(updatedItem?.text, 'Updated content after edit')
  assert.deepEqual(updatedItem?.vector, [0, 1])

  // Verify removeEventFromIndex deletes by ID and by path/relPath
  assert.equal(removeEventFromIndex('task-1', username), true)
  assert.equal(removeEventFromIndex('task-1', username), false)
  assert.equal(removeEventFromIndex('', username, { path: '2026/evt-concurrent.json' }), true)
  const afterRemove = loadIndex(undefined, username)!
  assert.deepEqual(afterRemove.data.map(item => item.id).sort(), ['cur-doc-1', 'fn-1'])
  assert.equal(afterRemove.meta.items, 2)
})
