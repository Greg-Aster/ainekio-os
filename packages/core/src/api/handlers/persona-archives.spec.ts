import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { setAuditEnabled } from '../../system/audit.js'
import { initializeEncryption, lockProfile } from '../../security/encryption.js'
import { archivePersonaCore, getDefaultPersonaCore, savePersonaCore } from '../../auth/identity.js'
import { registerProfileStorageConfigGetter, systemPaths } from '../../storage/path-builder.js'
import { getProfileStorageConfig } from '../../auth/users.js'
import {
  handleListPersonaArchives,
  handlePersonaArchiveAction,
} from './persona-archives.js'
import type { UnifiedUser } from '../types.js'

setAuditEnabled(false)

const guest: UnifiedUser = {
  userId: '',
  username: '',
  role: 'guest',
  isAuthenticated: false,
}

const authenticatedGuest: UnifiedUser = {
  userId: 'guest-id',
  username: 'guest',
  role: 'guest',
  isAuthenticated: true,
}

const owner: UnifiedUser = {
  userId: 'owner-id',
  username: 'owner',
  role: 'owner',
  isAuthenticated: true,
}

test('persona archive handlers require authentication', async () => {
  const response = await handleListPersonaArchives({
    path: '/api/persona-archives',
    method: 'GET',
    user: guest,
  })
  assert.deepEqual(response, { status: 401, error: 'Authentication required' })
})

test('persona archive handlers reject authenticated guests on list and all actions', async () => {
  const listRes = await handleListPersonaArchives({
    path: '/api/persona-archives',
    method: 'GET',
    user: authenticatedGuest,
  })
  assert.equal(listRes.status, 403)

  for (const action of ['view', 'restore', 'delete']) {
    const res = await handlePersonaArchiveAction({
      path: '/api/persona-archives',
      method: 'POST',
      user: authenticatedGuest,
      body: { action, filename: 'core-2026-01-01T00-00-00-000Z-abcdef.json' },
    })
    assert.equal(res.status, 403, `guest must be rejected for ${action}`)
  }
})

test('persona archive handler rejects traversal before profile access', async () => {
  const response = await handlePersonaArchiveAction({
    path: '/api/persona-archives',
    method: 'POST',
    user: owner,
    body: { action: 'view', filename: '../core.json' },
  })
  assert.deepEqual(response, { status: 400, error: 'Invalid persona archive filename' })
})

test('persona archive handler rejects unknown actions without storage access', async () => {
  const response = await handlePersonaArchiveAction({
    path: '/api/persona-archives',
    method: 'POST',
    user: owner,
    body: { action: 'rename', filename: 'anything.json' },
  })
  assert.deepEqual(response, { status: 400, error: 'Invalid action' })
})

test('persona archive handlers map missing archives to 404 and locked profiles to 423', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-archives-api-'))
  const username = `persona-archives-${process.pid}-${Date.now()}`
  const prevUsersDb = systemPaths.usersDb
  systemPaths.usersDb = path.join(root, 'users.json')
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'archive-owner',
      username,
      role: 'owner',
      metadata: { profileStorage: { path: root, type: 'encrypted', encryption: { type: 'aes256' } } },
    }],
  }))
  registerProfileStorageConfigGetter(getProfileStorageConfig)
  initializeEncryption(root, 'fixture-password')
  t.after(() => {
    lockProfile(root)
    systemPaths.usersDb = prevUsersDb
    fs.rmSync(root, { recursive: true, force: true })
  })

  const fixtureOwner: UnifiedUser = {
    userId: 'archive-owner',
    username,
    role: 'owner',
    isAuthenticated: true,
  }
  const core = getDefaultPersonaCore()
  savePersonaCore(core, new Date('2026-01-01T00:00:00.000Z'), username)
  const existingFilename = archivePersonaCore(core, new Date('2026-01-02T00:00:00.000Z'), username)
  const missingFilename = 'core-2026-01-03T00-00-00-000Z-abcdef.json'

  for (const action of ['view', 'restore', 'delete']) {
    const missing = await handlePersonaArchiveAction({
      path: '/api/persona-archives',
      method: 'POST',
      user: fixtureOwner,
      body: { action, filename: missingFilename },
    })
    assert.equal(missing.status, 404, `missing archive must map to 404 on ${action}`)
  }

  lockProfile(root)

  const lockedList = await handleListPersonaArchives({
    path: '/api/persona-archives',
    method: 'GET',
    user: fixtureOwner,
  })
  assert.equal(lockedList.status, 423)

  for (const action of ['view', 'restore', 'delete']) {
    const lockedAction = await handlePersonaArchiveAction({
      path: '/api/persona-archives',
      method: 'POST',
      user: fixtureOwner,
      body: { action, filename: existingFilename },
    })
    assert.equal(lockedAction.status, 423, `locked profile must map to 423 on ${action}`)
  }
})
