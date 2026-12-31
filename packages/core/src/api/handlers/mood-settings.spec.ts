import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import type { UnifiedRequest, UnifiedUser } from '../types.js'

const previousRoot = process.env.METAHUMAN_ROOT
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-mood-settings-api-'))
process.env.METAHUMAN_ROOT = root
fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
fs.copyFileSync(new URL('../../../../../etc/mood.json', import.meta.url), path.join(root, 'etc', 'mood.json'))
fs.copyFileSync(new URL('../../../../../etc/agents.json', import.meta.url), path.join(root, 'etc', 'agents.json'))

const { eventBus } = await import('../../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { setAuditEnabled } = await import('../../system/audit.js')
setAuditEnabled(false)
const { getProfilePaths, registerProfileStorageConfigGetter } = await import('../../storage/path-builder.js')
const { createUser, getProfileStorageConfig, updateProfileStorage } = await import('../../auth/users.js')
registerProfileStorageConfigGetter(getProfileStorageConfig)
const { initializeEncryption, lockProfile, unlockProfile } = await import('../../security/encryption.js')
const { createSession, deleteSession } = await import('../../auth/sessions.js')
const { handleGetMoodSettings, handleUpdateMoodSettings } = await import('./mood-settings.js')

after(() => {
  eventBus.disconnect()
  setAuditEnabled(true)
  fs.rmSync(root, { recursive: true, force: true })
  if (previousRoot === undefined) delete process.env.METAHUMAN_ROOT
  else process.env.METAHUMAN_ROOT = previousRoot
})

function request(user: UnifiedUser, body: unknown, method: 'GET' | 'PUT' = 'PUT', sessionId?: string): UnifiedRequest {
  return {
    path: '/api/mood-settings',
    method,
    user,
    body,
    ...(sessionId !== undefined ? { sessionId } : {}),
  }
}

test('Mood settings reject unauthorized or invalid trigger updates before writing profile settings', async () => {
  const username = `_mood-api-spec-${process.pid}-${Date.now()}`
  const paths = getProfilePaths(username)
  const moodPath = `${paths.etc}/mood.json`
  const settings = { minimumConfidence: 0.75 }
  try {
    const guest = await handleUpdateMoodSettings(request({
      userId: username,
      username,
      role: 'guest',
      isAuthenticated: true,
    }, { settings }))
    assert.equal(guest.status, 403)
    assert.equal(guest.headers?.['Cache-Control'], 'no-store')
    assert.equal(fs.existsSync(moodPath), false)

    const standard = await handleUpdateMoodSettings(request({
      userId: username,
      username,
      role: 'standard',
      isAuthenticated: true,
    }, {
      settings,
      trigger: { enabled: true },
    }))
    assert.equal(standard.status, 403)
    assert.equal(standard.headers?.['Cache-Control'], 'no-store')
    assert.equal(fs.existsSync(moodPath), false)

    const owner: UnifiedUser = {
      userId: username,
      username,
      role: 'owner',
      isAuthenticated: true,
    }
    const invalidTrigger = await handleUpdateMoodSettings(request(owner, {
      settings,
      trigger: { eventCountThreshold: 0 },
    }))
    assert.equal(invalidTrigger.status, 400)
    assert.equal(invalidTrigger.headers?.['Cache-Control'], 'no-store')
    assert.equal(fs.existsSync(moodPath), false)

    const unknownTriggerField = await handleUpdateMoodSettings(request(owner, {
      settings,
      trigger: { parallelMoodTimer: true },
    }))
    assert.equal(unknownTriggerField.status, 400)
    assert.equal(fs.existsSync(moodPath), false)

    fs.mkdirSync(paths.persona, { recursive: true })
    fs.writeFileSync(paths.personaCore, '{"identity":{"name":"Default"}}\n', 'utf8')
    fs.writeFileSync(paths.personaFacets, `${JSON.stringify({
      version: '1.0.0',
      lastUpdated: new Date().toISOString(),
      activeFacet: 'default',
      facets: {
        default: { name: 'Default', enabled: true, personaFile: 'core.json' },
        inactive: { name: 'Persona Off', enabled: true, personaFile: null },
      },
    }, null, 2)}\n`, 'utf8')
    fs.mkdirSync(paths.state, { recursive: true })
    const statePath = `${paths.state}/mood-state.json`
    fs.writeFileSync(statePath, '{invalid', 'utf8')

    const failedPreflight = await handleUpdateMoodSettings(request(owner, { settings }))
    assert.equal(failedPreflight.status, 500)
    assert.equal(failedPreflight.headers?.['Cache-Control'], 'no-store')
    assert.equal(failedPreflight.error, 'Failed to update Mood settings')
    assert.equal(String(failedPreflight.data?.error).includes(root), false, '500 must not leak host paths')
    assert.equal(fs.existsSync(moodPath), false)

    fs.rmSync(statePath)
    const saved = await handleUpdateMoodSettings(request(owner, { settings }))
    assert.equal(saved.status, 200)
    assert.equal(saved.headers?.['Cache-Control'], 'no-store')
    assert.equal(saved.data?.settings.minimumConfidence, 0.75)
    assert.equal(JSON.parse(fs.readFileSync(moodPath, 'utf8')).settings.minimumConfidence, 0.75)
  } finally {
    fs.rmSync(paths.root, { recursive: true, force: true })
  }
})

test('Mood settings enforce fail-closed 401, revoked session, prototype-pollution 400, and AES-256 423', async () => {
  const encAccount = createUser('mood-enc-owner', 'mood-pass', 'owner')
  const encRoot = path.join(root, 'profiles', encAccount.username)
  fs.mkdirSync(encRoot, { recursive: true })
  updateProfileStorage(encAccount.id, {
    path: encRoot,
    type: 'encrypted',
    encryption: { type: 'aes256', useLoginPassword: true, unlocked: true },
  })
  initializeEncryption(encRoot, 'mood-pass')
  const encUser: UnifiedUser = {
    userId: encAccount.id,
    username: encAccount.username,
    role: 'owner',
    isAuthenticated: true,
  }

  try {
    // Anonymous / blank username -> 401
    for (const badUser of [
      { userId: '', username: '', role: 'owner' as const, isAuthenticated: true },
      { userId: 'anon', username: 'anonymous', role: 'standard' as const, isAuthenticated: true },
      { userId: 'u', username: 'u', role: 'anonymous' as any, isAuthenticated: true },
    ]) {
      const getRes = await handleGetMoodSettings(request(badUser, undefined, 'GET'))
      assert.equal(getRes.status, 401)
      assert.equal(getRes.headers?.['Cache-Control'], 'no-store')
    }

    // Revoked session -> 401
    const sess = createSession(encAccount.id, 'owner')
    deleteSession(sess.id)
    const revokedGet = await handleGetMoodSettings(request(encUser, undefined, 'GET', sess.id))
    assert.equal(revokedGet.status, 401)
    assert.equal(revokedGet.headers?.['Cache-Control'], 'no-store')

    // Prototype pollution / array body -> 400
    const protoPut = await handleUpdateMoodSettings(request(encUser, JSON.parse('{"__proto__":{"x":1}}')))
    assert.equal(protoPut.status, 400)
    const arrayPut = await handleUpdateMoodSettings(request(encUser, ['bad']))
    assert.equal(arrayPut.status, 400)

    // Locked AES-256 profile -> 423 on both GET and PUT
    lockProfile(encRoot)
    try {
      const lockedGet = await handleGetMoodSettings(request(encUser, undefined, 'GET'))
      assert.equal(lockedGet.status, 423)
      assert.equal(lockedGet.headers?.['Cache-Control'], 'no-store')

      const lockedPut = await handleUpdateMoodSettings(request(encUser, { settings: { minimumConfidence: 0.8 } }))
      assert.equal(lockedPut.status, 423)
      assert.equal(lockedPut.headers?.['Cache-Control'], 'no-store')
    } finally {
      unlockProfile(encRoot, 'mood-pass')
    }
  } finally {
    lockProfile(encRoot)
  }
})
