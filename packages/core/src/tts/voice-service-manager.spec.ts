import assert from 'node:assert/strict'
import dns from 'node:dns'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after, beforeEach, mock } from 'node:test'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-voice-mgr-'))
process.env.METAHUMAN_ROOT = root

const {
  assertVoiceServiceRemoteHostSafe,
  getVoiceServiceStatus,
  isKokoroRuntimeInstalled,
  normalizeVoiceServiceConfig,
  resolveRemoteVoiceServiceUrl,
  stopVoiceService,
  updateVoiceServiceDevice,
  updateVoiceServiceTarget,
  validateVoiceServiceRemoteUrl,
  withVoiceServiceDevice,
  withVoiceServiceTarget,
} = await import('./voice-service-manager.js')

const originalFetch = globalThis.fetch

function writeVoiceServersJson(servers: Record<string, unknown>) {
  const etcDir = path.join(root, 'etc')
  fs.mkdirSync(etcDir, { recursive: true })
  fs.writeFileSync(
    path.join(etcDir, 'voice-servers.json'),
    JSON.stringify({ version: '1.0.0', servers }, null, 2),
  )
}

beforeEach(() => {
  globalThis.fetch = originalFetch
  fs.rmSync(path.join(root, 'etc'), { recursive: true, force: true })
  fs.rmSync(path.join(root, 'logs'), { recursive: true, force: true })
  fs.rmSync(path.join(root, 'external'), { recursive: true, force: true })
})

after(() => {
  globalThis.fetch = originalFetch
  fs.rmSync(root, { recursive: true, force: true })
})

test('normalizes Kokoro configuration through defaults, file values, and environment overrides', () => {
  assert.deepEqual(normalizeVoiceServiceConfig('kokoro', {
    enabled: false,
    startOnSystemBoot: false,
    port: 9000,
    device: 'cuda',
    langCode: 'b',
  }, {
    MH_KOKORO_PORT: '9001',
    MH_KOKORO_DEVICE: 'cpu',
  }), {
    enabled: false,
    startOnSystemBoot: false,
    port: 9001,
    device: 'cpu',
    langCode: 'b',
  })
  assert.equal(normalizeVoiceServiceConfig('kokoro', { device: 'auto' }, {}).device, 'auto')
})

test('uses safe Whisper fallbacks and its CUDA compute policy', () => {
  assert.deepEqual(normalizeVoiceServiceConfig('whisper', {
    port: 'invalid',
    device: 'invalid',
  }, {}), {
    enabled: true,
    startOnSystemBoot: true,
    port: 9883,
    device: 'cpu',
    model: 'base.en',
    computeType: 'int8',
  })

  assert.equal(normalizeVoiceServiceConfig('whisper', {}, {
    MH_WHISPER_DEVICE: 'cuda',
    MH_WHISPER_COMPUTE_TYPE: 'int8',
  }).computeType, 'float16')
  assert.equal(normalizeVoiceServiceConfig('whisper', { device: 'auto' }, {}).device, 'auto')
  assert.equal(normalizeVoiceServiceConfig('whisper', { device: 'auto', computeType: 'int8' }, {}).computeType, 'int8')
})

test('updates only the selected service device in the shared configuration document', () => {
  const original = {
    version: '1.0.0',
    description: 'voice servers',
    servers: {
      kokoro: { enabled: true, port: 9882, device: 'cpu', langCode: 'a' },
      whisper: { enabled: true, port: 9883, device: 'cpu', model: 'base.en' },
    },
  }

  const updated = withVoiceServiceDevice(original, 'kokoro', 'cuda')
  assert.deepEqual(updated, {
    ...original,
    servers: {
      ...original.servers,
      kokoro: { ...original.servers.kokoro, device: 'cuda' },
    },
  })
  assert.equal(original.servers.kokoro.device, 'cpu')
  assert.deepEqual((updated.servers as Record<string, unknown>).whisper, original.servers.whisper)
  const automatic = withVoiceServiceDevice(original, 'kokoro', 'auto')
  assert.equal((automatic.servers as { kokoro: { device: string } }).kokoro.device, 'auto')
  const whisperAutomatic = withVoiceServiceDevice(original, 'whisper', 'auto')
  assert.equal((whisperAutomatic.servers as { whisper: { device: string } }).whisper.device, 'auto')
})

test('rejects a malformed shared configuration document instead of fabricating defaults', () => {
  assert.throws(
    () => withVoiceServiceDevice({ servers: {} }, 'kokoro', 'cuda'),
    /must contain a kokoro server entry/,
  )
})

test('normalizes and updates voice service target (local vs remote) and resolves remote URLs', () => {
  const remoteConfig = normalizeVoiceServiceConfig('whisper', {
    target: 'remote',
    remoteUrl: 'http://dndiy:9883/',
  }, {})
  assert.equal(remoteConfig.target, 'remote')
  assert.equal(remoteConfig.remoteUrl, 'http://dndiy:9883')
  assert.equal(resolveRemoteVoiceServiceUrl('whisper', remoteConfig), 'http://dndiy:9883')

  const original = {
    version: '1.0.0',
    servers: {
      kokoro: { enabled: true, port: 9882, device: 'cpu', langCode: 'a' },
      whisper: { enabled: true, port: 9883, device: 'cpu', model: 'base.en' },
    },
  }
  const updated = withVoiceServiceTarget(original, 'kokoro', 'remote', 'http://dndiy:9882/')
  assert.deepEqual((updated.servers as Record<string, unknown>).kokoro, {
    enabled: true,
    port: 9882,
    device: 'cpu',
    langCode: 'a',
    target: 'remote',
    remoteUrl: 'http://dndiy:9882',
  })
  const clearedUrl = withVoiceServiceTarget(updated, 'kokoro', 'local', '')
  assert.deepEqual((clearedUrl.servers as Record<string, unknown>).kokoro, {
    enabled: true,
    port: 9882,
    device: 'cpu',
    langCode: 'a',
    target: 'local',
  })
})

test('isKokoroRuntimeInstalled checks executable python3, kokoro_server.py, and ONNX assets', () => {
  assert.equal(isKokoroRuntimeInstalled(), false)

  const kokoroDir = path.join(root, 'external', 'kokoro')
  fs.mkdirSync(path.join(kokoroDir, 'venv', 'bin'), { recursive: true })
  fs.mkdirSync(path.join(kokoroDir, 'models'), { recursive: true })
  const py = path.join(kokoroDir, 'venv', 'bin', 'python3')
  fs.writeFileSync(py, '#!/bin/sh\n', { mode: 0o644 })
  fs.writeFileSync(path.join(kokoroDir, 'kokoro_server.py'), '# server\n')
  fs.writeFileSync(path.join(kokoroDir, 'models', 'kokoro-v1.0.onnx'), 'onnx')
  fs.writeFileSync(path.join(kokoroDir, 'models', 'voices-v1.0.bin'), 'voices')

  // Non-executable python3 -> false
  assert.equal(isKokoroRuntimeInstalled(), false)

  fs.chmodSync(py, 0o755)
  assert.equal(isKokoroRuntimeInstalled(), true)

  fs.rmSync(path.join(kokoroDir, 'models', 'voices-v1.0.bin'))
  assert.equal(isKokoroRuntimeInstalled(), false)
})

test('validateVoiceServiceRemoteUrl and assertVoiceServiceRemoteHostSafe block SSRF/IMDS while allowing LAN hosts', async (t) => {
  for (const good of [
    'http://127.0.0.1:9882',
    'http://127.0.0.1:9882/',
    'http://[::1]:9882',
    'http://192.168.1.42:9882',
    'http://10.0.0.8:9883',
    'https://gpu.lan:9882/',
  ]) {
    assert.equal(validateVoiceServiceRemoteUrl(good), new URL(good).origin)
  }

  for (const bad of [
    '',
    'ftp://127.0.0.1:9882',
    'file:///etc/passwd',
    'http://user:pass@192.168.1.42:9882',
    'http://192.168.1.42:9882/extra/path',
    'http://192.168.1.42:9882/?q=1',
    'http://192.168.1.42:9882/#frag',
    'http://169.254.169.254',
    'http://169.254.10.20:9882',
    'http://[fd00:ec2::254]',
    'http://[fe80::1]:9882',
    'http://[::ffff:169.254.169.254]:9882',
    'http://metadata.google.internal',
    'http://metadata.google.internal.',
    'http://0.0.0.0:9882',
    'http://[::]:9882',
  ]) {
    assert.throws(() => validateVoiceServiceRemoteUrl(bad), `Must reject ${bad}`)
  }

  // Literal loopback/LAN IPs pass assertVoiceServiceRemoteHostSafe without DNS
  await assertVoiceServiceRemoteHostSafe('http://127.0.0.1:9882')
  await assertVoiceServiceRemoteHostSafe('http://192.168.1.10:9882')

  // DNS rebinding to IMDS / link-local / unspecified must fail
  const lookupMock = mock.method(dns.promises, 'lookup', async () => [
    { address: '169.254.169.254', family: 4 },
  ])
  t.after(() => lookupMock.mock.restore())
  await assert.rejects(
    assertVoiceServiceRemoteHostSafe('http://rebind.example:9882'),
    /disallowed host address/i,
  )

  lookupMock.mock.mockImplementation(async () => [{ address: '192.168.1.50', family: 4 }])
  await assertVoiceServiceRemoteHostSafe('http://lan-gpu.example:9882')
})

test('readHealth uses redirect:error and rejects empty status responses on Kokoro', async () => {
  let capturedInit: RequestInit | undefined
  globalThis.fetch = async (_url, init) => {
    capturedInit = init
    return Response.json({})
  }
  const emptyStatus = await getVoiceServiceStatus('kokoro')
  assert.equal(capturedInit?.redirect, 'error')
  assert.equal(emptyStatus.running, true)
  assert.equal(emptyStatus.healthy, false, 'Empty JSON body must not report Kokoro healthy')
  assert.equal(emptyStatus.readiness, 'error')

  globalThis.fetch = async () => Response.json({ status: 'ok', device: 'cpu' })
  const okStatus = await getVoiceServiceStatus('kokoro')
  assert.equal(okStatus.healthy, true)
  assert.equal(okStatus.readiness, 'ready')
})

test('stopVoiceService succeeds without error when configured for a remote target', async () => {
  const previousTarget = process.env.MH_KOKORO_TARGET
  const previousUrl = process.env.MH_KOKORO_REMOTE_URL
  process.env.MH_KOKORO_TARGET = 'remote'
  process.env.MH_KOKORO_REMOTE_URL = 'http://127.0.0.1:1'
  try {
    const result = await stopVoiceService('kokoro')
    assert.equal(result.success, true)
    assert.match(result.message, /remote/i)
  } finally {
    if (previousTarget === undefined) delete process.env.MH_KOKORO_TARGET
    else process.env.MH_KOKORO_TARGET = previousTarget
    if (previousUrl === undefined) delete process.env.MH_KOKORO_REMOTE_URL
    else process.env.MH_KOKORO_REMOTE_URL = previousUrl
  }
})

test('updateVoiceServiceDevice rejects remote target with an accurate error', async () => {
  writeVoiceServersJson({
    kokoro: { enabled: true, port: 9882, device: 'cpu', target: 'remote', remoteUrl: 'http://127.0.0.1:9882' },
    whisper: { enabled: true, port: 9883, device: 'cpu', model: 'base.en' },
  })
  await assert.rejects(
    updateVoiceServiceDevice('kokoro', 'cuda'),
    /configured for a remote server/i,
  )
})

test('updateVoiceServiceTarget rejects env-masked settings and disallowed URLs without mutating config', async () => {
  writeVoiceServersJson({
    kokoro: { enabled: true, port: 9882, device: 'cpu', langCode: 'a', target: 'local' },
    whisper: { enabled: true, port: 9883, device: 'cpu', model: 'base.en' },
  })

  const prevTarget = process.env.MH_KOKORO_TARGET
  const prevUrl = process.env.MH_KOKORO_REMOTE_URL
  process.env.MH_KOKORO_TARGET = 'local'
  try {
    await assert.rejects(
      updateVoiceServiceTarget('kokoro', 'remote', 'http://127.0.0.1:9882'),
      /locked to local by MH_KOKORO_TARGET/,
    )
  } finally {
    if (prevTarget === undefined) delete process.env.MH_KOKORO_TARGET
    else process.env.MH_KOKORO_TARGET = prevTarget
  }

  process.env.MH_KOKORO_REMOTE_URL = 'http://127.0.0.1:9882'
  try {
    await assert.rejects(
      updateVoiceServiceTarget('kokoro', 'remote', 'http://192.168.1.5:9882'),
      /locked by MH_KOKORO_REMOTE_URL/,
    )
  } finally {
    if (prevUrl === undefined) delete process.env.MH_KOKORO_REMOTE_URL
    else process.env.MH_KOKORO_REMOTE_URL = prevUrl
  }

  await assert.rejects(
    updateVoiceServiceTarget('kokoro', 'remote', 'http://169.254.169.254:9882'),
    /not allowed/i,
  )

  const persisted = JSON.parse(fs.readFileSync(path.join(root, 'etc', 'voice-servers.json'), 'utf8'))
  assert.equal(persisted.servers.kokoro.target, 'local')
  assert.equal(persisted.servers.kokoro.remoteUrl, undefined)
})

test('advisory lock recovers cleanly from stale dead-PID lock files', async () => {
  writeVoiceServersJson({
    kokoro: { enabled: true, port: 9882, device: 'cpu', langCode: 'a' },
    whisper: { enabled: true, port: 9883, device: 'cpu', model: 'base.en' },
  })
  const runDir = path.join(root, 'logs', 'run')
  fs.mkdirSync(runDir, { recursive: true })
  // Write a stale lock owned by a guaranteed non-existent PID
  fs.writeFileSync(
    path.join(runDir, 'kokoro-server.lock'),
    JSON.stringify({ pid: 99999999, acquiredAt: '2020-01-01T00:00:00.000Z' }),
  )
  fs.writeFileSync(
    path.join(runDir, 'voice-servers-config.lock'),
    JSON.stringify({ pid: 99999999, acquiredAt: '2020-01-01T00:00:00.000Z' }),
  )
  globalThis.fetch = async () => { throw new Error('offline') }
  const updated = await updateVoiceServiceDevice('kokoro', 'auto')
  assert.equal(updated.changed, true)
  assert.equal(updated.config.device, 'auto')
  assert.equal(fs.existsSync(path.join(runDir, 'kokoro-server.lock')), false)
  assert.equal(fs.existsSync(path.join(runDir, 'voice-servers-config.lock')), false)
})
