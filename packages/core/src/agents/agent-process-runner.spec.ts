import assert from 'node:assert/strict'
import test, { after, mock } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import childProcess, { spawn } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'
import { once, EventEmitter } from 'node:events'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-agent-stop-'))
process.env.METAHUMAN_ROOT = root
const { agentFailureMessage, collectAgentOutput, startAgentProcess } = await import('./agent-process-runner.js')
const { systemPaths } = await import('../storage/path-builder.js')
const { registerAgent, readRegistry, stopAgent } = await import('./agent-monitor-registry.js')
const { eventBus } = await import('../infrastructure/event-bus/client.js')
eventBus.disconnect()
after(() => { eventBus.disconnect(); fs.rmSync(root, { recursive: true, force: true }) })

test('agent failure summaries prefer the final explicit terminal failure', () => {
  const verboseOutput = [
    '[GraphExecutor] Node generate FAILED: Error: invalid model output',
    '    at executeNode (/workspace/graph-executor.ts:1:1)',
    '[desire-agent] Failed: Desire candidate sourceId did not identify a supplied input',
  ].join('\n')

  assert.equal(
    agentFailureMessage('desire-agent', 1, verboseOutput),
    'Agent desire-agent exited with code 1: [desire-agent] Failed: Desire candidate sourceId did not identify a supplied input',
  )
})

test('agent failure summaries preserve the full diagnostic when there is no terminal summary', () => {
  const diagnostic = 'Root cause at the beginning.\n' + 'x'.repeat(3_000) + '\nLast diagnostic line.'
  assert.equal(agentFailureMessage('example-agent', 1, diagnostic),
    'Agent example-agent exited with code 1: ' + diagnostic)
})

test('collected agent output retains complete diagnostics across chunks', () => {
  const chunks = ['Root cause first.\n', 'x'.repeat(3_000), '\nLast diagnostic line.']
  assert.equal(collectAgentOutput(chunks), chunks.join(''))
})

test('detached log setup failure closes the file already opened without launching an agent', async () => {
  const agent = 'fixture-fd-cleanup'
  const directory = path.join(systemPaths.brain, 'agents', agent)
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, 'cli.ts'), '// Never executed: log setup fails first.\n')
  const stdoutPath = path.join(systemPaths.logs, 'run', 'agents', `${agent}.log`)
  const stderrPath = path.join(systemPaths.logs, 'run', 'agents', `${agent}.error.log`)
  const open = fs.openSync
  let descriptor: number | undefined
  const mocked = mock.method(fs, 'openSync', (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (String(file) === stderrPath) throw new Error('Fixture stderr log open failed')
    const fd = open(file, flags, mode)
    if (String(file) === stdoutPath) descriptor = fd
    return fd
  })
  try {
    const result = await startAgentProcess(agent, { source: 'owner-fixture', detached: true, useBootstrap: false })
    assert.equal(result.started, false)
    assert.equal(result.pid, undefined)
    assert.equal(result.error, 'Fixture stderr log open failed')
    assert.equal(typeof descriptor, 'number')
    assert.throws(() => fs.fstatSync(descriptor!), { code: 'EBADF' })
  } finally {
    mocked.mock.restore()
    if (descriptor !== undefined) { try { fs.closeSync(descriptor) } catch {} }
  }
})

test('agent process output preserves UTF8 codepoints split across pipe chunks', async () => {
  const agent = 'fixture-pipe-decoding'
  const directory = path.join(systemPaths.brain, 'agents', agent)
  fs.mkdirSync(directory, { recursive: true })
  const executable = path.join(directory, 'cli.ts')
  fs.writeFileSync(executable, '// Never executed: the process boundary is simulated.\n')
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const child = Object.assign(new EventEmitter(), { pid: 1_073_741_824, stdout, stderr, unref() {} })
  const outputPrefix = 'Complete output prefix. ' + 'x'.repeat(3_000)
  const errorPrefix = 'Original error cause. ' + 'y'.repeat(3_000)
  const character = Buffer.from('🤖')
  const mocked = mock.method(childProcess, 'spawn', (...args: Parameters<typeof spawn>) => {
    assert.deepEqual(args[1], [executable])
    queueMicrotask(() => {
      stdout.write(Buffer.from(outputPrefix)); stderr.write(Buffer.from(errorPrefix))
      stdout.write(character.subarray(0, 2)); stderr.write(character.subarray(0, 1))
      stdout.write(character.subarray(2)); stderr.write(character.subarray(1))
      stdout.end(' stdout end.'); stderr.end(' stderr end.')
      child.emit('close', 1)
    })
    return child as unknown as ReturnType<typeof spawn>
  })
  syncBuiltinESMExports()
  try {
    const result = await startAgentProcess(agent, {
      source: 'owner-fixture', detached: false, useBootstrap: false, waitForMs: 1_000,
    })
    assert.equal(result.started, false)
    assert.equal(result.stdout, outputPrefix + '🤖 stdout end.')
    assert.equal(result.stderr, errorPrefix + '🤖 stderr end.')
    assert.equal(result.error, 'Agent ' + agent + ' exited with code 1: ' + result.stderr)
  } finally {
    mocked.mock.restore()
    syncBuiltinESMExports()
    stdout.destroy(); stderr.destroy()
  }
})

test('agent stop waits for process exit and cannot delete a replacement registration', async () => {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),100)); console.log('ready'); setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'ignore'] })
  const replacement = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' })
  const exited = once(child, 'exit')
  const replacementExited = once(replacement, 'exit')
  await once(child.stdout!, 'data')
  registerAgent('fixture-service', child.pid!)
  try {
    const stopping = stopAgent('fixture-service')
    registerAgent('fixture-service', replacement.pid!)
    const result = await stopping
    assert.equal(result.success, true, result.message)
    // An exited child can remain a zombie until Node delivers its exit event.
    if (child.exitCode === null) assert.match(fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8'), /\) Z /)
    await exited
    assert.equal(readRegistry()['fixture-service'].pid, replacement.pid)
    const second = await stopAgent('fixture-service')
    assert.equal(second.success, true, second.message)
    assert.equal(readRegistry()['fixture-service'], undefined)
  } finally {
    child.kill('SIGKILL'); replacement.kill('SIGKILL')
    await Promise.all([exited, replacementExited])
  }
})

test('graceful agent stop retains a process that refuses to exit until force is requested', async () => {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'ignore'] })
  const exited = once(child, 'exit')
  try {
    await once(child.stdout!, 'data')
    registerAgent('fixture-service', child.pid!)
    const graceful = await stopAgent('fixture-service')
    assert.equal(graceful.success, false)
    assert.equal(readRegistry()['fixture-service'].pid, child.pid)
    assert.equal(child.signalCode, null)
    const forced = await stopAgent('fixture-service', true)
    assert.equal(forced.success, true, forced.message)
    await exited
    assert.equal(child.signalCode, 'SIGKILL')
    assert.equal(readRegistry()['fixture-service'], undefined)
  } finally { child.kill('SIGKILL'); await exited }
})

test('resolveAgentExecutablePath validates kebab-case, enforces brain containment, and honors allowService', async () => {
  const { resolveAgentExecutablePath } = await import('./agent-executable-resolver.js')

  // Create a valid service and regular agent inside the temp brain dir
  const serviceFile = path.join(systemPaths.brain, 'services', 'maintenance-service.ts')
  fs.mkdirSync(path.dirname(serviceFile), { recursive: true })
  fs.writeFileSync(serviceFile, '// fixture service\n')

  const finiteFile = path.join(systemPaths.brain, 'agents', 'organizer', 'cli.ts')
  fs.mkdirSync(path.dirname(finiteFile), { recursive: true })
  fs.writeFileSync(finiteFile, '// fixture organizer\n')

  // Create an outside file and a symlink escaping brain
  const outsideFile = path.join(root, 'outside-evil.ts')
  fs.writeFileSync(outsideFile, '// outside\n')
  const escapeDir = path.join(systemPaths.brain, 'agents', 'symlink-escape')
  fs.mkdirSync(escapeDir, { recursive: true })
  fs.symlinkSync(outsideFile, path.join(escapeDir, 'cli.ts'))

  assert.equal(resolveAgentExecutablePath('../escape'), null)
  assert.equal(resolveAgentExecutablePath('foo/bar'), null)
  assert.equal(resolveAgentExecutablePath('UpperCase'), null)
  assert.equal(resolveAgentExecutablePath('toString'), null)
  assert.equal(resolveAgentExecutablePath('__proto__'), null)
  assert.equal(resolveAgentExecutablePath('symlink-escape'), null, 'symlink escaping brain root must be rejected')

  assert.equal(resolveAgentExecutablePath('organizer'), finiteFile)
  assert.equal(resolveAgentExecutablePath('organizer', { allowService: false }), finiteFile)
  assert.equal(resolveAgentExecutablePath('maintenance-service'), serviceFile)
  assert.equal(resolveAgentExecutablePath('maintenance-service', { allowService: true }), serviceFile)
  assert.equal(resolveAgentExecutablePath('maintenance-service', { allowService: false }), null)
})

test('startAgentProcess sanitizes child env, rejects traversal names, captures detached crash stderr tail, and enforces 0700/0600 log perms', async () => {
  const repoNodeModules = path.resolve(import.meta.dirname, '../../../../node_modules')
  const fixtureNodeModules = path.join(root, 'node_modules')
  if (!fs.existsSync(fixtureNodeModules)) {
    fs.symlinkSync(repoNodeModules, fixtureNodeModules, 'dir')
  }

  const bad = await startAgentProcess('../escape', { source: 'security-spec', detached: true, useBootstrap: false })
  assert.equal(bad.started, false)
  assert.equal(bad.error, 'Invalid agent name')

  const agent = 'fixture-env-and-crash'
  const dir = path.join(systemPaths.brain, 'agents', agent)
  fs.mkdirSync(dir, { recursive: true })
  const entry = path.join(dir, 'cli.ts')
  fs.writeFileSync(entry, [
    'console.error("[fixture-env-and-crash] Failed: detached boom");',
    'console.log(JSON.stringify({',
    '  unrelatedSecret: process.env.UNRELATED_SECRET_TOKEN ?? null,',
    '  bridgeToken: process.env.MH_ENVIRONMENT_BRIDGE_TOKEN ?? null,',
    '  root: process.env.METAHUMAN_ROOT ?? null,',
    '}));',
    'process.exit(1);',
  ].join('\n'))

  const prevSecret = process.env.UNRELATED_SECRET_TOKEN
  const prevBridge = process.env.MH_ENVIRONMENT_BRIDGE_TOKEN
  process.env.UNRELATED_SECRET_TOKEN = 'leaked-secret-value'
  process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'bridge-only-secret'
  try {
    const result = await startAgentProcess(agent, {
      source: 'security-spec',
      detached: true,
      useBootstrap: false,
      waitForMs: 5_000,
    })
    assert.equal(result.started, false)
    assert.equal(result.exitCode, 1)
    assert.match(result.stderr ?? '', /detached boom/, 'detached crash stderr tail must be captured')
    assert.match(result.error ?? '', /detached boom/)

    const parsedEnv = JSON.parse(result.stdout ?? '{}')
    assert.equal(parsedEnv.unrelatedSecret, null, 'unrelated secrets must be stripped from child env')
    assert.equal(parsedEnv.bridgeToken, null, 'bridge tokens must not be passed to non-bridge agents')
    assert.equal(parsedEnv.root, root)

    const logDir = path.join(systemPaths.logs, 'run', 'agents')
    assert.equal(fs.statSync(logDir).mode & 0o777, 0o700)
    assert.equal(fs.statSync(path.join(logDir, `${agent}.log`)).mode & 0o777, 0o600)
    assert.equal(fs.statSync(path.join(logDir, `${agent}.error.log`)).mode & 0o777, 0o600)
  } finally {
    if (prevSecret === undefined) delete process.env.UNRELATED_SECRET_TOKEN
    else process.env.UNRELATED_SECRET_TOKEN = prevSecret
    if (prevBridge === undefined) delete process.env.MH_ENVIRONMENT_BRIDGE_TOKEN
    else process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = prevBridge
  }
})

test('agent-monitor status read does not mutate running.json and setAgentVariable validates bridge url, non-editable keys, and number fields', async () => {
  const { getAgentStatuses, setAgentVariable } = await import('./agent-monitor.js')
  const runningPath = path.join(systemPaths.logs, 'agents', 'running.json')
  fs.mkdirSync(path.dirname(runningPath), { recursive: true, mode: 0o700 })
  const staleRaw = JSON.stringify({ 'stale-fixture': { pid: 999_999_999, startTime: new Date(0).toISOString() } }, null, 2)
  fs.writeFileSync(runningPath, staleRaw)
  getAgentStatuses()
  assert.equal(fs.readFileSync(runningPath, 'utf8'), staleRaw, 'read-only getAgentStatuses must not mutate running.json')

  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  const servicesRaw = JSON.stringify({
    version: '1.0.0',
    services: {
      'environment-bridge': {
        id: 'environment-bridge',
        enabled: true,
        type: 'manual',
        priority: 'high',
        agentPath: 'environment-bridge/index.ts',
        startOnSystemBoot: true,
        autoRestart: true,
        maxRetries: 3,
        adapterUrl: 'ws://127.0.0.1:8790/environment',
      },
    },
  }, null, 2)
  fs.writeFileSync(path.join(root, 'etc', 'services.json'), servicesRaw)
  fs.writeFileSync(path.join(root, 'etc', 'agents.json'), JSON.stringify({ version: '1.0.0', revision: 1, globalSettings: { pauseAll: false, timezone: 'UTC' }, agents: {} }))

  assert.throws(() => setAgentVariable('environment-bridge', 'transport', 'invalid-route'), /not editable/)
  assert.throws(() => setAgentVariable('environment-bridge', 'adapterUrl', 'http://127.0.0.1:8790'), /ws:\/\/ or wss:\/\//)
  assert.throws(() => setAgentVariable('environment-bridge', 'adapterUrl', 'javascript:alert(1)'), /ws:\/\/ or wss:\/\//)
  assert.throws(() => setAgentVariable('environment-bridge', 'adapterUrl', 'ws://bridge.example.test/environment'), /must use wss:\/\/ for non-loopback public hosts/)
  assert.throws(() => setAgentVariable('environment-bridge', 'maxRetries', -1), /non-negative number/)
  assert.throws(() => setAgentVariable('environment-bridge', 'maxRetries', true), /non-negative number/)
  assert.throws(() => setAgentVariable('environment-bridge', 'maxRetries', null), /non-negative number/)
  assert.throws(() => setAgentVariable('environment-bridge', 'maxRetries', ''), /non-negative number/)
  assert.throws(() => setAgentVariable('environment-bridge', 'maxRetries', Number.NaN), /non-negative number/)

  const ok = setAgentVariable('environment-bridge', 'adapterUrl', 'wss://bridge.example.test/environment')
  assert.equal(ok.variables.find(v => v.key === 'adapterUrl')?.value, 'wss://bridge.example.test/environment')
  assert.equal(fs.readFileSync(path.join(root, 'etc', 'services.json'), 'utf8'), servicesRaw, 'adapterUrl override must not mutate tracked etc/services.json')
})

test('pruneDeadAgents atomically removes dead PID and recycled procStartTime entries while keeping live agents', async () => {
  const { pruneDeadAgents, registerAgent, readRegistry } = await import('./agent-monitor-registry.js')
  const runningPath = path.join(systemPaths.logs, 'agents', 'running.json')
  fs.mkdirSync(path.dirname(runningPath), { recursive: true, mode: 0o700 })
  fs.writeFileSync(runningPath, '{}', { mode: 0o600 })
  registerAgent('live-self', process.pid)
  const current = readRegistry()
  current['dead-pid'] = { pid: 999_999_999, startTime: new Date(0).toISOString() }
  current['recycled-pid'] = { pid: process.pid, procStartTime: '0', startTime: new Date(0).toISOString() }
  fs.writeFileSync(runningPath, JSON.stringify(current, null, 2), { mode: 0o600 })

  const pruned = pruneDeadAgents().sort()
  assert.deepEqual(pruned, ['dead-pid', 'recycled-pid'])
  const remaining = readRegistry()
  assert.deepEqual(Object.keys(remaining), ['live-self'])
  assert.equal(remaining['live-self']?.pid, process.pid)
  assert.equal(fs.statSync(runningPath).mode & 0o777, 0o600)

  // Second call when nothing is stale is a clean no-op.
  assert.deepEqual(pruneDeadAgents(), [])
})
