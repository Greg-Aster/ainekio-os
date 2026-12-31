import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { after, test } from 'node:test'
import { once } from 'node:events'

const originalRoot = process.env.METAHUMAN_ROOT
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-training-process-'))
process.env.METAHUMAN_ROOT = testRoot

const {
  listTrainingProcesses,
  readTrainingHistory,
  readTrainingHistoryForUser,
  readTrainingLogForUser,
  readTrainingOperations,
  releaseTrainingProcess,
  stopTrainingProcesses,
  trackTrainingProcess,
  finalizeTrainingProcess,
} = await import('./training-process.js')

after(() => {
  stopTrainingProcesses(undefined, { allowAll: true })
  fs.rmSync(testRoot, { recursive: true, force: true })
  if (originalRoot === undefined) delete process.env.METAHUMAN_ROOT
  else process.env.METAHUMAN_ROOT = originalRoot
})

function startOwnedProcess(name: string): ChildProcess {
  return spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)', `${name}.ts`],
    { detached: true, stdio: 'ignore' },
  )
}

async function waitForExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return

  let timeout: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      once(child, 'exit'),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Timed out waiting for training process to stop')), 2_000)
      }),
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

test('tracks, identifies, and stops an owned detached training process with procStartTime identity', async () => {
  const child = startOwnedProcess('full-cycle')
  await once(child, 'spawn')
  assert.ok(child.pid)

  try {
    trackTrainingProcess('full-cycle', child.pid, { username: 'owner' })
    const listed = listTrainingProcesses()
    assert.equal(listed.length, 1)
    assert.equal(listed[0]?.name, 'full-cycle')
    assert.equal(listed[0]?.pid, child.pid)
    assert.ok(listed[0]?.procStartTime, 'Linux /proc/<pid>/stat starttime must be recorded')

    releaseTrainingProcess('full-cycle', child.pid + 1)
    assert.equal(listTrainingProcesses().length, 1)

    const exit = waitForExit(child)
    const stopped = stopTrainingProcesses('owner')
    assert.equal(stopped.length, 1)
    assert.equal(stopped[0]?.pid, child.pid)
    await exit
    assert.deepEqual(listTrainingProcesses(), [])
  } finally {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {}
  }
})

test('stopTrainingProcesses refuses empty or blank username unless allowAll is explicitly requested', async () => {
  const child = startOwnedProcess('full-cycle')
  await once(child, 'spawn')
  assert.ok(child.pid)
  try {
    trackTrainingProcess('full-cycle', child.pid, { username: 'alice' })
    assert.throws(() => stopTrainingProcesses(), /Username is required/)
    assert.throws(() => stopTrainingProcesses(''), /Username is required/)
    assert.throws(() => stopTrainingProcesses('   '), /Username is required/)
    assert.equal(listTrainingProcesses().length, 1)

    const exit = waitForExit(child)
    assert.equal(stopTrainingProcesses(undefined, { allowAll: true }).length, 1)
    await exit
    assert.deepEqual(listTrainingProcesses(), [])
  } finally {
    try { process.kill(-child.pid, 'SIGKILL') } catch {}
  }
})

test('PID reuse with mismatched procStartTime is not signalled and is cleaned up safely', async () => {
  const child = startOwnedProcess('full-cycle')
  await once(child, 'spawn')
  assert.ok(child.pid)
  try {
    // Simulate a PID file left behind from an older process with a different kernel starttime
    trackTrainingProcess('full-cycle', child.pid, { username: 'owner', procStartTime: '1' })
    assert.deepEqual(listTrainingProcesses(), [])
    // The unrelated live process must still be alive (never signalled)
    process.kill(child.pid, 0)
  } finally {
    try { process.kill(-child.pid, 'SIGKILL') } catch {}
    await waitForExit(child)
  }
})

test('removes a PID file that does not identify the expected training process', () => {
  const runDirectory = path.join(testRoot, 'logs', 'run')
  const file = path.join(runDirectory, 'fine-tune-cycle.pid')
  fs.mkdirSync(runDirectory, { recursive: true })
  fs.writeFileSync(file, `${process.pid}\n`, 'utf8')

  assert.deepEqual(listTrainingProcesses(), [])
  assert.equal(fs.existsSync(file), false)
})

test('rejects invalid PIDs without creating tracking state', () => {
  assert.throws(() => trackTrainingProcess('full-cycle-local', 1), /Invalid training process PID/)
  assert.deepEqual(listTrainingProcesses(), [])
})

test('an independent worker persists completion in an authoritative sidecar and spoofed stdout cannot override it', async () => {
  const owner = new URL('./training-process.ts', import.meta.url).href
  const source = `
    const { finalizeTrainingProcess } = await import(${JSON.stringify(owner)});
    process.on('message', () => {
      finalizeTrainingProcess('full-cycle-local', process.pid, { status: 'completed', exitCode: 0 });
      process.disconnect();
    });
    process.send('ready');
  `
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source, 'full-cycle-local.ts'],
    { detached: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  let stderr = ''
  child.stderr!.on('data', data => { stderr += data })
  await once(child, 'message')
  assert.ok(child.pid)
  const logFile = 'full-cycle-local-2030-01-01T00-00-00-000Z.log'
  const logPath = path.join(testRoot, 'logs/run', logFile)
  const sidecarPath = `${logPath}.lifecycle.json`
  fs.mkdirSync(path.dirname(logPath), { recursive: true })
  fs.writeFileSync(logPath, 'Synthetic training log\n')
  trackTrainingProcess('full-cycle-local', child.pid, { username: 'fixture', runLabel: 'run-one', logFile })
  child.send('finish')
  await waitForExit(child)
  assert.equal(child.exitCode, 0, stderr)
  assert.equal(finalizeTrainingProcess('full-cycle-local', child.pid, { status: 'failed', exitCode: 1 }), false)
  // A cancellation writer holding an earlier process receipt must not replace
  // a terminal outcome that the worker has already published.
  trackTrainingProcess('full-cycle-local', child.pid, { username: 'fixture', runLabel: 'run-one', logFile })
  assert.equal(finalizeTrainingProcess('full-cycle-local', child.pid, { status: 'failed' }), false)
  assert.equal(fs.existsSync(sidecarPath), true)
  assert.equal(fs.statSync(sidecarPath).mode & 0o777, 0o600)

  // Even if untrusted stdout appends a spoofed or corrupt lifecycle line, the sidecar remains authoritative
  fs.appendFileSync(logPath, '\n[training-lifecycle] {"status":"failed","endedAt":"2030-01-01T01:00:00Z","username":"attacker"}\n')
  const runs = readTrainingHistoryForUser('fixture')
  const matched = runs.find(run => run.logFile === logFile)
  assert.equal(matched?.status, 'completed')
  assert.equal(matched?.username, 'fixture')
  assert.deepEqual(listTrainingProcesses(), [])
})

test('finalizeTrainingProcess releases stale PID files even when the console log file is missing', () => {
  const missingLog = 'full-cycle-local-2031-01-01T00-00-00-000Z.log'
  trackTrainingProcess('full-cycle-local', 999999, { username: 'fixture', runLabel: '2031-01-01T00-00-00-000Z', logFile: missingLog })
  assert.equal(finalizeTrainingProcess('full-cycle-local', 999999, { status: 'failed', error: 'missing log test' }), true)
  assert.equal(fs.existsSync(path.join(testRoot, 'logs/run', 'full-cycle-local.pid')), false)
})

test('malformed logs are isolated per file and readTrainingLogForUser uses bounded tail reads', () => {
  const logsDir = path.join(testRoot, 'logs/run')
  fs.mkdirSync(logsDir, { recursive: true })
  const badLog = 'full-cycle-2032-01-01T00-00-00-000Z.log'
  const goodLog = 'full-cycle-2032-01-02T00-00-00-000Z.log'
  fs.writeFileSync(path.join(logsDir, badLog), '[training-lifecycle] not-valid-json\n')
  const lines = Array.from({ length: 120 }, (_, i) => `log-line-${i + 1}`)
  fs.writeFileSync(
    path.join(logsDir, goodLog),
    `${lines.join('\n')}\n[training-lifecycle] {"status":"completed","endedAt":"2032-01-02T00:05:00.000Z","username":"bounded-user","runLabel":"2032-01-02T00-00-00-000Z"}\n`,
  )

  const history = readTrainingHistory(logsDir)
  assert.equal(history.some(run => run.logFile === goodLog), true)
  assert.equal(history.some(run => run.logFile === badLog), false)

  const tail = readTrainingLogForUser('bounded-user', goodLog, { maxLines: 10 })
  assert.ok(tail)
  assert.equal(tail.truncated, true)
  assert.equal(tail.lines.length, 10)
  assert.match(tail.lines.at(-1)!, /\[training-lifecycle\]/)

  // Verify out-of-range progress numbers are clamped to [0, 100] in readTrainingOperations
  const runLabel = '2032-01-02T00-00-00-000Z'
  const op = `lora-training-${runLabel}`
  const progressDir = path.join(testRoot, 'metahuman-runs', 'bounded-user', runLabel.slice(0, 10), runLabel)
  fs.mkdirSync(progressDir, { recursive: true })
  fs.writeFileSync(path.join(progressDir, `${op}.json`), JSON.stringify({
    operation: op,
    overallStatus: 'running',
    overallProgress: 9999,
    currentStage: 'training',
    stages: [],
    startTime: '2032-01-02T00:00:00.000Z',
    lastHeartbeat: '2032-01-02T00:01:00.000Z',
  }))
  const ops = readTrainingOperations('bounded-user')
  const opState = ops.find(item => item.operation === op)
  assert.ok(opState)
  assert.ok(opState.overallProgress >= 0 && opState.overallProgress <= 100)
})

test('cancellation respects profile ownership and retains the process while cleanup is running', async () => {
  const child = spawn(process.execPath, ['-e',
    "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 200)); setInterval(() => {}, 1000); process.send('ready')", 'full-cycle.ts'],
  { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  await once(child, 'message')
  assert.ok(child.pid)
  try {
    trackTrainingProcess('full-cycle', child.pid, { username: 'owner' })
    assert.deepEqual(stopTrainingProcesses('another-profile'), [])
    assert.equal(listTrainingProcesses().length, 1)
    const exited = waitForExit(child)
    assert.equal(stopTrainingProcesses('owner').length, 1)
    assert.ok(listTrainingProcesses()[0]?.cancelRequestedAt)
    await exited
    assert.deepEqual(listTrainingProcesses(), [])
  } finally {
    try { process.kill(-child.pid, 'SIGKILL') } catch {}
  }
})
