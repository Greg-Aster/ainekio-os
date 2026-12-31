import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createHash } from 'node:crypto'
import { registerProfileStorageConfigGetter } from '../storage/path-builder.js'
import {
  DEFAULT_AUTOMATIC_TRAINING_CONFIG,
  MIN_LOCAL_TRAINING_CUDA0_FREE_MIB,
  automaticTrainingLaunchRequest,
  buildAnchorMixedDataset,
  evaluateAutomaticTrainingReadiness,
  evaluatePostWakeCanaryAndRollback,
  getAutomaticTrainingStatus,
  parseAutomaticTrainingConfig,
  promoteSleepPersonaLoraCandidate,
  promoteSleepSpecialistLoraCandidate,
  readAdapterLineage,
  recordAdapterLineageEntry,
  runAutomaticCodingConsolidationForSleep,
  runAutomaticToolLoopConsolidationForSleep,
  runAutomaticTrainingForSleep,
  saveAutomaticTrainingConfig,
  unloadLoadedLlamaCppModelsForLocalTraining,
  verifyImmutableBenchmarkIntegrity,
  waitForLlamaCppCuda0Release,
  warmLlamaCppModelAfterLocalTraining,
} from './training-automation.js'
import {
  extractVerifiedToolLoopTrajectories,
  readVerifiedToolLoopTrajectories,
  verifyToolLoopTrajectoryReceipts,
} from './environment-training-bank.js'
import { ExecutionStore } from '../durable-execution/store.js'
import { ExecutionCheckpointer } from '../durable-execution/checkpointer.js'
import { randomUUID } from 'node:crypto'
import { countAcceptedPersonaLoraRuns } from '../persona/persona-lora-lifecycle.js'
import { episodicSourceHash, type EpisodicEvent } from '../memory/memory.js'
import { CURATOR_POLICY_VERSION } from '../nodes/curator/contracts.js'
import { curatedRecordFilename, writeCuratedMemory } from '../nodes/curator/curated-store.js'
import { parseCuratorResponse } from '../nodes/curator/curator-llm.node.js'
import { assembleCuratorSources } from '../nodes/curator/source-assembler.js'

function selection(count = 1600, evaluation = 160) {
  return { train: Array.from({ length: count }, (_, index) => ({ id: 'sample-' + index })),
    evaluation: Array.from({ length: evaluation }, (_, index) => ({ id: 'eval-' + index })) }
}

const FIXTURE_BEHAVIORAL_CASES = [
  {
    prompt: 'Play around and explore the room while talking out loud.',
    baseline: 'Walking forward and checking clearance.',
    candidate: 'Perking up and checking clearance before stepping out.',
  },
]

test('automatic training is disabled by default and shares trainer target support', () => {
  assert.equal(parseAutomaticTrainingConfig(undefined).enabled, false)
  for (const trainingTarget of ['llama-cpp', 'ollama']) {
    assert.equal(parseAutomaticTrainingConfig({ trainingTarget }).trainingTarget, trainingTarget)
  }
  assert.throws(() => parseAutomaticTrainingConfig({ ...DEFAULT_AUTOMATIC_TRAINING_CONFIG, method: 'local-lora', trainingTarget: 'retired-provider' }), /trainingTarget must be llama-cpp or ollama/)
  assert.throws(
    () => parseAutomaticTrainingConfig({ ...DEFAULT_AUTOMATIC_TRAINING_CONFIG, learningRate: 0 }),
    /learning_rate/,
  )
})

test('Sleep admission requires the active owner, successful preparation, new data and one finite launch', async () => {
  const controller = new AbortController()
  const startedAt = '2026-09-09T01:00:00.000Z'
  const now = Date.parse('2026-09-09T01:10:00.000Z')
  const session = { id: 'sleep-fixture', username: 'fixture', state: 'running', currentStageId: 'train-personalization', startedAt,
    stages: [{ id: 'organize-memory', state: 'completed' }, { id: 'curate-memory', state: 'completed' }] }
  const input = { config: { ...DEFAULT_AUTOMATIC_TRAINING_CONFIG, enabled: true, maxRuntimeMinutes: 25 },
    selection: selection(), history: { assignments: {}, completedSampleIds: [] }, runs: [], runningProcesses: [], remoteCredentialsConfigured: false }
  let launches = 0
  let waits = 0
  const dependencies = {
    sleep: () => ({ currentSession: session }) as any,
    runtime: (username: string, cutoff?: number) => {
      assert.equal(username, 'fixture')
      assert.equal(cutoff, Date.parse(startedAt))
      return input as any
    },
    now: () => now,
    launch: (username: string, request: any, admission: any) => {
      launches++
      assert.equal(username, 'fixture')
      assert.equal(request.advancedSettings.enablePreprocessing, false)
      assert.deepEqual(admission, { sessionId: session.id, cutoff: startedAt, deadline: '2026-09-09T01:35:00.000Z' })
      return { success: true as const, status: 200 as const, pid: 123, runLabel: 'fixture-run', logFile: 'fixture.log', agentName: 'full-cycle-local' as const, message: 'started' }
    },
    wait: async (username: string, pid: number, label: string, signal: AbortSignal) => {
      waits++
      assert.deepEqual([username, pid, label, signal], ['fixture', 123, 'fixture-run', controller.signal])
    },
    fetch: async () => Response.json({ data: [] }),
  }
  await assert.rejects(runAutomaticTrainingForSleep('other', session.id, controller.signal, dependencies), /active Sleep stage/)
  session.stages[1].state = 'failed'
  assert.equal((await runAutomaticTrainingForSleep('fixture', session.id, controller.signal, dependencies)).skipped, true)
  session.stages[1].state = 'completed'
  input.config.enabled = false
  assert.equal((await runAutomaticTrainingForSleep('fixture', session.id, controller.signal, dependencies)).skipped, true)
  assert.equal(launches, 0)
  input.config.enabled = true
  assert.deepEqual(await runAutomaticTrainingForSleep('fixture', session.id, controller.signal, dependencies), {
    trained: true, runLabel: 'fixture-run', activation: 'review-required',
  })
  assert.equal(launches, 1)
  assert.equal(waits, 1)
  await assert.rejects(runAutomaticTrainingForSleep('fixture', session.id, controller.signal, {
    ...dependencies, wait: async () => { throw new Error('worker cancelled after wake') },
  }), /worker cancelled after wake/)
  controller.abort(new Error('sleep was interrupted'))
  await assert.rejects(runAutomaticTrainingForSleep('fixture', session.id, controller.signal, dependencies), /sleep was interrupted/)
  assert.equal(launches, 2)
})

test('automatic policy persists in the shared profile training config without deleting manual settings', t => {
  const username = `automatic-training-${process.pid}`
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-automatic-training-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: root, type: 'internal' }
    : undefined)
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.writeFileSync(path.join(root, 'etc', 'training.json'), JSON.stringify({
    base_model: 'profile-model',
    data: { includePersona: true },
  }))

  const automatic = saveAutomaticTrainingConfig(
    username,
    { ...DEFAULT_AUTOMATIC_TRAINING_CONFIG, enabled: true },
    new Date('2026-01-03T00:00:00.000Z'),
  )
  const persisted = JSON.parse(fs.readFileSync(path.join(root, 'etc', 'training.json'), 'utf8'))
  assert.equal(automatic.updatedAt, '2026-01-03T00:00:00.000Z')
  assert.equal(persisted.base_model, 'profile-model')
  assert.deepEqual(persisted.data, { includePersona: true })
  assert.deepEqual(persisted.automatic, automatic)
})

test('readiness requires refined, valid, sufficiently new data', () => {
  const config = { ...DEFAULT_AUTOMATIC_TRAINING_CONFIG, enabled: true }
  const ready = evaluateAutomaticTrainingReadiness(config, selection(), [], [], false, Date.parse('2026-01-03T00:00:00.000Z'))
  assert.equal(ready.eligible, true)

  const blocked = evaluateAutomaticTrainingReadiness(
    config,
    selection(0, 0),
    [],
    [],
    false,
    Date.parse('2026-01-03T00:00:00.000Z'),
  )
  assert.equal(blocked.eligible, false)
  assert.equal(blocked.blockers.length, 3)
})

test('readiness enforces new-sample and cooldown thresholds after a completed run', () => {
  const config = { ...DEFAULT_AUTOMATIC_TRAINING_CONFIG, enabled: true }
  const data = selection()
  const readiness = evaluateAutomaticTrainingReadiness(
    config,
    data,
    [{
      startTime: '2026-01-01T00:00:00.000Z',
      endTime: '2026-01-01T01:00:00.000Z',
      status: 'completed',
    }],
    [],
    false,
    Date.parse('2026-01-02T00:00:00.000Z'),
    { assignments: {}, completedSampleIds: data.train.slice(0, 1580).map(row => row.id) },
  )
  assert.equal(readiness.eligible, false)
  assert.equal(readiness.newSamplesSinceLastRun, 20)
  assert.match(readiness.blockers.join(' '), /more new samples/)
  assert.match(readiness.blockers.join(' '), /Cooldown/)
})

test('readiness blocks on unconfirmed cleanup and handles invalid run timestamps safely', () => {
  const config = { ...DEFAULT_AUTOMATIC_TRAINING_CONFIG, enabled: true }
  const data = selection()
  const blockedByCleanup = evaluateAutomaticTrainingReadiness(
    config,
    data,
    [{ startTime: 'not-a-timestamp', endTime: 'also-invalid', status: 'failed' }],
    [],
    false,
    Date.parse('2026-01-03T00:00:00.000Z'),
    { assignments: {}, completedSampleIds: [] },
    [{ runLabel: '2026-01-02T00-00-00-000Z', podId: 'pod-1', podName: 'metahuman-training-owner-2026-01-02T00-00-00-000Z' }],
  )
  assert.equal(blockedByCleanup.eligible, false)
  assert.equal(blockedByCleanup.cooldownEndsAt, null)
  assert.match(blockedByCleanup.blockers.join(' '), /unconfirmed RunPod cleanup/i)

  const invalidOnly = evaluateAutomaticTrainingReadiness(
    config,
    data,
    [{ startTime: 'not-a-timestamp', status: 'failed' }],
    [],
    false,
    Date.parse('2026-01-03T00:00:00.000Z'),
  )
  assert.equal(invalidOnly.eligible, true)
  assert.equal(invalidOnly.cooldownEndsAt, null)
})

test('automatic policy maps every launch control into the shared training request', t => {
  const username = `automatic-launch-${process.pid}`
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-automatic-launch-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  registerProfileStorageConfigGetter(candidate => candidate === username
    ? { path: root, type: 'internal' }
    : undefined)
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.writeFileSync(path.join(root, 'etc', 'runpod.json'), JSON.stringify({
    apiKey: 'saved-secret',
    templateId: 'manual-template',
    gpuType: 'manual-gpu',
  }))

  const configured = {
    ...DEFAULT_AUTOMATIC_TRAINING_CONFIG,
    method: 'remote-lora' as const,
    trainingTarget: 'ollama' as const,
    baseModel: 'custom/model',
    baseModelRevision: 'a'.repeat(40),
    loadIn4bit: true,
    modeFilter: 'environment' as const,
    epochs: 9,
    maxSamples: null,
    useRollingWindow: true,
    recentDays: 45,
    olderSamples: 678,
    loraRank: 32,
    loraAlpha: 64,
    learningRate: 0.0001,
    batchSize: 2,
    gradientAccumulationSteps: 12,
    maxSequenceLength: 4096,
    quantization: 'Q5_K_M',
    runpodTemplateId: 'automatic-template',
    runpodGpuType: 'automatic-gpu',
    enableS3Upload: true,
  }
  const request = automaticTrainingLaunchRequest(username, configured)

  assert.deepEqual(request.runpodConfig, {
    apiKey: 'saved-secret',
    templateId: 'automatic-template',
    gpuType: 'automatic-gpu',
  })
  assert.deepEqual(request.trainingConfig, {
    base_model: 'custom/model',
    base_model_revision: 'a'.repeat(40),
    num_train_epochs: 9,
    max_samples: null,
    monthly_training: true,
    days_recent: 45,
    old_samples: 678,
    lora_rank: 32,
    lora_alpha: 64,
    learning_rate: 0.0001,
    per_device_train_batch_size: 2,
    gradient_accumulation_steps: 12,
    max_seq_length: 4096,
    quantization: 'Q5_K_M',
    skipGguf: false,
    load_in_4bit: true,
    mode_filter: 'environment',
  })
  assert.deepEqual(request.advancedSettings, {
    enablePreprocessing: false,
    enableS3Upload: true,
  })
})

test('the training-data composition API persists full payload and retains sibling profile configuration', async t => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { parseTrainingDataSettings } = await import('./training-schema.js')
  const { registerProfileStorageConfigGetter } = await import('../storage/path-builder.js')
  const { handleGetTrainingData, handleUpdateTrainingData } = await import('../api/handlers/training.js')
  const username = `automatic-ui-${process.pid}`
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'automatic-ui-api-'))
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  const file = path.join(root, 'etc/training.json')
  fs.writeFileSync(file, JSON.stringify({ base_model: 'retained-model', automatic: { enabled: false } }))
  const settings = parseTrainingDataSettings({ objectivesByMode: { dual: 'assistant-continuation', environment: 'human-continuation' } })
  const req = { user: { isAuthenticated: true, role: 'owner' as const, username }, body: settings } as any
  const saved = await handleUpdateTrainingData(req)
  assert.equal(saved.status, 200, JSON.stringify(saved))
  assert.deepEqual((await handleGetTrainingData(req)).data?.config, settings)
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(persisted.base_model, 'retained-model')
  assert.deepEqual(persisted.automatic, { enabled: false })
  assert.deepEqual(persisted.data, settings)
  for (const body of [{ ...settings, unknownOption: true }, { ...settings, objectivesByMode: { dual: 'invalid' } }]) {
    assert.equal((await handleUpdateTrainingData({ ...req, body })).status, 400)
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).data, settings)
  }
})

test('Stage 1/2 readiness blocks training until minimumTrainableSamples and evaluation split are met', () => {
  const config = parseAutomaticTrainingConfig({
    enabled: true,
    minimumTrainableSamples: 40,
    minimumNewSamples: 15,
    cooldownHours: 24,
    loadIn4bit: true,
    modeFilter: 'environment',
    autoActivateInSleep: true,
  })
  const belowMin = evaluateAutomaticTrainingReadiness(config, selection(39, 5), [], [], false, Date.parse('2026-11-10T02:00:00Z'))
  assert.equal(belowMin.eligible, false)
  assert.match(belowMin.blockers.join(' '), /Need 1 more eligible training samples/)

  const missingEval = evaluateAutomaticTrainingReadiness(config, selection(40, 0), [], [], false, Date.parse('2026-11-10T02:00:00Z'))
  assert.equal(missingEval.eligible, false)
  assert.match(missingEval.blockers.join(' '), /independent evaluation group is required/i)

  const ready = evaluateAutomaticTrainingReadiness(config, selection(40, 4), [], [], false, Date.parse('2026-11-10T02:00:00Z'))
  assert.equal(ready.eligible, true)
  assert.deepEqual(ready.blockers, [])
})

test('autoActivateInSleep graduates a passing Persona LoRA, updates models.ini and models.json, and rejects failed quality gates', async t => {
  const username = `sleep-grad-${process.pid}`
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-sleep-graduation-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)

  const toolLoopPath = '/home/fixture/metahuman/out/environment-action-selector/training/tool-loop-distilled-9b-v6-20261207/final/merged-gguf/adapter-gguf/adapter.F16.gguf'
  const priorPersonaPath = path.join(root, 'out', 'adapters', '2026-11-01', '2026-11-01T02-00-00-000Z', 'adapter', 'adapter.gguf')

  const etcDir = path.join(root, 'etc')
  fs.mkdirSync(etcDir, { recursive: true })
  const modelsJsonPath = path.join(etcDir, 'models.json')
  const writeInitialModelsJson = () => {
    fs.writeFileSync(modelsJsonPath, JSON.stringify({
      version: '1.0.0',
      description: 'Fixture registry',
      globalSettings: { includePersonaSummary: true, environmentClassifierEnabled: true },
      defaults: { persona: 'llama-cpp.qwen3.5:9b' },
      models: {
        'llama-cpp.qwen3.5:9b': {
          provider: 'llama-cpp',
          model: 'qwen3.5:9b',
          baseModel: 'unsloth/Qwen3.5-9B',
          adapters: [],
          roles: ['persona', 'autonomy'],
          capabilities: ['text', 'image'],
          description: 'Base Qwen3.5 9B',
          options: { endpoint: 'http://127.0.0.1:8080', model: 'qwen3.5:9b', contextWindow: 262144, temperature: 0.7, lora: [] },
        },
        'llama-cpp-lora.d2b6617060189f3a': {
          provider: 'llama-cpp',
          model: 'qwen3.5:9b',
          baseModel: 'unsloth/Qwen3.5-9B',
          adapters: [toolLoopPath],
          roles: ['persona', 'planner', 'autonomy', 'environmentVision'],
          capabilities: ['text', 'image'],
          description: 'Tool-loop 9B specialist',
          options: {
            endpoint: 'http://127.0.0.1:8080',
            model: 'qwen3.5:9b',
            contextWindow: 262144,
            promptDistilled: true,
            lora: [{ path: toolLoopPath, scale: 1 }],
          },
          metadata: { source: 'environment-specialist-training', specialist: 'tool-loop', promptDistilled: true },
        },
      },
      cognitiveModeMappings: {
        dual: { persona: 'llama-cpp.qwen3.5:9b' },
        environment: { persona: 'llama-cpp-lora.d2b6617060189f3a', autonomy: 'llama-cpp-lora.d2b6617060189f3a' },
      },
    }, null, 2))
  }
  writeInitialModelsJson()

  const modelsIniPath = path.join(root, 'models.ini')
  const writeInitialModelsIni = () => {
    fs.writeFileSync(modelsIniPath, [
      'version = 1',
      '',
      '[qwen3.5:9b]',
      'alias = qwen3.5:9b',
      'model = /models/Qwen3.5-9B-Q4_K_M.gguf',
      `lora-scaled = ${toolLoopPath}:0,${priorPersonaPath}:0`,
      'ctx-size = 0',
      '',
      '[environment-0.8b-base]',
      'alias = environment-0.8b-base',
      'lora-scaled = /models/triage.gguf:0',
      '',
    ].join('\n'))
  }
  writeInitialModelsIni()

  const writeCandidate = (
    runLabel: string,
    qualityGate: 'passed' | 'failed',
    options: { trainingSamples?: number; cases?: typeof FIXTURE_BEHAVIORAL_CASES } = {},
  ) => {
    const trainingSamples = options.trainingSamples ?? 1600
    const cases = options.cases ?? FIXTURE_BEHAVIORAL_CASES
    const date = runLabel.slice(0, 10)
    const runDir = path.join(root, 'out', 'adapters', date, runLabel)
    const candidateDir = path.join(runDir, 'adapter')
    fs.mkdirSync(candidateDir, { recursive: true })
    const adapterGgufPath = path.join(candidateDir, 'adapter.gguf')
    fs.writeFileSync(adapterGgufPath, `gguf-${runLabel}`)
    const resultPayload = JSON.stringify({
      version: 1,
      status: 'candidate',
      datasetId: 'a'.repeat(64),
      baseModel: 'unsloth/Qwen3.5-9B',
      trainingSamples,
      qualityGate,
      baselineLoss: 1.5,
      candidateLoss: qualityGate === 'passed' ? 1.1 : 1.9,
      ...(cases.length > 0 ? { cases } : {}),
    }, null, 2)
    fs.writeFileSync(path.join(candidateDir, 'training-result.json'), resultPayload)
    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
      version: 2,
      runLabel,
      username,
      method: 'local-lora',
      trainingTarget: 'llama-cpp',
      baseModel: 'unsloth/Qwen3.5-9B',
      status: qualityGate === 'passed' ? 'candidate' : 'rejected',
      candidateDirectory: candidateDir,
      datasetId: 'a'.repeat(64),
      trainingSamples,
      qualityGate,
    }, null, 2))
    return { runDir, candidateDir, adapterGgufPath: fs.realpathSync(adapterGgufPath), resultPayload }
  }

  // 1) Failed quality gate MUST refuse activation without mutating models.ini or models.json
  const failedRunLabel = '2026-11-05T02-00-00-000Z'
  const failedCand = writeCandidate(failedRunLabel, 'failed')
  const systemctlCalls: string[][] = []
  const rejectedResult = await promoteSleepPersonaLoraCandidate(username, failedRunLabel, {
    modelsIniPath,
    systemctl: async args => { systemctlCalls.push(args); return { stdout: 'active', exitCode: 0 } },
    now: () => Date.parse('2026-11-05T02:30:00.000Z'),
  })
  assert.deepEqual(rejectedResult, {
    trained: true,
    runLabel: failedRunLabel,
    activation: 'quality-gate-rejected',
  })
  assert.equal(fs.existsSync(path.join(failedCand.runDir, 'review.json')), false)
  assert.equal(systemctlCalls.length, 0)
  assert.equal(JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8')).globalSettings.includePersonaSummary, true)
  assert.equal(fs.readFileSync(modelsIniPath, 'utf8').includes(failedCand.adapterGgufPath), false)

  // 1b) Under-1500 sample count OR empty behavioral cases MUST block automatic Stage-3 graduation
  const underSampleLabel = '2026-11-05T03-00-00-000Z'
  writeCandidate(underSampleLabel, 'passed', { trainingSamples: 226, cases: FIXTURE_BEHAVIORAL_CASES })
  const underSampleResult = await promoteSleepPersonaLoraCandidate(username, underSampleLabel, {
    modelsIniPath,
    systemctl: async args => { systemctlCalls.push(args); return { stdout: 'active', exitCode: 0 } },
    now: () => Date.parse('2026-11-05T03:30:00.000Z'),
  })
  assert.equal(underSampleResult.activation, 'review-required')
  assert.equal(JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8')).globalSettings.includePersonaSummary, true)

  const emptyCasesLabel = '2026-11-05T04-00-00-000Z'
  writeCandidate(emptyCasesLabel, 'passed', { trainingSamples: 1600, cases: [] })
  const emptyCasesResult = await promoteSleepPersonaLoraCandidate(username, emptyCasesLabel, {
    modelsIniPath,
    systemctl: async args => { systemctlCalls.push(args); return { stdout: 'active', exitCode: 0 } },
    now: () => Date.parse('2026-11-05T04:30:00.000Z'),
  })
  assert.equal(emptyCasesResult.activation, 'review-required')
  assert.equal(JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8')).globalSettings.includePersonaSummary, true)
  assert.equal(systemctlCalls.length, 0)

  // 2) Passing quality gate via runAutomaticTrainingForSleep activates Persona LoRA cleanly
  const passRunLabel = '2026-11-06T02-00-00-000Z'
  const passCand = writeCandidate(passRunLabel, 'passed')
  const controller = new AbortController()
  const startedAt = '2026-11-06T02:00:00.000Z'
  const sleepSession = {
    id: 'sleep-auto-grad',
    username,
    state: 'running',
    currentStageId: 'train-personalization',
    startedAt,
    stages: [
      { id: 'organize-memory', state: 'completed' },
      { id: 'review-persona', state: 'completed' },
      { id: 'curate-memory', state: 'completed' },
    ],
  }
  const activated = await runAutomaticTrainingForSleep(username, sleepSession.id, controller.signal, {
    sleep: () => ({ currentSession: sleepSession }) as any,
    runtime: () => ({
      config: parseAutomaticTrainingConfig({
        enabled: true,
        method: 'local-lora',
        trainingTarget: 'llama-cpp',
        minimumTrainableSamples: 40,
        minimumNewSamples: 15,
        cooldownHours: 24,
        baseModel: 'unsloth/Qwen3.5-9B',
        loadIn4bit: true,
        modeFilter: 'environment',
        autoActivateInSleep: true,
      }),
      selection: selection(50, 5),
      history: { assignments: {}, completedSampleIds: [] },
      runs: [],
      runningProcesses: [],
      remoteCredentialsConfigured: false,
      unconfirmedCleanup: [],
    }) as any,
    launch: (_user, request) => {
      assert.equal(request.trainingConfig.load_in_4bit, true)
      assert.equal(request.trainingConfig.mode_filter, 'environment')
      return {
        success: true as const,
        status: 200 as const,
        pid: 456,
        runLabel: passRunLabel,
        logFile: 'sleep-grad.log',
        agentName: 'full-cycle-local' as const,
        message: 'started',
      }
    },
    wait: async () => {},
    fetch: async () => Response.json({ data: [] }),
    modelsIniPath,
    systemctl: async args => {
      systemctlCalls.push(args)
      return { stdout: 'active', exitCode: 0 }
    },
    now: () => Date.parse('2026-11-06T02:45:00.000Z'),
  })
  assert.deepEqual(activated, {
    trained: true,
    runLabel: passRunLabel,
    activation: 'activated',
    personaPromptInjection: false,
  })

  // Verify Sleep review.json receipt
  const review = JSON.parse(fs.readFileSync(path.join(passCand.runDir, 'review.json'), 'utf8'))
  assert.equal(review.decision, 'accepted')
  assert.equal(review.autoApprovedBy, 'sleep-workflow')
  assert.equal(review.servingIdentity, 'sleep-offline-verified')
  assert.equal(review.notes, 'Automatically verified by Sleep independent held-out loss and behavioral tool-loop evaluation quality gate.')
  assert.deepEqual(review.cases, FIXTURE_BEHAVIORAL_CASES)
  assert.equal(review.artifactReceiptHash, createHash('sha256').update(passCand.resultPayload).digest('hex'))
  assert.deepEqual(review.servingConfiguration, {
    endpoint: 'http://127.0.0.1:8080',
    model: 'qwen3.5:9b',
    lora: [{ path: passCand.adapterGgufPath, scale: 1 }],
  })

  // Verify models.ini replaced prior profile persona adapter while preserving tool-loop specialist
  const updatedIni = fs.readFileSync(modelsIniPath, 'utf8')
  assert.ok(updatedIni.includes(`${toolLoopPath}:0`), 'must preserve paired tool-loop adapter')
  assert.ok(updatedIni.includes(`${passCand.adapterGgufPath}:0`), 'must register new persona adapter at scale 0')
  assert.equal(updatedIni.includes(priorPersonaPath), false, 'must replace prior profile persona adapter')
  assert.deepEqual(systemctlCalls, [
    ['--user', 'is-active', 'llama-cpp.service'],
    ['--user', 'restart', 'llama-cpp.service'],
  ])

  // Verify models.json registration, co-loading on environment.persona, and includePersonaSummary: false
  const updatedRegistry = JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8'))
  assert.equal(updatedRegistry.globalSettings.includePersonaSummary, false)
  assert.equal(updatedRegistry.globalSettings.environmentClassifierEnabled, true)
  const newPersonaId = updatedRegistry.defaults.persona
  assert.match(newPersonaId, /^llama-cpp-lora\.[a-f0-9]{16}$/)
  assert.equal(updatedRegistry.cognitiveModeMappings.dual.persona, newPersonaId)
  assert.deepEqual(updatedRegistry.models[newPersonaId].options.lora, [{ path: passCand.adapterGgufPath, scale: 1 }])
  assert.equal(updatedRegistry.models[newPersonaId].metadata.trainingRunLabel, passRunLabel)
  assert.equal(updatedRegistry.models[newPersonaId].metadata.personaLoraPath, passCand.adapterGgufPath)
  assert.equal(updatedRegistry.models[newPersonaId].metadata.personaLoraSource, 'sleep-workflow')

  // Environment persona keeps tool-loop specialist model ID with Persona LoRA prepended in options.lora
  assert.equal(updatedRegistry.cognitiveModeMappings.environment.persona, 'llama-cpp-lora.d2b6617060189f3a')
  const envPersonaModel = updatedRegistry.models['llama-cpp-lora.d2b6617060189f3a']
  assert.deepEqual(envPersonaModel.options.lora, [
    { path: passCand.adapterGgufPath, scale: 1 },
    { path: toolLoopPath, scale: 1 },
  ])
  assert.equal(envPersonaModel.metadata.personaLoraPath, passCand.adapterGgufPath)
  assert.equal(envPersonaModel.metadata.trainingRunLabel, passRunLabel)
  assert.equal(envPersonaModel.metadata.trainingActivatedAt, '2026-11-06T02:45:00.000Z')

  // 3) Second graduation replaces prior persona LoRA cleanly without restarting inactive service
  const secondRunLabel = '2026-11-08T02-00-00-000Z'
  const secondCand = writeCandidate(secondRunLabel, 'passed')
  const secondSystemctlCalls: string[][] = []
  const secondResult = await promoteSleepPersonaLoraCandidate(username, secondRunLabel, {
    modelsIniPath,
    systemctl: async args => {
      secondSystemctlCalls.push(args)
      return { stdout: 'inactive', exitCode: 3 }
    },
    now: () => Date.parse('2026-11-08T02:45:00.000Z'),
  })
  assert.deepEqual(secondResult, {
    trained: true,
    runLabel: secondRunLabel,
    activation: 'activated',
    personaPromptInjection: false,
  })
  assert.deepEqual(secondSystemctlCalls, [['--user', 'is-active', 'llama-cpp.service']])
  const finalRegistry = JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8'))
  const secondPersonaId = finalRegistry.defaults.persona
  assert.notEqual(secondPersonaId, newPersonaId)
  assert.equal(Object.hasOwn(finalRegistry.models, newPersonaId), false, 'superseded unreferenced Sleep Persona LoRA must be pruned from models.json')
  assert.equal(Object.hasOwn(finalRegistry.models, secondPersonaId), true, 'new Sleep Persona LoRA must be retained in models.json')
  assert.deepEqual(finalRegistry.models['llama-cpp-lora.d2b6617060189f3a'].options.lora, [
    { path: secondCand.adapterGgufPath, scale: 1 },
    { path: toolLoopPath, scale: 1 },
  ])
  const finalIni = fs.readFileSync(modelsIniPath, 'utf8')
  assert.ok(finalIni.includes(`${secondCand.adapterGgufPath}:0`))
  assert.ok(finalIni.includes(`${toolLoopPath}:0`))
  assert.equal(finalIni.includes(passCand.adapterGgufPath), false)
})

test('getAutomaticTrainingStatus applies automatic.modeFilter so dual curated records are excluded from readiness.trainableSamples', t => {
  const username = `automatic-mode-filter-${process.pid}`
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-automatic-mode-filter-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)

  const etcDir = path.join(root, 'etc')
  const episodicDir = path.join(root, 'memory', 'episodic', '2026')
  fs.mkdirSync(etcDir, { recursive: true })
  fs.mkdirSync(episodicDir, { recursive: true })

  const addCuratedConversations = (mode: 'dual' | 'environment', sessionPrefix: string, count: number) => {
    const sources: EpisodicEvent[] = []
    for (let index = 0; index < count; index++) {
      const baseMs = Date.parse('2026-10-01T00:00:00.000Z') + (mode === 'dual' ? 0 : 100_000) + index * 10_000
      sources.push(
        {
          id: `${sessionPrefix}-${index}-user`,
          type: 'conversation',
          timestamp: new Date(baseMs).toISOString(),
          content: `${mode} user turn ${index}`,
          metadata: {
            role: 'user',
            sessionId: `${sessionPrefix}-session-${index}`,
            cognitiveMode: mode,
            idempotencyKey: `${sessionPrefix}-${index}:user`,
          },
        },
        {
          id: `${sessionPrefix}-${index}-assistant`,
          type: 'conversation',
          timestamp: new Date(baseMs + 1000).toISOString(),
          content: `${mode} assistant reply ${index}`,
          metadata: {
            role: 'assistant',
            sessionId: `${sessionPrefix}-session-${index}`,
            cognitiveMode: mode,
            idempotencyKey: `${sessionPrefix}-${index}:assistant`,
          },
        },
      )
    }

    const assembly = assembleCuratorSources(sources.map(source => ({
      ...source,
      path: path.join(episodicDir, `${source.id}.json`),
    })))
    const curatedBySourceId = new Map<string, { recordId: string; recordFile: string }>()
    for (const candidate of assembly.memories) {
      const curated = parseCuratorResponse(
        JSON.stringify({ conversationalEssence: `${mode} exchange`, suitableForTraining: true }),
        candidate,
        '2026-10-02T00:00:00.000Z',
      )
      writeCuratedMemory(username, curated)
      const recordFile = curatedRecordFilename(curated)
      for (const sourceId of curated.sourceMemoryIds) {
        curatedBySourceId.set(sourceId, { recordId: curated.id, recordFile })
      }
    }

    for (const source of sources) {
      const review = curatedBySourceId.get(source.id)!
      const persisted: EpisodicEvent = {
        ...source,
        metadata: {
          ...source.metadata,
          processed: true,
          curated: true,
          curatorRecordId: review.recordId,
          curatorRecordFile: review.recordFile,
          curatorSourceHash: episodicSourceHash(source),
          curatorPolicyVersion: CURATOR_POLICY_VERSION,
          curationStatus: 'accepted',
        },
      }
      fs.writeFileSync(path.join(episodicDir, `${source.id}.json`), `${JSON.stringify(persisted, null, 2)}\n`)
    }
  }

  const writeTrainingConfig = (modeFilter?: 'environment') => {
    fs.writeFileSync(path.join(etcDir, 'training.json'), JSON.stringify({
      data: {
        objective: 'assistant-continuation',
        objectivesByMode: {
          dual: 'assistant-continuation',
          environment: 'assistant-continuation',
        },
        includePersona: false,
        evaluationPercent: 10,
      },
      automatic: {
        ...DEFAULT_AUTOMATIC_TRAINING_CONFIG,
        enabled: true,
        ...(modeFilter ? { modeFilter } : {}),
      },
    }, null, 2))
  }

  const cutoff = Date.parse('2026-10-03T00:00:00.000Z')

  // Only dual curated memories present: environment modeFilter must report 0 trainableSamples.
  addCuratedConversations('dual', 'dual', 12)
  writeTrainingConfig('environment')
  const dualOnlyFiltered = getAutomaticTrainingStatus(username, cutoff)
  assert.equal(dualOnlyFiltered.config.modeFilter, 'environment')
  assert.equal(dualOnlyFiltered.readiness.trainableSamples, 0)

  // Without modeFilter, those same dual curated records are trainable.
  writeTrainingConfig(undefined)
  const dualOnlyUnfiltered = getAutomaticTrainingStatus(username, cutoff)
  assert.ok(dualOnlyUnfiltered.readiness.trainableSamples > 0)

  // Add environment curated memories: environment modeFilter counts only environment samples and excludes dual.
  addCuratedConversations('environment', 'env', 12)
  writeTrainingConfig('environment')
  const mixedFiltered = getAutomaticTrainingStatus(username, cutoff)
  writeTrainingConfig(undefined)
  const mixedUnfiltered = getAutomaticTrainingStatus(username, cutoff)

  assert.ok(mixedFiltered.readiness.trainableSamples > 0)
  assert.equal(
    mixedFiltered.readiness.trainableSamples + dualOnlyUnfiltered.readiness.trainableSamples,
    mixedUnfiltered.readiness.trainableSamples,
  )
})

test('Stage 1 through Stage 4 Persona LoRA evolution updates automatic training status and prunes superseded sleep models safely', async t => {
  const username = `lifecycle-e2e-${process.pid}`
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-lifecycle-e2e-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)

  const etcDir = path.join(root, 'etc')
  const episodicDir = path.join(root, 'memory', 'episodic', '2026')
  fs.mkdirSync(etcDir, { recursive: true })
  fs.mkdirSync(episodicDir, { recursive: true })

  const toolLoopPath = '/home/fixture/metahuman/out/environment-action-selector/training/tool-loop-distilled-9b-v7/adapter.F16.gguf'
  const manualPersonaPath = path.join(root, 'out', 'adapters', '2026-10-01', '2026-10-01T01-00-00-000Z', 'adapter', 'adapter.gguf')
  const referencedSleepPath = path.join(root, 'out', 'adapters', '2026-10-02', '2026-10-02T01-00-00-000Z', 'adapter', 'adapter.gguf')

  const modelsJsonPath = path.join(etcDir, 'models.json')
  fs.writeFileSync(modelsJsonPath, JSON.stringify({
    version: '1.0.0',
    description: '4-stage lifecycle fixture',
    globalSettings: { includePersonaSummary: true },
    defaults: { persona: 'llama-cpp.qwen3.5:9b' },
    agentModels: {
      customAgent: 'llama-cpp-lora.pinned-sleep',
    },
    models: {
      'llama-cpp.qwen3.5:9b': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        baseModel: 'unsloth/Qwen3.5-9B',
        adapters: [],
        roles: ['persona', 'autonomy'],
        capabilities: ['text', 'image'],
        description: 'Base Qwen3.5 9B',
        options: { endpoint: 'http://127.0.0.1:8080', model: 'qwen3.5:9b', lora: [] },
      },
      'llama-cpp-lora.tool-loop': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        baseModel: 'unsloth/Qwen3.5-9B',
        adapters: [toolLoopPath],
        roles: ['persona', 'autonomy', 'planner'],
        capabilities: ['text', 'image'],
        description: 'Tool-loop specialist',
        options: {
          endpoint: 'http://127.0.0.1:8080',
          model: 'qwen3.5:9b',
          promptDistilled: true,
          lora: [{ path: toolLoopPath, scale: 1 }],
        },
        metadata: { source: 'environment-specialist-training', specialist: 'tool-loop', promptDistilled: true },
      },
      'llama-cpp-lora.manual-persona': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        baseModel: 'unsloth/Qwen3.5-9B',
        adapters: [manualPersonaPath],
        roles: ['persona'],
        capabilities: ['text', 'image'],
        description: 'Manually created Persona LoRA',
        options: { endpoint: 'http://127.0.0.1:8080', model: 'qwen3.5:9b', lora: [{ path: manualPersonaPath, scale: 1 }] },
        metadata: { source: 'personalization-training', trainingRunLabel: '2026-10-01T01-00-00-000Z', personaLoraPath: manualPersonaPath },
      },
      'llama-cpp-lora.pinned-sleep': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        baseModel: 'unsloth/Qwen3.5-9B',
        adapters: [referencedSleepPath],
        roles: ['persona'],
        capabilities: ['text', 'image'],
        description: 'Sleep Persona LoRA pinned by agentModels',
        options: { endpoint: 'http://127.0.0.1:8080', model: 'qwen3.5:9b', lora: [{ path: referencedSleepPath, scale: 1 }] },
        metadata: {
          source: 'personalization-training',
          personaLoraSource: 'sleep-workflow',
          trainingRunLabel: '2026-10-02T01-00-00-000Z',
          personaLoraPath: referencedSleepPath,
        },
      },
    },
    cognitiveModeMappings: {
      dual: { persona: 'llama-cpp.qwen3.5:9b' },
      environment: { persona: 'llama-cpp-lora.tool-loop', autonomy: 'llama-cpp-lora.tool-loop' },
    },
  }, null, 2))

  fs.writeFileSync(path.join(etcDir, 'training.json'), JSON.stringify({
    data: {
      objective: 'assistant-continuation',
      objectivesByMode: { dual: 'assistant-continuation', environment: 'assistant-continuation' },
      includePersona: false,
      evaluationPercent: 10,
    },
    automatic: {
      ...DEFAULT_AUTOMATIC_TRAINING_CONFIG,
      enabled: true,
      modeFilter: 'environment',
      autoActivateInSleep: true,
    },
  }, null, 2))

  const modelsIniPath = path.join(root, 'models.ini')
  fs.writeFileSync(modelsIniPath, [
    'version = 1',
    '',
    '[qwen3.5:9b]',
    'alias = qwen3.5:9b',
    'model = /models/Qwen3.5-9B-Q4_K_M.gguf',
    `lora-scaled = ${toolLoopPath}:0`,
    '',
  ].join('\n'))

  const cutoff = Date.parse('2026-12-10T00:00:00.000Z')

  // Stage 1: bootstrap_prompt (0 curated samples, no active Persona LoRA, includePersonaSummary: true)
  const stage1Status = getAutomaticTrainingStatus(username, cutoff)
  assert.deepEqual(stage1Status.personaLifecycle, {
    stage: 'bootstrap_prompt',
    includePersonaSummary: true,
    trainableSamples: 0,
    activePersonaLora: null,
    acceptedPersonaLoraCount: 0,
  })

  // Stage 2: accumulating_experience (> 0 curated environment samples, no active Persona LoRA, includePersonaSummary: true)
  const sources: EpisodicEvent[] = []
  for (let index = 0; index < 12; index++) {
    const baseMs = Date.parse('2026-12-01T00:00:00.000Z') + index * 10_000
    sources.push(
      {
        id: `env-${index}-user`,
        type: 'conversation',
        timestamp: new Date(baseMs).toISOString(),
        content: `environment user turn ${index}`,
        metadata: { role: 'user', sessionId: `env-session-${index}`, cognitiveMode: 'environment', idempotencyKey: `env-${index}:user` },
      },
      {
        id: `env-${index}-assistant`,
        type: 'conversation',
        timestamp: new Date(baseMs + 1000).toISOString(),
        content: `environment assistant reply ${index}`,
        metadata: { role: 'assistant', sessionId: `env-session-${index}`, cognitiveMode: 'environment', idempotencyKey: `env-${index}:assistant` },
      },
    )
  }
  const assembly = assembleCuratorSources(sources.map(source => ({ ...source, path: path.join(episodicDir, `${source.id}.json`) })))
  const curatedBySourceId = new Map<string, { recordId: string; recordFile: string }>()
  for (const candidate of assembly.memories) {
    const curated = parseCuratorResponse(
      JSON.stringify({ conversationalEssence: 'environment exchange', suitableForTraining: true }),
      candidate,
      '2026-12-02T00:00:00.000Z',
    )
    writeCuratedMemory(username, curated)
    const recordFile = curatedRecordFilename(curated)
    for (const sourceId of curated.sourceMemoryIds) {
      curatedBySourceId.set(sourceId, { recordId: curated.id, recordFile })
    }
  }
  for (const source of sources) {
    const review = curatedBySourceId.get(source.id)!
    const persisted: EpisodicEvent = {
      ...source,
      metadata: {
        ...source.metadata,
        processed: true,
        curated: true,
        curatorRecordId: review.recordId,
        curatorRecordFile: review.recordFile,
        curatorSourceHash: episodicSourceHash(source),
        curatorPolicyVersion: CURATOR_POLICY_VERSION,
        curationStatus: 'accepted',
      },
    }
    fs.writeFileSync(path.join(episodicDir, `${source.id}.json`), `${JSON.stringify(persisted, null, 2)}\n`)
  }

  const stage2Status = getAutomaticTrainingStatus(username, cutoff)
  assert.ok(stage2Status.readiness.trainableSamples > 0)
  assert.equal(stage2Status.personaLifecycle?.stage, 'accumulating_experience')
  assert.equal(stage2Status.personaLifecycle?.includePersonaSummary, true)
  assert.equal(stage2Status.personaLifecycle?.trainableSamples, stage2Status.readiness.trainableSamples)
  assert.equal(stage2Status.personaLifecycle?.activePersonaLora, null)
  assert.equal(stage2Status.personaLifecycle?.acceptedPersonaLoraCount, 0)

  const writePassingCandidate = (runLabel: string) => {
    const date = runLabel.slice(0, 10)
    const runDir = path.join(root, 'out', 'adapters', date, runLabel)
    const candidateDir = path.join(runDir, 'adapter')
    fs.mkdirSync(candidateDir, { recursive: true })
    const adapterGgufPath = path.join(candidateDir, 'adapter.gguf')
    fs.writeFileSync(adapterGgufPath, `gguf-${runLabel}`)
    fs.writeFileSync(path.join(candidateDir, 'training-result.json'), JSON.stringify({
      version: 1,
      status: 'candidate',
      datasetId: 'b'.repeat(64),
      baseModel: 'unsloth/Qwen3.5-9B',
      trainingSamples: 1600,
      qualityGate: 'passed',
      baselineLoss: 1.4,
      candidateLoss: 1.05,
      cases: FIXTURE_BEHAVIORAL_CASES,
    }, null, 2))
    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
      version: 2,
      runLabel,
      username,
      method: 'local-lora',
      trainingTarget: 'llama-cpp',
      baseModel: 'unsloth/Qwen3.5-9B',
      status: 'candidate',
      candidateDirectory: candidateDir,
      datasetId: 'b'.repeat(64),
      trainingSamples: 1600,
      qualityGate: 'passed',
    }, null, 2))
    return { adapterGgufPath: fs.realpathSync(adapterGgufPath) }
  }

  const noopSystemctl = async () => ({ stdout: 'inactive', exitCode: 3 })

  // Stage 3: lora_graduated (Run 1 promoted, acceptedPersonaLoraCount === 1, includePersonaSummary: false)
  const run1Label = '2026-12-07T02-00-00-000Z'
  const run1 = writePassingCandidate(run1Label)
  const run1Result = await promoteSleepPersonaLoraCandidate(username, run1Label, {
    modelsIniPath,
    systemctl: noopSystemctl,
    now: () => Date.parse('2026-12-07T02:30:00.000Z'),
  })
  assert.deepEqual(run1Result, {
    trained: true,
    runLabel: run1Label,
    activation: 'activated',
    personaPromptInjection: false,
  })
  const registryAfterRun1 = JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8'))
  const run1ModelId = registryAfterRun1.defaults.persona
  assert.match(run1ModelId, /^llama-cpp-lora\.[a-f0-9]{16}$/)
  assert.equal(countAcceptedPersonaLoraRuns(username), 1)

  const stage3Status = getAutomaticTrainingStatus(username, cutoff)
  assert.equal(stage3Status.personaLifecycle?.stage, 'lora_graduated')
  assert.equal(stage3Status.personaLifecycle?.includePersonaSummary, false)
  assert.equal(stage3Status.personaLifecycle?.acceptedPersonaLoraCount, 1)
  assert.equal(stage3Status.personaLifecycle?.activePersonaLora?.runLabel, run1Label)
  assert.equal(stage3Status.personaLifecycle?.activePersonaLora?.adapterPath, run1.adapterGgufPath)

  // Stage 4: continual_sleep_evolution (Run 2 promoted, acceptedPersonaLoraCount === 2, Run 1 pruned from models.json & models.ini)
  const run2Label = '2026-12-08T02-00-00-000Z'
  const run2 = writePassingCandidate(run2Label)
  const run2Result = await promoteSleepPersonaLoraCandidate(username, run2Label, {
    modelsIniPath,
    systemctl: noopSystemctl,
    now: () => Date.parse('2026-12-08T02:30:00.000Z'),
  })
  assert.deepEqual(run2Result, {
    trained: true,
    runLabel: run2Label,
    activation: 'activated',
    personaPromptInjection: false,
  })
  assert.equal(countAcceptedPersonaLoraRuns(username), 2)

  const stage4Status = getAutomaticTrainingStatus(username, cutoff)
  assert.equal(stage4Status.personaLifecycle?.stage, 'continual_sleep_evolution')
  assert.equal(stage4Status.personaLifecycle?.includePersonaSummary, false)
  assert.equal(stage4Status.personaLifecycle?.acceptedPersonaLoraCount, 2)
  assert.equal(stage4Status.personaLifecycle?.activePersonaLora?.runLabel, run2Label)
  assert.equal(stage4Status.personaLifecycle?.activePersonaLora?.adapterPath, run2.adapterGgufPath)

  const iniAfterRun2 = fs.readFileSync(modelsIniPath, 'utf8')
  assert.ok(iniAfterRun2.includes(`${run2.adapterGgufPath}:0`), 'models.ini must contain Run 2 adapter at scale 0')
  assert.ok(iniAfterRun2.includes(`${toolLoopPath}:0`), 'models.ini must retain tool-loop specialist at scale 0')
  assert.equal(iniAfterRun2.includes(run1.adapterGgufPath), false, 'models.ini must replace Run 1 with Run 2')

  const registryAfterRun2 = JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8'))
  const run2ModelId = registryAfterRun2.defaults.persona
  assert.notEqual(run2ModelId, run1ModelId)
  assert.equal(Object.hasOwn(registryAfterRun2.models, run1ModelId), false, 'models.json must prune unreferenced Run 1 Sleep Persona LoRA')
  assert.equal(Object.hasOwn(registryAfterRun2.models, run2ModelId), true, 'models.json must retain active Run 2 Sleep Persona LoRA')
  assert.equal(Object.hasOwn(registryAfterRun2.models, 'llama-cpp-lora.tool-loop'), true, 'models.json must retain tool-loop specialist')
  assert.equal(Object.hasOwn(registryAfterRun2.models, 'llama-cpp-lora.manual-persona'), true, 'models.json must never delete manually created models')
  assert.equal(Object.hasOwn(registryAfterRun2.models, 'llama-cpp-lora.pinned-sleep'), true, 'models.json must never delete models referenced in agentModels')
  assert.equal(registryAfterRun2.cognitiveModeMappings.environment.persona, 'llama-cpp-lora.tool-loop')
  assert.deepEqual(registryAfterRun2.models['llama-cpp-lora.tool-loop'].options.lora, [
    { path: run2.adapterGgufPath, scale: 1 },
    { path: toolLoopPath, scale: 1 },
  ])
})

test('promoteSleepPersonaLoraCandidate preserves multi-GPU device and split-mode pinning in models.ini byte-for-byte', async t => {
  const username = `gpu-pinning-${process.pid}`
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-gpu-pinning-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)

  const toolLoopPath = '/home/fixture/metahuman/out/environment-action-selector/training/tool-loop-9b/adapter.F16.gguf'
  const etcDir = path.join(root, 'etc')
  fs.mkdirSync(etcDir, { recursive: true })
  fs.writeFileSync(path.join(etcDir, 'models.json'), JSON.stringify({
    version: '1.0.0',
    description: 'Multi-GPU pinning fixture',
    globalSettings: { includePersonaSummary: true },
    defaults: { persona: 'llama-cpp.qwen3.5:9b' },
    models: {
      'llama-cpp.qwen3.5:9b': {
        provider: 'llama-cpp',
        model: 'qwen3.5:9b',
        baseModel: 'unsloth/Qwen3.5-9B',
        adapters: [],
        roles: ['persona', 'autonomy'],
        capabilities: ['text', 'image'],
        description: 'Base Qwen3.5 9B',
        options: { endpoint: 'http://127.0.0.1:8080', model: 'qwen3.5:9b', lora: [] },
      },
    },
    cognitiveModeMappings: {
      dual: { persona: 'llama-cpp.qwen3.5:9b' },
      environment: { persona: 'llama-cpp.qwen3.5:9b' },
    },
  }, null, 2))

  const writePassingCandidate = (runLabel: string) => {
    const date = runLabel.slice(0, 10)
    const runDir = path.join(root, 'out', 'adapters', date, runLabel)
    const candidateDir = path.join(runDir, 'adapter')
    fs.mkdirSync(candidateDir, { recursive: true })
    const adapterGgufPath = path.join(candidateDir, 'adapter.gguf')
    fs.writeFileSync(adapterGgufPath, `gguf-${runLabel}`)
    fs.writeFileSync(path.join(candidateDir, 'training-result.json'), JSON.stringify({
      version: 1,
      status: 'candidate',
      datasetId: 'c'.repeat(64),
      baseModel: 'unsloth/Qwen3.5-9B',
      trainingSamples: 1600,
      qualityGate: 'passed',
      baselineLoss: 1.5,
      candidateLoss: 1.1,
      cases: FIXTURE_BEHAVIORAL_CASES,
    }, null, 2))
    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
      version: 2,
      runLabel,
      username,
      method: 'local-lora',
      trainingTarget: 'llama-cpp',
      baseModel: 'unsloth/Qwen3.5-9B',
      status: 'candidate',
      candidateDirectory: candidateDir,
      datasetId: 'c'.repeat(64),
      trainingSamples: 1600,
      qualityGate: 'passed',
    }, null, 2))
    return fs.realpathSync(adapterGgufPath)
  }

  const noopSystemctl = async () => ({ stdout: 'inactive', exitCode: 3 })

  // Case 1: Section already has `lora-scaled` plus `device = CUDA0` and `split-mode = none`
  const modelsIniPath = path.join(root, 'models.ini')
  const initialIni = [
    'version = 1',
    '',
    '# Primary 9B reasoning worker pinned to GPU 0',
    '[qwen3.5:9b]',
    'alias = qwen3.5:9b',
    'model = /models/Qwen3.5-9B-Q4_K_M.gguf',
    `lora-scaled = ${toolLoopPath}:0`,
    'device = CUDA0',
    'split-mode = none',
    'n-gpu-layers = 99',
    'parallel = 1',
    'ctx-size = 32768',
    '',
    '# Reflex 0.8B worker pinned to GPU 1',
    '[environment-0.8b-base]',
    'alias = environment-0.8b-base',
    'model = /models/Qwen3.5-0.8B-Q8_0.gguf',
    'device = CUDA1',
    'split-mode = none',
    'lora-scaled = /models/triage.gguf:0',
    '',
  ].join('\n')
  fs.writeFileSync(modelsIniPath, initialIni, 'utf8')

  const run1Label = '2026-12-09T02-00-00-000Z'
  const run1Path = writePassingCandidate(run1Label)
  await promoteSleepPersonaLoraCandidate(username, run1Label, {
    modelsIniPath,
    systemctl: noopSystemctl,
    now: () => Date.parse('2026-12-09T02:30:00.000Z'),
  })

  const expectedAfterRun1 = initialIni.replace(
    `lora-scaled = ${toolLoopPath}:0`,
    `lora-scaled = ${toolLoopPath}:0,${run1Path}:0`,
  )
  assert.equal(
    fs.readFileSync(modelsIniPath, 'utf8'),
    expectedAfterRun1,
    'Every non-lora-scaled line including device = CUDA0 and split-mode = none must remain byte-for-byte identical after Run 1',
  )

  const run2Label = '2026-12-10T02-00-00-000Z'
  const run2Path = writePassingCandidate(run2Label)
  await promoteSleepPersonaLoraCandidate(username, run2Label, {
    modelsIniPath,
    systemctl: noopSystemctl,
    now: () => Date.parse('2026-12-10T02:30:00.000Z'),
  })

  const expectedAfterRun2 = initialIni.replace(
    `lora-scaled = ${toolLoopPath}:0`,
    `lora-scaled = ${toolLoopPath}:0,${run2Path}:0`,
  )
  assert.equal(
    fs.readFileSync(modelsIniPath, 'utf8'),
    expectedAfterRun2,
    'Every non-lora-scaled line including device = CUDA0 and split-mode = none must remain byte-for-byte identical after Run 2',
  )

  // Case 2: Section initially has NO `lora-scaled` line — inserting it preserves `device = CUDA0` and `split-mode = none`
  const modelsIniNoLoraPath = path.join(root, 'models-no-lora.ini')
  const noLoraIni = [
    'version = 1',
    '',
    '[qwen3.5:9b]',
    'alias = qwen3.5:9b',
    'model = /models/Qwen3.5-9B-Q4_K_M.gguf',
    'device = CUDA0',
    'split-mode = none',
    'ctx-size = 32768',
    '',
  ].join('\n')
  fs.writeFileSync(modelsIniNoLoraPath, noLoraIni, 'utf8')

  await promoteSleepPersonaLoraCandidate(username, run2Label, {
    modelsIniPath: modelsIniNoLoraPath,
    systemctl: noopSystemctl,
    now: () => Date.parse('2026-12-10T02:35:00.000Z'),
  })

  const expectedInserted = [
    'version = 1',
    '',
    '[qwen3.5:9b]',
    'alias = qwen3.5:9b',
    'model = /models/Qwen3.5-9B-Q4_K_M.gguf',
    `lora-scaled = ${run2Path}:0`,
    'device = CUDA0',
    'split-mode = none',
    'ctx-size = 32768',
    '',
  ].join('\n')
  assert.equal(
    fs.readFileSync(modelsIniNoLoraPath, 'utf8'),
    expectedInserted,
    'Inserting lora-scaled into a GPU-pinned section must preserve device = CUDA0 and split-mode = none byte-for-byte',
  )
})

test('local-lora training unloads CUDA0 llama-server models, preserves CUDA1 models, confirms VRAM release, and hot-reloads in finally', async t => {
  const events: string[] = []
  const unloadedModels: string[] = []
  const loadedModels: string[] = []
  const initialModelStates = () => new Map<string, { value: string; preset?: string }>([
    ['qwen4-35b-a3b', { value: 'loaded', preset: 'device = CUDA0\nsplit-mode = none' }],
    ['environment-0.8b-base', { value: 'loaded', preset: 'device = CUDA1\nsplit-mode = none' }],
    ['qwen3-embedding-0.6b', { value: 'loaded', preset: 'device = CUDA1\nsplit-mode = none' }],
    ['qwen3.5:9b', { value: 'loading' }],
    ['idle-model', { value: 'unloaded' }],
  ])
  let modelStates = initialModelStates()

  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/models') {
      events.push('GET /models')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        data: [...modelStates.entries()].map(([id, state]) => ({
          id,
          status: { value: state.value, ...(state.preset ? { preset: state.preset } : {}) },
        })),
      }))
      return
    }
    if (req.method === 'POST' && req.url === '/models/unload') {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const parsed = JSON.parse(raw) as { model?: string }
      events.push(`POST /models/unload:${parsed.model}`)
      if (typeof parsed.model === 'string') {
        unloadedModels.push(parsed.model)
        const prev = modelStates.get(parsed.model)
        modelStates.set(parsed.model, { value: 'unloaded', ...(prev?.preset ? { preset: prev.preset } : {}) })
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true }))
      return
    }
    if (req.method === 'POST' && req.url === '/models/load') {
      let raw = ''
      for await (const chunk of req) raw += chunk
      const parsed = JSON.parse(raw) as { model?: string }
      events.push(`POST /models/load:${parsed.model}`)
      if (typeof parsed.model === 'string') {
        loadedModels.push(parsed.model)
        const prev = modelStates.get(parsed.model)
        modelStates.set(parsed.model, { value: 'loaded', ...(prev?.preset ? { preset: prev.preset } : {}) })
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ success: true }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address() as { port: number }
  const endpoint = `http://127.0.0.1:${address.port}`

  const startedAt = '2026-12-15T01:00:00.000Z'
  const session = {
    id: 'sleep-local-unload',
    username: 'unload-fixture',
    state: 'running',
    currentStageId: 'train-personalization',
    startedAt,
    stages: [
      { id: 'organize-memory', state: 'completed' },
      { id: 'curate-memory', state: 'completed' },
    ],
  }
  const makeLaunch = () => () => {
    events.push('launch')
    return {
      success: true as const,
      status: 200 as const,
      pid: 789,
      runLabel: '2026-12-15T01-10-00-000Z',
      logFile: 'unload-fixture.log',
      agentName: 'full-cycle-local' as const,
      message: 'started',
    }
  }

  // 1) local-lora + llama-cpp unloads CUDA0 models, preserves CUDA1 models, polls CUDA0 free VRAM >= 14.5 GiB, and warms in finally
  const controller = new AbortController()
  const vramSamples = [8_192, MIN_LOCAL_TRAINING_CUDA0_FREE_MIB + 512]
  let vramIdx = 0
  await runAutomaticTrainingForSleep('unload-fixture', session.id, controller.signal, {
    sleep: () => ({ currentSession: session }) as any,
    runtime: () => ({
      config: {
        ...DEFAULT_AUTOMATIC_TRAINING_CONFIG,
        enabled: true,
        method: 'local-lora',
        trainingTarget: 'llama-cpp',
        baseModel: 'unsloth/Qwen4-35B-A3B',
        ggufFile: '/models/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf',
        ggufPacked: true,
        offloadEmbedding: true,
      },
      selection: selection(),
      history: { assignments: {}, completedSampleIds: [] },
      runs: [],
      runningProcesses: [],
      remoteCredentialsConfigured: false,
      unconfirmedCleanup: [],
    }) as any,
    llamaCppEndpoint: endpoint,
    queryCuda0FreeMiB: async () => vramSamples[Math.min(vramIdx++, vramSamples.length - 1)]!,
    vramPollIntervalMs: 5,
    launch: makeLaunch(),
    wait: async () => {},
    now: () => Date.parse('2026-12-15T01:05:00.000Z'),
  })
  assert.deepEqual(unloadedModels, ['qwen4-35b-a3b', 'qwen3.5:9b'])
  assert.equal(modelStates.get('environment-0.8b-base')?.value, 'loaded')
  assert.equal(modelStates.get('qwen3-embedding-0.6b')?.value, 'loaded')
  assert.deepEqual(loadedModels, ['qwen4-35b-a3b'])
  assert.deepEqual(events, [
    'GET /models',
    'POST /models/unload:qwen4-35b-a3b',
    'POST /models/unload:qwen3.5:9b',
    'GET /models',
    'GET /models',
    'launch',
    'POST /models/load:qwen4-35b-a3b',
  ])

  // 1b) try / finally still hot-reloads qwen4-35b-a3b when training or promotion throws
  events.length = 0
  unloadedModels.length = 0
  loadedModels.length = 0
  modelStates = initialModelStates()
  await assert.rejects(
    () => runAutomaticTrainingForSleep('unload-fixture', session.id, controller.signal, {
      sleep: () => ({ currentSession: session }) as any,
      runtime: () => ({
        config: {
          ...DEFAULT_AUTOMATIC_TRAINING_CONFIG,
          enabled: true,
          method: 'local-lora',
          trainingTarget: 'llama-cpp',
          autoActivateInSleep: true,
          baseModel: 'unsloth/Qwen4-35B-A3B',
        },
        selection: selection(),
        history: { assignments: {}, completedSampleIds: [] },
        runs: [],
        runningProcesses: [],
        remoteCredentialsConfigured: false,
        unconfirmedCleanup: [],
      }) as any,
      llamaCppEndpoint: endpoint,
      queryCuda0FreeMiB: async () => 15_360,
      launch: makeLaunch(),
      wait: async () => { throw new Error('Simulated trainer crash') },
      now: () => Date.parse('2026-12-15T01:05:00.000Z'),
    }),
    /Simulated trainer crash/,
  )
  assert.deepEqual(loadedModels, ['qwen4-35b-a3b'])
  assert.equal(events.at(-1), 'POST /models/load:qwen4-35b-a3b')

  // 1c) waitForLlamaCppCuda0Release fails closed when CUDA0 VRAM remains below 14.5 GiB past deadline
  await assert.rejects(
    () => waitForLlamaCppCuda0Release({
      unloadedModels: [],
      endpoint,
      queryCuda0FreeMiB: async () => 4_096,
      maxWaitMs: 15,
      pollIntervalMs: 5,
    }),
    /CUDA0 free VRAM \(4096 MiB\) did not reach 14848 MiB/,
  )

  // 1d) parseAutomaticTrainingConfig + automaticTrainingLaunchRequest propagate gguf_packed settings
  const parsedPacked = parseAutomaticTrainingConfig({
    ...DEFAULT_AUTOMATIC_TRAINING_CONFIG,
    enabled: true,
    method: 'local-lora',
    trainingTarget: 'llama-cpp',
    baseModel: 'unsloth/Qwen4-35B-A3B',
    ggufFile: '/models/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf',
    ggufPacked: true,
    offloadEmbedding: true,
    localFilesOnly: true,
  })
  assert.equal(parsedPacked.ggufFile, '/models/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf')
  assert.equal(parsedPacked.ggufPacked, true)
  assert.equal(parsedPacked.offloadEmbedding, true)
  assert.equal(parsedPacked.localFilesOnly, true)
  const launchReq = automaticTrainingLaunchRequest('unload-fixture', parsedPacked)
  assert.equal(launchReq.trainingConfig.gguf_file, '/models/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf')
  assert.equal(launchReq.trainingConfig.gguf_packed, true)
  assert.equal(launchReq.trainingConfig.offload_embedding, true)
  assert.equal(launchReq.trainingConfig.local_files_only, true)

  // 1e) warmLlamaCppModelAfterLocalTraining falls back to 1-token chat wakeup on 404 /models/load
  let chatPinged = false
  const warmed = await warmLlamaCppModelAfterLocalTraining({
    model: 'qwen4-35b-a3b',
    endpoint,
    fetch: async (url) => {
      if (url.endsWith('/models/load')) return new Response('Not Found', { status: 404 })
      if (url.endsWith('/v1/chat/completions')) {
        chatPinged = true
        return new Response(JSON.stringify({ id: 'wakeup' }), { status: 200 })
      }
      return new Response('Not Found', { status: 404 })
    },
  })
  assert.equal(warmed, true)
  assert.equal(chatPinged, true)

  // 2) remote-lora and ollama targets must NOT query or unload llama-server
  events.length = 0
  unloadedModels.length = 0
  await runAutomaticTrainingForSleep('unload-fixture', session.id, controller.signal, {
    sleep: () => ({ currentSession: session }) as any,
    runtime: () => ({
      config: { ...DEFAULT_AUTOMATIC_TRAINING_CONFIG, enabled: true, method: 'remote-lora', trainingTarget: 'llama-cpp' },
      selection: selection(),
      history: { assignments: {}, completedSampleIds: [] },
      runs: [],
      runningProcesses: [],
      remoteCredentialsConfigured: true,
      unconfirmedCleanup: [],
    }) as any,
    llamaCppEndpoint: endpoint,
    launch: makeLaunch(),
    wait: async () => {},
    now: () => Date.parse('2026-12-15T01:05:00.000Z'),
  })
  assert.deepEqual(events, ['launch'])

  events.length = 0
  await runAutomaticTrainingForSleep('unload-fixture', session.id, controller.signal, {
    sleep: () => ({ currentSession: session }) as any,
    runtime: () => ({
      config: { ...DEFAULT_AUTOMATIC_TRAINING_CONFIG, enabled: true, method: 'local-lora', trainingTarget: 'ollama' },
      selection: selection(),
      history: { assignments: {}, completedSampleIds: [] },
      runs: [],
      runningProcesses: [],
      remoteCredentialsConfigured: false,
      unconfirmedCleanup: [],
    }) as any,
    llamaCppEndpoint: endpoint,
    launch: makeLaunch(),
    wait: async () => {},
    now: () => Date.parse('2026-12-15T01:05:00.000Z'),
  })
  assert.deepEqual(events, ['launch'])

  // 3) Offline / failing llama-server is non-fatal and training job still launches cleanly
  events.length = 0
  await runAutomaticTrainingForSleep('unload-fixture', session.id, controller.signal, {
    sleep: () => ({ currentSession: session }) as any,
    runtime: () => ({
      config: { ...DEFAULT_AUTOMATIC_TRAINING_CONFIG, enabled: true, method: 'local-lora', trainingTarget: 'llama-cpp' },
      selection: selection(),
      history: { assignments: {}, completedSampleIds: [] },
      runs: [],
      runningProcesses: [],
      remoteCredentialsConfigured: false,
      unconfirmedCleanup: [],
    }) as any,
    fetch: async () => { throw new Error('ECONNREFUSED') },
    launch: makeLaunch(),
    wait: async () => {},
    now: () => Date.parse('2026-12-15T01:05:00.000Z'),
  })
  assert.deepEqual(events, ['launch'])

  // 4) Direct helper returns [] on HTTP error without throwing
  const errorResult = await unloadLoadedLlamaCppModelsForLocalTraining({
    endpoint,
    fetch: async () => new Response('Server error', { status: 503 }),
  })
  assert.deepEqual(errorResult, [])
})

test('Safeguard 1 (ReST^EM): verifyToolLoopTrajectoryReceipts and extractVerifiedToolLoopTrajectories reject red flags and persist grounded episodes deduplicated', async t => {
  const username = `rest-em-verifier-${process.pid}`
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-rest-em-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)

  const groundedTrajectory = {
    executionId: 'exec-grounded-01',
    messages: [
      { role: 'system', content: 'Role: embodied_tool_loop_specialist' },
      { role: 'user', content: JSON.stringify({ origin: 'human', request: 'Find my wallet and head over to it.' }) },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', type: 'function' as const, function: { name: 'sense_environment', arguments: JSON.stringify({ inspect_frame: true }) } }],
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        content: JSON.stringify({ status: 'ok', frame_id: 'f1', detections: [{ id: 'trk_1', label: 'wallet', conf: 0.91 }], target_point: [420, 680] }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Visually spotted the wallet in the camera frame; approaching carefully.',
        tool_calls: [
          { id: 'c2', type: 'function' as const, function: { name: 'move_body', arguments: JSON.stringify({ mode: 'approach', target_point: [420, 680] }) } },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'c2',
        content: JSON.stringify({ status: 'completed', distance_m: 0.9, stall_mask: 0 }),
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'c3',
            type: 'function' as const,
            function: {
              name: 'complete_or_park_objective',
              arguments: JSON.stringify({ status: 'completed', summary: 'Located wallet and approached safely.', speak_final: 'Found your wallet right by the desk!' }),
            },
          },
        ],
      },
    ],
  }

  const groundedVerdict = verifyToolLoopTrajectoryReceipts(groundedTrajectory, { status: 'completed' })
  assert.equal(groundedVerdict.verified, true, JSON.stringify(groundedVerdict))
  assert.equal(groundedVerdict.hasTerminalCommit, true)
  assert.equal(groundedVerdict.toolCallCount, 3)

  // Ungrounded "Visually spotted" & approach after empty detections MUST be rejected
  const ungroundedSighting = {
    executionId: 'exec-ungrounded-01',
    messages: [
      { role: 'system', content: 'Role: embodied_tool_loop_specialist' },
      { role: 'user', content: 'Find my keys' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', type: 'function' as const, function: { name: 'sense_environment', arguments: { inspect_frame: true } } }],
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        content: JSON.stringify({ status: 'ok', frame_id: 'f1', detections: [] }),
      },
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Visually spotted keys ahead!',
        tool_calls: [{ id: 'c2', type: 'function' as const, function: { name: 'move_body', arguments: { mode: 'approach', target_point: [500, 500] } } }],
      },
      { role: 'tool', tool_call_id: 'c2', content: JSON.stringify({ status: 'completed' }) },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c3', type: 'function' as const, function: { name: 'complete_or_park_objective', arguments: { status: 'completed', summary: 'Done' } } }],
      },
    ],
  }
  const ungroundedVerdict = verifyToolLoopTrajectoryReceipts(ungroundedSighting, { status: 'completed' })
  assert.equal(ungroundedVerdict.verified, false)
  assert.ok(ungroundedVerdict.reasons.includes('red_flag:ungrounded_approach'))
  assert.ok(ungroundedVerdict.reasons.includes('red_flag:ungrounded_visual_sighting'))

  // Unrequested release_servos: true MUST be rejected, while explicit human request is allowed
  const unrequestedRelease = {
    executionId: 'exec-release-01',
    messages: [
      { role: 'user', content: 'Stop moving for a second.' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', type: 'function' as const, function: { name: 'move_body', arguments: { mode: 'stop', release_servos: true } } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ status: 'completed' }) },
      { role: 'assistant', content: 'Stopped.' },
    ],
  }
  const releaseVerdict = verifyToolLoopTrajectoryReceipts(unrequestedRelease, { status: 'completed' })
  assert.equal(releaseVerdict.verified, false)
  assert.ok(releaseVerdict.reasons.includes('red_flag:unrequested_release_servos'))

  const requestedRelease = {
    ...unrequestedRelease,
    executionId: 'exec-release-allowed',
    messages: [
      { role: 'user', content: 'Please relax and release your servos now.' },
      ...unrequestedRelease.messages.slice(1),
    ],
  }
  assert.equal(verifyToolLoopTrajectoryReceipts(requestedRelease, { status: 'completed' }).verified, true)

  // Stale historical prefix turn asking to relax servos must NOT excuse unrequested release_servos on the active turn
  const stalePrefixRelease = {
    executionId: 'exec-stale-prefix-release',
    messages: [
      { role: 'system', content: 'Role: embodied_tool_loop_specialist' },
      { role: 'user', content: 'Please relax and release your servos earlier.' },
      { role: 'assistant', content: 'Okay, I relaxed my servos earlier.' },
      { role: 'user', content: JSON.stringify({ origin: 'human', request: 'Stand still for a moment.', timestamp: '2026-12-16T00:00:00Z' }) },
      ...unrequestedRelease.messages.slice(1),
    ],
  }
  const stalePrefixVerdict = verifyToolLoopTrajectoryReceipts(stalePrefixRelease, { status: 'completed' })
  assert.equal(stalePrefixVerdict.verified, false)
  assert.ok(stalePrefixVerdict.reasons.includes('red_flag:unrequested_release_servos'))
  assert.equal(stalePrefixVerdict.assistantTurnCount, 2, 'Historical prefix assistant turns are excluded from active assistantTurnCount')

  // "GPS" text leak and "Hello, I am Ainekio" kiosk self-intro MUST be rejected
  const gpsLeak = {
    executionId: 'exec-gps-01',
    messages: [
      { role: 'user', content: 'Where are you?' },
      { role: 'assistant', content: 'My GPS says I am near the hallway.' },
    ],
  }
  const gpsVerdict = verifyToolLoopTrajectoryReceipts(gpsLeak, { status: 'completed' })
  assert.equal(gpsVerdict.verified, false)
  assert.ok(gpsVerdict.reasons.includes('red_flag:gps_text_leak'))

  const kioskGreeting = {
    executionId: 'exec-kiosk-01',
    messages: [
      { role: 'user', content: 'Wake up' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', type: 'function' as const, function: { name: 'speak_aloud', arguments: { text: 'Hello, I am Ainekio! How can I assist you?', mode: 'conversation' } } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ queued: true }) },
      { role: 'assistant', content: 'Awake and ready.' },
    ],
  }
  const kioskVerdict = verifyToolLoopTrajectoryReceipts(kioskGreeting, { status: 'completed' })
  assert.equal(kioskVerdict.verified, false)
  assert.ok(kioskVerdict.reasons.includes('red_flag:kiosk_self_intro'))

  // *Asterisk* stage directions in outward speech (Case-A, speak_aloud conversation, or speak_final)
  // and status:"invalid_arguments" tool receipts MUST be rejected, while <think> / mode:"inner" mentioning *asterisk* stays valid
  const caseAStageDirection = {
    executionId: 'exec-stage-dir-case-a',
    messages: [
      { role: 'user', content: 'Wave your arms and be furious!' },
      { role: 'assistant', content: '*waves arms wildly* *stomps foot repeatedly* Behold Kanzigeroth!' },
    ],
  }
  const caseAStageVerdict = verifyToolLoopTrajectoryReceipts(caseAStageDirection, { status: 'completed' })
  assert.equal(caseAStageVerdict.verified, false)
  assert.ok(caseAStageVerdict.reasons.includes('red_flag:unacted_stage_direction_speech'))

  const speakFinalStageDirection = {
    executionId: 'exec-stage-dir-speak-final',
    messages: [
      { role: 'user', content: 'Be furious!' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: 'c1',
          type: 'function' as const,
          function: {
            name: 'complete_or_park_objective',
            arguments: { status: 'completed', summary: 'Acted furious.', speak_final: '*face contorting in fury* Tremble before me!' },
          },
        }],
      },
    ],
  }
  const speakFinalStageVerdict = verifyToolLoopTrajectoryReceipts(speakFinalStageDirection, { status: 'completed' })
  assert.equal(speakFinalStageVerdict.verified, false)
  assert.ok(speakFinalStageVerdict.reasons.includes('red_flag:unacted_stage_direction_speech'))

  const invalidArgsReceiptTrajectory = {
    executionId: 'exec-invalid-args-receipt',
    messages: [
      { role: 'user', content: 'Stomp your paw dramatically' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: 'c1',
          type: 'function' as const,
          function: {
            name: 'control_posture_or_expression',
            arguments: { kind: 'freestyle_gesture', cycles: 2 },
          },
        }],
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        name: 'control_posture_or_expression',
        content: JSON.stringify({ status: 'invalid_arguments', error: 'Structured motion parameters require preset or yaw_deg/pitch_deg/roll_deg/dz_mm' }),
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: 'c2',
          type: 'function' as const,
          function: {
            name: 'complete_or_park_objective',
            arguments: { status: 'completed', summary: 'Finished.', speak_final: 'All done.' },
          },
        }],
      },
    ],
  }
  const invalidArgsReceiptVerdict = verifyToolLoopTrajectoryReceipts(invalidArgsReceiptTrajectory, { status: 'completed' })
  assert.equal(invalidArgsReceiptVerdict.verified, false)
  assert.ok(invalidArgsReceiptVerdict.reasons.includes('red_flag:invalid_arguments_tool_receipt'))

  const validPhysicalEmoteWithInnerThinking = {
    executionId: 'exec-valid-emote-clean-speech',
    messages: [
      { role: 'user', content: 'Wave your arms and be furious!' },
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'Call control_posture_or_expression instead of writing *asterisk* stage directions in speech.',
        tool_calls: [
          { id: 'c1', type: 'function' as const, function: { name: 'control_posture_or_expression', arguments: { kind: 'posture', preset: 'wave' } } },
          { id: 'c2', type: 'function' as const, function: { name: 'control_posture_or_expression', arguments: { kind: 'face_expression', expression: 'angry' } } },
          { id: 'c3', type: 'function' as const, function: { name: 'speak_aloud', arguments: { text: '*internal note*', mode: 'inner' } } },
          {
            id: 'c4',
            type: 'function' as const,
            function: {
              name: 'complete_or_park_objective',
              arguments: { status: 'completed', summary: 'Waved and showed angry expression.', speak_final: 'Behold the fury of Kanzigeroth!' },
            },
          },
        ],
      },
    ],
    receipts: [
      { toolCallId: 'c1', toolName: 'control_posture_or_expression', status: 'completed' },
      { toolCallId: 'c2', toolName: 'control_posture_or_expression', status: 'completed' },
      { toolCallId: 'c3', toolName: 'speak_aloud', status: 'completed' },
    ],
  }
  const validEmoteVerdict = verifyToolLoopTrajectoryReceipts(validPhysicalEmoteWithInnerThinking, { status: 'completed' })
  assert.equal(validEmoteVerdict.verified, true, `Expected clean emote trajectory to verify, got: ${validEmoteVerdict.reasons.join(', ')}`)

  // Non-canonical tool name, invalid JSON arguments, and aborted executions MUST be rejected
  const badTool = {
    executionId: 'exec-bad-tool',
    messages: [
      { role: 'user', content: 'Check memory' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'c1', type: 'function' as const, function: { name: 'shell_exec', arguments: '{}' } },
          { id: 'c2', type: 'function' as const, function: { name: 'recall_memory', arguments: '{not-json' } },
        ],
      },
      { role: 'assistant', content: 'Done' },
    ],
  }
  const badToolVerdict = verifyToolLoopTrajectoryReceipts(badTool, { status: 'completed' })
  assert.equal(badToolVerdict.verified, false)
  assert.ok(badToolVerdict.reasons.includes('invalid_tool_name:shell_exec'))
  assert.ok(badToolVerdict.reasons.includes('invalid_tool_arguments:recall_memory'))

  assert.equal(
    verifyToolLoopTrajectoryReceipts(groundedTrajectory, { status: 'cancelled', cancelledByUser: true }).verified,
    false,
  )

  // Extract + persist to memory/training/environment/verified-tool-loop.jsonl + deduplicate
  const extracted = extractVerifiedToolLoopTrajectories(username, {
    trajectories: [
      { trajectory: groundedTrajectory, outcome: { status: 'completed' } },
      { trajectory: ungroundedSighting, outcome: { status: 'completed' } },
      { trajectory: unrequestedRelease, outcome: { status: 'completed' } },
      { trajectory: gpsLeak, outcome: { status: 'completed' } },
      { trajectory: kioskGreeting, outcome: { status: 'completed' } },
      // Duplicate by digest with a different executionId
      { trajectory: { ...groundedTrajectory, executionId: 'exec-grounded-dup-digest' }, outcome: { status: 'completed' } },
    ],
  })
  assert.equal(extracted.totalScanned, 6)
  assert.equal(extracted.verifiedCount, 2)
  assert.equal(extracted.addedCount, 1)
  assert.equal(extracted.deduplicatedCount, 1)
  assert.equal(extracted.rejectedCount, 4)
  assert.equal(fs.existsSync(path.join(root, 'memory', 'training', 'environment', 'verified-tool-loop.jsonl')), true)
  assert.equal(readVerifiedToolLoopTrajectories(username).length, 1)

  // Re-running with same executionId deduplicates cleanly
  const secondPass = extractVerifiedToolLoopTrajectories(username, {
    trajectories: [{ trajectory: groundedTrajectory, outcome: { status: 'completed' } }],
  })
  assert.equal(secondPass.addedCount, 0)
  assert.equal(secondPass.deduplicatedCount, 1)
  assert.equal(readVerifiedToolLoopTrajectories(username).length, 1)

  // Extract directly from a real durable ExecutionStore checkpoint
  const store = new ExecutionStore(path.join(root, 'executions.sqlite'))
  try {
    const def = {
      graphId: 'environment-mode',
      graphHash: 'fixture-env-hash',
      runtimeVersion: '1',
      checkpointSchemaVersion: 4,
      nodeVersions: {},
    }
    const exec = store.create(username, def)
    const lease = store.claim(exec.executionId, def)
    const saver = new ExecutionCheckpointer(store, lease)
    const now = Date.now()
    const entries = [
      ['tool-wait', {
        nodeId: 'tool-wait',
        status: 'completed',
        startTime: now,
        endTime: now + 10,
        inputs: {},
        outputs: {
          messages: [
            { role: 'system', content: 'Role: embodied_tool_loop_specialist' },
            { role: 'user', content: 'Stretch your legs and say hi!' },
            {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'c1', type: 'function', function: { name: 'control_posture_or_expression', arguments: '{"kind":"posture","description":"gentle stretch"}' } }],
            },
            { role: 'tool', tool_call_id: 'c1', content: '{"status":"completed"}' },
            { role: 'assistant', content: 'All stretched out and ready to hang out!' },
          ],
          finalReply: 'All stretched out and ready to hang out!',
        },
      }],
    ]
    const cfg = await saver.put({ configurable: { thread_id: exec.executionId } }, {
      v: 4, id: randomUUID(), ts: new Date(now).toISOString(),
      channel_values: { nodeEntries: entries }, channel_versions: {}, versions_seen: {},
    }, { source: 'loop', step: 0, parents: {} })
    await saver.putWrites(cfg, [['nodeEntries', entries]], 'step-0')
    store.db.transaction(() => store.commitTransition(exec.executionId, 'complete', {
      transitionId: 'complete',
      status: 'completed',
    }))()

    const durableExtracted = extractVerifiedToolLoopTrajectories(username, { store })
    assert.equal(durableExtracted.addedCount, 1)
    assert.equal(durableExtracted.episodes.length, 2)
    assert.ok(durableExtracted.episodes.some(ep => ep.executionId === exec.executionId))
  } finally {
    store.close()
  }
})

test('Safeguard 2 (80/20 Golden Anchor Replay Mixing): deterministic, seed-reproducible, and strictly clamped to 75-85% anchor', () => {
  const anchors = Array.from({ length: 200 }, (_, i) => JSON.stringify({ id: `anchor-${i}`, split: 'development' }))
  const live = Array.from({ length: 20 }, (_, i) => JSON.stringify({ id: `live-${i}`, split: 'development' }))

  const mixA = buildAnchorMixedDataset({ anchorLines: anchors, verifiedLiveLines: live, seed: 'fixed-seed-42' })
  const mixB = buildAnchorMixedDataset({ anchorLines: anchors, verifiedLiveLines: live, seed: 'fixed-seed-42' })
  const mixC = buildAnchorMixedDataset({ anchorLines: anchors, verifiedLiveLines: live, seed: 'other-seed-99' })

  assert.deepEqual(mixA.lines, mixB.lines)
  assert.equal(mixA.mixedDigest, mixB.mixedDigest)
  assert.notDeepEqual(mixA.lines, mixC.lines)
  assert.equal(mixA.anchorCount, 80)
  assert.equal(mixA.liveCount, 20)
  assert.equal(mixA.totalCount, 100)
  assert.equal(mixA.actualLiveShare, 0.20)
  assert.equal(mixA.actualAnchorShare, 0.80)

  // Aggressive targetLiveShare (0.95) MUST clamp to <= 0.25 live (>= 75% anchor)
  const clampedHigh = buildAnchorMixedDataset({
    anchorLines: anchors.slice(0, 80),
    verifiedLiveLines: Array.from({ length: 120 }, (_, i) => JSON.stringify({ id: `live-many-${i}` })),
    targetLiveShare: 0.95,
    seed: 'clamp-high',
  })
  assert.equal(clampedHigh.targetLiveShare, 0.25)
  assert.ok(clampedHigh.actualLiveShare <= 0.25 && clampedHigh.actualAnchorShare >= 0.75)

  // Low targetLiveShare (0.01) MUST clamp to >= 0.15 live
  const clampedLow = buildAnchorMixedDataset({
    anchorLines: anchors,
    verifiedLiveLines: live,
    targetLiveShare: 0.01,
    seed: 'clamp-low',
  })
  assert.equal(clampedLow.targetLiveShare, 0.15)
  assert.ok(clampedLow.actualAnchorShare >= 0.80 && clampedLow.actualAnchorShare <= 0.86)

  // Empty golden anchor corpus MUST throw (never train on 100% self-outputs)
  assert.throws(
    () => buildAnchorMixedDataset({ anchorLines: [], verifiedLiveLines: live }),
    /Golden anchor replay corpus is required/,
  )
})

test('Safeguard 4 (Versioned Lineage Archive & Post-Wake Canary Rollback): records provenance and restores ancestor LoRA in models.json + models.ini', async t => {
  const username = `canary-rollback-${process.pid}`
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-canary-rollback-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)

  const etcDir = path.join(root, 'etc')
  fs.mkdirSync(etcDir, { recursive: true })
  const adapterDir = path.join(root, 'adapters')
  fs.mkdirSync(adapterDir, { recursive: true })

  const personaPath = path.join(adapterDir, 'persona-v1.gguf')
  const toolLoopV1 = path.join(adapterDir, 'tool-loop-v1.gguf')
  const toolLoopV2 = path.join(adapterDir, 'tool-loop-v2.gguf')
  const coderV1 = path.join(adapterDir, 'coder-v1.gguf')
  const coderV2 = path.join(adapterDir, 'coder-v2.gguf')
  for (const file of [personaPath, toolLoopV1, toolLoopV2, coderV1, coderV2]) {
    fs.writeFileSync(file, `gguf-${path.basename(file)}`)
  }
  const realPersonaPath = fs.realpathSync(personaPath)
  const realToolLoopV1 = fs.realpathSync(toolLoopV1)
  const realToolLoopV2 = fs.realpathSync(toolLoopV2)
  const realCoderV1 = fs.realpathSync(coderV1)
  const realCoderV2 = fs.realpathSync(coderV2)

  const modelsJsonPath = path.join(etcDir, 'models.json')
  fs.writeFileSync(modelsJsonPath, JSON.stringify({
    version: '1.0.0',
    description: '3-LoRA lineage fixture',
    globalSettings: { includePersonaSummary: false },
    defaults: {
      persona: 'llama-cpp-lora.persona-v1',
      coder: 'llama-cpp-lora.coder-v1',
    },
    models: {
      'llama-cpp.qwen4-35b-a3b': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        baseModel: 'unsloth/Qwen4-35B-A3B',
        adapters: [],
        roles: ['orchestrator', 'persona', 'autonomy', 'coder', 'planner', 'environmentVision'],
        capabilities: ['text', 'image'],
        description: 'Base Qwen4-35B-A3B',
        options: { endpoint: 'http://127.0.0.1:8080', model: 'qwen4-35b-a3b', lora: [] },
      },
      'llama-cpp-lora.persona-v1': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        baseModel: 'unsloth/Qwen4-35B-A3B',
        adapters: [realPersonaPath],
        roles: ['persona', 'autonomy'],
        capabilities: ['text', 'image'],
        description: 'Healthy Persona v1',
        options: { endpoint: 'http://127.0.0.1:8080', model: 'qwen4-35b-a3b', lora: [{ path: realPersonaPath, scale: 1 }] },
        metadata: { source: 'personalization-training', personaLoraPath: realPersonaPath, personaLoraSource: 'sleep-workflow' },
      },
      'llama-cpp-lora.tool-loop-v1': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        baseModel: 'unsloth/Qwen4-35B-A3B',
        adapters: [realPersonaPath, realToolLoopV1],
        roles: ['persona', 'planner', 'autonomy', 'environmentVision'],
        capabilities: ['text', 'image'],
        description: 'Healthy tool-loop v1',
        options: {
          endpoint: 'http://127.0.0.1:8080',
          model: 'qwen4-35b-a3b',
          promptDistilled: false,
          lora: [{ path: realPersonaPath, scale: 1 }, { path: realToolLoopV1, scale: 1 }],
        },
        metadata: {
          source: 'environment-specialist-training',
          specialist: 'tool-loop',
          artifactPath: realToolLoopV1,
          personaLoraPath: realPersonaPath,
          promptDistilled: false,
        },
      },
      'llama-cpp-lora.coder-v1': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        baseModel: 'unsloth/Qwen4-35B-A3B',
        adapters: [realCoderV1],
        roles: ['coder'],
        capabilities: ['text'],
        description: 'Healthy coder v1',
        options: { endpoint: 'http://127.0.0.1:8080', model: 'qwen4-35b-a3b', lora: [{ path: realCoderV1, scale: 1 }] },
        metadata: { source: 'coding-lora-training', specialist: 'coder', artifactPath: realCoderV1 },
      },
    },
    cognitiveModeMappings: {
      dual: { persona: 'llama-cpp-lora.persona-v1', coder: 'llama-cpp-lora.coder-v1' },
      agent: { coder: 'llama-cpp-lora.coder-v1' },
      environment: {
        persona: 'llama-cpp-lora.tool-loop-v1',
        autonomy: 'llama-cpp-lora.tool-loop-v1',
        planner: 'llama-cpp-lora.tool-loop-v1',
        environmentVision: 'llama-cpp-lora.tool-loop-v1',
      },
    },
  }, null, 2))

  const modelsIniPath = path.join(root, 'models.ini')
  fs.writeFileSync(modelsIniPath, [
    'version = 1',
    '',
    '[qwen4-35b-a3b]',
    'alias = qwen4-35b-a3b',
    'model = /models/Qwen4-35B-A3B.gguf',
    `lora-scaled = ${realPersonaPath}:0,${realToolLoopV1}:0,${realCoderV1}:0`,
    'device = CUDA0,CUDA1',
    'split-mode = layer',
    '',
  ].join('\n'))

  // Seed ancestor canary baseline in lineage for tool-loop v1
  recordAdapterLineageEntry(username, 'tool-loop', {
    runLabel: '2026-12-10T02-00-00-000Z',
    modelId: 'llama-cpp-lora.tool-loop-v1',
    adapterPath: realToolLoopV1,
    parentModelId: null,
    parentAdapterPath: null,
    baseModel: 'unsloth/Qwen4-35B-A3B',
    anchorDigest: 'anchor-v1',
    liveDigest: 'live-v1',
    evaluationMetrics: { candidateScore: 0.94, errorRate: 0.02 },
    promotedAt: '2026-12-10T02:30:00.000Z',
  })

  // Promote tool-loop v2 & coder v2
  const systemctlCalls: string[][] = []
  const activeSystemctl = async (args: string[]) => {
    systemctlCalls.push(args)
    return { stdout: 'active', exitCode: 0 }
  }

  const promotedToolLoop = await promoteSleepSpecialistLoraCandidate({
    username,
    slot: 'tool-loop',
    runLabel: '2026-12-14T02-00-00-000Z',
    adapterPath: realToolLoopV2,
    baseModel: 'unsloth/Qwen4-35B-A3B',
    anchorDigest: 'anchor-v2',
    liveDigest: 'live-v2',
    evaluationMetrics: { incumbentScore: 0.94, candidateScore: 0.96, redFlags: 0, grammarValidRate: 1.0 },
    modelsIniPath,
    systemctl: activeSystemctl,
    now: () => Date.parse('2026-12-14T02:30:00.000Z'),
  })
  assert.equal(promotedToolLoop.parentModelId, 'llama-cpp-lora.tool-loop-v1')
  assert.equal(promotedToolLoop.parentAdapterPath, realToolLoopV1)

  const promotedCoder = await promoteSleepSpecialistLoraCandidate({
    username,
    slot: 'coder',
    runLabel: '2026-12-14T03-00-00-000Z',
    adapterPath: realCoderV2,
    baseModel: 'unsloth/Qwen4-35B-A3B',
    anchorDigest: 'coder-anchor-v2',
    liveDigest: 'coder-live-v2',
    evaluationMetrics: { incumbentScore: 0.88, candidateScore: 0.91, redFlags: 0, grammarValidRate: 1.0 },
    modelsIniPath,
    systemctl: activeSystemctl,
    now: () => Date.parse('2026-12-14T03:30:00.000Z'),
  })
  assert.equal(promotedCoder.parentModelId, 'llama-cpp-lora.coder-v1')
  assert.equal(promotedCoder.parentAdapterPath, realCoderV1)

  // Verify models.json co-loading & models.ini after promotion
  const regAfterPromo = JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8'))
  assert.equal(regAfterPromo.cognitiveModeMappings.environment.persona, promotedToolLoop.modelId)
  assert.equal(regAfterPromo.models[promotedToolLoop.modelId].options.promptDistilled, false)
  assert.equal(regAfterPromo.models[promotedToolLoop.modelId].metadata.promptDistilled, false)
  assert.deepEqual(regAfterPromo.models[promotedToolLoop.modelId].options.lora, [
    { path: realPersonaPath, scale: 1 },
    { path: realToolLoopV2, scale: 1 },
  ])
  assert.equal(regAfterPromo.defaults.coder, promotedCoder.modelId)
  const iniAfterPromo = fs.readFileSync(modelsIniPath, 'utf8')
  assert.ok(iniAfterPromo.includes(`${realPersonaPath}:0`))
  assert.ok(iniAfterPromo.includes(`${realToolLoopV2}:0`))
  assert.ok(iniAfterPromo.includes(`${realCoderV2}:0`))
  assert.equal(iniAfterPromo.includes(realToolLoopV1), false)
  assert.equal(iniAfterPromo.includes(realCoderV1), false)

  // Insufficient canary window (< 10 turns) does NOT roll back
  const tooSmall = await evaluatePostWakeCanaryAndRollback(username, 'tool-loop', {
    totalTurns: 5,
    invalidToolCalls: 3,
    unhandledErrors: 2,
    unrecoveredStalls: 0,
  }, { modelsIniPath, systemctl: activeSystemctl })
  assert.equal(tooSmall.rolledBack, false)
  assert.match(tooSmall.reason, /insufficient_canary_window/)

  // Healthy canary for coder does NOT roll back
  const healthyCoder = await evaluatePostWakeCanaryAndRollback(username, 'coder', {
    totalTurns: 20,
    invalidToolCalls: 0,
    unhandledErrors: 1,
    unrecoveredStalls: 0,
  }, { modelsIniPath, systemctl: activeSystemctl, now: () => Date.parse('2026-12-14T10:00:00.000Z') })
  assert.equal(healthyCoder.rolledBack, false)
  assert.equal(healthyCoder.reason, 'canary_healthy')

  // Degraded post-wake canary on tool-loop triggers automatic rollback to tool-loop v1!
  systemctlCalls.length = 0
  const rollbackRes = await evaluatePostWakeCanaryAndRollback(username, 'tool-loop', {
    totalTurns: 20,
    invalidToolCalls: 2, // 10% > 5% ceiling
    unhandledErrors: 3,  // 15% > parentErrorRate (2%) + 10%
    unrecoveredStalls: 0,
  }, { modelsIniPath, systemctl: activeSystemctl, now: () => Date.parse('2026-12-14T12:00:00.000Z') })

  assert.equal(rollbackRes.rolledBack, true)
  assert.equal(rollbackRes.restoredModelId, 'llama-cpp-lora.tool-loop-v1')
  assert.equal(rollbackRes.restoredAdapterPath, realToolLoopV1)
  assert.deepEqual(systemctlCalls, [
    ['--user', 'is-active', 'llama-cpp.service'],
    ['--user', 'restart', 'llama-cpp.service'],
  ])

  // Verify models.json and models.ini restored healthy ancestor while preserving persona & coder v2
  const regAfterRollback = JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8'))
  assert.equal(regAfterRollback.cognitiveModeMappings.environment.persona, 'llama-cpp-lora.tool-loop-v1')
  assert.equal(regAfterRollback.cognitiveModeMappings.environment.autonomy, 'llama-cpp-lora.tool-loop-v1')
  assert.equal(regAfterRollback.defaults.coder, promotedCoder.modelId)

  const iniAfterRollback = fs.readFileSync(modelsIniPath, 'utf8')
  assert.ok(iniAfterRollback.includes(`${realToolLoopV1}:0`), 'models.ini must restore healthy ancestor tool-loop v1')
  assert.ok(iniAfterRollback.includes(`${realPersonaPath}:0`), 'models.ini must preserve persona adapter')
  assert.ok(iniAfterRollback.includes(`${realCoderV2}:0`), 'models.ini must preserve healthy coder v2 adapter')
  assert.equal(iniAfterRollback.includes(realToolLoopV2), false, 'models.ini must remove rolled-back tool-loop v2')
  assert.ok(iniAfterRollback.includes('device = CUDA0,CUDA1'), 'multi-GPU device pinning must stay intact')

  // Verify lineage file marks rolledBackAt and rollbackReason without deleting history
  const lineage = readAdapterLineage(username)
  assert.equal(lineage.entries['tool-loop'].length, 2)
  const rolledBackEntry = lineage.entries['tool-loop'][1]!
  assert.equal(rolledBackEntry.modelId, promotedToolLoop.modelId)
  assert.equal(rolledBackEntry.rolledBackAt, '2026-12-14T12:00:00.000Z')
  assert.match(rolledBackEntry.rollbackReason ?? '', /invalidToolRate.*errorRate/)

  // Persona LoRA lineage + automatic canary rollback restores healthy parent Persona LoRA in models.json + models.ini
  const personaRunDir = path.join(root, 'out', 'adapters', '2026-12-15', '2026-12-15T02-00-00-000Z')
  const personaCandDir = path.join(personaRunDir, 'adapter')
  fs.mkdirSync(personaCandDir, { recursive: true })
  const personaV2Path = path.join(personaCandDir, 'adapter.gguf')
  fs.writeFileSync(personaV2Path, 'gguf-persona-v2')
  const realPersonaV2Path = fs.realpathSync(personaV2Path)
  fs.writeFileSync(path.join(personaCandDir, 'training-result.json'), JSON.stringify({
    version: 1,
    status: 'candidate',
    datasetId: 'd'.repeat(64),
    baseModel: 'unsloth/Qwen4-35B-A3B',
    trainingSamples: 1600,
    qualityGate: 'passed',
    baselineLoss: 1.4,
    candidateLoss: 1.1,
    cases: FIXTURE_BEHAVIORAL_CASES,
  }, null, 2))
  fs.writeFileSync(path.join(personaRunDir, 'run.json'), JSON.stringify({
    version: 2,
    runLabel: '2026-12-15T02-00-00-000Z',
    username,
    method: 'local-lora',
    trainingTarget: 'llama-cpp',
    baseModel: 'unsloth/Qwen4-35B-A3B',
    status: 'candidate',
    candidateDirectory: personaCandDir,
    datasetId: 'd'.repeat(64),
    trainingSamples: 1600,
    qualityGate: 'passed',
  }, null, 2))

  await promoteSleepPersonaLoraCandidate(username, '2026-12-15T02-00-00-000Z', {
    modelsIniPath,
    systemctl: activeSystemctl,
    now: () => Date.parse('2026-12-15T02:30:00.000Z'),
  })
  const personaLineage = readAdapterLineage(username).entries.persona
  assert.equal(personaLineage.length, 1)
  assert.equal(personaLineage[0]?.parentModelId, 'llama-cpp-lora.persona-v1')
  assert.equal(personaLineage[0]?.parentAdapterPath, realPersonaPath)
  assert.equal(personaLineage[0]?.adapterPath, realPersonaV2Path)

  const personaRollback = await evaluatePostWakeCanaryAndRollback(username, 'persona', {
    totalTurns: 12,
    invalidToolCalls: 0,
    unhandledErrors: 3, // 25% > 0 + 10%
    unrecoveredStalls: 0,
  }, { modelsIniPath, systemctl: activeSystemctl, now: () => Date.parse('2026-12-15T09:00:00.000Z') })
  assert.equal(personaRollback.rolledBack, true)
  assert.equal(personaRollback.restoredModelId, 'llama-cpp-lora.persona-v1')
  assert.equal(personaRollback.restoredAdapterPath, realPersonaPath)
  const regAfterPersonaRollback = JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8'))
  assert.equal(regAfterPersonaRollback.defaults.persona, 'llama-cpp-lora.persona-v1')
  assert.equal(regAfterPersonaRollback.cognitiveModeMappings.dual.persona, 'llama-cpp-lora.persona-v1')
  assert.deepEqual(regAfterPersonaRollback.models['llama-cpp-lora.tool-loop-v1'].options.lora, [
    { path: realPersonaPath, scale: 1 },
    { path: realToolLoopV1, scale: 1 },
  ])
  const iniAfterPersonaRollback = fs.readFileSync(modelsIniPath, 'utf8')
  assert.ok(iniAfterPersonaRollback.includes(`${realPersonaPath}:0`))
  assert.equal(iniAfterPersonaRollback.includes(realPersonaV2Path), false)
})

test('Nightly 3-LoRA Sleep runners enforce stage ownership, benchmark integrity, canary check, 80/20 mixing, unload, and promotion gate', async t => {
  const username = `sleep-consolidation-${process.pid}`
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-sleep-3lora-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)

  const etcDir = path.join(root, 'etc')
  fs.mkdirSync(etcDir, { recursive: true })
  const modelsJsonPath = path.join(etcDir, 'models.json')
  fs.writeFileSync(modelsJsonPath, JSON.stringify({
    version: '1.0.0',
    description: '3-LoRA Sleep runner fixture',
    globalSettings: { includePersonaSummary: false },
    defaults: { persona: 'llama-cpp.qwen4-35b-a3b', coder: 'llama-cpp.qwen4-35b-a3b' },
    models: {
      'llama-cpp.qwen4-35b-a3b': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        baseModel: 'unsloth/Qwen4-35B-A3B',
        adapters: [],
        roles: ['persona', 'autonomy', 'planner', 'environmentVision', 'coder'],
        capabilities: ['text', 'image'],
        description: 'Base Qwen4-35B-A3B',
        options: { endpoint: 'http://127.0.0.1:8080', model: 'qwen4-35b-a3b', lora: [] },
      },
    },
    cognitiveModeMappings: {
      dual: { persona: 'llama-cpp.qwen4-35b-a3b', coder: 'llama-cpp.qwen4-35b-a3b' },
      environment: { persona: 'llama-cpp.qwen4-35b-a3b' },
    },
  }, null, 2))

  const modelsIniPath = path.join(root, 'models.ini')
  fs.writeFileSync(modelsIniPath, [
    'version = 1',
    '[qwen4-35b-a3b]',
    'alias = qwen4-35b-a3b',
    'model = /models/Qwen4-35B-A3B.gguf',
    '',
  ].join('\n'))

  // Immutable benchmark check passes on real repo and fails closed on empty/missing fixture
  assert.equal(verifyImmutableBenchmarkIntegrity().ok, true)
  const missingBench = verifyImmutableBenchmarkIntegrity({
    qualificationDir: path.join(root, 'no-qual'),
    specialistEvaluationPath: path.join(root, 'no-eval.jsonl'),
  })
  assert.equal(missingBench.ok, false)
  assert.equal(missingBench.errors.length, 2)

  const controller = new AbortController()
  const baseConfig = parseAutomaticTrainingConfig({
    enabled: true,
    method: 'local-lora',
    trainingTarget: 'llama-cpp',
    baseModel: 'unsloth/Qwen4-35B-A3B',
    autoActivateInSleep: true,
  })
  const anchorLines = Array.from({ length: 100 }, (_, i) => JSON.stringify({ id: `anchor-${i}` }))
  const twentyVerified = Array.from({ length: 20 }, (_, i) => JSON.stringify({ id: `live-${i}`, executionId: `exec-${i}` }))

  const makeSession = (stageId: 'train-tool-loop' | 'train-coding-lora') => ({
    currentSession: {
      id: `sleep-${stageId}`,
      username,
      state: 'running' as const,
      currentStageId: stageId,
      startedAt: '2026-12-15T02:00:00.000Z',
      stages: [],
    },
  })

  // 1) Wrong Sleep stage must reject
  await assert.rejects(
    runAutomaticToolLoopConsolidationForSleep(username, 'sleep-train-coding-lora', controller.signal, {
      sleep: () => makeSession('train-coding-lora') as any,
    }),
    /active Sleep stage/,
  )

  // 2) Below minimumNewSamples skips cleanly
  const tooFew = await runAutomaticToolLoopConsolidationForSleep(username, 'sleep-train-tool-loop', controller.signal, {
    sleep: () => makeSession('train-tool-loop') as any,
    config: () => baseConfig,
    runningProcesses: () => [],
    unconfirmedCleanup: () => [],
    readVerifiedLines: () => twentyVerified.slice(0, 5),
    anchorLines,
    minimumNewSamples: 20,
  })
  assert.equal(tooFew.skipped, true)
  assert.match(String(tooFew.reason), /Need 15 more verified tool-loop episodes/)

  // 3) Failing benchmark integrity check skips cleanly without training
  const badBenchRes = await runAutomaticCodingConsolidationForSleep(username, 'sleep-train-coding-lora', controller.signal, {
    sleep: () => makeSession('train-coding-lora') as any,
    config: () => baseConfig,
    runningProcesses: () => [],
    unconfirmedCleanup: () => [],
    benchmarkOptions: { qualificationDir: path.join(root, 'missing'), specialistEvaluationPath: path.join(root, 'missing.jsonl') },
    readVerifiedLines: () => twentyVerified,
    anchorLines,
  })
  assert.equal(badBenchRes.skipped, true)
  assert.match(String(badBenchRes.reason), /Immutable benchmark integrity check failed/)

  // 4) Candidate failing redFlags or grammarValidRate < 1.0 MUST be rejected without mutating models.json
  const candidateToolLoopAdapter = path.join(root, 'candidate-tool-loop.gguf')
  fs.writeFileSync(candidateToolLoopAdapter, 'gguf-tool-loop-candidate')
  const unloadCalls: string[] = []
  const rejectedGate = await runAutomaticToolLoopConsolidationForSleep(username, 'sleep-train-tool-loop', controller.signal, {
    sleep: () => makeSession('train-tool-loop') as any,
    config: () => baseConfig,
    runningProcesses: () => [],
    unconfirmedCleanup: () => [],
    readVerifiedLines: () => twentyVerified,
    anchorLines,
    seed: 'sleep-mix-seed',
    now: () => Date.parse('2026-12-15T02:30:00.000Z'),
    fetch: async (url, init) => {
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'qwen4-35b-a3b', status: { value: 'loaded' } }] })
      unloadCalls.push(String(init?.body ?? ''))
      return Response.json({ success: true })
    },
    train: async input => {
      assert.equal(input.dataset.actualLiveShare, 0.20)
      assert.equal(input.dataset.anchorCount, 80)
      assert.equal(input.dataset.liveCount, 20)
      return { adapterPath: candidateToolLoopAdapter }
    },
    evaluate: async () => ({
      incumbentScore: 0.90,
      candidateScore: 0.95,
      redFlags: 1, // non-zero red flags MUST reject!
      grammarValidRate: 1.0,
    }),
    modelsIniPath,
    systemctl: async () => ({ stdout: 'inactive', exitCode: 3 }),
  })
  assert.equal(rejectedGate.activation, 'quality-gate-rejected')
  assert.equal(unloadCalls.length, 1, 'must unload loaded llama-server models before local fit')
  assert.equal(JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8')).cognitiveModeMappings.environment.persona, 'llama-cpp.qwen4-35b-a3b')

  // 5) Cooldown blocks immediate retry after failed attempt (24h default)
  const cooldownBlocked = await runAutomaticToolLoopConsolidationForSleep(username, 'sleep-train-tool-loop', controller.signal, {
    sleep: () => makeSession('train-tool-loop') as any,
    config: () => baseConfig,
    runningProcesses: () => [],
    unconfirmedCleanup: () => [],
    readVerifiedLines: () => twentyVerified,
    anchorLines,
    now: () => Date.parse('2026-12-15T05:00:00.000Z'),
  })
  assert.equal(cooldownBlocked.skipped, true)
  assert.match(String(cooldownBlocked.reason), /Cooldown remains active/)

  // 6) Passing Coding LoRA consolidation promotes cleanly after cooldown / fresh slot
  const candidateCoderAdapter = path.join(root, 'candidate-coder.gguf')
  fs.writeFileSync(candidateCoderAdapter, 'gguf-coder-candidate')
  const codingActivated = await runAutomaticCodingConsolidationForSleep(username, 'sleep-train-coding-lora', controller.signal, {
    sleep: () => makeSession('train-coding-lora') as any,
    config: () => baseConfig,
    runningProcesses: () => [],
    unconfirmedCleanup: () => [],
    readVerifiedLines: () => twentyVerified,
    anchorLines,
    seed: 'coder-mix-seed',
    now: () => Date.parse('2026-12-15T03:00:00.000Z'),
    fetch: async () => Response.json({ data: [] }),
    train: async input => {
      assert.equal(input.slot, 'coder')
      assert.equal(input.dataset.actualLiveShare, 0.20)
      return { adapterPath: candidateCoderAdapter }
    },
    evaluate: async () => ({
      incumbentScore: 0.85,
      candidateScore: 0.90,
      redFlags: 0,
      grammarValidRate: 1.0,
    }),
    modelsIniPath,
    systemctl: async () => ({ stdout: 'inactive', exitCode: 3 }),
  })
  assert.equal(codingActivated.activation, 'activated')
  const updatedRegistry = JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8'))
  assert.equal(updatedRegistry.defaults.coder, codingActivated.modelId)
  assert.equal(readAdapterLineage(username).entries.coder.length, 1)

  // 7) Pending degraded canary telemetry causes Sleep runner to roll back FIRST and skip training
  const rollbackOnNextSleep = await runAutomaticCodingConsolidationForSleep(username, 'sleep-train-coding-lora', controller.signal, {
    sleep: () => makeSession('train-coding-lora') as any,
    config: () => baseConfig,
    canaryMetrics: { totalTurns: 15, invalidToolCalls: 2, unhandledErrors: 3, unrecoveredStalls: 0 },
    modelsIniPath,
    systemctl: async () => ({ stdout: 'inactive', exitCode: 3 }),
    now: () => Date.parse('2026-12-17T03:00:00.000Z'),
  })
  assert.equal(rollbackOnNextSleep.skipped, true)
  assert.match(String(rollbackOnNextSleep.reason), /Post-wake canary rollback executed/)
  assert.equal(JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8')).defaults.coder, 'llama-cpp.qwen4-35b-a3b')
})

test('promoteSleepPersonaLoraCandidate and evaluatePostWakeCanaryAndRollback map and restore persona+autonomy symmetrically across defaults and all 4 modes', async t => {
  const username = `persona-symmetry-${process.pid}`
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-persona-symmetry-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: root, type: 'internal' } : undefined)

  const toolLoopPath = path.join(root, 'tool-loop.F16.gguf')
  const coderPath = path.join(root, 'coder.F16.gguf')
  fs.writeFileSync(toolLoopPath, 'tool-loop')
  fs.writeFileSync(coderPath, 'coder')

  const etcDir = path.join(root, 'etc')
  fs.mkdirSync(etcDir, { recursive: true })
  const modelsJsonPath = path.join(etcDir, 'models.json')
  fs.writeFileSync(modelsJsonPath, JSON.stringify({
    version: '1.0.0',
    description: '10-slot symmetry fixture',
    globalSettings: { includePersonaSummary: true },
    defaults: {
      persona: 'llama-cpp.qwen4-35b-a3b',
      autonomy: 'llama-cpp.qwen4-35b-a3b',
      coder: 'llama-cpp-lora.coder',
    },
    models: {
      'llama-cpp.qwen4-35b-a3b': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        baseModel: 'unsloth/Qwen4-35B-A3B',
        adapters: [],
        roles: ['persona', 'autonomy'],
        capabilities: ['text', 'image'],
        options: { endpoint: 'http://127.0.0.1:8080', model: 'qwen4-35b-a3b', lora: [] },
      },
      'llama-cpp-lora.tool-loop': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        baseModel: 'unsloth/Qwen4-35B-A3B',
        adapters: [toolLoopPath],
        roles: ['persona', 'autonomy', 'planner'],
        capabilities: ['text', 'image'],
        options: { endpoint: 'http://127.0.0.1:8080', model: 'qwen4-35b-a3b', lora: [{ path: toolLoopPath, scale: 1 }] },
        metadata: { specialist: 'tool-loop', artifactPath: toolLoopPath },
      },
      'llama-cpp-lora.coder': {
        provider: 'llama-cpp',
        model: 'qwen4-35b-a3b',
        baseModel: 'unsloth/Qwen4-35B-A3B',
        adapters: [coderPath],
        roles: ['coder'],
        capabilities: ['text'],
        options: { endpoint: 'http://127.0.0.1:8080', model: 'qwen4-35b-a3b', lora: [{ path: coderPath, scale: 1 }] },
        metadata: { specialist: 'coder', artifactPath: coderPath },
      },
    },
    cognitiveModeMappings: {
      dual: { persona: 'llama-cpp.qwen4-35b-a3b', autonomy: 'llama-cpp.qwen4-35b-a3b' },
      environment: { persona: 'llama-cpp-lora.tool-loop', autonomy: 'llama-cpp.qwen4-35b-a3b' },
      agent: { persona: 'llama-cpp.qwen4-35b-a3b', autonomy: 'llama-cpp.qwen4-35b-a3b', coder: 'llama-cpp-lora.coder' },
      emulation: { persona: 'llama-cpp.qwen4-35b-a3b', autonomy: 'llama-cpp.qwen4-35b-a3b' },
    },
  }, null, 2))

  const modelsIniPath = path.join(root, 'models.ini')
  fs.writeFileSync(modelsIniPath, [
    'version = 1',
    '[qwen4-35b-a3b]',
    'model = /models/Qwen4-35B-A3B.gguf',
    `lora-scaled = ${toolLoopPath}:0,${coderPath}:0`,
    '',
  ].join('\n'))

  const runLabel = '2026-12-21T21-21-17-450Z'
  const runDir = path.join(root, 'out', 'adapters', '2026-12-21', runLabel)
  const candidateDir = path.join(runDir, 'adapter')
  fs.mkdirSync(candidateDir, { recursive: true })
  const adapterGgufPath = path.join(candidateDir, 'adapter.gguf')
  fs.writeFileSync(adapterGgufPath, 'gguf-persona-v1')
  const realPersonaPath = fs.realpathSync(adapterGgufPath)
  fs.writeFileSync(path.join(candidateDir, 'training-result.json'), JSON.stringify({
    version: 1,
    status: 'candidate',
    datasetId: 'c'.repeat(64),
    baseModel: 'unsloth/Qwen4-35B-A3B',
    trainingSamples: 1600,
    qualityGate: 'passed',
    baselineLoss: 1.5,
    candidateLoss: 1.1,
    cases: FIXTURE_BEHAVIORAL_CASES,
  }, null, 2))
  fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
    version: 2,
    runLabel,
    username,
    method: 'local-lora',
    trainingTarget: 'llama-cpp',
    baseModel: 'unsloth/Qwen4-35B-A3B',
    status: 'candidate',
    candidateDirectory: candidateDir,
    datasetId: 'c'.repeat(64),
    trainingSamples: 1600,
    qualityGate: 'passed',
  }, null, 2))

  const noopSystemctl = async () => ({ stdout: 'inactive', exitCode: 3 })
  const promoted = await promoteSleepPersonaLoraCandidate(username, runLabel, {
    modelsIniPath,
    systemctl: noopSystemctl,
    now: () => Date.parse('2026-12-21T21:43:56.894Z'),
  })
  assert.equal(promoted.activation, 'activated')

  const afterPromote = JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8'))
  const personaModelId = afterPromote.defaults.persona
  assert.match(personaModelId, /^llama-cpp-lora\.[a-f0-9]{16}$/)
  assert.equal(afterPromote.globalSettings.includePersonaSummary, false)
  assert.equal(afterPromote.defaults.autonomy, personaModelId)
  assert.equal(afterPromote.defaults.coder, 'llama-cpp-lora.coder')
  for (const mode of ['dual', 'environment', 'agent', 'emulation']) {
    const expectedPersona = mode === 'environment' ? 'llama-cpp-lora.tool-loop' : personaModelId
    assert.equal(afterPromote.cognitiveModeMappings[mode].persona, expectedPersona)
    assert.equal(afterPromote.cognitiveModeMappings[mode].autonomy, personaModelId)
  }
  assert.equal(afterPromote.cognitiveModeMappings.agent.coder, 'llama-cpp-lora.coder')
  assert.deepEqual(afterPromote.models['llama-cpp-lora.tool-loop'].options.lora, [
    { path: realPersonaPath, scale: 1 },
    { path: toolLoopPath, scale: 1 },
  ])

  const rollback = await evaluatePostWakeCanaryAndRollback(
    username,
    'persona',
    { totalTurns: 20, invalidToolCalls: 4, unhandledErrors: 2, unrecoveredStalls: 0 },
    { modelsIniPath, systemctl: noopSystemctl, now: () => Date.parse('2026-12-22T09:00:00.000Z') },
  )
  assert.equal(rollback.rolledBack, true)

  const afterRollback = JSON.parse(fs.readFileSync(modelsJsonPath, 'utf8'))
  assert.equal(afterRollback.globalSettings.includePersonaSummary, true)
  assert.equal(afterRollback.defaults.persona, 'llama-cpp.qwen4-35b-a3b')
  assert.equal(afterRollback.defaults.autonomy, 'llama-cpp.qwen4-35b-a3b')
  assert.equal(afterRollback.defaults.coder, 'llama-cpp-lora.coder')
  for (const mode of ['dual', 'environment', 'agent', 'emulation']) {
    const expectedPersona = mode === 'environment' ? 'llama-cpp-lora.tool-loop' : 'llama-cpp.qwen4-35b-a3b'
    assert.equal(afterRollback.cognitiveModeMappings[mode].persona, expectedPersona)
    assert.equal(afterRollback.cognitiveModeMappings[mode].autonomy, 'llama-cpp.qwen4-35b-a3b')
  }
  assert.deepEqual(afterRollback.models['llama-cpp-lora.tool-loop'].options.lora, [
    { path: toolLoopPath, scale: 1 },
  ])
})
