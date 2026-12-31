import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, test } from 'node:test'

import { backupFile, listFileBackups, restoreFromBackup, safeReadJSON, safeWriteJSON } from './safe-file.js'

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('file backups retain a distinct public name and restore the latest valid copy', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-safe-file-'))
  temporaryDirectories.push(directory)
  const filePath = path.join(directory, 'settings.json')

  fs.writeFileSync(filePath, '{"version":1}\n')
  const backupPath = backupFile(filePath)
  assert.ok(backupPath)

  fs.writeFileSync(filePath, '{"version":2}\n')

  const backups = listFileBackups(filePath)
  assert.equal(backups.length, 1)
  assert.equal(backups[0].path, backupPath)
  assert.equal(restoreFromBackup(filePath), true)
  assert.equal(fs.readFileSync(filePath, 'utf8'), '{"version":1}\n')
})

test('safeWriteJSON rejects unserializable undefined before creating backups or temp files', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-safe-file-undef-'))
  temporaryDirectories.push(directory)
  const filePath = path.join(directory, 'state.json')
  fs.writeFileSync(filePath, '{"ok":true}')

  assert.throws(() => safeWriteJSON(filePath, undefined), /not JSON-serializable/)
  assert.equal(fs.readFileSync(filePath, 'utf8'), '{"ok":true}')
  assert.equal(listFileBackups(filePath).length, 0)
  assert.deepEqual(fs.readdirSync(directory), ['state.json'])
})

test('backupFile refuses corrupt JSON, restore skips corrupt newer backups, and safeReadJSON never recurses', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-safe-file-corrupt-'))
  temporaryDirectories.push(directory)
  const filePath = path.join(directory, 'config.json')
  const siblingPath = path.join(directory, 'config.json2')

  fs.writeFileSync(filePath, '{"valid":true}')
  const validBackup = backupFile(filePath)
  assert.ok(validBackup)

  // Sibling prefix backup must not match config.json
  fs.writeFileSync(siblingPath, '{"sibling":true}')
  backupFile(siblingPath)
  assert.equal(listFileBackups(filePath).length, 1)

  // Corrupt source is never backed up
  fs.writeFileSync(filePath, '{corrupt')
  assert.equal(backupFile(filePath), null)

  // Plant a newer corrupt backup in .backups/
  const newerCorrupt = path.join(directory, '.backups', 'config.json.9999-12-31T23-59-59-999Z.bak')
  fs.writeFileSync(newerCorrupt, '{broken')
  const future = new Date(Date.now() + 60_000)
  fs.utimesSync(newerCorrupt, future, future)

  // safeReadJSON skips the newer corrupt backup and restores the valid older one
  assert.deepEqual(safeReadJSON<{ valid: boolean }>(filePath), { valid: true })

  // If all backups are corrupt, safeReadJSON fails cleanly after a single restore attempt (no recursion)
  fs.writeFileSync(validBackup, '{also-broken')
  fs.writeFileSync(filePath, '{corrupt')
  assert.throws(() => safeReadJSON(filePath))
  assert.deepEqual(safeReadJSON(filePath, { fallback: true }), { fallback: true })
})

test('safeWriteJSON enforces 0600 on sensitive filenames and preserves existing mode on regular files', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-safe-file-mode-'))
  temporaryDirectories.push(directory)

  for (const name of ['runpod.json', 'users.json', 'sync-server.json', 'recovery-codes.json']) {
    const target = path.join(directory, name)
    safeWriteJSON(target, { secret: true })
    assert.equal(fs.statSync(target).mode & 0o777, 0o600, `${name} must have 0600 mode`)
  }

  const regular = path.join(directory, 'regular.json')
  fs.writeFileSync(regular, '{"a":1}', { mode: 0o640 })
  fs.chmodSync(regular, 0o640)
  safeWriteJSON(regular, { a: 2 })
  assert.equal(fs.statSync(regular).mode & 0o777, 0o640)
})
