import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import type { UnifiedRequest, UnifiedUser } from '../types.js'

const previousRoot = process.env.METAHUMAN_ROOT
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-psychoanalyzer-api-'))
process.env.METAHUMAN_ROOT = root
fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
const systemPsychoPath = path.join(root, 'etc', 'psychoanalyzer.json')
fs.copyFileSync(new URL('../../../../../etc/psychoanalyzer.json', import.meta.url), systemPsychoPath)

const { eventBus } = await import('../../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { setAuditEnabled } = await import('../../system/audit.js')
setAuditEnabled(false)
const { registerProfileStorageConfigGetter } = await import('../../storage/path-builder.js')
const { createUser, getProfileStorageConfig, updateProfileStorage } = await import('../../auth/users.js')
registerProfileStorageConfigGetter(getProfileStorageConfig)
const { initializeEncryption, lockProfile, unlockProfile } = await import('../../security/encryption.js')
const { createSession, deleteSession } = await import('../../auth/sessions.js')
const {
  handleGetPsychoanalyzerConfig,
  handleSetPsychoanalyzerConfig,
} = await import('./psychoanalyzer-config.js')

const ownerAccount = createUser('psy-owner', 'owner-pass', 'owner')
const stdAccount = createUser('psy-std', 'std-pass', 'standard')
const encRoot = path.join(root, 'profiles', ownerAccount.username)
fs.mkdirSync(encRoot, { recursive: true })
updateProfileStorage(ownerAccount.id, {
  path: encRoot,
  type: 'encrypted',
  encryption: { type: 'aes256', useLoginPassword: true, unlocked: true },
})
initializeEncryption(encRoot, 'owner-pass')

const ownerUser: UnifiedUser = {
  userId: ownerAccount.id,
  username: ownerAccount.username,
  role: 'owner',
  isAuthenticated: true,
}

after(() => {
  lockProfile(encRoot)
  eventBus.disconnect()
  setAuditEnabled(true)
  fs.rmSync(root, { recursive: true, force: true })
  if (previousRoot === undefined) delete process.env.METAHUMAN_ROOT
  else process.env.METAHUMAN_ROOT = previousRoot
})

function req(user: UnifiedUser, method: 'GET' | 'POST' = 'GET', body?: unknown, sessionId?: string): UnifiedRequest {
  return {
    path: '/api/psychoanalyzer-config',
    method,
    user,
    body,
    ...(sessionId !== undefined ? { sessionId } : {}),
  }
}

test('psychoanalyzer configuration rejects unauthenticated, blank, anonymous, and revoked-session requests with 401 and Cache-Control: no-store', async () => {
  const unauth = await handleGetPsychoanalyzerConfig({
    path: '/api/psychoanalyzer-config',
    method: 'GET',
    user: {
      userId: '',
      username: '',
      role: 'guest',
      isAuthenticated: false,
    },
  })
  assert.deepEqual(unauth, {
    status: 401,
    error: 'Authentication required',
    headers: { 'Cache-Control': 'no-store' },
  })

  for (const badUser of [
    { userId: 'o', username: '', role: 'owner' as const, isAuthenticated: true },
    { userId: 'o', username: 'anonymous', role: 'owner' as const, isAuthenticated: true },
  ]) {
    assert.equal((await handleGetPsychoanalyzerConfig(req(badUser))).status, 401)
    assert.equal((await handleSetPsychoanalyzerConfig(req(badUser, 'POST', {}))).status, 401)
  }

  const sess = createSession(ownerAccount.id, 'owner')
  deleteSession(sess.id)
  const revoked = await handleGetPsychoanalyzerConfig(req(ownerUser, 'GET', undefined, sess.id))
  assert.equal(revoked.status, 401)
  assert.equal(revoked.headers?.['Cache-Control'], 'no-store')
})

test('psychoanalyzer configuration enforces owner 403, AES-256 423, plain-object/array-bound 400, and sanitized 500', async () => {
  const stdUser: UnifiedUser = { userId: stdAccount.id, username: stdAccount.username, role: 'standard', isAuthenticated: true }
  const guestUser: UnifiedUser = { userId: 'guest', username: 'guest', role: 'guest', isAuthenticated: true }

  for (const nonOwner of [stdUser, guestUser]) {
    assert.equal((await handleGetPsychoanalyzerConfig(req(nonOwner, 'GET'))).status, 403)
    assert.equal((await handleSetPsychoanalyzerConfig(req(nonOwner, 'POST', {}))).status, 403)
  }

  // Non-object / array / prototype pollution / oversized arrays -> 400
  for (const badBody of [
    null,
    ['bad'],
    JSON.parse('{"__proto__":{"polluted":true}}'),
    { memorySelection: { excludeTypes: Array.from({ length: 101 }, (_, i) => `t${i}`) } },
    { memorySelection: { priorityTags: ['x'.repeat(129)] } },
  ]) {
    const res = await handleSetPsychoanalyzerConfig(req(ownerUser, 'POST', badBody))
    assert.equal(res.status, 400)
    assert.equal(res.headers?.['Cache-Control'], 'no-store')
  }

  // Locked AES-256 profile -> 423
  lockProfile(encRoot)
  try {
    const lockedGet = await handleGetPsychoanalyzerConfig(req(ownerUser, 'GET'))
    assert.equal(lockedGet.status, 423)
    assert.equal(lockedGet.headers?.['Cache-Control'], 'no-store')

    const lockedPost = await handleSetPsychoanalyzerConfig(req(ownerUser, 'POST', { insights: { enabled: false } }))
    assert.equal(lockedPost.status, 423)
    assert.equal(lockedPost.headers?.['Cache-Control'], 'no-store')
  } finally {
    assert.equal(unlockProfile(encRoot, 'owner-pass'), true)
  }

  // Missing system config file -> sanitized 500 without leaking host paths
  const backup = fs.readFileSync(systemPsychoPath, 'utf8')
  fs.rmSync(systemPsychoPath)
  try {
    const missingRes = await handleGetPsychoanalyzerConfig(req(ownerUser, 'GET'))
    assert.equal(missingRes.status, 500)
    assert.equal(missingRes.headers?.['Cache-Control'], 'no-store')
    assert.equal(missingRes.error, 'Failed to load psychoanalyzer configuration')
    assert.equal(String(missingRes.error).includes(root), false)
  } finally {
    fs.writeFileSync(systemPsychoPath, backup, 'utf8')
  }

  // Valid GET and POST succeed with Cache-Control: no-store
  const okGet = await handleGetPsychoanalyzerConfig(req(ownerUser, 'GET'))
  assert.equal(okGet.status, 200)
  assert.equal(okGet.headers?.['Cache-Control'], 'no-store')

  const okPost = await handleSetPsychoanalyzerConfig(req(ownerUser, 'POST', {
    insights: { enabled: false, maxEntries: 42 },
  }))
  assert.equal(okPost.status, 200)
  assert.equal(okPost.headers?.['Cache-Control'], 'no-store')
  assert.equal(okPost.data?.config?.insights?.maxEntries, 42)
})
