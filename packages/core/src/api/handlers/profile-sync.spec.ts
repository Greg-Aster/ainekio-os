import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-profile-sync-handler-'))
process.env.METAHUMAN_ROOT = root
const { setAuditEnabled } = await import('../../system/audit.js')
const { createUser } = await import('../../auth/users.js')
const { PROFILE_SYNC_BUNDLE_VERSION, saveProfileSyncConfig, loadProfileSyncConfig } = await import('../../profiles/profile-sync.js')
const { handleExportPriorityProfile, handleGetProfileMemories, handleImportProfile } = await import('./profile-sync.js')
const { handleDeleteProfileSyncConfig, handleGetProfileSyncConfig, handlePutProfileSyncConfig } = await import('./profile-sync-config.js')
const { handleGetCredentialsSync, handleSaveCredentialsSync } = await import('./credentials-sync.js')
const { getProfilePaths } = await import('../../storage/paths.js')

setAuditEnabled(false)
after(() => fs.rmSync(root, { recursive: true, force: true }))

const ownerRecord = createUser('alice', 'alice-password', 'owner')
createUser('guest', '', 'guest')
const user = { userId: ownerRecord.id, id: ownerRecord.id, username: 'alice', role: 'owner' as const, isAuthenticated: true }
const guestUser = { userId: 'guest-id', id: 'guest-id', username: 'guest', role: 'guest' as const, isAuthenticated: true }

test('profile-sync memory transport validates pagination and filters before storage access', async () => {
  const invalidLimit = await handleGetProfileMemories({ method: 'GET', user, query: { limit: '0' } } as any)
  assert.equal(invalidLimit.status, 400)
  assert.match(invalidLimit.error || '', /positive integer/)

  const invalidOffset = await handleGetProfileMemories({ method: 'GET', user, query: { offset: '-1' } } as any)
  assert.equal(invalidOffset.status, 400)
  assert.match(invalidOffset.error || '', /non-negative/)

  const invalidSince = await handleGetProfileMemories({ method: 'GET', user, query: { since: 'never' } } as any)
  assert.equal(invalidSince.status, 400)
  assert.match(invalidSince.error || '', /ISO timestamp/)

  const tooManyExclusions = await handleGetProfileMemories({
    method: 'GET',
    user,
    query: { exclude: Array.from({ length: 101 }, (_, index) => `id-${index}`) },
  } as any)
  assert.equal(tooManyExclusions.status, 400)
  assert.match(tooManyExclusions.error || '', /at most 100/)
})

test('profile import transport rejects traversal before writing a profile file and blocks guests', async () => {
  const guestResp = await handleImportProfile({ method: 'POST', user: guestUser, body: {} } as any)
  assert.equal(guestResp.status, 403)

  const response = await handleImportProfile({
    method: 'POST',
    user,
    body: {
      version: PROFILE_SYNC_BUNDLE_VERSION,
      exportedAt: '2026-08-29T12:00:00.000Z',
      username: 'alice',
      files: [{ path: '../../outside.json', content: '{}' }],
    },
  } as any)
  assert.equal(response.status, 400)
  assert.match(response.error || '', /escapes the profile root/)
})

test('profile-sync public transports reject missing/wrong/guest credentials and honor explicit body credentials over guest cookies', async () => {
  const wrong = await handleGetProfileMemories({
    method: 'POST',
    path: '/api/profile-sync/memories',
    user: { userId: '', id: '', username: '', role: 'guest', isAuthenticated: false },
    body: { username: 'alice', password: 'wrong' },
  } as any)
  assert.equal(wrong.status, 401)

  // Guest account cannot authenticate via POST body credentials
  const guestBody = await handleExportPriorityProfile({
    method: 'POST',
    path: '/api/profile-sync/export-priority',
    user: { userId: '', id: '', username: '', role: 'guest', isAuthenticated: false },
    body: { username: 'guest', password: '' },
  } as any)
  assert.equal(guestBody.status, 401)

  // Guest session without body credentials gets 403
  const guestSession = await handleExportPriorityProfile({
    method: 'GET',
    path: '/api/profile-sync/export-priority',
    user: guestUser,
  } as any)
  assert.equal(guestSession.status, 403)

  // Unrelated guest session cookie must NOT override valid explicit POST body credentials
  fs.mkdirSync(getProfilePaths('alice').persona, { recursive: true })
  fs.writeFileSync(path.join(getProfilePaths('alice').persona, 'core.json'), '{}')
  const explicitWithGuestCookie = await handleExportPriorityProfile({
    method: 'POST',
    path: '/api/profile-sync/export-priority',
    user: guestUser,
    body: { username: 'alice', password: 'alice-password' },
  } as any)
  assert.equal(explicitWithGuestCookie.status, 200)
  assert.equal(explicitWithGuestCookie.data.username, 'alice')
})

test('corrupt episodic memory files return 500 rather than being misclassified as 400 validation errors', async () => {
  const episodicDir = path.join(getProfilePaths('alice').episodic, '2026')
  fs.mkdirSync(episodicDir, { recursive: true })
  const corruptFile = path.join(episodicDir, 'evt-corrupt-timestamp-must.json')
  fs.writeFileSync(corruptFile, '{"id":"bad","content":"missing required timestamp"}')
  try {
    const response = await handleGetProfileMemories({ method: 'GET', user, query: {} } as any)
    assert.equal(response.status, 500)
    assert.match(response.error || '', /Cannot export all episodic memories/)
  } finally {
    fs.rmSync(corruptFile, { force: true })
  }
})

test('profile-sync config transport blocks guests and preserves server-managed checkpoints on PUT', async () => {
  assert.equal((await handleGetProfileSyncConfig({ method: 'GET', user: guestUser } as any)).status, 403)
  assert.equal((await handlePutProfileSyncConfig({ method: 'PUT', user: guestUser, body: {} } as any)).status, 403)
  assert.equal((await handleDeleteProfileSyncConfig({ method: 'DELETE', user: guestUser } as any)).status, 403)

  await saveProfileSyncConfig('alice', {
    serverUrl: 'https://old.example.com',
    username: 'alice',
    password: 'old-password',
    lastSyncAt: '2026-08-29T12:00:00.000Z',
    lastMemorySyncAt: '2026-08-28T00:00:00.000Z',
  })

  // PUT omits checkpoints and even attempts to forge them; server preserves existing checkpoints
  const putResp = await handlePutProfileSyncConfig({
    method: 'PUT',
    user,
    body: {
      serverUrl: 'https://new.example.com',
      username: 'alice',
      password: 'new-password',
      lastSyncAt: '2099-01-01T00:00:00.000Z',
      lastMemorySyncAt: '2099-01-01T00:00:00.000Z',
    },
  } as any)
  assert.equal(putResp.status, 200)
  assert.equal(putResp.data.serverUrl, 'https://new.example.com')
  assert.equal(putResp.data.lastSyncAt, '2026-08-29T12:00:00.000Z')
  assert.equal(putResp.data.lastMemorySyncAt, '2026-08-28T00:00:00.000Z')
  const persisted = await loadProfileSyncConfig('alice')
  assert.equal(persisted?.lastSyncAt, '2026-08-29T12:00:00.000Z')
  assert.equal(persisted?.lastMemorySyncAt, '2026-08-28T00:00:00.000Z')
})

test('credentials-sync transport blocks guests, sets Cache-Control: no-store, and rejects invalid payloads with 400', async () => {
  assert.equal((await handleGetCredentialsSync({ method: 'GET', user: guestUser } as any)).status, 403)
  assert.equal((await handleSaveCredentialsSync({ method: 'POST', user: guestUser, body: { credentials: {} } } as any)).status, 403)

  const getResp = await handleGetCredentialsSync({ method: 'GET', user } as any)
  assert.equal(getResp.status, 200)
  assert.equal(getResp.headers?.['Cache-Control'], 'no-store')

  const badSave = await handleSaveCredentialsSync({
    method: 'POST',
    user,
    body: { credentials: { remote: { provider: 'server', serverUrl: 'http://169.254.169.254', model: 'm' } } },
  } as any)
  assert.equal(badSave.status, 400)
})
