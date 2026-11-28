import assert from 'node:assert/strict'
import test from 'node:test'
import {
  normalizeVoiceServiceConfig,
  resolveRemoteVoiceServiceUrl,
  stopVoiceService,
  withVoiceServiceDevice,
  withVoiceServiceTarget,
} from './voice-service-manager.js'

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
  assert.throws(() => withVoiceServiceDevice(original, 'whisper', 'auto'), /does not support/)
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
