import assert from 'node:assert/strict'
import test from 'node:test'

import { setAuditEnabled } from '../../system/audit.js'
import {
  handleGetServerUpdate,
  handlePostServerUpdate,
  handleRestartServer,
  sanitizeCommandOutput,
  type ServerRestartDependencies,
  type ServerUpdateDependencies,
} from './server-update.js'

const COMMIT_A = 'a'.repeat(40)
const COMMIT_B = 'b'.repeat(40)

const request = {
  method: 'POST',
  path: '/api/server-update',
  user: { id: 'owner', username: 'owner', role: 'owner', isAuthenticated: true },
} as any

function createDependencies(options: {
  dirty?: boolean
  fetchError?: Error
  installError?: Error
  buildError?: Error
  waitForBuild?: () => Promise<void>
  ahead?: number
  behind?: number
  currentCommit?: string
  remoteCommit?: string
  changedFiles?: string
} = {}): { dependencies: ServerUpdateDependencies; gitCalls: string[][]; pnpmCalls: string[][] } {
  const gitCalls: string[][] = []
  const pnpmCalls: string[][] = []
  const startCommit = options.currentCommit ?? COMMIT_A
  const targetCommit = options.remoteCommit ?? COMMIT_B
  let headCommit = startCommit

  const dependencies: ServerUpdateDependencies = {
    gitDirectoryExists: () => true,
    getPackageVersion: () => '1.0.0',
    runGit: async args => {
      gitCalls.push(args)
      const key = args.join(' ')
      if (key === 'rev-parse HEAD') {
        return headCommit
      }
      if (key === 'rev-parse --abbrev-ref HEAD') return 'main'
      if (key === 'rev-parse --abbrev-ref --symbolic-full-name @{upstream}') return 'origin/main'
      if (key === 'status --porcelain') return options.dirty ? ' M local-change.ts' : ''
      if (key === 'fetch --quiet') {
        if (options.fetchError) throw options.fetchError
        return ''
      }
      if (key === 'rev-parse origin/main') return targetCommit
      if (key === 'rev-list --left-right --count HEAD...origin/main') {
        return `${options.ahead ?? 0}\t${options.behind ?? 2}`
      }
      if (key === 'log --oneline HEAD..origin/main -10') return 'bbbbbbb update one\nccccccc update two'
      if (key === `merge --ff-only ${targetCommit}`) {
        headCommit = targetCommit
        return 'Fast-forward'
      }
      if (key === `diff --name-only ${startCommit}..HEAD`) {
        return options.changedFiles ?? 'packages/core/package.json\npackages/core/src/index.ts'
      }
      throw new Error(`Unexpected git command: ${key}`)
    },
    runPnpm: async args => {
      pnpmCalls.push(args)
      if (args[0] === 'install' && options.installError) throw options.installError
      if (args[0] === 'verify') {
        if (options.waitForBuild) await options.waitForBuild()
        if (options.buildError) throw options.buildError
      }
      return ''
    },
  }

  return { dependencies, gitCalls, pnpmCalls }
}

test('sanitizeCommandOutput redacts URL credentials and keeps a bounded 4 KiB tail', () => {
  const raw = 'fatal: Authentication failed for https://alice:super-secret-token@github.com/org/repo.git'
  const redacted = sanitizeCommandOutput(raw)
  assert.equal(redacted.includes('super-secret-token'), false)
  assert.equal(redacted.includes('alice:'), false)
  assert.match(redacted, /https:\/\/\*\*\*@github\.com\/org\/repo\.git/)

  const oversized = 'HEAD-LINE\n' + 'x'.repeat(20_000) + '\nTAIL-MARKER'
  const bounded = sanitizeCommandOutput(oversized, 4096)
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= 4096)
  assert.match(bounded, /^\.\.\.\[truncated\]\n/)
  assert.match(bounded, /TAIL-MARKER$/)
})

test('server update checks never convert fetch failures into an up-to-date result and redact credentials', async () => {
  setAuditEnabled(false)
  try {
    const { dependencies } = createDependencies({
      fetchError: new Error('network unavailable for https://bot:ghp_secret@github.com/org/repo.git'),
    })
    const response = await handleGetServerUpdate({ ...request, method: 'GET' }, dependencies)
    assert.equal(response.status, 500)
    assert.match(response.error || '', /network unavailable/)
    assert.equal((response.error || '').includes('ghp_secret'), false)
    assert.match(response.error || '', /https:\/\/\*\*\*@github\.com\/org\/repo\.git/)
  } finally {
    setAuditEnabled(true)
  }
})

test('server update rejects non-40-hex remoteCommit hashes before merging', async () => {
  setAuditEnabled(false)
  try {
    const { dependencies, gitCalls, pnpmCalls } = createDependencies({ remoteCommit: '--exec=evil' })
    const response = await handlePostServerUpdate(request, dependencies)
    assert.equal(response.status, 500)
    assert.match(response.error || '', /invalid upstream commit hash/i)
    assert.equal(gitCalls.some(args => args[0] === 'merge'), false)
    assert.deepEqual(pnpmCalls, [])
  } finally {
    setAuditEnabled(true)
  }
})

test('server update reports dirty trees without starting an update', async () => {
  setAuditEnabled(false)
  try {
    const { dependencies, pnpmCalls } = createDependencies({ dirty: true })
    const response = await handleGetServerUpdate({ ...request, method: 'GET' }, dependencies)
    assert.equal(response.status, 200)
    assert.equal(response.data.updateAvailable, true)
    assert.equal(response.data.canUpdate, false)
    assert.match(response.data.reason, /Local changes/)
    assert.deepEqual(pnpmCalls, [])
  } finally {
    setAuditEnabled(true)
  }
})

test('server update refuses a diverged branch before fast-forward merge', async () => {
  setAuditEnabled(false)
  try {
    const { dependencies, gitCalls, pnpmCalls } = createDependencies({ ahead: 1, behind: 2 })
    const check = await handleGetServerUpdate({ ...request, method: 'GET' }, dependencies)
    assert.equal(check.status, 200)
    assert.equal(check.data.updateAvailable, true)
    assert.equal(check.data.canUpdate, false)
    assert.match(check.data.reason, /diverged/)

    const update = await handlePostServerUpdate(request, dependencies)
    assert.equal(update.status, 409)
    assert.match(update.error || '', /diverged/)
    assert.equal(gitCalls.some(args => args[0] === 'merge'), false)
    assert.deepEqual(pnpmCalls, [])
  } finally {
    setAuditEnabled(true)
  }
})

test('server update fast-forwards to validated remoteCommit, installs with frozen lockfile, and verifies', async () => {
  setAuditEnabled(false)
  try {
    const { dependencies, gitCalls, pnpmCalls } = createDependencies()
    const response = await handlePostServerUpdate(request, dependencies)
    assert.equal(response.status, 200)
    assert.equal(response.data.success, true)
    assert.equal(response.data.restartRequired, true)
    assert.deepEqual(pnpmCalls, [['install', '--frozen-lockfile'], ['verify']])
    assert.equal(gitCalls.some(args => args.join(' ') === `merge --ff-only ${COMMIT_B}`), true)
    assert.equal(gitCalls.some(args => args[0] === 'pull'), false)
  } finally {
    setAuditEnabled(true)
  }
})

test('failed post-pull verify stays retryable instead of stranding owner on already up to date', async () => {
  setAuditEnabled(false)
  try {
    const failed = createDependencies({ buildError: new Error('production build failed') })
    const first = await handlePostServerUpdate(request, failed.dependencies)
    assert.equal(first.status, 500)
    assert.match(first.error || '', /production build failed/)
    assert.equal(first.data.repositoryUpdated, true)

    // HEAD is now equal to upstream (behind: 0), yet GET must still allow retry
    const retryCheck = createDependencies({ currentCommit: COMMIT_B, remoteCommit: COMMIT_B, behind: 0 })
    const status = await handleGetServerUpdate({ ...request, method: 'GET' }, retryCheck.dependencies)
    assert.equal(status.status, 200)
    assert.equal(status.data.lastVerifyFailed, true)
    assert.equal(status.data.updateAvailable, true)
    assert.equal(status.data.canUpdate, true)

    // Retrying POST runs pnpm verify without re-merging and clears lastVerifyFailed
    const retryRun = createDependencies({ currentCommit: COMMIT_B, remoteCommit: COMMIT_B, behind: 0 })
    const second = await handlePostServerUpdate(request, retryRun.dependencies)
    assert.equal(second.status, 200)
    assert.equal(second.data.success, true)
    assert.equal(second.data.restartRequired, true)
    assert.equal(retryRun.gitCalls.some(args => args[0] === 'merge'), false)
    assert.deepEqual(retryRun.pnpmCalls, [['verify']])

    const postSuccess = await handleGetServerUpdate({ ...request, method: 'GET' }, retryCheck.dependencies)
    assert.equal(postSuccess.data.lastVerifyFailed, false)
    assert.equal(postSuccess.data.canUpdate, false)
  } finally {
    setAuditEnabled(true)
  }
})

test('failed dependency installation does not report success and retries frozen install before verify', async () => {
  setAuditEnabled(false)
  try {
    const failed = createDependencies({ installError: new Error('dependency installation failed') })
    const response = await handlePostServerUpdate(request, failed.dependencies)
    assert.equal(response.status, 500)
    assert.match(response.error || '', /dependency installation failed/)
    assert.equal(response.data.repositoryUpdated, true)
    assert.deepEqual(failed.pnpmCalls, [['install', '--frozen-lockfile']])

    const retry = createDependencies({ currentCommit: COMMIT_B, remoteCommit: COMMIT_B, behind: 0 })
    const recovered = await handlePostServerUpdate(request, retry.dependencies)
    assert.equal(recovered.status, 200)
    assert.deepEqual(retry.pnpmCalls, [['install', '--frozen-lockfile'], ['verify']])
  } finally {
    setAuditEnabled(true)
  }
})

test('concurrent update, GET check during update, and restart during update are serialized cleanly', async () => {
  setAuditEnabled(false)
  let releaseBuild!: () => void
  let markBuildStarted!: () => void
  const buildStarted = new Promise<void>(resolve => { markBuildStarted = resolve })
  const buildRelease = new Promise<void>(resolve => { releaseBuild = resolve })

  try {
    const { dependencies } = createDependencies({
      waitForBuild: async () => {
        markBuildStarted()
        await buildRelease
      },
    })
    const first = handlePostServerUpdate(request, dependencies)
    await buildStarted

    // Concurrent POST rejected with 409
    const repeated = await handlePostServerUpdate(request, dependencies)
    assert.equal(repeated.status, 409)

    // GET skips git fetch while update is in progress
    const busyCheck = createDependencies()
    const statusDuringUpdate = await handleGetServerUpdate({ ...request, method: 'GET' }, busyCheck.dependencies)
    assert.equal(statusDuringUpdate.status, 200)
    assert.equal(statusDuringUpdate.data.updateInProgress, true)
    assert.equal(statusDuringUpdate.data.canUpdate, false)
    assert.deepEqual(busyCheck.gitCalls, [], 'GET must not run git fetch while an update is in progress')

    // Restart rejected with 409 while update is in progress
    const restartDuringUpdate = await handleRestartServer(request, {
      launcherPidExists: () => true,
      startScriptExists: () => true,
      requestAppRestart: async () => 'ok',
      restartCooldownMs: 25,
    })
    assert.equal(restartDuringUpdate.status, 409)

    releaseBuild()
    assert.equal((await first).status, 200)
  } finally {
    setAuditEnabled(true)
  }
})

test('handleRestartServer enforces mobile, launcher PID, failure reset, and mutual exclusion contracts', async () => {
  setAuditEnabled(false)
  const originalMobile = process.env.METAHUMAN_MOBILE

  try {
    // Mobile rejected
    process.env.METAHUMAN_MOBILE = 'true'
    const mobileRes = await handleRestartServer(request, {
      launcherPidExists: () => true,
      startScriptExists: () => true,
      requestAppRestart: async () => 'ok',
    })
    assert.equal(mobileRes.status, 501)
    delete process.env.METAHUMAN_MOBILE

    // Missing launcher PID rejected with 409 explaining manual restart
    let restartInvocations = 0
    const missingPidRes = await handleRestartServer(request, {
      launcherPidExists: () => false,
      startScriptExists: () => true,
      requestAppRestart: async () => {
        restartInvocations += 1
        return 'ok'
      },
    })
    assert.equal(missingPidRes.status, 409)
    assert.match(missingPidRes.error || '', /restart.*manually/i)
    assert.equal(restartInvocations, 0)

    // Exec/spawn failure resets restartInProgress so retry is possible
    const failedRestart = await handleRestartServer(request, {
      launcherPidExists: () => true,
      startScriptExists: () => true,
      requestAppRestart: async () => {
        throw new Error('launcher pid stale')
      },
    })
    assert.equal(failedRestart.status, 500)
    assert.match(failedRestart.error || '', /launcher pid stale/)

    // Successful restart delegates via requestAppRestart and blocks overlapping restart/update
    let releaseRestart!: () => void
    let markRestartStarted!: () => void
    const restartStarted = new Promise<void>(resolve => { markRestartStarted = resolve })
    const restartRelease = new Promise<void>(resolve => { releaseRestart = resolve })

    const restartDeps: ServerRestartDependencies = {
      launcherPidExists: () => true,
      startScriptExists: () => true,
      requestAppRestart: async () => {
        restartInvocations += 1
        markRestartStarted()
        await restartRelease
        return 'Application restart requested'
      },
      restartCooldownMs: 30,
    }

    const activeRestart = handleRestartServer(request, restartDeps)
    await restartStarted

    const duplicateRestart = await handleRestartServer(request, restartDeps)
    assert.equal(duplicateRestart.status, 409)

    const updateDuringRestart = await handlePostServerUpdate(request, createDependencies().dependencies)
    assert.equal(updateDuringRestart.status, 409)

    releaseRestart()
    const completedRestart = await activeRestart
    assert.equal(completedRestart.status, 200)
    assert.equal(completedRestart.data.success, true)
    assert.equal(restartInvocations, 1)

    // Cooldown expires cleanly
    await new Promise(resolve => setTimeout(resolve, 60))
  } finally {
    if (originalMobile === undefined) delete process.env.METAHUMAN_MOBILE
    else process.env.METAHUMAN_MOBILE = originalMobile
    setAuditEnabled(true)
  }
})
