import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'

const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-profile-sync-agent-'))
process.env.METAHUMAN_ROOT = isolatedRoot

const {
  SyncValidationError,
  createUser,
  getProfilePaths,
  getUserContext,
  saveProfileSyncConfig,
  setAuditEnabled,
} = await import('@metahuman/core')
import type { CaptureResult, ProfileImportResult, ProfileSyncBundle } from '@metahuman/core'
const {
  authenticateWithServer,
  fetchCredentials,
  fetchProfileBundle,
  fetchMemories,
  PROFILE_SYNC_REQUEST_TIMEOUT_MS,
  parseSyncOptions,
  run,
  syncUserProfile,
} = await import('./core.js')
import type { ProfileSyncDependencies, SyncProgress } from './core.js'

setAuditEnabled(false)
const ownerUser = createUser('alice', 'alice-secret', 'owner')
createUser('bob', 'bob-secret', 'standard')
const guestUser = createUser('guest', '', 'guest')
after(() => {
  fs.rmSync(isolatedRoot, { recursive: true, force: true })
})

const NOW = new Date('2026-08-29T12:00:00.000Z')
const CONFIG = {
  serverUrl: 'https://sync.example.test',
  username: 'alice',
  password: 'secret',
  lastMemorySyncAt: '2026-08-20T00:00:00.000Z',
}
const BUNDLE: ProfileSyncBundle = {
  version: '1.0.0',
  exportedAt: NOW.toISOString(),
  username: 'alice',
  files: [{ path: 'persona/core.json', content: '{}' }],
}
const PROFILE_RESULT: ProfileImportResult = {
  success: true,
  imported: 1,
  skipped: 0,
  failed: 0,
  outcomes: [{ path: 'persona/core.json', status: 'imported', bytes: 2 }],
  errors: [],
}

function captureResult(eventId: string, deduplicated = false): CaptureResult {
  return {
    eventId,
    filePath: deduplicated ? '' : `/memory/${eventId}.json`,
    encrypted: false,
    timestamp: NOW.toISOString(),
    eventType: 'observation',
    bytesWritten: deduplicated ? 0 : 10,
    deduplicated,
  }
}

function dependencies(overrides: Partial<ProfileSyncDependencies> = {}): ProfileSyncDependencies {
  return {
    loadConfig: async () => CONFIG,
    authenticate: async () => ({ success: true, sessionId: 'session' }),
    fetchBundle: async () => ({ success: true, bundle: BUNDLE }),
    importBundle: async () => PROFILE_RESULT,
    fetchCredentials: async () => ({ status: 'unavailable' }),
    applyCredentials: async () => ({ success: true, saved: [], errors: [] }),
    fetchMemories: async () => ({
      success: true,
      memories: [{ id: 'remote-1', timestamp: NOW.toISOString(), content: 'Remote memory', type: 'observation' }],
      hasMore: false,
      total: 1,
    }),
    captureMemory: () => captureResult('local-1'),
    updateCheckpoint: async () => {},
    now: () => NOW,
    ...overrides,
  }
}

test('profile-sync options reject obsolete, conflicting, unknown, and invalid values', () => {
  assert.deepEqual(parseSyncOptions(['--profile-only', '--skip-config', '--days=30']), {
    memoriesOnly: false,
    profileOnly: true,
    fullSync: false,
    skipConfig: true,
    skipPersona: false,
    days: 30,
  })
  assert.throws(() => parseSyncOptions(['--pull-only']), /Unknown profile-sync option/)
  assert.throws(() => parseSyncOptions(['--all-users']), /Unknown profile-sync option/)
  assert.throws(() => parseSyncOptions(['--days=0']), /positive integer/)
  assert.throws(() => parseSyncOptions(['--days=NaN']), /positive integer/)
  assert.throws(() => parseSyncOptions(['--memories-only', '--profile-only']), /mutually exclusive/)
})

test('successful sync returns explicit outcomes and advances both checkpoints after completion', async () => {
  const checkpoints: Array<[string, string, string | undefined]> = []
  const result = await syncUserProfile('alice', {}, undefined, dependencies({
    updateCheckpoint: async (...args) => { checkpoints.push(args.slice(0, 3) as [string, string, string | undefined]) },
  }))
  assert.equal(result.success, true)
  assert.equal(result.profileFiles, 1)
  assert.equal(result.memoriesImported, 1)
  assert.equal(result.memoriesDeduplicated, 0)
  assert.deepEqual(result.memories.map(outcome => outcome.status), ['imported'])
  assert.deepEqual(checkpoints, [['alice', NOW.toISOString(), NOW.toISOString()]])
})

test('failed memory pages are terminal and never advance the sync cursor', async () => {
  let checkpoints = 0
  const result = await syncUserProfile('alice', { memoriesOnly: true }, undefined, dependencies({
    fetchMemories: async () => ({ success: false, error: 'remote unavailable' }),
    updateCheckpoint: async () => { checkpoints++ },
  }))
  assert.equal(result.success, false)
  assert.match(result.errors[0], /remote unavailable/)
  assert.equal(checkpoints, 0)
})

test('bounded day-range pulls do not replace the complete incremental memory cursor', async () => {
  let memoryCheckpoint: string | undefined = 'not-called'
  const result = await syncUserProfile('alice', { memoriesOnly: true, days: 7 }, undefined, dependencies({
    updateCheckpoint: async (_username, _completedAt, memoryCompletedAt) => { memoryCheckpoint = memoryCompletedAt },
  }))
  assert.equal(result.success, true)
  assert.equal(memoryCheckpoint, undefined)
})

test('partial profile and credential writes fail the job rather than publishing success', async () => {
  let checkpoints = 0
  const result = await syncUserProfile('alice', { profileOnly: true }, undefined, dependencies({
    importBundle: async () => ({
      success: false,
      imported: 1,
      skipped: 0,
      failed: 1,
      outcomes: [
        { path: 'persona/core.json', status: 'imported', bytes: 2 },
        { path: 'etc/models.json', status: 'failed', bytes: 2, error: 'disk full' },
      ],
      errors: ['etc/models.json: disk full'],
    }),
    fetchCredentials: async () => ({ status: 'available', credentials: { remote: { provider: 'runpod', serverUrl: 'x', model: 'm' } } }),
    applyCredentials: async () => ({ success: false, saved: [], errors: ['remote: read-only'] }),
    updateCheckpoint: async () => { checkpoints++ },
  }))
  assert.equal(result.success, false)
  assert.equal(result.profileFiles, 1)
  assert.deepEqual(result.errors, ['etc/models.json: disk full', 'remote: read-only'])
  assert.equal(checkpoints, 0)
})

test('repeated invocation uses stable memory identity and reports deduplication', async () => {
  const seen = new Set<string>()
  const deps = dependencies({
    captureMemory: (_content, options) => {
      const key = options.idempotencyKey || ''
      const duplicate = seen.has(key)
      seen.add(key)
      return captureResult('stable-local-id', duplicate)
    },
  })
  const first = await syncUserProfile('alice', { memoriesOnly: true }, undefined, deps)
  const second = await syncUserProfile('alice', { memoriesOnly: true }, undefined, deps)
  assert.equal(first.memoriesImported, 1)
  assert.equal(second.memoriesImported, 0)
  assert.equal(second.memoriesDeduplicated, 1)
  assert.equal(first.success, true)
  assert.equal(second.success, true)
})

test('malformed memories and empty non-terminal pages fail explicitly', async () => {
  const malformed = await syncUserProfile('alice', { memoriesOnly: true }, undefined, dependencies({
    fetchMemories: async () => ({ success: true, memories: [{ id: 'bad', timestamp: 'never', content: 'x' } as any], hasMore: false }),
  }))
  assert.equal(malformed.success, false)
  assert.match(malformed.errors[0], /invalid timestamp/)

  const pagination = await syncUserProfile('alice', { memoriesOnly: true }, undefined, dependencies({
    fetchMemories: async () => ({ success: true, memories: [], hasMore: true }),
  }))
  assert.equal(pagination.success, false)
  assert.match(pagination.errors[0], /empty non-terminal page/)
})

test('an already-aborted execution performs no remote or persistence work', async () => {
  const controller = new AbortController()
  controller.abort()
  let calls = 0
  await assert.rejects(
    syncUserProfile('alice', { signal: controller.signal }, undefined, dependencies({
      loadConfig: async () => { calls++; return CONFIG },
    })),
    /cancelled/,
  )
  assert.equal(calls, 0)
})

test('cancellation after a remote response prevents the next local write and checkpoint', async () => {
  for (const phase of ['authenticate', 'bundle', 'credentials', 'memories'] as const) {
    const controller = new AbortController()
    const calls: string[] = []
    const deps = dependencies({
      authenticate: async () => {
        if (phase === 'authenticate') controller.abort()
        return { success: true, sessionId: 'session' }
      },
      fetchBundle: async () => {
        if (phase === 'bundle') controller.abort()
        return { success: true, bundle: BUNDLE }
      },
      importBundle: async () => { calls.push('profile'); return PROFILE_RESULT },
      fetchCredentials: async () => {
        if (phase === 'credentials') controller.abort()
        return { status: 'available', credentials: {} }
      },
      applyCredentials: async () => { calls.push('credentials'); return { success: true, saved: [], errors: [] } },
      fetchMemories: async () => {
        controller.abort()
        return { success: true, memories: [{ id: 'remote', timestamp: NOW.toISOString(), content: 'test', type: 'observation' }], hasMore: false }
      },
      captureMemory: () => { calls.push('memory'); return captureResult('local') },
      updateCheckpoint: async () => { calls.push('checkpoint') },
    })
    await assert.rejects(syncUserProfile('alice', { signal: controller.signal }, undefined, deps), /cancelled/)
    assert.deepEqual(calls, phase === 'authenticate' || phase === 'bundle' ? []
      : phase === 'credentials' ? ['profile'] : ['profile', 'credentials'])
  }
})

test('a cancelled profile-only import cannot publish a completed checkpoint', async () => {
  const controller = new AbortController()
  let checkpoints = 0
  await assert.rejects(syncUserProfile('alice', { profileOnly: true, skipConfig: true, signal: controller.signal }, undefined, dependencies({
    importBundle: async () => { controller.abort(); return PROFILE_RESULT },
    updateCheckpoint: async () => { checkpoints++ },
  })), /cancelled/)
  assert.equal(checkpoints, 0)
})

test('request cancellation and timeout remain active until the response body is read', async t => {
  for (const mode of ['cancel', 'timeout'] as const) {
    await t.test(mode, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      const controller = new AbortController()
      let bodyStarted!: () => void
      const reading = new Promise<void>(resolve => { bodyStarted = resolve })
      let requestSignal: AbortSignal | undefined
      let finishBody!: (value: typeof BUNDLE) => void
      t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
        requestSignal = init.signal as AbortSignal
        return {
          ok: true,
          json: () => new Promise((resolve, reject) => {
            finishBody = resolve
            requestSignal!.addEventListener('abort', () => reject(requestSignal!.reason), { once: true })
            bodyStarted()
          }),
        }
      })
      const pending = fetchProfileBundle(CONFIG.serverUrl, 'alice', 'secret', controller.signal)
      await reading
      if (mode === 'cancel') controller.abort(new DOMException('Test cancelled', 'AbortError'))
      else t.mock.timers.tick(PROFILE_SYNC_REQUEST_TIMEOUT_MS + 1)
      const wasAborted = requestSignal?.aborted
      // Settle the baseline implementation too, so a broken timeout cannot hang this test.
      if (!wasAborted) finishBody(BUNDLE)
      const result = await pending
      assert.equal(wasAborted, true)
      assert.equal(result.success, false)
      assert.match(result.error || '', mode === 'cancel' ? /cancelled/ : /timed out/)
    })
  }
})

test('remote pagination must explicitly declare completion and respect the requested limit', async t => {
  const memory = { id: 'remote', timestamp: NOW.toISOString(), content: 'test', type: 'observation' }
  for (const page of [
    { memories: [] },
    { memories: [], hasMore: 'false' },
    { memories: [memory, memory], hasMore: false },
  ]) {
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(page)))
    const result = await fetchMemories(CONFIG.serverUrl, 'alice', 'secret', { offset: 0, limit: 1 })
    assert.equal(result.success, false)
    assert.match(result.error || '', /invalid page/)
    t.mock.restoreAll()
  }
})

test('standard users skip credentials sync and never create remote sessions while syncing profile and memories', async () => {
  let authCalls = 0
  let fetchCredCalls = 0
  let applyCredCalls = 0
  const result = await syncUserProfile('bob', {}, undefined, dependencies({
    loadConfig: async () => ({ ...CONFIG, username: 'bob' }),
    authenticate: async () => { authCalls++; return { success: true, sessionId: 'unused' } },
    fetchBundle: async () => ({ success: true, bundle: { ...BUNDLE, username: 'bob' } }),
    fetchCredentials: async () => { fetchCredCalls++; return { status: 'available', credentials: {} } },
    applyCredentials: async () => { applyCredCalls++; return { success: true, saved: ['remote'], errors: [] } },
  }))
  assert.equal(result.success, true)
  assert.equal(result.profileFiles, 1)
  assert.equal(result.memoriesImported, 1)
  assert.equal(result.credentialsSynced, false)
  assert.equal(authCalls, 0)
  assert.equal(fetchCredCalls, 0)
  assert.equal(applyCredCalls, 0)
})

test('memories-only and skip-config syncs do not call /api/auth/login or leak remote sessions', async () => {
  for (const options of [{ memoriesOnly: true }, { skipConfig: true }, { profileOnly: true, skipConfig: true }]) {
    let authCalls = 0
    let fetchCredCalls = 0
    const result = await syncUserProfile('alice', options, undefined, dependencies({
      authenticate: async () => { authCalls++; return { success: true, sessionId: 'leaked' } },
      fetchCredentials: async () => { fetchCredCalls++; return { status: 'unavailable' } },
    }))
    assert.equal(result.success, true)
    assert.equal(authCalls, 0)
    assert.equal(fetchCredCalls, 0)
  }
})

test('authenticateWithServer verifies the returned remote username', async t => {
  for (const payload of [
    { success: true, sessionId: 'sess-1', user: { username: 'eve' } },
    { success: true, sessionId: 'sess-1' },
  ]) {
    t.mock.method(globalThis, 'fetch', async () => Response.json(payload))
    const result = await authenticateWithServer(CONFIG.serverUrl, 'alice', 'secret')
    assert.equal(result.success, false)
    assert.match(result.error || '', /requested profile identity/)
    t.mock.restoreAll()
  }

  t.mock.method(globalThis, 'fetch', async () => Response.json({
    success: true,
    sessionId: 'sess-ok',
    user: { username: 'alice', role: 'owner' },
  }))
  const ok = await authenticateWithServer(CONFIG.serverUrl, 'alice', 'secret')
  assert.deepEqual(ok, { success: true, sessionId: 'sess-ok' })
})

test('outbound profile-sync requests block HTTP 307/308 redirects so credentials and cookies are never replayed', async t => {
  let redirectedHits = 0
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect-sink') {
      redirectedHits++
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true }))
      return
    }
    res.writeHead(307, { Location: '/redirect-sink' })
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`

  const auth = await authenticateWithServer(baseUrl, 'alice', 'secret')
  const bundle = await fetchProfileBundle(baseUrl, 'alice', 'secret')
  const creds = await fetchCredentials(baseUrl, 'session-token')
  const memories = await fetchMemories(baseUrl, 'alice', 'secret', { offset: 0, limit: 10 })

  assert.equal(auth.success, false)
  assert.equal(bundle.success, false)
  assert.equal(creds.status, 'failed')
  assert.equal(memories.success, false)
  assert.equal(redirectedHits, 0)
})

test('thrown applyCredentials validation errors are captured structurally while memory sync still proceeds', async () => {
  let checkpoints = 0
  const phases: SyncProgress['phase'][] = []
  const result = await syncUserProfile('alice', {}, progress => { phases.push(progress.phase) }, dependencies({
    fetchCredentials: async () => ({
      status: 'available',
      credentials: { remote: { provider: 'server', serverUrl: 'http://169.254.169.254', model: 'm' } },
    }),
    applyCredentials: async () => { throw new SyncValidationError('Sync server URL targets a disallowed host address') },
    updateCheckpoint: async () => { checkpoints++ },
  }))
  assert.equal(result.success, false)
  assert.equal(result.profileFiles, 1)
  assert.equal(result.memoriesImported, 1)
  assert.match(result.errors.join('; '), /disallowed host address/)
  assert.equal(phases.at(-1), 'error')
  assert.equal(checkpoints, 0)
})

test('mobile run() and syncUserProfile() establish withUserContext for real memory capture and reject guest or unknown users', async t => {
  assert.equal(getUserContext(), undefined)

  // Missing and guest users are rejected cleanly
  await assert.rejects(syncUserProfile('unknown-user', { memoriesOnly: true }, undefined, dependencies()), /does not exist/)
  await assert.rejects(syncUserProfile('guest', { memoriesOnly: true }, undefined, dependencies()), /Guest users cannot run Profile Sync/)

  const guestRun = await run({ username: guestUser.username, userId: guestUser.id, dataDir: isolatedRoot }, { args: ['--memories-only'] })
  assert.equal(guestRun.success, false)
  assert.match(guestRun.error || '', /Guest users cannot run Profile Sync/)

  const unknownRun = await run({ username: 'nobody', userId: 'none', dataDir: isolatedRoot }, { args: ['--memories-only'] })
  assert.equal(unknownRun.success, false)
  assert.match(unknownRun.error || '', /does not exist/)

  // Real end-to-end memory sync through run() without an outer withUserContext
  const alicePaths = getProfilePaths('alice')
  fs.mkdirSync(alicePaths.etc, { recursive: true })
  fs.mkdirSync(alicePaths.episodic, { recursive: true })
  let loginCalls = 0
  const server = http.createServer(async (req, res) => {
    if (req.url === '/api/auth/login') {
      loginCalls++
      res.writeHead(500)
      res.end()
      return
    }
    if (req.url === '/api/profile-sync/memories') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        memories: [{
          id: 'mobile-mem-1',
          timestamp: NOW.toISOString(),
          content: 'Synced from desktop without outer context',
          type: 'observation',
        }],
        hasMore: false,
        total: 1,
      }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const serverUrl = `http://127.0.0.1:${(server.address() as any).port}`
  await saveProfileSyncConfig('alice', { serverUrl, username: 'alice', password: 'remote-password' })

  const first = await run(
    { username: ownerUser.username, userId: ownerUser.id, dataDir: isolatedRoot },
    { args: ['--memories-only', '--full'] },
  )
  assert.equal(first.success, true, first.error)
  assert.equal((first.data as any).memoriesImported, 1)
  assert.equal(loginCalls, 0)
  assert.equal(getUserContext(), undefined)

  // Second run deduplicates against the persisted memory under alice's user context
  const second = await run(
    { username: ownerUser.username, userId: ownerUser.id, dataDir: isolatedRoot },
    { args: ['--memories-only', '--full'] },
  )
  assert.equal(second.success, true, second.error)
  assert.equal((second.data as any).memoriesImported, 0)
  assert.equal((second.data as any).memoriesDeduplicated, 1)
})

test('CLI rejects guest targets and aborts in-flight sync on SIGTERM', async t => {
  const cliPath = fileURLToPath(new URL('./cli.ts', import.meta.url))

  const guestExit = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', cliPath, '--user=guest', '--memories-only'], {
      env: { ...process.env, METAHUMAN_ROOT: isolatedRoot },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stderr }))
  })
  assert.equal(guestExit.code, 1)
  assert.match(guestExit.stderr, /Guest users cannot run Profile Sync/)

  // Verify SIGTERM cancels an in-flight request cleanly
  let requestArrived!: () => void
  const arrived = new Promise<void>(resolve => { requestArrived = resolve })
  const server = http.createServer((_req, _res) => {
    requestArrived()
    // Keep open until client aborts on SIGTERM
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const serverUrl = `http://127.0.0.1:${(server.address() as any).port}`
  await saveProfileSyncConfig('alice', { serverUrl, username: 'alice', password: 'remote-password' })

  const child = spawn(process.execPath, ['--import', 'tsx', cliPath, '--user=alice', '--memories-only'], {
    env: { ...process.env, METAHUMAN_ROOT: isolatedRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ code, signal }))
  })
  await arrived
  child.kill('SIGTERM')
  const outcome = await exited
  assert.equal(outcome.signal, null)
  assert.equal(outcome.code, 1)
  assert.match(stderr, /cancelled by SIGTERM|Profile sync cancelled/i)
})
