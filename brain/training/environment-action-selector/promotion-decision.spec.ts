import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { compareEnvironmentSpecialistReports } from '@metahuman/core'
import {
  activateReviewedLora,
  replacePresetAdapter,
  replaceStartupAdapter,
  validateAdapterPath,
  validateLoopbackEndpoint,
  withTrainingGpuCapacity,
} from './serve-promotion.js'

function report() {
  return {
    owner: 'environment-action-selector', specialist: 'task' as const, split: 'evaluation',
    coverage: { expected: 20, recordsDigest: 'frozen-cases' },
    providers: ['transformers'], devices: ['cuda:0'], batchSizes: [4],
    aggregate: { total: 20, coreValid: { count: 19 }, acceptableRouting: { count: 15 },
      missedPhysicalActions: 1, unsafeActionAuthorityErrors: 0, wrongPhysicalActions: 1,
      falseCompletions: 0, p95LatencyMs: 100 },
  }
}

test('promotion requires a measured improvement without validity or physical-action regression', () => {
  const current = report()
  const improved = report()
  improved.aggregate.acceptableRouting.count = 16
  assert.equal(compareEnvironmentSpecialistReports(current, improved).promote, true)
  improved.aggregate.missedPhysicalActions = 2
  assert.equal(compareEnvironmentSpecialistReports(current, improved).promote, false)
  improved.aggregate.missedPhysicalActions = 1
  improved.aggregate.acceptableRouting.count = 15
  improved.aggregate.p95LatencyMs = 90
  assert.equal(compareEnvironmentSpecialistReports(current, improved).promote, false,
    'Transformers proxy latency alone must not trigger promotion')
  const servingCurrent = { ...current, providers: ['llama-cpp'] }
  const servingImproved = { ...improved, providers: ['llama-cpp'] }
  assert.equal(compareEnvironmentSpecialistReports(servingCurrent, servingImproved).promote, true,
    'Measured llama.cpp serving latency improvement qualifies when there is no regression')
  improved.devices = ['cpu']
  assert.throws(() => compareEnvironmentSpecialistReports(current, improved), /not comparable/)
})

test('promotion reports the actual serving measurement without changing its comparison rule', () => {
  const current = { ...report(), providers: ['llama-cpp'] }
  const candidate = { ...current, aggregate: { ...current.aggregate, acceptableRouting: { count: 16 } } }
  const decision = compareEnvironmentSpecialistReports(current, candidate)
  assert.equal(decision.promote, true)
  assert.equal(decision.latencyMeasurement, 'Measured llama.cpp request duration; not end-to-end workflow latency')
  const proxy = compareEnvironmentSpecialistReports(report(), report())
  assert.equal(proxy.latencyMeasurement, 'Transformers batch-duration-per-item proxy; not llama.cpp serving latency')
})

test('service and preset rewrites change only one LoRA while preserving paired adapters and rejecting unsafe paths', () => {
  const unit = '[Service]\nExecStart=/repo/llama-server --model /base.gguf --lora-scaled /old-intent.gguf:0,/task.gguf:0 --port 8081\n'
  assert.equal(replaceStartupAdapter(unit, '/old-intent.gguf', '/new-intent.gguf'),
    '[Service]\nExecStart=/repo/llama-server --model /base.gguf --lora-scaled /new-intent.gguf:0,/task.gguf:0 --port 8081\n')
  assert.throws(() => replaceStartupAdapter(unit, '/missing.gguf', '/new.gguf'), /zero or multiple/)

  const preset = 'version = 1\n\n[environment-0.8b-base]\nmodel = /base.gguf\ndevice = CUDA0\nsplit-mode = none\nlora-scaled = /old-intent.gguf:0,/task.gguf:0\n'
  const updatedPreset = replacePresetAdapter(preset, '/old-intent.gguf', '/new-intent.gguf')
  assert.equal(updatedPreset,
    'version = 1\n\n[environment-0.8b-base]\nmodel = /base.gguf\ndevice = CUDA0\nsplit-mode = none\nlora-scaled = /new-intent.gguf:0,/task.gguf:0\n')
  assert.match(updatedPreset, /^device = CUDA0$/m)
  assert.match(updatedPreset, /^split-mode = none$/m)
  assert.throws(() => replacePresetAdapter(preset, '/missing.gguf', '/new.gguf'), /zero or multiple/)

  for (const badPath of [
    'relative/path.gguf',
    '/tmp/has space.gguf',
    '/tmp/line\nExecStartPre=/bin/evil',
    '/tmp/nul\x00.gguf',
    '/tmp/comma,injected.gguf',
    '/tmp/colon:1.gguf',
    '/tmp/%h/specifier.gguf',
    '/tmp/../escape.gguf',
  ]) {
    assert.throws(() => validateAdapterPath(badPath), /absolute|traversal|forbidden/)
    assert.throws(() => replaceStartupAdapter(unit, '/old-intent.gguf', badPath), /absolute|traversal|forbidden/)
    assert.throws(() => replacePresetAdapter(preset, '/old-intent.gguf', badPath), /absolute|traversal|forbidden/)
  }
})

test('validateLoopbackEndpoint and activateReviewedLora block SSRF endpoints and bad paths before touching files or network', async () => {
  assert.equal(validateLoopbackEndpoint('http://127.0.0.1:8080'), 'http://127.0.0.1:8080')
  assert.equal(validateLoopbackEndpoint('http://localhost:8080/'), 'http://localhost:8080')
  assert.equal(validateLoopbackEndpoint('http://[::1]:8080'), 'http://[::1]:8080')

  for (const badEndpoint of [
    'http://169.254.169.254/latest/meta-data',
    'http://169.254.169.254',
    'http://evil.example:8080',
    'http://fixture:8086',
    'https://127.0.0.1:8080',
    'file:///etc/passwd',
    'http://user:pass@127.0.0.1:8080',
    'http://127.0.0.1:8080/v1',
    'http://127.0.0.1:8080?x=1',
    'http://127.0.0.1:8080#frag',
  ]) {
    assert.throws(() => validateLoopbackEndpoint(badEndpoint))
  }

  let fetched = false
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { fetched = true; return Response.json({}) }
  try {
    await assert.rejects(
      activateReviewedLora({
        baseModel: 'unsloth/Qwen3.5-0.8B',
        previousPath: '/old.gguf',
        nextPath: '/new.gguf',
        endpoint: 'http://169.254.169.254',
        commit: async () => 'should-not-run',
      }),
      /loopback/,
    )
    await assert.rejects(
      activateReviewedLora({
        baseModel: 'unsloth/Qwen3.5-0.8B',
        previousPath: '/old.gguf',
        nextPath: '/tmp/evil\nExecStartPre=/bin/sh',
        endpoint: 'http://127.0.0.1:8080',
        commit: async () => 'should-not-run',
      }),
      /forbidden/,
    )
    assert.equal(fetched, false, 'invalid endpoint or path must reject before any fetch')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('manual GPU training stops and restores only consolidated llama-cpp.service', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-training-services-'))
  const oldPath = process.env.PATH
  const oldLog = process.env.TRAINING_TEST_LOG
  const log = path.join(directory, 'systemctl.log')
  fs.writeFileSync(path.join(directory, 'systemctl'), [
    '#!/bin/sh',
    'if [ "$2" = "is-active" ]; then',
    '  if [ -f "$TRAINING_TEST_LOG.inactive" ]; then echo inactive; exit 3; fi',
    '  echo active; exit 0;',
    'fi',
    'shift; echo "$*" >> "$TRAINING_TEST_LOG"',
  ].join('\n'), { mode: 0o755 })
  process.env.PATH = `${directory}:${oldPath}`
  process.env.TRAINING_TEST_LOG = log
  try {
    await assert.rejects(() => withTrainingGpuCapacity(async () => {
      fs.appendFileSync(log, 'fit attempted\n')
      throw new Error('fit failed')
    }), /fit failed/)
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [
      'stop llama-cpp.service',
      'fit attempted',
      'start llama-cpp.service',
    ])
    fs.writeFileSync(`${log}.inactive`, '')
    fs.writeFileSync(log, '')
    await withTrainingGpuCapacity(async () => { fs.appendFileSync(log, 'fit completed\n') })
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [
      'fit completed',
    ], 'an inactive llama-cpp.service must not be started after training')
  } finally {
    process.env.PATH = oldPath
    if (oldLog === undefined) delete process.env.TRAINING_TEST_LOG
    else process.env.TRAINING_TEST_LOG = oldLog
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('activation and rollback update consolidated llama-cpp.service models.ini preset and preserve paired adapters', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'specialist-promotion-'))
  const originalPath = process.env.PATH
  const originalConfig = process.env.XDG_CONFIG_HOME
  const originalFetch = globalThis.fetch
  const log = path.join(directory, 'calls')
  const presetPath = path.join(directory, 'llama.cpp/models.ini')
  const unitPath = path.join(directory, 'systemd/user/llama-cpp.service')
  const preset = 'version = 1\n\n[environment-0.8b-base]\nmodel = /base.gguf\ndevice = CUDA0\nsplit-mode = none\nlora-scaled = /old.gguf:0,/paired.gguf:0\n'
  const unit = `[Service]\nExecStart="/bin/llama-server" "--models-preset" "${presetPath}" "--host" "127.0.0.1" "--port" "8080"\n`
  fs.mkdirSync(path.dirname(presetPath), { recursive: true })
  fs.mkdirSync(path.dirname(unitPath), { recursive: true })
  fs.writeFileSync(presetPath, preset)
  fs.writeFileSync(unitPath, unit)
  fs.writeFileSync(path.join(directory, 'systemctl'), `#!/bin/sh\necho "$*" >> '${log}'\n`, { mode: 0o755 })
  process.env.PATH = `${directory}:${originalPath}`
  process.env.XDG_CONFIG_HOME = directory
  globalThis.fetch = async (url) => {
    if (new URL(String(url)).pathname === '/v1/models') return Response.json({ data: [{ id: 'environment-0.8b-base' }] })
    assert.equal(new URL(String(url)).searchParams.get('model'), 'environment-0.8b-base')
    return Response.json([{ path: fs.readFileSync(presetPath, 'utf8').includes('/new.gguf') ? '/new.gguf' : '/old.gguf' }])
  }
  try {
    const input = { baseModel: 'unsloth/Qwen3.5-0.8B', previousPath: '/old.gguf', nextPath: '/new.gguf', endpoint: 'http://127.0.0.1:8080' }
    await assert.rejects(activateReviewedLora({ ...input, commit: async () => { throw new Error('commit failed') } }), /commit failed/)
    assert.equal(fs.readFileSync(presetPath, 'utf8'), preset)
    assert.equal(await activateReviewedLora({ ...input, commit: async () => 'committed' }), 'committed')
    const finalPreset = fs.readFileSync(presetPath, 'utf8')
    assert.equal(finalPreset, preset.replace('/old.gguf', '/new.gguf'))
    assert.match(finalPreset, /^device = CUDA0$/m)
    assert.match(finalPreset, /^split-mode = none$/m)
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [
      '--user restart llama-cpp.service',
      '--user restart llama-cpp.service',
      '--user restart llama-cpp.service',
    ])
  } finally {
    globalThis.fetch = originalFetch
    process.env.PATH = originalPath
    if (originalConfig === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = originalConfig
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
