import assert from 'node:assert/strict'
import { after, test, mock } from 'node:test'
import { EventEmitter } from 'node:events'
import { access, mkdtemp, mkdir, readFile, stat, writeFile, rm } from 'node:fs/promises'
import { resolve, relative } from 'node:path'
const childProcess = await import('node:child_process')
let lastSpawnedArgs: string[] = []
mock.module('node:child_process', { namedExports: { ...childProcess, spawn: (_cmd: string, args: string[] = []) => {
  lastSpawnedArgs = [...args]
  const child = Object.assign(new EventEmitter(), { kill: () => true })
  process.nextTick(() => {
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
  })
  return child
} } })
const { REPOSITORY_ROOT, sha256 } = await import('./corpus.js')
const { main: train } = await import('./train.js')
const { main: exportAdapter } = await import('./export-merged.js')

const directory = await mkdtemp(resolve(REPOSITORY_ROOT, 'out/environment-action-selector/training/base-contract-test-'))
after(() => rm(directory, { recursive: true, force: true }))
const save = (name: string, value: unknown) => writeFile(name, JSON.stringify(value))

for (const base of ['unsloth/Qwen3.5-2B', 'unsloth/Qwen3.5-9B']) test(`${base} recipe transfer keeps archived base evidence and measures complete data anew`, async () => {
  const target = resolve(directory, base.split('/')[1])
  await mkdir(target)
  const source = resolve(target, 'source')
  await mkdir(source)
  const report = { owner: 'environment-action-selector', specialist: 'intent', split: 'development-cross-validation', priorHeldOutUsed: false, checkpointPolicy: 'epoch-1' }
  const reportPath = resolve(target, 'selection.json')
  await save(reportPath, report)
  const config = { owner: 'environment-action-selector', specialist: 'intent', base_model: 'unsloth/Qwen3.5-0.8B', require_exact_messages: true, train_on_responses_only: true, num_train_epochs: 1, max_seq_length: 1234, base_model_revision: 'source-base-commit' }
  await save(resolve(source, 'training-config.json'), config)
  await save(resolve(source, 'run-provenance.json'), { owner: config.owner, specialist: 'intent', mode: 'final-development-training', baseModel: config.base_model,
    epochs: 1, archivedDatasetDigest: 'fixture-development-digest', priorHeldOutUsed: false,
    selectionEvidence: { path: relative(REPOSITORY_ROOT, reportPath), digest: sha256(report) } })
  const lines: string[] = []
  const original = console.log
  console.log = (...args) => { lines.push(args.join(' ')) }
  try { await train(['--specialist', 'intent', '--base-model', base, '--reuse-settings-from', source, '--output', resolve(target, 'target')]) }
  finally { console.log = original }
  assert.ok(lines.some(line => line.includes(`source base: unsloth/Qwen3.5-0.8B; fit target base: ${base}`)))
  assert.deepEqual(JSON.parse(await readFile(resolve(source, 'training-config.json'), 'utf8')), config)
  const targetConfig = JSON.parse(await readFile(resolve(target, 'target/final/training-config.json'), 'utf8'))
  const { max_seq_length: _oldCapacity, base_model_revision: _sourceRevision, ...expectedRecipe } = config
  assert.deepEqual(targetConfig, {
    ...expectedRecipe,
    base_model: base,
    generation_max_new_tokens: 384,
    save_total_limit: 1,
  })
  const targetProvenance = JSON.parse(await readFile(resolve(target, 'target/final/run-provenance.json'), 'utf8'))
  assert.equal(targetProvenance.baseModel, base)
  assert.equal(targetProvenance.settingsSource.baseModel, 'unsloth/Qwen3.5-0.8B')
  assert.equal(targetProvenance.settingsSource.selectionEvidence.digest, sha256(report))
  await train(['--specialist', 'intent', '--reuse-settings-from', source, '--output', resolve(target, 'same-base')])
  const sameBase = JSON.parse(await readFile(resolve(target, 'same-base/final/training-config.json'), 'utf8'))
  assert.equal(sameBase.base_model_revision, config.base_model_revision)
  assert.equal(sameBase.base_model, config.base_model)
  await assert.rejects(train(['--base-model', 'unsupported']), /Unknown or incomplete argument/)
})

test('hyperparameter overrides validate bounds, reject unsupported modes, and chain cleanly in provenance', async () => {
  const target = resolve(directory, 'hyperparam-chain')
  await mkdir(target, { recursive: true })
  const source = resolve(target, 'source')
  await mkdir(source)
  const report = { owner: 'environment-action-selector', specialist: 'intent', split: 'development-cross-validation', priorHeldOutUsed: false, checkpointPolicy: 'epoch-1' }
  const reportPath = resolve(target, 'selection.json')
  await save(reportPath, report)
  const config = { owner: 'environment-action-selector', specialist: 'intent', base_model: 'unsloth/Qwen3.5-0.8B', require_exact_messages: true, train_on_responses_only: true, num_train_epochs: 1 }
  await save(resolve(source, 'training-config.json'), config)
  await save(resolve(source, 'run-provenance.json'), {
    owner: config.owner, specialist: 'intent', mode: 'final-development-training', baseModel: config.base_model,
    epochs: 1, archivedDatasetDigest: 'fixture-digest', priorHeldOutUsed: false,
    selectionEvidence: { path: relative(REPOSITORY_ROOT, reportPath), digest: sha256(report) },
  })

  await assert.rejects(train(['--specialist', 'intent', '--epochs', '0', '--reuse-settings-from', source, '--output', resolve(target, 'bad-ep')]), /--epochs must be an integer/)
  await assert.rejects(train(['--specialist', 'intent', '--learning-rate', '-0.01', '--reuse-settings-from', source, '--output', resolve(target, 'bad-lr')]), /--learning-rate must be a finite number/)
  await assert.rejects(train(['--specialist', 'intent', '--epochs', '2', '--output', resolve(target, 'ignored-mode'), '--dry-run']), /require --reuse-settings-from/)

  const hop1 = resolve(target, 'hop1')
  const hop2 = resolve(target, 'hop2')
  await train(['--specialist', 'intent', '--reuse-settings-from', source, '--epochs', '2', '--output', hop1])
  const hop1Prov = JSON.parse(await readFile(resolve(hop1, 'final/run-provenance.json'), 'utf8'))
  assert.equal(hop1Prov.epochs, 2)
  assert.equal(hop1Prov.epochsOverride, 2)
  await train(['--specialist', 'intent', '--reuse-settings-from', resolve(hop1, 'final'), '--output', hop2])
  const hop2Prov = JSON.parse(await readFile(resolve(hop2, 'final/run-provenance.json'), 'utf8'))
  assert.equal(hop2Prov.epochs, 2)
  assert.equal(hop2Prov.epochsOverride, 2)
  assert.ok(lastSpawnedArgs.includes('--data'))
})

test('reviewed training stages private turns only in ephemeral 0o700/0o600 dir and validates slim-triage-v1 cleanly', async () => {
  const { execFileSync } = childProcess
  const os = await import('node:os')
  const tmpRoot = await mkdtemp(resolve(os.tmpdir(), 'mh-reviewed-staging-'))
  try {
    const outRun = resolve(directory, 'reviewed-staging-check')
    const script = `
      import assert from 'node:assert/strict'
      import { createHash } from 'node:crypto'
      import { EventEmitter } from 'node:events'
      import fs from 'node:fs'
      import path from 'node:path'
      import { mock } from 'node:test'
      const cp = await import('node:child_process')
      let seenDataPath = ''
      let seenDataMode = 0
      let seenDirMode = 0
      mock.module('node:child_process', { namedExports: { ...cp, spawn: (_cmd, args = []) => {
        const idx = args.indexOf('--data')
        seenDataPath = idx >= 0 ? args[idx + 1] : ''
        seenDataMode = fs.statSync(seenDataPath).mode & 0o777
        seenDirMode = fs.statSync(path.dirname(seenDataPath)).mode & 0o777
        const child = Object.assign(new EventEmitter(), { kill: () => true })
        process.nextTick(() => { child.emit('exit', 0, null); child.emit('close', 0, null) })
        return child
      } } })
      const core = await import('@metahuman/core')
      core.setAuditEnabled(false)
      core.createUser('triage-owner', 'pw-123', 'owner')
      const { main: trainReviewed } = await import(${JSON.stringify(resolve(REPOSITORY_ROOT, 'brain/training/environment-action-selector/train.ts'))})
      const system = 'Role: environment_intent_specialist'
      const user = 'Current user message: wave hello to me'
      const observedOutput = JSON.stringify({ route: 'one_shot_action', needsMemory: false, needsToolUse: false })
      const sourceDigest = createHash('sha256').update(JSON.stringify(['graph-triage-1', { system, user }, observedOutput])).digest('hex')
      const candidateId = createHash('sha256').update(JSON.stringify(['triage-owner', 'exec-slim-triage-1', 'occ-1', 'intent-orchestrator', sourceDigest])).digest('hex').slice(0, 32)
      const candidate = {
        id: candidateId, sourceDigest, specialist: 'intent', executionId: 'exec-slim-triage-1',
        checkpointNamespace: 'occ-1', nodeId: 'intent-orchestrator', graphHash: 'graph-triage-1',
        recordedAt: '2026-12-02T00:00:00.000Z', system, user, observedOutput,
      }
      const bankDir = path.join(core.getProfilePaths('triage-owner').memory, 'training', 'environment-action-selector')
      fs.mkdirSync(bankDir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(path.join(bankDir, 'rolling-bank.json'), JSON.stringify({ version: 1, candidates: [candidate] }), { mode: 0o600 })
      core.reviewEnvironmentTrainingCandidate('triage-owner', {
        candidateId, decision: 'accept', reason: 'Valid slim triage output',
      })
      const review = core.readEnvironmentTrainingReviews('triage-owner').reviews.find(r => r.candidateId === candidateId)
      assert.ok(review)
      const exportedDir = path.join(core.getProfilePaths('triage-owner').out, 'environment-action-selector', 'reviewed')
      fs.mkdirSync(exportedDir, { recursive: true, mode: 0o700 })
      const intentFile = path.join(exportedDir, 'intent.jsonl')
      fs.writeFileSync(intentFile, JSON.stringify({
        system, user, output: observedOutput,
        metadata: {
          recordId: candidateId, sourceCaseId: candidate.executionId, specialist: 'intent',
          sourceSplit: 'development', sourceDigest, reviewedAt: review.reviewedAt, reviewDecision: review.decision,
        },
      }) + '\\n', { mode: 0o600 })
      await trainReviewed(['--specialist', 'intent', '--reviewed-data', intentFile, '--output', ${JSON.stringify(outRun)}])
      assert.equal(seenDirMode, 0o700, 'ephemeral staging dir must be 0o700')
      assert.equal(seenDataMode, 0o600, 'ephemeral staging training.jsonl must be 0o600')
      assert.equal(fs.existsSync(seenDataPath), false, 'ephemeral staging file must be deleted in finally')
      assert.equal(fs.existsSync(path.join(${JSON.stringify(outRun)}, 'reviewed', 'training.jsonl')), false, 'private turns must never persist in shared out/')
      assert.equal(fs.statSync(path.join(${JSON.stringify(outRun)}, 'reviewed')).mode & 0o777, 0o700)
      assert.equal(fs.statSync(path.join(${JSON.stringify(outRun)}, 'reviewed', 'training-config.json')).mode & 0o777, 0o600)
      const prov = JSON.parse(fs.readFileSync(path.join(${JSON.stringify(outRun)}, 'reviewed', 'run-provenance.json'), 'utf8'))
      assert.equal(prov.outputContract, 'slim-triage-v1')
      // Also verify --specialist triage accepts the slim-triage export cleanly without misclassifying as task
      await trainReviewed(['--specialist', 'triage', '--reviewed-data', intentFile, '--output', ${JSON.stringify(resolve(directory, 'reviewed-triage-dry'))}, '--dry-run'])
    `
    execFileSync(process.execPath, ['--experimental-test-module-mocks', '--import', 'tsx', '--input-type=module', '-e', script], {
      env: { ...process.env, METAHUMAN_ROOT: tmpRoot },
    })
    await assert.rejects(access(resolve(outRun, 'reviewed', 'training.jsonl')), { code: 'ENOENT' })
    assert.equal((await stat(resolve(outRun, 'reviewed'))).mode & 0o777, 0o700)
  } finally {
    await rm(tmpRoot, { recursive: true, force: true })
  }
})

for (const base of ['unsloth/Qwen3.5-0.8B', 'unsloth/Qwen3.5-2B', 'unsloth/Qwen3.5-9B']) {
  for (const stage of ['reviewed', 'final']) test(`adapter-only export accepts recorded ${base} ${stage} through existing owner`, async () => {
    const root = resolve(directory, base.split('/')[1], stage)
    const folder = resolve(root, stage)
    await mkdir(folder, { recursive: true })
    await save(resolve(folder, 'training-config.json'), { base_model: base })
    await save(resolve(folder, 'run-provenance.json'), { owner: 'environment-action-selector', specialist: 'intent', baseModel: base, priorHeldOutUsed: false,
      mode: stage === 'reviewed' ? 'reviewed-training' : 'reused-development-settings-training',
      ...(stage === 'reviewed' ? { reviewedDataDigest: 'reviewed-digest' } : { settingsSource: { baseModel: 'unsloth/Qwen3.5-0.8B', selectionEvidence: { digest: 'source-selection-digest' } } }) })
    const args = ['--root', root, '--lora-only', ...(stage === 'final' ? ['--stage', 'final'] : [])]
    // Missing weights stop before launching Python; reaching this read proves the
    // recorded base/stage passed the real export provenance boundary.
    await assert.rejects(exportAdapter(args), error => (error as NodeJS.ErrnoException).code === 'ENOENT' && String(error).includes('adapter_model.safetensors'))
    await save(resolve(folder, 'training-config.json'), { base_model: 'different-base' })
    await assert.rejects(exportAdapter(args), /provenance is invalid/)
  })
}
