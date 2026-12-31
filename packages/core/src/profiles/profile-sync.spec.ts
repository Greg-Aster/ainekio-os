import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import type { ProfileSyncBundle, ProfileSyncDependencies } from './profile-sync.js'

const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-profile-sync-'))
process.env.METAHUMAN_ROOT = isolatedRoot
const { setAuditEnabled } = await import('../system/audit.js')
const { eventBus } = await import('../infrastructure/event-bus/client.js')
const { createUser } = await import('../auth/users.js')
const {
  MAX_PROFILE_SYNC_FILE_BYTES,
  PROFILE_SYNC_BUNDLE_VERSION,
  SyncValidationError,
  applySyncableCredentials,
  exportProfileSyncBundle,
  getSyncableCredentials,
  importProfileSyncBundle,
  loadProfileSyncConfig,
  saveProfileSyncConfig,
  updateProfileSyncCheckpoint,
  validateProfileSyncBundle,
  validateProfileSyncConfig,
} = await import('./profile-sync.js')

setAuditEnabled(false)
eventBus.disconnect()
createUser('alice', 'alice-password', 'owner')
createUser('bob', 'bob-password', 'standard')
createUser('guest', '', 'guest')
after(() => {
  eventBus.disconnect()
  fs.rmSync(isolatedRoot, { recursive: true, force: true })
})

const NOW = '2026-08-29T12:00:00.000Z'

function bundle(files: ProfileSyncBundle['files']): ProfileSyncBundle {
  return {
    version: PROFILE_SYNC_BUNDLE_VERSION,
    exportedAt: NOW,
    username: 'alice',
    files,
  }
}

function dependencies(overrides: Partial<ProfileSyncDependencies> = {}): ProfileSyncDependencies {
  return {
    write: async request => ({ success: true, path: String(request.relativePath), bytesWritten: Buffer.byteLength(request.data) }),
    read: async () => ({ success: false, error: 'File not found: test' }),
    remove: async () => ({ success: true }),
    resolveProfileRoot: () => ({ success: true, path: '/tmp/profile-sync-test', profileRoot: '/tmp/profile-sync-test' }),
    ...overrides,
  }
}

test('profile bundle validation rejects traversal, malformed data, duplicates, and oversized files', () => {
  assert.throws(
    () => validateProfileSyncBundle(bundle([{ path: '../../outside.json', content: '{}' }])),
    /escapes the profile root/,
  )
  assert.throws(
    () => validateProfileSyncBundle(bundle([{ path: 'etc/config.json', content: '{broken' }])),
    /malformed/,
  )
  assert.throws(
    () => validateProfileSyncBundle(bundle([
      { path: 'persona/core.json', content: '{}' },
      { path: 'persona/core.json', content: '{}' },
    ])),
    /Duplicate/,
  )
  assert.throws(
    () => validateProfileSyncBundle(bundle([{ path: 'persona/avatar.png', content: 'not-base64' }])),
    /must use base64/,
  )
  assert.throws(
    () => validateProfileSyncBundle(bundle([{ path: 'persona/large.txt', content: 'x'.repeat(MAX_PROFILE_SYNC_FILE_BYTES + 1) }])),
    /exceeds/,
  )
  assert.throws(
    () => validateProfileSyncBundle(bundle([{ path: 'memory/episodic/event.json', content: '{}' }])),
    /Unsupported profile bundle path/,
  )
})

test('profile bundle import returns explicit per-file success, skip, and failure outcomes', async () => {
  const result = await importProfileSyncBundle('alice', bundle([
    { path: 'persona/core.json', content: '{}' },
    { path: 'etc/models.json', content: '{}' },
    { path: 'state/conversation-buffer-conversation.json', content: '{}' },
  ]), { skipConfig: true, expectedSourceUsername: 'alice' }, dependencies({
    write: async request => request.category === 'state'
      ? { success: false, error: 'disk full' }
      : { success: true, path: String(request.relativePath), bytesWritten: Buffer.byteLength(request.data) },
  }))

  assert.equal(result.success, false)
  assert.equal(result.imported, 1)
  assert.equal(result.skipped, 1)
  assert.equal(result.failed, 1)
  assert.deepEqual(result.outcomes.map(outcome => outcome.status), ['imported', 'skipped', 'failed'])
  assert.match(result.errors[0], /disk full/)
})

test('sync configuration is strict and never turns malformed data into missing configuration', async () => {
  assert.deepEqual(validateProfileSyncConfig({
    serverUrl: 'https://example.com/',
    username: 'alice',
    password: 'secret',
  }), {
    serverUrl: 'https://example.com',
    username: 'alice',
    password: 'secret',
    lastSyncAt: undefined,
    lastMemorySyncAt: undefined,
  })
  assert.throws(() => validateProfileSyncConfig({ serverUrl: 'file:///tmp/server', username: 'a', password: 'b' }), /http or https/)
  assert.equal(await loadProfileSyncConfig('alice', dependencies()), null)
  await assert.rejects(
    loadProfileSyncConfig('alice', dependencies({ read: async () => ({ success: true, data: '{broken' }) })),
    /Invalid sync server configuration/,
  )
})

test('checkpoint updates retain the previous memory cursor when no memory phase ran', async () => {
  let saved: Record<string, unknown> | undefined
  const deps = dependencies({
    read: async () => ({
      success: true,
      data: JSON.stringify({
        serverUrl: 'https://example.com',
        username: 'alice',
        password: 'secret',
        lastMemorySyncAt: '2026-08-20T00:00:00.000Z',
      }),
    }),
    write: async request => {
      saved = JSON.parse(String(request.data))
      return { success: true, bytesWritten: Buffer.byteLength(request.data) }
    },
  })
  await updateProfileSyncCheckpoint('alice', NOW, undefined, deps)
  assert.equal(saved?.lastSyncAt, NOW)
  assert.equal(saved?.lastMemorySyncAt, '2026-08-20T00:00:00.000Z')
})

test('credential application reports partial persistence failure instead of success', async () => {
  const result = await applySyncableCredentials('alice', {
    runpod: { apiKey: 'key', endpointId: null, templateId: null, gpuType: null },
    remote: { provider: 'runpod', serverUrl: 'https://example.com', model: 'model' },
  }, dependencies({
    saveBackendConfig: () => {
      throw new Error('read-only filesystem')
    },
  }))
  assert.equal(result.success, false)
  assert.deepEqual(result.saved, ['runpod'])
  assert.match(result.errors[0], /read-only filesystem/)
})

test('base64 profile text receives the same JSON, binary and UTF-8 validation', () => {
  for (const [data, expected] of [
    [Buffer.from('{broken'), /malformed/],
    [Buffer.from([0]), /binary data/],
    [Buffer.from([0xff]), /UTF-8/],
  ] as const) {
    assert.throws(() => validateProfileSyncBundle(bundle([
      { path: 'persona/core.json', content: data.toString('base64'), isBase64: true },
    ])), expected)
  }
  assert.equal(validateProfileSyncBundle(bundle([
    { path: 'persona/core.json', content: Buffer.from('{}').toString('base64'), isBase64: true },
  ])).files.length, 1)
})

test('export fails before bootstrap can create a profile from incomplete or invalid data', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-profile-export-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'persona'))
  fs.writeFileSync(path.join(root, 'persona', 'core.json'), '{}')
  for (const [data, expected] of [
    [Buffer.alloc(MAX_PROFILE_SYNC_FILE_BYTES + 1, ' '), /exceeds.*persona\/core.json/],
    [Buffer.from('{broken'), /malformed/],
    [Buffer.from([0xff]), /UTF-8/],
  ] as const) {
    await assert.rejects(exportProfileSyncBundle('alice', dependencies({
      resolveProfileRoot: () => ({ success: true, path: root }),
      read: async () => ({ success: true, data }),
    })), expected)
  }
})

test('exported encrypted names, text and images round-trip through the import contract', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-profile-roundtrip-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  // Mark profile root as AES-256 encrypted so .enc suffixes are logically stripped on export.
  fs.writeFileSync(path.join(root, '.encryption-meta.json'), '{}')
  const source = new Map([
    ['persona/core.json', Buffer.from('{"identity":{"name":"Example"}}')],
    ['persona/avatar.png', Buffer.from([137, 80, 78, 71, 0, 255])],
    ['etc/models.json', Buffer.from('{}')],
    ['state/conversation-buffer-conversation.json', Buffer.from('{"messages":[]}')],
  ])
  for (const [relativePath, data] of source) {
    fs.mkdirSync(path.dirname(path.join(root, relativePath)), { recursive: true })
    // Enumeration sees encrypted names; the storage owner returns decrypted bytes.
    fs.writeFileSync(path.join(root, `${relativePath}.enc`), data)
  }
  fs.writeFileSync(path.join(root, 'etc', 'sync-server.json'), '{}')
  fs.writeFileSync(path.join(root, 'state', 'device-local.json'), '{}')
  fs.symlinkSync(path.join(root, 'etc'), path.join(root, 'persona', 'linked'))
  const persisted = new Map<string, Buffer>()
  const deps = dependencies({
    resolveProfileRoot: () => ({ success: true, path: root }),
    read: async request => ({ success: true, data: source.get(`${request.subcategory || request.category}/${request.relativePath}`)! }),
    write: async request => {
      persisted.set(`${request.subcategory || request.category}/${request.relativePath}`, Buffer.from(request.data))
      return { success: true, bytesWritten: Buffer.byteLength(request.data) }
    },
  })
  const exported = await exportProfileSyncBundle('alice', deps)
  assert.equal(exported.files.length, 4)
  assert.equal(exported.stats?.excludedFiles, 3)
  const imported = await importProfileSyncBundle('alice', exported, { expectedSourceUsername: 'alice' }, deps)
  assert.equal(imported.success, true)
  assert.deepEqual(persisted, source)
})

test('URL validation rejects embedded credentials, metadata/link-local hosts, and 0.0.0.0 while allowing localhost', () => {
  for (const badUrl of [
    'https://user:pass@example.com',
    'https://token@example.com',
    'http://169.254.169.254/latest/meta-data',
    'http://[fe80::1]:4321',
    'http://0.0.0.0:4321',
    'http://[::ffff:169.254.169.254]',
  ]) {
    assert.throws(
      () => validateProfileSyncConfig({ serverUrl: badUrl, username: 'alice', password: 'secret' }),
      SyncValidationError,
      `Expected ${badUrl} to be rejected`,
    )
  }

  for (const okUrl of ['http://127.0.0.1:4321/', 'http://localhost:4321/', 'https://sync.example.com/api/']) {
    assert.ok(validateProfileSyncConfig({ serverUrl: okUrl, username: 'alice', password: 'secret' }).serverUrl)
  }
})

test('case-insensitive excluded config files, symlinked top-level dirs, and unencrypted .enc files are excluded', async t => {
  // Case-insensitive excluded config check
  assert.throws(
    () => validateProfileSyncBundle(bundle([{ path: 'etc/RunPod.json', content: '{}' }])),
    /Unsupported profile bundle path/,
  )
  assert.throws(
    () => validateProfileSyncBundle(bundle([{ path: 'etc/SYNC-SERVER.JSON', content: '{}' }])),
    /Unsupported profile bundle path/,
  )

  // Unencrypted profile does NOT strip .enc and skips symlinked top-level persona/etc/state dirs
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-profile-unencrypted-'))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-profile-outside-'))
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  })
  fs.writeFileSync(path.join(outside, 'core.json'), '{}')
  fs.symlinkSync(outside, path.join(root, 'persona'))
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.writeFileSync(path.join(root, 'etc', 'models.json.enc'), '{}')
  fs.writeFileSync(path.join(root, 'etc', 'models.json'), '{"ok":true}')

  const exported = await exportProfileSyncBundle('unencrypted-user', dependencies({
    resolveProfileRoot: () => ({ success: true, path: root }),
    read: async () => ({ success: true, data: Buffer.from('{"ok":true}') }),
  }))
  assert.deepEqual(exported.files.map(file => file.path), ['etc/models.json'])
})

test('syncable credentials validate shapes, merge runpod, preserve bigBrother model/reasoningEffort, invalidate cache, and chmod 0600', async () => {
  const written = new Map<string, string>()
  const invalidated: string[] = []
  let savedRemote: unknown
  const runpodDiskPath = path.join(isolatedRoot, 'profiles', 'cred-user', 'etc', 'runpod.json')
  const syncDiskPath = path.join(isolatedRoot, 'profiles', 'cred-user', 'etc', 'sync-server.json')
  fs.mkdirSync(path.dirname(runpodDiskPath), { recursive: true })

  const deps = dependencies({
    read: async req => {
      if (req.relativePath === 'runpod.json') {
        return { success: true, data: JSON.stringify({ apiKey: 'old', customExtra: 'keep-me' }) }
      }
      if (req.relativePath === 'operator.json') {
        return {
          success: true,
          data: JSON.stringify({
            bigBrotherMode: {
              enabled: true,
              provider: 'claude-code',
              model: 'opus',
              reasoningEffort: 'high',
              executionTimeout: 600000,
              delegateAll: false,
              escalateOnStuck: true,
              escalateOnRepeatedFailures: true,
              maxRetries: 2,
              includeFullScratchpad: true,
              autoApplySuggestions: false,
            },
          }),
        }
      }
      return { success: false, error: 'File not found: missing' }
    },
    write: async req => {
      written.set(String(req.relativePath), String(req.data))
      const outPath = req.relativePath === 'runpod.json'
        ? runpodDiskPath
        : req.relativePath === 'sync-server.json'
          ? syncDiskPath
          : undefined
      if (outPath) fs.writeFileSync(outPath, String(req.data), { mode: 0o644 })
      return { success: true, path: outPath, bytesWritten: Buffer.byteLength(req.data) }
    },
    loadBackendConfig: () => ({
      activeBackend: 'remote',
      llamaCpp: {} as any,
      ollama: {} as any,
      remote: { provider: 'server', serverUrl: 'https://remote.example.com', model: 'qwen' },
    }),
    saveBackendConfig: updates => { savedRemote = updates.remote },
    invalidateOperatorConfig: username => { if (username) invalidated.push(username) },
    getUserByUsername: username => ({ id: 'cred-owner', username, role: 'owner', createdAt: NOW }),
  })

  // getSyncableCredentials preserves model & reasoningEffort and reads remote from llm-backend owner
  const creds = await getSyncableCredentials('cred-user', deps)
  assert.equal(creds.bigBrother?.model, 'opus')
  assert.equal(creds.bigBrother?.reasoningEffort, 'high')
  assert.deepEqual(creds.remote, { provider: 'server', serverUrl: 'https://remote.example.com', model: 'qwen' })

  // Invalid credential shapes throw SyncValidationError before writing
  await assert.rejects(
    applySyncableCredentials('cred-user', { bigBrother: { ...creds.bigBrother!, provider: 'not-a-backend' } }, deps),
    SyncValidationError,
  )
  await assert.rejects(
    applySyncableCredentials('cred-user', { remote: { provider: 'server', serverUrl: 'http://169.254.169.254', model: 'x' } }, deps),
    SyncValidationError,
  )
  await assert.rejects(
    applySyncableCredentials('cred-user', { runpod: { apiKey: 123 as any, endpointId: null, templateId: null, gpuType: null } }, deps),
    SyncValidationError,
  )

  // Valid application merges runpod.json, writes remote via llm-backend (not per-profile llm-backend.json),
  // invalidates operator config cache, and enforces 0600 on runpod.json and sync-server.json
  const applied = await applySyncableCredentials('cred-user', {
    runpod: { apiKey: 'new-key', endpointId: 'ep-1', templateId: null, gpuType: 'A40' },
    bigBrother: creds.bigBrother,
    remote: { provider: 'server', serverUrl: 'https://remote.example.com/', model: 'qwen' },
  }, deps)
  assert.equal(applied.success, true)
  assert.equal(written.has('llm-backend.json'), false, 'must not write dead per-profile etc/llm-backend.json')
  assert.deepEqual(savedRemote, { provider: 'server', serverUrl: 'https://remote.example.com', model: 'qwen' })
  assert.deepEqual(JSON.parse(written.get('runpod.json')!), {
    apiKey: 'new-key',
    customExtra: 'keep-me',
    endpointId: 'ep-1',
    templateId: null,
    gpuType: 'A40',
  })
  assert.equal(JSON.parse(written.get('operator.json')!).bigBrotherMode.executionTimeout, 600000)
  assert.deepEqual(invalidated, ['cred-user'])
  assert.equal(fs.statSync(runpodDiskPath).mode & 0o777, 0o600)

  await saveProfileSyncConfig('cred-user', { serverUrl: 'https://sync.example.com', username: 'cred-user', password: 'pw' }, deps)
  assert.equal(fs.statSync(syncDiskPath).mode & 0o777, 0o600)
})

test('applySyncableCredentials rejects non-owner, guest, and unknown users before mutating backend or profile configs', async () => {
  let writes = 0
  let backendSaves = 0
  const deps = dependencies({
    write: async request => {
      writes++
      return { success: true, path: String(request.relativePath), bytesWritten: Buffer.byteLength(request.data) }
    },
    saveBackendConfig: () => { backendSaves++ },
  })
  const payload = {
    runpod: { apiKey: 'rp-key', endpointId: null, templateId: null, gpuType: null },
    remote: { provider: 'server', serverUrl: 'https://remote.example.com', model: 'qwen' },
  }

  for (const deniedUser of ['bob', 'guest', 'nonexistent']) {
    await assert.rejects(
      applySyncableCredentials(deniedUser, payload, deps),
      error => error instanceof SyncValidationError && /Owner role required/.test(error.message),
    )
  }
  assert.equal(writes, 0)
  assert.equal(backendSaves, 0)

  const ownerApplied = await applySyncableCredentials('alice', payload, deps)
  assert.equal(ownerApplied.success, true)
  assert.deepEqual(ownerApplied.saved, ['runpod', 'remote'])
  assert.equal(writes, 1)
  assert.equal(backendSaves, 1)
})
