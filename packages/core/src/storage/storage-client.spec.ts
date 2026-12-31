import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { setAuditEnabled } from '../system/audit.js'
import { initializeEncryption, lockProfile } from '../security/encryption.js'
import { registerProfileStorageConfigGetter, systemPaths } from './path-builder.js'
import { storageClient } from './storage-client.js'
import { getProfileStorageConfig } from '../auth/users.js'

setAuditEnabled(false)

function createProfileFixture(
  t: test.TestContext,
  options: { encrypted?: boolean } = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-storage-client-'))
  const profileDir = path.join(root, 'profile')
  const outsideDir = path.join(root, 'outside')
  fs.mkdirSync(profileDir, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  const username = `storage-user-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const origUsersDb = systemPaths.usersDb
  const origRun = systemPaths.run
  systemPaths.usersDb = path.join(root, 'users.json')
  systemPaths.run = path.join(root, 'run')

  const storageConfig = options.encrypted
    ? { path: profileDir, type: 'encrypted' as const, encryption: { type: 'aes256' as const } }
    : { path: profileDir, type: 'internal' as const }

  fs.writeFileSync(
    systemPaths.usersDb,
    JSON.stringify({
      version: 1,
      users: [{ id: `uid-${username}`, username, role: 'owner', metadata: { profileStorage: storageConfig } }],
    }),
  )
  registerProfileStorageConfigGetter(getProfileStorageConfig)

  if (options.encrypted) {
    initializeEncryption(profileDir, 'storage-test-pass')
  }

  t.after(() => {
    lockProfile(profileDir)
    systemPaths.usersDb = origUsersDb
    systemPaths.run = origRun
    fs.rmSync(root, { recursive: true, force: true })
  })

  return { root, profileDir, outsideDir, username }
}

test('H1: storageClient defaults file writes to 0o600 and created directories to 0o700', async t => {
  const { profileDir, username } = createProfileFixture(t)

  const writeRes = await storageClient.write({
    username,
    category: 'state',
    subcategory: 'inner-curiosity',
    relativePath: 'receipt.json',
    data: JSON.stringify({ secret: true }),
    encoding: 'utf8',
  })
  assert.equal(writeRes.success, true)
  assert.ok(writeRes.path)

  const fileMode = fs.statSync(writeRes.path!).mode & 0o777
  const subDirMode = fs.statSync(path.join(profileDir, 'state', 'inner-curiosity')).mode & 0o777
  const stateDirMode = fs.statSync(path.join(profileDir, 'state')).mode & 0o777
  assert.equal(fileMode, 0o600)
  assert.equal(subDirMode, 0o700)
  assert.equal(stateDirMode, 0o700)

  const readRes = await storageClient.read({
    username,
    category: 'state',
    subcategory: 'inner-curiosity',
    relativePath: 'receipt.json',
    encoding: 'utf8',
  })
  assert.equal(readRes.success, true)
  assert.equal(readRes.data, JSON.stringify({ secret: true }))
  assert.equal(typeof readRes.mtimeMs, 'number')
})

test('H1: storageClient rejects symlinked intermediate directories and target files on read/write/delete/list/exists', async t => {
  const { profileDir, outsideDir, username } = createProfileFixture(t)
  const outsideSecret = path.join(outsideDir, 'secret.txt')
  fs.writeFileSync(outsideSecret, 'OUTSIDE_SECRET')

  // 1. Symlinked directory inside profile (memory/inbox -> outsideDir)
  fs.mkdirSync(path.join(profileDir, 'memory'), { recursive: true })
  fs.symlinkSync(outsideDir, path.join(profileDir, 'memory', 'inbox'))

  const resolveDir = storageClient.resolvePath({
    username,
    category: 'memory',
    subcategory: 'inbox',
    relativePath: 'secret.txt',
  })
  assert.equal(resolveDir.success, false)
  assert.match(resolveDir.error || '', /symbolic link/i)

  const listDir = await storageClient.list({ username, category: 'memory', subcategory: 'inbox' })
  assert.equal(listDir.success, false)
  assert.match(listDir.error || '', /symbolic link/i)

  const readThroughDir = await storageClient.read({
    username,
    category: 'memory',
    subcategory: 'inbox',
    relativePath: 'secret.txt',
    encoding: 'utf8',
  })
  assert.equal(readThroughDir.success, false)
  assert.match(readThroughDir.error || '', /symbolic link/i)

  const writeThroughDir = await storageClient.write({
    username,
    category: 'memory',
    subcategory: 'inbox',
    relativePath: 'pwn.txt',
    data: 'escaped',
  })
  assert.equal(writeThroughDir.success, false)
  assert.equal(fs.existsSync(path.join(outsideDir, 'pwn.txt')), false)

  const deleteThroughDir = await storageClient.delete({
    username,
    category: 'memory',
    subcategory: 'inbox',
    relativePath: 'secret.txt',
  })
  assert.equal(deleteThroughDir.success, false)
  assert.equal(fs.readFileSync(outsideSecret, 'utf8'), 'OUTSIDE_SECRET')
  assert.equal(
    storageClient.exists({ username, category: 'memory', subcategory: 'inbox', relativePath: 'secret.txt' }),
    false,
  )

  // 2. Replace symlinked directory with real directory and plant a symlinked leaf file
  fs.unlinkSync(path.join(profileDir, 'memory', 'inbox'))
  fs.mkdirSync(path.join(profileDir, 'memory', 'inbox'), { recursive: true })
  fs.symlinkSync(outsideSecret, path.join(profileDir, 'memory', 'inbox', 'linked.txt'))

  const readLeaf = await storageClient.read({
    username,
    category: 'memory',
    subcategory: 'inbox',
    relativePath: 'linked.txt',
    encoding: 'utf8',
  })
  assert.equal(readLeaf.success, false)
  assert.match(readLeaf.error || '', /symbolic link/i)

  const writeLeaf = await storageClient.write({
    username,
    category: 'memory',
    subcategory: 'inbox',
    relativePath: 'linked.txt',
    data: 'overwritten',
  })
  assert.equal(writeLeaf.success, false)
  assert.equal(fs.readFileSync(outsideSecret, 'utf8'), 'OUTSIDE_SECRET')

  const deleteLeaf = await storageClient.delete({
    username,
    category: 'memory',
    subcategory: 'inbox',
    relativePath: 'linked.txt',
  })
  assert.equal(deleteLeaf.success, false)
  assert.equal(fs.existsSync(path.join(profileDir, 'memory', 'inbox', 'linked.txt')), true)
  assert.equal(fs.readFileSync(outsideSecret, 'utf8'), 'OUTSIDE_SECRET')
})

test('H1: encrypted profiles enforce 0o600 permissions, reject .enc symlinks, and enforce maxBytes', async t => {
  const { profileDir, outsideDir, username } = createProfileFixture(t, { encrypted: true })
  const outsideFile = path.join(outsideDir, 'outside.enc')
  fs.writeFileSync(outsideFile, '{"iv":"00","data":"00","tag":"00"}')

  const written = await storageClient.write({
    username,
    category: 'memory',
    subcategory: 'inbox',
    relativePath: 'note.txt',
    data: '0123456789',
  })
  assert.equal(written.success, true)
  assert.ok(written.path?.endsWith('.enc'))
  assert.equal(fs.statSync(written.path!).mode & 0o777, 0o600)

  const boundedFail = await storageClient.read({
    username,
    category: 'memory',
    subcategory: 'inbox',
    relativePath: 'note.txt',
    maxBytes: 5,
  })
  assert.equal(boundedFail.success, false)
  assert.match(boundedFail.error || '', /exceeds the 5-byte limit/i)

  // Plant a symlink at .enc path
  fs.symlinkSync(outsideFile, path.join(profileDir, 'memory', 'inbox', 'evil.txt.enc'))
  const readEncLink = await storageClient.read({
    username,
    category: 'memory',
    subcategory: 'inbox',
    relativePath: 'evil.txt',
  })
  assert.equal(readEncLink.success, false)
  assert.match(readEncLink.error || '', /symbolic link/i)

  const writeEncLink = await storageClient.write({
    username,
    category: 'memory',
    subcategory: 'inbox',
    relativePath: 'evil.txt',
    data: 'attempt',
  })
  assert.equal(writeEncLink.success, false)
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), '{"iv":"00","data":"00","tag":"00"}')
})
