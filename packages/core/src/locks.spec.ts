import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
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

test('locks enforce 0700/0600 permissions and never follow symlinked lock files', () => {
  const lock = acquireLock('perm-check')
  const lockDir = path.join(root, 'logs', 'run', 'locks')
  assert.equal(fs.statSync(lockDir).mode & 0o777, 0o700)
  assert.equal(fs.statSync(lock.path).mode & 0o777, 0o600)
  lock.release()

  const externalTarget = path.join(root, 'protected-target.json')
  const externalPayload = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })
  fs.writeFileSync(externalTarget, externalPayload)
  const symlinkLock = path.join(lockDir, 'symlinked.lock')
  fs.symlinkSync(externalTarget, symlinkLock)

  // Must NOT follow the symlink (which points to a live PID JSON!)
  assert.equal(isLocked('symlinked'), false)
  assert.equal(fs.existsSync(symlinkLock), false, 'symlink lock entry should be unlinked')
  assert.equal(fs.readFileSync(externalTarget, 'utf8'), externalPayload, 'symlink target must remain intact')

  // Acquire over a newly planted symlink removes only the symlink and creates a regular lock file
  fs.symlinkSync(externalTarget, symlinkLock)
  const acquired = acquireLock('symlinked')
  assert.equal(fs.lstatSync(symlinkLock).isSymbolicLink(), false)
  assert.equal(fs.lstatSync(symlinkLock).isFile(), true)
  assert.equal(fs.readFileSync(externalTarget, 'utf8'), externalPayload)
  acquired.release()
})

test('concurrent stale-lock reclamation allows exactly one winner without unlinking the live winner lock', async () => {
  const lockDir = path.join(root, 'logs', 'run', 'locks')
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 })
  const stalePath = path.join(lockDir, 'race-lock.lock')
  fs.writeFileSync(stalePath, JSON.stringify({ pid: 999_999_999, startedAt: new Date(0).toISOString() }))

  const locksModule = new URL('./locks.ts', import.meta.url).href
  const script = `
    import { acquireLock } from ${JSON.stringify(locksModule)};
    try {
      const lock = acquireLock('race-lock', { exitOnSignal: false });
      console.log('WON:' + process.pid);
      await new Promise(r => setTimeout(r, 250));
      lock.release();
    } catch (err) {
      if (err?.code === 'EEXIST') console.log('HELD:' + process.pid);
      else throw err;
    }
  `

  const contenders = Array.from({ length: 6 }, () => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      env: { ...process.env, METAHUMAN_ROOT: root },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', chunk => { stdout += String(chunk) })
      child.stderr.on('data', chunk => { stderr += String(chunk) })
      child.on('error', reject)
      child.on('close', code => resolve({ code, stdout, stderr }))
    })
  })

  const results = await Promise.all(contenders)
  for (const r of results) {
    assert.equal(r.code, 0, r.stderr)
  }
  const winners = results.filter(r => r.stdout.includes('WON:'))
  const held = results.filter(r => r.stdout.includes('HELD:'))
  assert.equal(winners.length, 1, `expected exactly 1 winner across concurrent reclaimers, got ${winners.length}: ${JSON.stringify(results)}`)
  assert.equal(held.length, 5)
  assert.equal(isLocked('race-lock'), false)
})
