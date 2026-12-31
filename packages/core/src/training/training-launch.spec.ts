import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildTrainingEnvironmentOverrides,
  buildTrainingEngineConfig,
  launchTrainingJob,
  listTrainingBaseModels,
  trainingLaunchConfigForProfile,
  validateTrainingLaunchConfig,
  validateTrainingLaunchRequest,
  type TrainingLaunchConfig,
} from './training-launch.js'
import { loadRunpodConfig, loadStoredRunpodConfig } from './runpod-config.js'
import { registerProfileStorageConfigGetter, systemPaths } from '../storage/path-builder.js'
import { getProfileStorageConfig } from '../auth/users.js'
import { setAuditEnabled } from '../system/audit.js'
import { initializeEncryption, lockProfile } from '../security/encryption.js'

setAuditEnabled(false)

const config: TrainingLaunchConfig = {
  base_model: 'Qwen/Qwen3.5-9B',
  num_train_epochs: 2,
  max_samples: 3000,
  lora_rank: 16,
  lora_alpha: 32,
  learning_rate: 0.0003,
  per_device_train_batch_size: 1,
  gradient_accumulation_steps: 16,
  max_seq_length: 2048,
  quantization: 'Q4_K_M',
}

test('current manual launch configuration passes the canonical validator', () => {
  assert.equal(validateTrainingLaunchConfig(config), null)
  assert.equal(validateTrainingLaunchRequest({
    method: 'local-lora',
    trainingTarget: 'ollama',
    trainingConfig: config,
  }), null)
})

test('llama.cpp launches freeze adapter-only LoRA export and full-model GGUF export', () => {
  for (const method of ['local-lora', 'remote-lora', 'fine-tune'] as const) {
    const request = { method, trainingTarget: 'llama-cpp' as const, trainingConfig: config,
      runpodConfig: { apiKey: 'fixture', templateId: 'fixture', gpuType: 'fixture' } }
    assert.equal(validateTrainingLaunchRequest(request), null)
    const frozen = buildTrainingEngineConfig(request, {})
    assert.equal(frozen.trainingTarget, 'llama-cpp')
    assert.deepEqual(frozen.gguf_conversion, { enabled: true, quantization_type: 'Q4_K_M',
      artifact: method === 'fine-tune' ? 'model' : 'adapter' })
    assert.match(validateTrainingLaunchRequest({ ...request,
      trainingConfig: { ...config, skipGguf: true } }) ?? '', /GGUF export/)
  }
  assert.match(validateTrainingLaunchRequest({ method: 'local-lora', trainingTarget: 'retired-provider',
    trainingConfig: config }) ?? '', /Invalid training target/)
})

test('admission freezes reviewed context and generation cases with the native base revision', () => {
  const row = (id: string) => ({ id, messages: [
    { role: 'user' as const, content: 'Attributed fixture ' + id },
    { role: 'assistant' as const, content: 'Reviewed continuation ' + id },
  ], metadata: { sourceIds: [id], sourceHashes: { [id]: 'a'.repeat(64) }, curatedRecordIds: [id],
    group: id, timestamp: '2026-10-15T00:00:00Z', sourceType: 'conversation', mode: 'environment' as const,
    objective: 'assistant-continuation' as const, targetAuthor: 'assistant' as const, synthetic: true } })
  const reviewedDataset = { review: { reviewer: 'Owner', reviewedAt: '2026-10-15T00:00:00Z', purpose: 'Fixture' },
    train: [row('train')], evaluation: [row('evaluation')] }
  const generationEvaluation = { cases: [{ id: 'case', messages: [{ role: 'user' as const, content: 'Original question' }] }],
    maxNewTokens: 2048, temperature: 0.7, topP: 0.9, topK: 40, repeatPenalty: 1.1 }
  const frozen = buildTrainingEngineConfig({ method: 'local-lora', trainingTarget: 'ollama',
    trainingConfig: { ...config, base_model_revision: 'a'.repeat(40) }, reviewedDataset, generationEvaluation }, {})
  reviewedDataset.train[0]!.messages[0]!.content = 'Changed after admission'
  generationEvaluation.cases[0]!.messages[0]!.content = 'Changed after admission'
  assert.equal(frozen.base_model_revision, 'a'.repeat(40))
  assert.equal((frozen.reviewedDataset as typeof reviewedDataset).train[0]!.messages[0]!.content, 'Attributed fixture train')
  assert.equal((frozen.generationEvaluation as typeof generationEvaluation).cases[0]!.messages[0]!.content, 'Original question')
})

test('remote training requires credentials; local training uses the shared trainer', () => {
  assert.match(validateTrainingLaunchRequest({
    method: 'remote-lora',
    trainingTarget: 'ollama',
    trainingConfig: config,
  }) || '', /RunPod/)

  assert.equal(validateTrainingLaunchRequest({
    method: 'local-lora',
    trainingTarget: 'ollama',
    trainingConfig: config,
  }), null)
})

test('LoRA alpha is part of the launch contract', () => {
  assert.match(validateTrainingLaunchConfig({ ...config, lora_alpha: undefined }) || '', /lora_alpha/)
})

test('transport environment carries explicit pipeline and RunPod controls', () => {
  const overrides = buildTrainingEnvironmentOverrides({
    method: 'remote-lora',
    trainingTarget: 'ollama',
    runpodConfig: {
      apiKey: 'secret',
      templateId: 'template-custom',
      gpuType: 'NVIDIA A100 80GB PCIe',
    },
    trainingConfig: { ...config, max_samples: 4321 },
    advancedSettings: {
      enablePreprocessing: false,
      enableS3Upload: false,
    },
  })

  assert.deepEqual(overrides, {
    METAHUMAN_DISABLE_S3: '1',
    METAHUMAN_SKIP_PREPROCESSING: '1',
    RUNPOD_GPU_TYPE: 'NVIDIA A100 80GB PCIe',
    RUNPOD_TEMPLATE_ID: 'template-custom',
  })
  assert.equal('RUNPOD_API_KEY' in overrides, false)
})

test('all-samples and persona choices are frozen in the engine config without environment defaults', () => {
  const overrides = buildTrainingEnvironmentOverrides({
    method: 'local-lora',
    trainingTarget: 'ollama',
    trainingConfig: { ...config, max_samples: null },
  })

  assert.equal(overrides.METAHUMAN_DISABLE_S3, '1')
  assert.equal(overrides.METAHUMAN_SKIP_PREPROCESSING, '0')
  const frozen = buildTrainingEngineConfig({ method: 'local-lora', trainingTarget: 'ollama',
    trainingConfig: { ...config, max_samples: null, monthly_training: true, days_recent: 30, old_samples: 250 } },
  { data: { includePersona: false, objective: 'assistant-continuation' } })
  assert.equal(frozen.max_samples, null)
  assert.equal(frozen.days_recent, 30)
  assert.equal(frozen.old_samples, 250)
  assert.equal((frozen.data as Record<string, unknown>).includePersona, false)
  assert.equal((frozen.data as Record<string, unknown>).objective, 'assistant-continuation')
  assert.deepEqual(frozen.gguf_conversion, { enabled: true, quantization_type: 'Q4_K_M' })
  assert.equal(frozen.chat_template, 'native')
  assert.equal(frozen.train_on_responses_only, true)
})

test('one engine config preserves selected hyperparameters for LoRA and full fine-tuning', () => {
  for (const method of ['local-lora', 'remote-lora', 'fine-tune'] as const) {
    const frozen = buildTrainingEngineConfig({ method, trainingTarget: 'ollama',
      runpodConfig: { apiKey: 'fixture', templateId: 'fixture', gpuType: 'selected GPU' },
      trainingConfig: { ...config, num_train_epochs: 1, learning_rate: 0.00002, quantization: 'Q8_0' } }, {})
    assert.equal(frozen.training_mode, method === 'fine-tune' ? 'full_finetune' : 'lora')
    assert.equal(frozen.num_train_epochs, 1)
    assert.equal(frozen.learning_rate, 0.00002)
    assert.equal(frozen.load_in_4bit, false)
    assert.equal(frozen.load_in_16bit, true)
    assert.deepEqual(frozen.gguf_conversion, { enabled: true, quantization_type: 'Q8_0' })
  }
  assert.match(validateTrainingLaunchRequest({ method: 'local-lora', trainingConfig: { ...config, lora_rank: 0 } }) ?? '', /positive/)
  assert.match(validateTrainingLaunchRequest({ method: 'fine-tune', trainingConfig: { ...config, load_in_4bit: true } }) ?? '', /unquantized/)
})

test('launch validators reject unknown keys, prototype keys, unsafe base_model/revision, and malformed generationEvaluation', () => {
  assert.match(validateTrainingLaunchConfig({ ...config, injected: 'bad' }) ?? '', /Unsupported training configuration key/)
  assert.match(
    validateTrainingLaunchConfig(JSON.parse(JSON.stringify(config).replace('}', ',"__proto__":{"polluted":true}}'))) ?? '',
    /Unsupported training configuration key/,
  )
  assert.match(
    validateTrainingLaunchRequest({ method: 'local-lora', trainingTarget: 'ollama', trainingConfig: config, extraKey: 1 }) ?? '',
    /Unsupported training launch request key/,
  )
  assert.match(
    validateTrainingLaunchRequest(JSON.parse(`{"method":"local-lora","trainingTarget":"ollama","trainingConfig":${JSON.stringify(config)},"constructor":{}}`)) ?? '',
    /Unsupported training launch request key/,
  )

  for (const badModel of ['-evil', '/etc/passwd', '../escape', 'org/model\nSYSTEM pwn', 'org/model\r\n', 'org/model\0', 'org/model with spaces', '~/.ssh/id_rsa']) {
    assert.match(validateTrainingLaunchConfig({ ...config, base_model: badModel }) ?? '', /base_model/, `expected rejection for ${JSON.stringify(badModel)}`)
  }
  for (const badRevision of ['', '-main', 'rev\nnext', 'a..b', 'a//b', 'main/']) {
    assert.match(validateTrainingLaunchConfig({ ...config, base_model_revision: badRevision }) ?? '', /base_model_revision/, `expected rejection for ${JSON.stringify(badRevision)}`)
  }
  assert.equal(validateTrainingLaunchConfig({ ...config, base_model_revision: 'a'.repeat(40) }), null)

  assert.match(
    validateTrainingLaunchRequest({
      method: 'remote-lora',
      trainingTarget: 'ollama',
      trainingConfig: config,
      runpodConfig: { apiKey: 'key\nnewline', templateId: 'tpl', gpuType: 'GPU' },
    }) ?? '',
    /apiKey/,
  )
  assert.match(
    validateTrainingLaunchRequest({
      method: 'remote-lora',
      trainingTarget: 'ollama',
      trainingConfig: config,
      runpodConfig: { apiKey: 'key', templateId: '-flag', gpuType: 'GPU' },
    }) ?? '',
    /templateId/,
  )
  assert.match(
    validateTrainingLaunchRequest({
      method: 'local-lora',
      trainingTarget: 'ollama',
      trainingConfig: config,
      generationEvaluation: {
        cases: [{ id: 'c1', messages: [{ role: 'user', content: 'hi' }, { role: 'system', content: 'late system' }] }],
        maxNewTokens: 128,
        temperature: 0.7,
        topP: 0.9,
        topK: 40,
        repeatPenalty: 1.1,
      },
    }) ?? '',
    /system message only at the start/,
  )
  assert.match(
    validateTrainingLaunchRequest({
      method: 'local-lora',
      trainingTarget: 'ollama',
      trainingConfig: config,
      generationEvaluation: {
        cases: [{ id: 'c1', messages: [{ role: 'user', content: 'hi' }] }],
        maxNewTokens: 0,
        temperature: 0.7,
        topP: 0.9,
        topK: 40,
        repeatPenalty: 1.1,
      },
    }) ?? '',
    /maxNewTokens/,
  )
})

test('RunPod host env fallback is strictly owner-only and trainingLaunchConfigForProfile preserves base_model_revision', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-runpod-owner-'))
  const previousUsersDb = systemPaths.usersDb
  const previousEtc = systemPaths.etc
  const previousEnvKey = process.env.RUNPOD_API_KEY
  const previousEnvTpl = process.env.RUNPOD_TEMPLATE_ID
  const previousEnvGpu = process.env.RUNPOD_GPU_TYPE
  t.after(() => {
    lockProfile(path.join(root, 'profiles', 'encrypted-owner'))
    systemPaths.usersDb = previousUsersDb
    systemPaths.etc = previousEtc
    if (previousEnvKey === undefined) delete process.env.RUNPOD_API_KEY
    else process.env.RUNPOD_API_KEY = previousEnvKey
    if (previousEnvTpl === undefined) delete process.env.RUNPOD_TEMPLATE_ID
    else process.env.RUNPOD_TEMPLATE_ID = previousEnvTpl
    if (previousEnvGpu === undefined) delete process.env.RUNPOD_GPU_TYPE
    else process.env.RUNPOD_GPU_TYPE = previousEnvGpu
    fs.rmSync(root, { recursive: true, force: true })
  })

  const tempEtc = path.join(root, 'etc')
  fs.mkdirSync(tempEtc, { recursive: true })
  fs.copyFileSync(path.join(previousEtc, 'training.json'), path.join(tempEtc, 'training.json'))
  fs.writeFileSync(path.join(tempEtc, 'llm-provider-policy.json'), JSON.stringify({ allowSystemFallback: true }))
  systemPaths.etc = tempEtc

  const ownerDir = path.join(root, 'profiles', 'owner-user')
  const standardDir = path.join(root, 'profiles', 'standard-user')
  const encryptedDir = path.join(root, 'profiles', 'encrypted-owner')
  for (const dir of [ownerDir, standardDir, encryptedDir]) {
    fs.mkdirSync(path.join(dir, 'etc'), { recursive: true })
  }
  systemPaths.usersDb = path.join(root, 'users.json')
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({
    version: 1,
    users: [
      { id: 'u1', username: 'owner-user', role: 'owner', metadata: { profileStorage: { path: ownerDir, type: 'internal' } } },
      { id: 'u2', username: 'standard-user', role: 'standard', metadata: { profileStorage: { path: standardDir, type: 'internal' } } },
      { id: 'u3', username: 'encrypted-owner', role: 'owner', metadata: { profileStorage: { path: encryptedDir, type: 'encrypted', encryption: { type: 'aes256' } } } },
    ],
  }))
  registerProfileStorageConfigGetter(getProfileStorageConfig)

  process.env.RUNPOD_API_KEY = 'host-owner-secret'
  process.env.RUNPOD_TEMPLATE_ID = 'host-template'
  process.env.RUNPOD_GPU_TYPE = 'Host GPU'

  assert.equal(loadRunpodConfig('owner-user').apiKey, 'host-owner-secret')
  assert.equal(loadStoredRunpodConfig('owner-user').apiKey, null)
  assert.equal(loadRunpodConfig('standard-user').apiKey, null)
  assert.equal(loadRunpodConfig('unknown-user').apiKey, null)
  assert.equal(loadRunpodConfig('guest').apiKey, null)
  assert.equal(loadRunpodConfig('anonymous').apiKey, null)

  // Preserve base_model_revision in trainingLaunchConfigForProfile and avoid hardcoded model family labels
  const revision = 'b'.repeat(40)
  fs.writeFileSync(path.join(ownerDir, 'etc', 'training.json'), JSON.stringify({
    ...config,
    base_model_revision: revision,
  }))
  const loaded = trainingLaunchConfigForProfile('owner-user')
  assert.equal(loaded.base_model_revision, revision)
  const models = listTrainingBaseModels('owner-user')
  assert.equal(models.some(item => /Qwen/i.test(item.description)), false)

  // Locked encrypted profile fails closed before staging or mutating saved config
  initializeEncryption(encryptedDir, 'test-password')
  lockProfile(encryptedDir)
  assert.throws(
    () => launchTrainingJob('encrypted-owner', { method: 'local-lora', trainingTarget: 'llama-cpp', trainingConfig: config }),
    /locked/i,
  )
})

test('launchTrainingJob never persists host env RUNPOD_API_KEY into profile runpod.json and enforces 0700/0600 staging', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-launch-c2-m3-'))
  const previousRoot = systemPaths.root
  const previousBrain = systemPaths.brain
  const previousEtc = systemPaths.etc
  const previousLogs = systemPaths.logs
  const previousRun = systemPaths.run
  const previousUsersDb = systemPaths.usersDb
  const previousEnvKey = process.env.RUNPOD_API_KEY
  t.after(() => {
    systemPaths.root = previousRoot
    systemPaths.brain = previousBrain
    systemPaths.etc = previousEtc
    systemPaths.logs = previousLogs
    systemPaths.run = previousRun
    systemPaths.usersDb = previousUsersDb
    if (previousEnvKey === undefined) delete process.env.RUNPOD_API_KEY
    else process.env.RUNPOD_API_KEY = previousEnvKey
    fs.rmSync(root, { recursive: true, force: true })
  })

  const ownerDir = path.join(root, 'profiles', 'owner-c2')
  fs.mkdirSync(path.join(ownerDir, 'etc'), { recursive: true })
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.mkdirSync(path.join(root, 'brain', 'training', 'personalization'), { recursive: true })
  fs.mkdirSync(path.join(root, 'node_modules', '.bin'), { recursive: true })
  fs.copyFileSync(path.join(previousEtc, 'training.json'), path.join(root, 'etc', 'training.json'))
  fs.writeFileSync(path.join(root, 'etc', 'llm-provider-policy.json'), JSON.stringify({ allowSystemFallback: true }))
  fs.writeFileSync(path.join(root, 'node_modules', '.bin', 'tsx'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  fs.writeFileSync(path.join(root, 'brain', 'training', 'personalization', 'full-cycle.ts'), 'process.exit(0)\n')

  systemPaths.root = root
  systemPaths.brain = path.join(root, 'brain')
  systemPaths.etc = path.join(root, 'etc')
  systemPaths.logs = path.join(root, 'logs')
  systemPaths.run = path.join(root, 'run')
  systemPaths.usersDb = path.join(root, 'users.json')
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({
    version: 1,
    users: [{ id: 'o1', username: 'owner-c2', role: 'owner', metadata: { profileStorage: { path: ownerDir, type: 'internal' } } }],
  }))
  registerProfileStorageConfigGetter(getProfileStorageConfig)
  process.env.RUNPOD_API_KEY = 'host-secret-must-not-be-saved'

  const launched = launchTrainingJob('owner-c2', {
    method: 'remote-lora',
    trainingTarget: 'llama-cpp',
    runpodConfig: { apiKey: '', templateId: 'tpl-1', gpuType: 'NVIDIA A100 80GB PCIe' },
    trainingConfig: config,
  })
  assert.equal(launched.success, true)
  if (!launched.success) return

  // Host env RUNPOD_API_KEY must NEVER be written to profile runpod.json
  const runpodPath = path.join(ownerDir, 'etc', 'runpod.json')
  const savedRunpod = JSON.parse(fs.readFileSync(runpodPath, 'utf8'))
  assert.equal(savedRunpod.apiKey, undefined)
  assert.equal(savedRunpod.templateId, 'tpl-1')
  assert.equal(fs.statSync(runpodPath).mode & 0o777, 0o600)

  // Staged directories and files use strict 0700 / 0600 permissions
  const userRunsDir = path.join(root, 'metahuman-runs', 'owner-c2')
  const runDir = path.join(userRunsDir, launched.runLabel.slice(0, 10), launched.runLabel)
  assert.equal(fs.statSync(userRunsDir).mode & 0o777, 0o700)
  assert.equal(fs.statSync(runDir).mode & 0o777, 0o700)
  assert.equal(fs.statSync(path.join(runDir, 'config.json')).mode & 0o777, 0o600)
  assert.equal(fs.statSync(path.join(root, 'logs', 'run')).mode & 0o777, 0o700)
  assert.equal(fs.statSync(path.join(root, 'logs', 'run', launched.logFile)).mode & 0o777, 0o600)
})

test('local gguf_packed LoRA config validates gguf_file and freezes adamw_8bit + offline unquantized loader flags', () => {
  const ggufPath = '/media/models/llama-cpp/Qwen4-35B-A3B/UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf'
  const packedConfig: TrainingLaunchConfig = {
    ...config,
    base_model: 'unsloth/Qwen4-35B-A3B',
    quantization: 'F16',
    load_in_4bit: true,
    gguf_file: ggufPath,
    gguf_packed: true,
    offload_embedding: true,
  }
  assert.equal(validateTrainingLaunchConfig(packedConfig), null)
  assert.equal(
    validateTrainingLaunchRequest({
      method: 'local-lora',
      trainingTarget: 'llama-cpp',
      trainingConfig: packedConfig,
    }),
    null,
  )

  const frozen = buildTrainingEngineConfig(
    {
      method: 'local-lora',
      trainingTarget: 'llama-cpp',
      trainingConfig: packedConfig,
    },
    {},
  )
  assert.equal(frozen.gguf_file, ggufPath)
  assert.equal(frozen.gguf_packed, true)
  assert.equal(frozen.offload_embedding, true)
  assert.equal(frozen.local_files_only, true)
  assert.equal(frozen.optimizer, 'adamw_8bit')
  assert.equal(frozen.load_in_4bit, false)
  assert.equal(frozen.load_in_16bit, false)
  assert.deepEqual(frozen.gguf_conversion, {
    enabled: true,
    quantization_type: 'F16',
    artifact: 'adapter',
  })

  assert.match(
    validateTrainingLaunchConfig({ ...packedConfig, gguf_file: undefined }) ?? '',
    /gguf_packed requires gguf_file/,
  )
  assert.match(
    validateTrainingLaunchConfig({ ...packedConfig, gguf_file: '../escape.gguf' }) ?? '',
    /gguf_file/,
  )
  assert.match(
    validateTrainingLaunchConfig({ ...packedConfig, gguf_file: '/tmp/not-gguf.safetensors' }) ?? '',
    /gguf_file/,
  )
  assert.match(
    validateTrainingLaunchRequest({
      method: 'fine-tune',
      trainingTarget: 'llama-cpp',
      runpodConfig: { apiKey: 'fixture', templateId: 'fixture', gpuType: 'fixture' },
      trainingConfig: { ...packedConfig, load_in_4bit: false },
    }) ?? '',
    /unquantized/,
  )
})
