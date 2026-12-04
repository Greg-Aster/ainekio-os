import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-work-submission-'))
process.env.METAHUMAN_ROOT = root
fs.mkdirSync(path.join(root, 'brain/agents/train-of-thought'), { recursive: true })
fs.writeFileSync(path.join(root, 'brain/agents/train-of-thought/index.ts'), 'export {};\n')
after(() => fs.rmSync(root, { recursive: true, force: true }))

const {
  buildAgentFollowOnTaskInput,
  buildDesireAgentTaskInput,
  buildMemoryIndexRefreshTaskInput,
  submitCoordinatorWork,
} = await import('./work-submission.js')
const { UnifiedQueueManager } = await import('./unified-queue-manager.js')

test('Agent follow-on submission builds one coordinator-owned finite task contract', () => {
  const seed = 'Original cause. ' + 'x'.repeat(12_100) + ' Full final evidence. 🤖'
  assert.deepEqual(buildAgentFollowOnTaskInput({
    agentId: 'train-of-thought',
    username: 'test-user',
    seed,
    sourceAgent: 'reflector',
    executionId: 'reflector:test-user:execution-1',
    idempotencyKey: 'agent-follow-on:reflector:train-of-thought:execution-1',
  }), {
    type: 'generic',
    handler: 'agent.train-of-thought',
    resource: 'local-llm',
    source: 'autonomy',
    username: 'test-user',
    priority: 'low',
    input: {
      agentId: 'train-of-thought',
      seed,
      sourceAgent: 'reflector',
      executionId: 'reflector:test-user:execution-1',
      triggeredBy: 'agent-follow-on',
      args: [],
    },
    parentTaskId: undefined,
    correlationId: undefined,
    idempotencyKey: 'agent-follow-on:reflector:train-of-thought:execution-1',
    maxAttempts: 2,
    metadata: {
      producer: 'reflector',
      followOnAgent: 'train-of-thought',
      sourceExecutionId: 'reflector:test-user:execution-1',
    },
  })
})

test('Agent follow-on submission rejects unsupported targets and invalid identity', () => {
  const base = {
    agentId: 'train-of-thought',
    username: 'test-user',
    seed: 'Seed.',
    sourceAgent: 'reflector',
    executionId: 'execution-1',
    idempotencyKey: 'follow-on-1',
  }
  assert.throws(
    () => buildAgentFollowOnTaskInput({ ...base, agentId: 'missing-agent' }),
    /No maintained executable/,
  )
  assert.throws(
    () => buildAgentFollowOnTaskInput({ ...base, sourceAgent: 'Not Valid' }),
    /sourceAgent must be kebab-case/,
  )
})

test('Memory index reconciliation builds one profile-scoped coordinator task', () => {
  assert.deepEqual(buildMemoryIndexRefreshTaskInput({
    username: 'profile-one',
    source: 'system',
    maxAgeHours: 24,
    metadata: { producer: 'memory-router', reason: 'MEMORY_INDEX_UNAVAILABLE' },
  }), {
    type: 'index_build',
    handler: 'vector.index-build',
    resource: 'vector-index',
    source: 'system',
    username: 'profile-one',
    priority: 'normal',
    input: {
      force: false,
      maxAgeHours: 24,
      triggeredBy: 'memory-router',
    },
    idempotencyKey: 'vector-index-refresh:normal',
    maxAttempts: 2,
    metadata: {
      producer: 'memory-router',
      reason: 'MEMORY_INDEX_UNAVAILABLE',
    },
  })
})

test('Memory index reconciliation rejects invalid profile identity and limits', () => {
  assert.throws(
    () => buildMemoryIndexRefreshTaskInput({ username: '../profile', source: 'system' }),
    /valid profile username/,
  )
  assert.throws(
    () => buildMemoryIndexRefreshTaskInput({ username: 'profile', source: 'system', maxAgeHours: -1 }),
    /non-negative number/,
  )
})

test('Desire Agent planning builds one targeted coordinator-owned task', () => {
  assert.deepEqual(buildDesireAgentTaskInput({
    operation: 'plan',
    username: 'profile-one',
    desireId: 'desire-123-abc',
    source: 'user',
    metadata: { producer: 'agency-api' },
  }), {
    type: 'generic',
    handler: 'agent.desire-planner',
    resource: 'remote-llm',
    source: 'user',
    username: 'profile-one',
    priority: 'high',
    input: {
      agentId: 'desire-planner',
      args: ['--desire-id', 'desire-123-abc'],
      triggeredBy: 'desire-agent',
    },
    parentTaskId: undefined,
    correlationId: undefined,
    idempotencyKey: 'desire-agent:plan:desire-123-abc',
    maxAttempts: 2,
    metadata: {
      producer: 'desire-agent',
      monitorAgentId: 'desire-agent',
      desireAgentOperation: 'plan',
      requestedBy: 'agency-api',
    },
  })
})

test('Desire Agent rejects invalid profile, desire identity, and untargeted check-ins', () => {
  assert.throws(
    () => buildDesireAgentTaskInput({ operation: 'plan', username: '../profile', desireId: 'desire-1', source: 'user' }),
    /valid profile username/,
  )
  assert.throws(
    () => buildDesireAgentTaskInput({ operation: 'execute', username: 'profile', desireId: '../desire-1', source: 'user' }),
    /valid desire ID/,
  )
  assert.throws(
    () => buildDesireAgentTaskInput({ operation: 'checkin', username: 'profile', source: 'user' }),
    /check-in requires a desire ID/,
  )
})

test('Desire Agent owns execution, review, and check-in attribution', () => {
  for (const [operation, handler, type] of [
    ['execute', 'agency.desire-execute', 'desire_execute'],
    ['review', 'agency.desire-outcome-review', 'desire_review'],
    ['checkin', 'agency.desire-checkin', 'desire_checkin'],
  ] as const) {
    const task = buildDesireAgentTaskInput({
      operation,
      username: 'profile-one',
      desireId: 'desire-123-abc',
      source: 'user',
      metadata: { producer: 'agency-api' },
    })
    assert.equal(task.handler, handler)
    assert.equal(task.type, type)
    assert.equal(task.input.triggeredBy, 'desire-agent')
    assert.equal(task.metadata?.producer, 'desire-agent')
    assert.equal(task.metadata?.monitorAgentId, 'desire-agent')
    assert.equal(task.metadata?.requestedBy, 'agency-api')
  }
})

test('Work Coordinator rejects Desire lifecycle bypasses', () => {
  const queue = new UnifiedQueueManager()
  assert.throws(() => queue.enqueue({
    type: 'desire_execute',
    handler: 'agency.desire-execute',
    source: 'system',
    username: 'profile-one',
    input: { desireId: 'desire-123-abc' },
  }), /must be admitted by the Desire Agent/)
  assert.throws(() => queue.enqueue({
    type: 'desire_generate',
    handler: 'agent.desire-generator',
    source: 'system',
    username: 'profile-one',
    input: { agentId: 'desire-generator' },
  }), /public Desire Agent/)
  assert.throws(() => queue.enqueue({
    type: 'desire_generate',
    handler: 'custom.desire-generator',
    source: 'system',
    username: 'profile-one',
    input: { agentId: 'desire-agent' },
  }), /must be admitted by the Desire Agent/)
  assert.throws(() => queue.enqueue({
    type: 'generic',
    handler: 'agent.desire-agent',
    source: 'system',
    username: 'profile-one',
    input: { agentId: 'desire-agent' },
  }), /must be admitted by the Desire Agent/)
})

test('submitCoordinatorWork surfaces clean HTTP error on non-JSON startup responses and parses valid task JSON', async () => {
  const tokenFile = path.join(root, 'logs/run/queue/service-token')
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true })
  fs.writeFileSync(tokenFile, 'fixture-service-token\n')

  const originalFetch = globalThis.fetch
  let nextResponse!: () => Response
  globalThis.fetch = async () => nextResponse()
  try {
    const input = { type: 'generic' as const, handler: 'workflow.robot-autonomy-controller', source: 'autonomy' as const, username: 'owner', input: {} }

    nextResponse = () => new Response('<title>Middleware Error</title>', { status: 503, headers: { 'content-type': 'text/html' } })
    await assert.rejects(
      () => submitCoordinatorWork(input),
      (error: unknown) => error instanceof Error && !(error instanceof SyntaxError) && error.message === 'Coordinator submission failed (503)',
    )

    nextResponse = () => new Response('<title>Middleware Ready</title>', { status: 200, headers: { 'content-type': 'text/html' } })
    await assert.rejects(
      () => submitCoordinatorWork(input),
      (error: unknown) => error instanceof Error && !(error instanceof SyntaxError) && error.message === 'Coordinator submission failed (200)',
    )

    nextResponse = () => new Response(JSON.stringify({ error: 'Coordinator busy' }), { status: 429, headers: { 'content-type': 'application/json' } })
    await assert.rejects(() => submitCoordinatorWork(input), /Coordinator busy/)

    const expectedTask = { id: 'task-1', ...input, state: 'queued', createdAt: new Date().toISOString(), attempt: 0 }
    let capturedInit: RequestInit | undefined
    nextResponse = () => new Response(JSON.stringify({ task: expectedTask }), { status: 200, headers: { 'content-type': 'application/json' } })
    globalThis.fetch = async (_url, init) => {
      capturedInit = init
      return nextResponse()
    }
    const admitted = await submitCoordinatorWork(input)
    assert.deepEqual(admitted, expectedTask)
    assert.equal(capturedInit?.redirect, 'error', 'Coordinator service token requests must forbid HTTP redirects')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('getWorkCoordinatorUrl restricts URL to http:// loopback origins and validates PORT integer bounds', async () => {
  const { getWorkCoordinatorUrl } = await import('./work-coordinator-ownership.js')
  const prevUrl = process.env.MH_WORK_COORDINATOR_URL
  const prevPort = process.env.PORT
  try {
    delete process.env.MH_WORK_COORDINATOR_URL
    process.env.PORT = '4321'
    assert.equal(getWorkCoordinatorUrl(), 'http://127.0.0.1:4321')

    for (const badPort of ['4321@attacker.com', '0', '65536', '-1', '04321', 'abc']) {
      process.env.PORT = badPort
      assert.throws(() => getWorkCoordinatorUrl(), /Invalid work coordinator PORT/, `PORT=${badPort} must be rejected`)
    }

    process.env.PORT = '4321'
    for (const goodUrl of [
      ['http://127.0.0.1:4321', 'http://127.0.0.1:4321'],
      ['http://localhost:8080/', 'http://localhost:8080'],
      ['http://[::1]:4321', 'http://[::1]:4321'],
    ] as const) {
      process.env.MH_WORK_COORDINATOR_URL = goodUrl[0]
      assert.equal(getWorkCoordinatorUrl(), goodUrl[1])
    }

    for (const badUrl of [
      'https://127.0.0.1:4321',
      'http://attacker.example:4321',
      'http://127.0.0.1@attacker.example:4321',
      'http://user:pass@127.0.0.1:4321',
      'http://127.0.0.1:4321/api',
      'http://127.0.0.1:4321/?x=1',
      'http://127.0.0.1:4321/#frag',
      'not-a-url',
    ]) {
      process.env.MH_WORK_COORDINATOR_URL = badUrl
      assert.throws(() => getWorkCoordinatorUrl(), /MH_WORK_COORDINATOR_URL/, `URL=${badUrl} must be rejected`)
    }
  } finally {
    if (prevUrl === undefined) delete process.env.MH_WORK_COORDINATOR_URL
    else process.env.MH_WORK_COORDINATOR_URL = prevUrl
    if (prevPort === undefined) delete process.env.PORT
    else process.env.PORT = prevPort
  }
})

test('claimWorkCoordinatorOwnership rotates service token per boot with 0o700 dir, 0o600 file, and rejects symlinks', async () => {
  const { spawnSync } = await import('node:child_process')
  const bootRoot = fs.mkdtempSync(path.join(root, 'boot-token-'))
  const tokenDir = path.join(bootRoot, 'logs', 'run', 'queue')
  const tokenFile = path.join(tokenDir, 'service-token')
  const ownershipUrl = JSON.stringify(new URL('./work-coordinator-ownership.ts', import.meta.url).href)
  try {
    fs.mkdirSync(tokenDir, { recursive: true, mode: 0o755 })
    fs.writeFileSync(tokenFile, 'stale-preexisting-token\n', { mode: 0o644 })

    const runBoot = () => spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { claimWorkCoordinatorOwnership, authorizeWorkSubmission, getWorkCoordinatorToken } from ${ownershipUrl};
      claimWorkCoordinatorOwnership();
      const token = getWorkCoordinatorToken();
      console.log('BOOT:' + JSON.stringify({
        token,
        acceptsFresh: authorizeWorkSubmission('Bearer ' + token),
        acceptsStale: authorizeWorkSubmission('Bearer stale-preexisting-token'),
      }));
    `], { env: { ...process.env, METAHUMAN_ROOT: bootRoot }, encoding: 'utf8' })

    const first = runBoot()
    assert.equal(first.status, 0, first.stderr)
    const firstResult = JSON.parse(first.stdout.split('BOOT:')[1]!.trim())
    assert.match(firstResult.token, /^[0-9a-f]{64}$/)
    assert.equal(firstResult.acceptsFresh, true)
    assert.equal(firstResult.acceptsStale, false)
    assert.equal(fs.lstatSync(tokenDir).mode & 0o777, 0o700)
    assert.equal(fs.lstatSync(tokenFile).mode & 0o777, 0o600)

    const second = runBoot()
    assert.equal(second.status, 0, second.stderr)
    const secondResult = JSON.parse(second.stdout.split('BOOT:')[1]!.trim())
    assert.match(secondResult.token, /^[0-9a-f]{64}$/)
    assert.notEqual(secondResult.token, firstResult.token, 'Each coordinator boot must rotate to a fresh service token')

    // Symlink at token path must be rejected
    fs.rmSync(tokenFile, { force: true })
    const victim = path.join(bootRoot, 'victim.txt')
    fs.writeFileSync(victim, 'untouched')
    fs.symlinkSync(victim, tokenFile)
    const symlinkAttempt = runBoot()
    assert.notEqual(symlinkAttempt.status, 0, 'Symlink at service-token path must fail closed')
    assert.equal(fs.readFileSync(victim, 'utf8'), 'untouched')
  } finally {
    fs.rmSync(bootRoot, { recursive: true, force: true })
  }
})

test('buildAgentFollowOnTaskInput rejects persistent service agents', () => {
  assert.throws(
    () => buildAgentFollowOnTaskInput({
      agentId: 'environment-bridge',
      username: 'test-user',
      seed: 'Seed.',
      sourceAgent: 'reflector',
      executionId: 'execution-1',
      idempotencyKey: 'follow-on-svc',
    }),
    /No maintained executable/,
  )
})
