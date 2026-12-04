import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { CURATOR_POLICY_VERSION, episodicSourceHash, setAuditEnabled, selectReviewedPersonalizationDataset,
  type ReviewedPersonalizationDataset, type CuratedMemory, type EpisodicEvent } from '@metahuman/core'
import { parseTrainingDataSettings } from '@metahuman/core/training-schema'
import {
  parsePositiveInteger,
  parseCognitiveMode,
  preparePersonalizationDataset,
  sanitizeSubprocessEnv,
  type PersonalizationProgram,
} from './dataset-pipeline.js'
import { buildCliTrainingConfig, resolveAdmittedTrainingConfigPath } from './full-cycle.js'

const cutoff = '2026-09-09T00:00:00Z'
setAuditEnabled(false)
const settings = parseTrainingDataSettings({ objective: 'assistant-continuation', includePersona: false })

function reviewedInputs(): ReviewedPersonalizationDataset {
  const sample = (id: string) => ({ id, messages: [
    { role: 'system' as const, content: 'Existing runtime contract ' + id },
    { role: 'user' as const, content: JSON.stringify({ inputSource: 'autonomy', time: cutoff, selectedContext: { observation: id } }) },
    { role: 'assistant' as const, content: JSON.stringify({ program: null, taskDecision: null }) },
  ], metadata: { sourceIds: [id], sourceHashes: { [id]: 'a'.repeat(64) }, curatedRecordIds: [id],
    group: id, timestamp: cutoff, sourceType: 'conversation', mode: 'environment' as const,
    objective: 'assistant-continuation' as const, targetAuthor: 'assistant' as const, synthetic: true } })
  return { review: { reviewer: 'test owner', reviewedAt: cutoff, purpose: 'Exact runtime context regression' },
    train: [sample('train-family')], evaluation: [sample('eval-family')] }
}

test('reviewed runtime messages survive freezing and the real Python manifest consumer', async t => {
  const reviewedDataset = reviewedInputs()
  const opts = { ...options(t), reviewedDataset }
  const result = await preparePersonalizationDataset(opts, { settings, inspection: { records: [], sources: [], cutoff, errors: [] },
    runProgram: async () => { throw new Error('Reviewed examples must not be preprocessed again') } })
  assert.deepEqual(JSON.parse(fs.readFileSync(result.datasetPaths[0]!, 'utf8')).messages, reviewedDataset.train[0]!.messages)
  const script = `import importlib.util,sys
spec=importlib.util.spec_from_file_location('trainer',sys.argv[1]); trainer=importlib.util.module_from_spec(spec); spec.loader.exec_module(trainer)
trainer.verify_manifest(sys.argv[2],sys.argv[3],sys.argv[4],{'base_model':'test-model'})
`
  execFileSync('python3', ['-c', script, path.resolve('docker/runpod-trainer/train_unsloth.py'),
    result.manifestPath, result.datasetPaths[0]!, result.evaluationPaths[0]!])
})

test('reviewed examples retain author and family independence including previous runs', () => {
  const reviewed = reviewedInputs()
  const wrongAuthor = structuredClone(reviewed)
  Object.assign(wrongAuthor.train[0]!.metadata, { targetAuthor: 'human' })
  assert.throws(() => selectReviewedPersonalizationDataset(wrongAuthor, settings, cutoff), /target author/)
  const sameFamily = structuredClone(reviewed)
  sameFamily.evaluation[0]!.metadata.group = sameFamily.train[0]!.metadata.group
  assert.throws(() => selectReviewedPersonalizationDataset(sameFamily, settings, cutoff), /share a family/)
  assert.throws(() => selectReviewedPersonalizationDataset(reviewed, settings, cutoff,
    { assignments: { 'group:eval-family': 'train' }, completedSampleIds: [] }), /previously frozen/)
})
function inputs() {
  const sources: EpisodicEvent[] = Array.from({ length: 40 }, (_, i) => ({
    id: 'source-' + i, timestamp: '2026-09-01T00:00:00Z', type: 'conversation',
    content: 'Question ' + i, response: 'Answer ' + i, metadata: { cognitiveMode: 'emulation' },
  }))
  const records: CuratedMemory[] = sources.map(source => ({
    id: source.id, originalTimestamp: source.timestamp, conversationalEssence: 'Synthetic test example',
    context: '', userMessage: source.content, assistantResponse: source.response,
    curatedAt: cutoff, flags: [], suitableForTraining: true, cognitiveMode: 'emulation',
    cognitiveModeSource: 'metadata', memoryType: 'conversation', sourceMemoryIds: [source.id],
    provenance: { policyVersion: CURATOR_POLICY_VERSION, kind: 'recorded-exchange',
      sourceHashes: { [source.id]: episodicSourceHash(source) }, sessionId: source.id },
  }))
  return { records, sources, cutoff, errors: [] }
}
function options(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-personalization-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { actor: 'test', baseModel: 'test-model', username: 'test-user', logPrefix: 'test',
    outputRoot: root, datasetPaths: [path.join(root, 'train.jsonl')], cutoff }
}

test('the canonical pipeline writes exact messages, independent evaluation and a frozen manifest', async t => {
  const opts = options(t)
  opts.datasetPaths.push(path.join(opts.outputRoot, 'archive', 'dataset.jsonl'))
  const calls: PersonalizationProgram[] = []
  const args: string[][] = []
  const result = await preparePersonalizationDataset(opts, {
    settings, inspection: inputs(),
    runProgram: async (program, arguments_) => { calls.push(program); args.push(arguments_); return 0 },
  })
  assert.deepEqual(calls, ['organizer', 'curator'])
  assert.deepEqual(args[1]!.slice(-2), ['--cutoff', cutoff])
  assert.ok(result.sampleCount > 0 && result.evaluationCount > 0)
  const text = fs.readFileSync(opts.datasetPaths[0]!, 'utf8')
  assert.equal(text, fs.readFileSync(opts.datasetPaths[1]!, 'utf8'))
  const rows = text.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(rows.length, result.sampleCount)
  for (const row of rows) {
    assert.deepEqual(row.messages, [
      { role: 'user', content: 'Question ' + row.metadata.sourceIds[0].split('-').at(-1) },
      { role: 'assistant', content: 'Answer ' + row.metadata.sourceIds[0].split('-').at(-1) },
    ])
    assert.equal(row.input, undefined)
    assert.equal(row.instruction, undefined)
  }
  const manifest = JSON.parse(fs.readFileSync(result.manifestPath, 'utf8'))
  assert.equal(manifest.datasetId, result.datasetId)
  assert.equal(manifest.supervision, 'final-assistant-only')
  assert.equal(manifest.settings.includePersona, false)
  assert.equal(manifest.baseModel, 'test-model')
  assert.ok(manifest.train.sourceIds.every((id: string) => !manifest.evaluation.sourceIds.includes(id)))
  await assert.rejects(() => preparePersonalizationDataset(opts, { settings, inspection: inputs() }), /already has a frozen dataset/)
})

test('identical frozen data and controls produce identical manifests across run directories', async t => {
  const first = await preparePersonalizationDataset({ ...options(t), skipPreprocessing: true }, { settings, inspection: inputs() })
  const second = await preparePersonalizationDataset({ ...options(t), skipPreprocessing: true }, { settings, inspection: inputs() })
  assert.equal(first.datasetId, second.datasetId)
  assert.equal(fs.readFileSync(first.manifestPath, 'utf8'), fs.readFileSync(second.manifestPath, 'utf8'))
})

test('no dataset is committed if either required preprocessing stage fails', async t => {
  for (const failed of ['organizer', 'curator'] as const) {
    const opts = options(t)
    const calls: PersonalizationProgram[] = []
    await assert.rejects(preparePersonalizationDataset(opts, {
      settings, inspection: inputs(),
      runProgram: async program => { calls.push(program); return program === failed ? 7 : 0 },
    }), new RegExp(failed + ' failed with exit code 7'))
    assert.deepEqual(calls, failed === 'organizer' ? ['organizer'] : ['organizer', 'curator'])
    assert.equal(fs.existsSync(path.join(opts.outputRoot, 'dataset-manifest.json')), false)
  }
})

test('preparation rejects absent evaluation groups, zero-weight data and changed cutoffs', async t => {
  const inspection = inputs()
  const common = { ...options(t), skipPreprocessing: true }
  await assert.rejects(preparePersonalizationDataset(common, {
    settings, inspection: { ...inspection, cutoff: '2025-01-01T00:00:00Z' },
  }), /does not match/)
  await assert.rejects(preparePersonalizationDataset(common, {
    settings: parseTrainingDataSettings({ ...settings, memoryTypes: { percentages: { conversation: 0 } } }), inspection,
  }), /No eligible training examples/)
  const oneGroup = { ...inspection, records: inspection.records.map(record => ({
    ...record, provenance: { ...record.provenance!, sessionId: 'one-session' },
  })) }
  await assert.rejects(preparePersonalizationDataset(common, { settings, inspection: oneGroup }), /No independent evaluation group|No eligible training examples/)
  assert.equal(fs.existsSync(common.datasetPaths[0]!), false)
})

test('limits and mode filters are strict', () => {
  assert.equal(parsePositiveInteger('12', 'limit'), 12)
  assert.throws(() => parsePositiveInteger('0', 'limit'), /positive integer/)
  assert.throws(() => parsePositiveInteger('2.5', 'limit'), /positive integer/)
  assert.equal(parseCognitiveMode('environment', 'mode'), 'environment')
  assert.throws(() => parseCognitiveMode('all', 'mode'), /dual, emulation, agent, or environment/)
})

test('mixed-mode frozen datasets pass the real Python manifest and native-label consumers', async t => {
  const sources: EpisodicEvent[] = []
  const records: CuratedMemory[] = []
  for (const mode of ['dual', 'environment'] as const) for (let session = 0; session < 20; session++) {
    for (let turn = 0; turn < 2; turn++) {
      const pair = ['user', 'assistant'].map((role, offset) => ({
        id: `${mode}-${session}-${turn}-${role}`, type: 'conversation' as const,
        timestamp: new Date(Date.parse('2026-09-01T00:00:00Z') + turn * 2000 + offset * 1000).toISOString(),
        content: `${role} ${mode} session ${session} turn ${turn}`,
        metadata: { cognitiveMode: mode, role, sessionId: `${mode}-${session}` },
      }))
      sources.push(...pair)
      records.push({ id: `review-${mode}-${session}-${turn}`, originalTimestamp: pair[0]!.timestamp,
        conversationalEssence: 'Reviewed fixture exchange', context: '', userMessage: pair[0]!.content,
        assistantResponse: pair[1]!.content, curatedAt: cutoff, flags: [], suitableForTraining: true,
        cognitiveMode: mode, cognitiveModeSource: 'metadata', memoryType: 'conversation', sourceMemoryIds: pair.map(source => source.id),
        provenance: { policyVersion: CURATOR_POLICY_VERSION, kind: 'recorded-exchange',
          sourceHashes: Object.fromEntries(pair.map(source => [source.id, episodicSourceHash(source)])), sessionId: `${mode}-${session}` },
      })
    }
  }
  const opts = { ...options(t), skipPreprocessing: true }
  const result = await preparePersonalizationDataset(opts, {
    settings: parseTrainingDataSettings({ includePersona: false }), inspection: { sources, records, cutoff, errors: [] },
  })
  const script = `
import importlib.util, json, pathlib, sys
module = pathlib.Path(sys.argv[1])
spec = importlib.util.spec_from_file_location('trainer_tests', module)
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
trainer = fixture.trainer
manifest = trainer.verify_manifest(pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3]), pathlib.Path(sys.argv[4]), {'base_model':'test-model'})
counts = {}
for filename in sys.argv[3:5]:
    for row in trainer.read_rows(pathlib.Path(filename)):
        mode = row['metadata']['mode']
        objective = 'human-continuation' if mode == 'dual' else 'assistant-continuation'
        assert row['metadata']['objective'] == objective
        target = row['messages'][-1]['content']
        assert target.startswith('user ' if mode == 'dual' else 'assistant ')
        capacity = len(fixture.TextTokenizer().apply_chat_template(row['messages'], tokenize=False, add_generation_prompt=False, enable_thinking=False))
        tokens = trainer.tokenize_row(fixture.TextTokenizer(), row, capacity)
        assert ''.join(chr(label) for label in tokens['labels'] if label != -100) == target + '~'
        counts[mode] = counts.get(mode, 0) + 1
print(json.dumps(counts))
`
  const response = execFileSync('python3', ['-c', script, path.resolve(import.meta.dirname, '../../../docker/runpod-trainer/test_train_unsloth.py'),
    result.manifestPath, result.datasetPaths[0]!, result.evaluationPaths[0]!], { encoding: 'utf8' })
  assert.deepEqual(JSON.parse(response), { dual: 20, environment: 40 })
})

test('sanitizeSubprocessEnv strips RunPod and S3/AWS secret env vars while preserving runtime env', () => {
  const cleaned = sanitizeSubprocessEnv({
    PATH: '/usr/bin',
    HOME: '/home/tester',
    HF_HUB_OFFLINE: '1',
    RUNPOD_API_KEY: 'rp-secret',
    RUNPOD_TEMPLATE_ID: 'tpl-1',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    AWS_ACCESS_KEY_ID: 'aws-key',
    AWS_SESSION_TOKEN: 'aws-tok',
    S3_SECRET_ACCESS_KEY: 's3-secret',
    S3_ENDPOINT: 'https://s3.example.test',
  })
  assert.equal(cleaned.PATH, '/usr/bin')
  assert.equal(cleaned.HOME, '/home/tester')
  assert.equal(cleaned.HF_HUB_OFFLINE, '1')
  for (const key of [
    'RUNPOD_API_KEY',
    'RUNPOD_TEMPLATE_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_ACCESS_KEY_ID',
    'AWS_SESSION_TOKEN',
    'S3_SECRET_ACCESS_KEY',
    'S3_ENDPOINT',
  ]) {
    assert.equal(key in cleaned, false, `${key} must be stripped from local subprocess env`)
  }
})

test('full-cycle preserves saved profile mode_filter when CLI --mode is omitted and validates METAHUMAN_TRAINING_CONFIG_PATH containment', t => {
  const baseConfig = {
    base_model: 'test-model',
    num_train_epochs: 2,
    max_samples: 100,
    lora_rank: 8,
    lora_alpha: 16,
    learning_rate: 0.0001,
    per_device_train_batch_size: 1,
    gradient_accumulation_steps: 4,
    max_seq_length: 2048,
    quantization: 'Q4_K_M',
    mode_filter: 'environment' as const,
  }
  assert.equal(buildCliTrainingConfig(baseConfig, undefined).mode_filter, 'environment')
  assert.equal(buildCliTrainingConfig(baseConfig, 'dual').mode_filter, 'dual')

  assert.throws(
    () => resolveAdmittedTrainingConfigPath('alice', {
      METAHUMAN_TRAINING_RUN_LABEL: '2026-12-02T10-00-00Z',
      METAHUMAN_TRAINING_CONFIG_PATH: '/etc/passwd',
    }),
    /outside the admitted run/,
  )
  assert.throws(
    () => resolveAdmittedTrainingConfigPath('../escape', {
      METAHUMAN_TRAINING_RUN_LABEL: '2026-12-02T10-00-00Z',
      METAHUMAN_TRAINING_CONFIG_PATH: '/tmp/config.json',
    }),
    /Invalid training username/,
  )
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-admitted-cfg-'))
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }))
  const outsideFile = path.join(tmpRoot, 'outside.json')
  fs.writeFileSync(outsideFile, '{"evil":true}')
  const runLabel = '2026-12-02T10-00-00Z'
  const workDir = path.join(tmpRoot, 'metahuman-runs', 'alice', '2026-12-02', runLabel)
  fs.mkdirSync(workDir, { recursive: true })
  fs.symlinkSync(outsideFile, path.join(workDir, 'config.json'))
  const checkScript = `
    import assert from 'node:assert/strict'
    const { resolveAdmittedTrainingConfigPath } = await import(${JSON.stringify(path.resolve(import.meta.dirname, 'full-cycle.ts'))})
    assert.throws(() => resolveAdmittedTrainingConfigPath('alice', {
      METAHUMAN_TRAINING_RUN_LABEL: ${JSON.stringify(runLabel)},
      METAHUMAN_TRAINING_CONFIG_PATH: ${JSON.stringify(path.join(workDir, 'config.json'))},
    }), /outside the admitted run/)
  `
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', checkScript], {
    env: { ...process.env, METAHUMAN_ROOT: tmpRoot },
  })
})

test('AES-256 encrypted profiles persist dataset/manifest as 0o600 ciphertext in 0o700 dirs and wipe ephemeral plaintext staging in finally', t => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-aes-dataset-'))
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }))
  const script = `
    import assert from 'node:assert/strict'
    import fs from 'node:fs'
    import path from 'node:path'
    const core = await import('@metahuman/core')
    const { parseTrainingDataSettings } = await import('@metahuman/core/training-schema')
    const pipeline = await import(${JSON.stringify(path.resolve(import.meta.dirname, 'dataset-pipeline.ts'))})
    core.setAuditEnabled(false)
    const user = core.createUser('enc-trainer', 'pass-1234', 'owner')
    const profileRoot = core.getProfilePaths('enc-trainer').root
    fs.mkdirSync(profileRoot, { recursive: true })
    core.initializeEncryption(profileRoot, 'enc-pass-123')
    core.updateUserMetadata(user.id, {
      profileStorage: { path: profileRoot, type: 'encrypted', encryption: { type: 'aes256', unlocked: true } },
    })
    const cutoff = '2026-09-09T00:00:00Z'
    const settings = parseTrainingDataSettings({ objective: 'assistant-continuation', includePersona: false })
    const sample = (id) => ({ id, messages: [
      { role: 'system', content: 'Contract ' + id },
      { role: 'user', content: 'Private secret turn ' + id },
      { role: 'assistant', content: 'Private assistant reply ' + id },
    ], metadata: { sourceIds: [id], sourceHashes: { [id]: 'a'.repeat(64) }, curatedRecordIds: [id],
      group: id, timestamp: cutoff, sourceType: 'conversation', mode: 'environment',
      objective: 'assistant-continuation', targetAuthor: 'assistant', synthetic: true } })
    const reviewedDataset = { review: { reviewer: 'owner', reviewedAt: cutoff, purpose: 'aes256 test' },
      train: [sample('train-secret')], evaluation: [sample('eval-secret')] }
    const outDir = path.join(core.getProfilePaths('enc-trainer').out, 'adapters', '2026-09-09', 'run-1')

    // Locked AES-256 profile fails closed
    core.lockAllProfiles()
    await assert.rejects(pipeline.preparePersonalizationDataset({
      actor: 'enc-trainer', baseModel: 'test-model', username: 'enc-trainer', logPrefix: 'test',
      outputRoot: outDir, datasetPaths: [path.join(outDir, 'train.jsonl')], cutoff, reviewedDataset,
    }, { settings, inspection: { records: [], sources: [], cutoff, errors: [] } }), /locked/i)

    // Unlocked AES-256 profile encrypts at rest with 0o700 dirs and 0o600 files
    const unlockResult = await core.unlockProfile(user.id, 'enc-pass-123')
    assert.equal(unlockResult.success, true)
    const prepared = await pipeline.preparePersonalizationDataset({
      actor: 'enc-trainer', baseModel: 'test-model', username: 'enc-trainer', logPrefix: 'test',
      outputRoot: outDir, datasetPaths: [path.join(outDir, 'train.jsonl')], cutoff, reviewedDataset,
    }, { settings, inspection: { records: [], sources: [], cutoff, errors: [] } })
    assert.equal(prepared.encryptedAtRest, true)
    assert.ok(prepared.datasetPaths[0].endsWith('.enc'))
    assert.ok(prepared.evaluationPaths[0].endsWith('.enc'))
    assert.ok(prepared.manifestPath.endsWith('.enc'))
    assert.equal(fs.existsSync(path.join(outDir, 'train.jsonl')), false, 'plaintext train.jsonl must not exist at rest')
    assert.equal(fs.existsSync(path.join(outDir, 'train.eval.jsonl')), false, 'plaintext eval.jsonl must not exist at rest')
    assert.equal(fs.existsSync(path.join(outDir, 'dataset-manifest.json')), false, 'plaintext manifest must not exist at rest')
    assert.equal(fs.statSync(outDir).mode & 0o777, 0o700)
    for (const file of [prepared.datasetPaths[0], prepared.evaluationPaths[0], prepared.manifestPath]) {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600)
      assert.equal(fs.readFileSync(file, 'utf8').includes('Private secret turn'), false, 'ciphertext must not leak plaintext')
    }

    // Materialized staging uses 0o700 dir / 0o600 files and cleans up even on error
    let capturedStagingDir = ''
    await assert.rejects(pipeline.withMaterializedPersonalizationDataset('enc-trainer', prepared, async ({ trainingPath, evaluationPath, manifestPath }) => {
      capturedStagingDir = path.dirname(trainingPath)
      assert.equal(fs.statSync(capturedStagingDir).mode & 0o777, 0o700)
      for (const f of [trainingPath, evaluationPath, manifestPath]) {
        assert.equal(fs.statSync(f).mode & 0o777, 0o600)
      }
      assert.ok(fs.readFileSync(trainingPath, 'utf8').includes('Private secret turn train-secret'))
      assert.equal(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).datasetId, prepared.datasetId)
      throw new Error('simulated trainer crash')
    }), /simulated trainer crash/)
    assert.equal(fs.existsSync(capturedStagingDir), false, 'ephemeral staging directory must be wiped in finally')
  `
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    env: { ...process.env, METAHUMAN_ROOT: tmpRoot },
  })
})
