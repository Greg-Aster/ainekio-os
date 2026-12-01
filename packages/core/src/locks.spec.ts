import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-locks-'))
process.env.METAHUMAN_ROOT = root
const { acquireLock, isLocked, getLockOwnerPid, cleanupStaleLocks } = await import('./locks.js')
after(() => fs.rmSync(root, { recursive: true, force: true }))

test('partial writes cannot be reclaimed and repeated release cannot delete a later owner', () => {
  const first = acquireLock('fixture', { exitOnSignal: false })
  assert.equal(isLocked('fixture'), true)
  assert.equal(getLockOwnerPid('fixture'), process.pid)
  assert.throws(
    () => acquireLock('fixture', { exitOnSignal: false }),
    (err: NodeJS.ErrnoException) => err.code === 'EEXIST' && /Lock already held: fixture/.test(err.message),
  )
  first.release()
  const second = acquireLock('fixture', { exitOnSignal: false })
  first.release()
  assert.equal(isLocked('fixture'), true)
  fs.writeFileSync(second.path, '{')
  assert.equal(isLocked('fixture'), true)
  assert.equal(cleanupStaleLocks(), 0)
  assert.throws(
    () => acquireLock('fixture', { exitOnSignal: false }),
    (err: NodeJS.ErrnoException) => err.code === 'EEXIST' && /Lock already held: fixture/.test(err.message),
  )
  second.release()
  assert.equal(isLocked('fixture'), false)
  assert.throws(() => acquireLock('../escape', { exitOnSignal: false }), /Invalid lock/)
  assert.throws(() => isLocked('../escape'), /Invalid lock/)
  assert.throws(() => getLockOwnerPid('../escape'), /Invalid lock/)
})

test('invalid PIDs, PID reuse mismatches, and aged corrupt lock files are reclaimed as stale', () => {
  const lockDir = path.join(root, 'logs', 'run', 'locks')
  fs.mkdirSync(lockDir, { recursive: true })

  // Invalid PID (0 / negative / string)
  const invalidPidPath = path.join(lockDir, 'invalid-pid.lock')
  fs.writeFileSync(invalidPidPath, JSON.stringify({ pid: -5, startedAt: new Date().toISOString() }))
  assert.equal(isLocked('invalid-pid'), false)
  assert.equal(fs.existsSync(invalidPidPath), false)

  // Aged (> 1000ms) corrupt/0-byte lock file
  const corruptPath = path.join(lockDir, 'aged-corrupt.lock')
  fs.writeFileSync(corruptPath, '')
  const oldDate = new Date(Date.now() - 5000)
  fs.utimesSync(corruptPath, oldDate, oldDate)
  assert.equal(cleanupStaleLocks(), 1)
  assert.equal(fs.existsSync(corruptPath), false)

  // Aged corrupt file reclaimed directly by acquireLock
  fs.writeFileSync(corruptPath, '{broken')
  fs.utimesSync(corruptPath, oldDate, oldDate)
  const acquired = acquireLock('aged-corrupt', { exitOnSignal: false })
  assert.equal(getLockOwnerPid('aged-corrupt'), process.pid)
  acquired.release()

  // Linux PID-reuse mismatch (live PID with wrong procStartTime)
  if (process.platform === 'linux') {
    const reusedPath = path.join(lockDir, 'reused-pid.lock')
    fs.writeFileSync(reusedPath, JSON.stringify({ pid: process.pid, procStartTime: '0', startedAt: new Date().toISOString() }))
    assert.equal(isLocked('reused-pid'), false)
    assert.equal(fs.existsSync(reusedPath), false)
  }
})
