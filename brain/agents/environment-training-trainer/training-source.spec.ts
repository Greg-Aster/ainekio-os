import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

const root = await mkdtemp(resolve(tmpdir(), 'selected-specialist-'))
process.env.METAHUMAN_ROOT = root
const { setAuditEnabled } = await import('@metahuman/core/audit')
setAuditEnabled(false)
const { createUser } = await import('@metahuman/core')
const { readSelectedTrainingSource, runTraining } = await import('./core.js')
after(() => rm(root, { recursive: true, force: true }))

test('environment-training-trainer enforces owner-only authorization and fails closed for non-owners or missing users', async () => {
  createUser('trainer-owner', 'fixture-password', 'owner')
  createUser('trainer-standard', 'fixture-password', 'standard')
  createUser('trainer-guest', 'fixture-password', 'guest')

  await assert.rejects(runTraining({ username: 'trainer-standard', specialist: 'intent' }), /requires an owner account/)
  await assert.rejects(runTraining({ username: 'trainer-guest', specialist: 'intent' }), /requires an owner account/)
  await assert.rejects(runTraining({ username: 'nonexistent-profile', specialist: 'intent' }), /authenticated profile|owner account/)
  await assert.rejects(runTraining({ username: '../escape', specialist: 'intent' }), /Invalid username format/)

  const previous = process.env.MH_TRIGGER_USERNAME
  process.env.MH_TRIGGER_USERNAME = 'trainer-standard'
  try {
    await assert.rejects(runTraining({ username: 'trainer-owner', specialist: 'intent' }), /cannot override/)
  } finally {
    if (previous === undefined) delete process.env.MH_TRIGGER_USERNAME
    else process.env.MH_TRIGGER_USERNAME = previous
  }
})

test('native comparison follows exact selected final, nested and successive reviewed exports', async () => {
  for (const [layout, baseModel] of [
    ['nested/intent-fit/final/adapter-export', 'unsloth/Qwen3.5-0.8B'],
    ['intent/final/merged-gguf', 'unsloth/Qwen3.5-2B'],
    ['review-one/reviewed/merged-gguf', 'unsloth/Qwen3.5-2B'],
    ['review-two/reviewed/merged-gguf', 'unsloth/Qwen3.5-2B'],
  ]) {
    const stage = resolve(root, layout, '..')
    await mkdir(resolve(stage, 'adapter'), { recursive: true })
    for (const [file, value] of Object.entries({
      'run-provenance.json': { baseModel },
      'training-config.json': { base_model: baseModel },
      'adapter/adapter_config.json': { base_model_name_or_path: baseModel },
    })) await writeFile(resolve(stage, file), JSON.stringify(value))
    const selected = { baseModel, adapters: [resolve(root, layout, 'adapter-gguf/adapter.F16.gguf')] }
    assert.deepEqual(await readSelectedTrainingSource(selected), { baseModel, adapter: resolve(stage, 'adapter') })
    await assert.rejects(readSelectedTrainingSource({ ...selected, baseModel: 'wrong-base' }), /provenance disagree/)
  }
})
