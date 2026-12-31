import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-http-adapter-'))
process.env.METAHUMAN_ROOT = root

const { setAuditEnabled } = await import('../../system/audit.js')
const { eventBus } = await import('../../infrastructure/event-bus/client.js')
const { createUser, updateUserMetadata } = await import('../../auth/users.js')
const { initializeEncryption, lockProfile } = await import('../../security/encryption.js')
const { buildUnifiedRequest, handleHttpRequest } = await import('./http.js')

setAuditEnabled(false)
eventBus.disconnect()

after(() => {
  eventBus.disconnect()
  fs.rmSync(root, { recursive: true, force: true })
})

test('http adapter preserves resolved-user handoff contract', () => {
  const owner = {
    userId: 'owner-id',
    username: 'Owner',
    role: 'owner' as const,
    isAuthenticated: true,
  }

  const resolved = buildUnifiedRequest({
    path: '/api/status',
    method: 'GET',
    cookieHeader: 'mh_session=does-not-need-to-be-resolved',
    resolvedUser: owner,
  })

  assert.deepEqual(resolved.user, owner)
  assert.equal(resolved.sessionId, 'does-not-need-to-be-resolved')

  const explicitlyUnauthenticated = buildUnifiedRequest({
    path: '/api/status',
    method: 'GET',
    cookieHeader: 'mh_session=must-not-be-resolved',
    resolvedUser: null,
  })

  assert.equal(explicitlyUnauthenticated.user.isAuthenticated, false)
  assert.equal(explicitlyUnauthenticated.sessionId, 'must-not-be-resolved')
})

test('http adapter preserves response.error alongside plain-object response.data', async () => {
  const encryptedProfileRoot = path.join(root, 'profiles', 'locked-http-fixture')
  fs.mkdirSync(encryptedProfileRoot, { recursive: true })
  const account = createUser('locked-http-fixture', 'fixture-password', 'standard')
  updateUserMetadata(account.id, {
    profileStorage: {
      path: encryptedProfileRoot,
      type: 'encrypted',
      encryption: { type: 'aes256', useLoginPassword: true },
    },
  })
  initializeEncryption(encryptedProfileRoot, 'fixture-password')
  lockProfile(encryptedProfileRoot)

  const response = await handleHttpRequest({
    path: '/api/auth/me',
    method: 'GET',
    resolvedUser: {
      userId: account.id,
      username: account.username,
      role: account.role,
      isAuthenticated: true,
    },
  })

  assert.equal(response.status, 401)
  const parsed = JSON.parse(String(response.body))
  assert.equal(parsed.encryptionLocked, true)
  assert.equal(parsed.encryptionType, 'aes256')
  assert.equal(parsed.username, account.username)
  assert.match(parsed.error, /Encrypted storage is locked/)
})

test('http adapter forwards binaryStream responses without buffering into body', async () => {
  const { systemPaths } = await import('../../storage/path-builder.js')
  const originalReleases = systemPaths.mobileReleases
  const releaseDir = path.join(root, 'out', 'releases', 'mobile')
  fs.mkdirSync(releaseDir, { recursive: true })
  const apkBytes = Buffer.from('streamed-apk-http-adapter-fixture')
  fs.writeFileSync(path.join(releaseDir, 'metahuman-1.0.0.apk'), apkBytes)
  fs.writeFileSync(path.join(releaseDir, 'version.json'), JSON.stringify({
    version: '1.0.0',
    versionCode: 1,
    releaseDate: '2026-08-30',
    releaseNotes: 'Stream test',
    minAndroidVersion: 24,
    fileSize: apkBytes.length,
  }))
  systemPaths.mobileReleases = releaseDir

  try {
    const response = await handleHttpRequest({
      path: '/api/mobile/download',
      method: 'GET',
      query: { version: '1.0.0' },
      resolvedUser: null,
    })

    assert.equal(response.status, 200)
    assert.equal(response.isBinary, true)
    assert.equal(response.isStreaming, true)
    assert.equal(response.body, '')
    assert.equal(response.headers['Content-Type'], 'application/vnd.android.package-archive')
    assert.equal(response.headers['Content-Length'], String(apkBytes.length))
    assert.ok(response.binaryStream, 'expected binaryStream on HttpResponse')

    const chunks: Buffer[] = []
    for await (const chunk of response.binaryStream as NodeJS.ReadableStream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    assert.deepEqual(Buffer.concat(chunks), apkBytes)
  } finally {
    systemPaths.mobileReleases = originalReleases
  }
})
