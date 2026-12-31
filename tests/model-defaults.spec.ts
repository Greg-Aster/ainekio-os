import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_OLLAMA_CHAT_MODEL as CORE_OLLAMA_MODEL,
  DEFAULT_TRAINING_MODEL as CORE_TRAINING_MODEL,
  DEFAULT_FULL_TRAINING_MODEL as CORE_FULL_TRAINING_MODEL,
} from '@metahuman/core/model-defaults'
import {
  MODEL_ROLES,
  isModelRole,
  validateRegistry,
} from '../packages/core/src/models/model-resolver.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const retiredModelIds = [
  ['qwen3', ':', '14b'].join(''),
  ['Qwen', '/', 'Qwen3', '-', '14B'].join(''),
  ['unsloth', '/', 'Qwen3', '-', '14B'].join(''),
]

function walkFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isSymbolicLink()) return []
    if (entry.isDirectory() && ['node_modules', 'dist', 'build'].includes(entry.name)) return []
    const absolutePath = path.join(directory, entry.name)
    if (entry.isDirectory()) return walkFiles(absolutePath)
    return [absolutePath]
  })
}

assert.equal(CORE_OLLAMA_MODEL, 'qwen3.5:9b')
assert.equal(CORE_TRAINING_MODEL, 'unsloth/Qwen4-35B-A3B')
assert.equal(CORE_FULL_TRAINING_MODEL, 'Qwen/Qwen3.5-4B')

// Verify @metahuman/core/model-defaults stays dependency-free and browser-safe.
const coreModelDefaultsSource = fs.readFileSync(path.join(ROOT, 'packages/core/src/models/model-defaults.ts'), 'utf8')
assert.doesNotMatch(coreModelDefaultsSource, /^\s*import\b/m, 'packages/core/src/models/model-defaults.ts must remain dependency-free')
assert.doesNotMatch(coreModelDefaultsSource, /\bexport\b[^;\n]*\bfrom\s+['"]/, 'packages/core/src/models/model-defaults.ts must not re-export runtime modules')
assert.doesNotMatch(coreModelDefaultsSource, /\b(?:require|import)\s*\(/, 'packages/core/src/models/model-defaults.ts must not dynamically load dependencies')
assert.doesNotMatch(coreModelDefaultsSource, /\b(?:node:|process\.)/, 'packages/core/src/models/model-defaults.ts must remain browser-safe')

for (const relativeRoot of [
  'etc',
  'packages/core/src',
  'apps/site/src',
  'brain',
  'docker/runpod-trainer',
  'scripts',
  'tests',
  'docs/technical',
  'docs/user-guide',
]) {
  for (const absolutePath of walkFiles(path.join(ROOT, relativeRoot))) {
    const contents = fs.readFileSync(absolutePath, 'utf8')
    for (const retiredId of retiredModelIds) {
      assert.equal(contents.toLowerCase().includes(retiredId.toLowerCase()), false, `${absolutePath} reintroduced a retired model ID`)
    }
  }
}

for (const relativePath of ['etc/models.json']) {
  const registry = JSON.parse(fs.readFileSync(path.join(ROOT, relativePath), 'utf8'))
  assert.equal(Object.hasOwn(registry.globalSettings ?? {}, 'useAdapter'), false, `${relativePath} must not recreate the retired adapter toggle`)
  assert.equal(Object.hasOwn(registry.globalSettings ?? {}, 'activeAdapter'), false, `${relativePath} must not recreate a second model-selection pointer`)
  assert.equal(Object.hasOwn(registry, 'roleHierarchy'), false, `${relativePath} must not ship dead roleHierarchy`)
  assert.equal(Object.hasOwn(registry, 'providers'), false, `${relativePath} must not ship dead providers`)
  assert.equal(registry.models?.['big-brother.claude'], undefined, `${relativePath} must not retain broken big-brother.claude`)
  assert.equal(registry.models?.['cloud.qwen3-coder-30b'], undefined, `${relativePath} must not retain stale cloud.qwen3-coder-30b`)
  assert.equal(registry.models?.['ollama.qwen3.5:9b']?.model, CORE_OLLAMA_MODEL)

  const validation = validateRegistry(registry)
  assert.equal(validation.valid, true, `${relativePath} failed validateRegistry: ${validation.errors.join('; ')}`)

  for (const role of MODEL_ROLES) {
    assert.ok(registry.defaults[role], `${relativePath} missing default for canonical role ${role}`)
  }

  for (const [modelId, model] of Object.entries(registry.models) as Array<[string, any]>) {
    for (const role of model.roles ?? []) {
      assert.equal(isModelRole(role), true, `${relativePath}:${modelId} declares non-canonical role '${role}'`)
    }
    if (model.model === CORE_OLLAMA_MODEL) {
      assert.ok(
        Array.isArray(model.capabilities) && model.capabilities.includes('text') && model.capabilities.includes('image'),
        `${relativePath}:${modelId} must declare text and image capabilities`,
      )
    }
  }

  for (const modelId of Object.values(registry.defaults) as string[]) {
    const model = registry.models[modelId]
    if (model?.provider === 'ollama') {
      assert.equal(model.model, CORE_OLLAMA_MODEL, `${relativePath}:${modelId} drifted from the default`)
    }
  }
}

const embeddingsSeed = JSON.parse(fs.readFileSync(path.join(ROOT, 'etc/embeddings.json'), 'utf8'))
assert.deepEqual(Object.keys(embeddingsSeed), ['indexContentMode'], 'etc/embeddings.json must only contain indexContentMode')

const providerPolicy = JSON.parse(fs.readFileSync(path.join(ROOT, 'etc/llm-provider-policy.json'), 'utf8'))
assert.equal(providerPolicy.allowSystemFallback, false, 'etc/llm-provider-policy.json must default allowSystemFallback to false')
assert.equal(providerPolicy.providerPriority.includes('gemini'), true, 'etc/llm-provider-policy.json must include gemini in providerPriority')

for (const relativePath of ['etc/llm-backend.json']) {
  const config = JSON.parse(fs.readFileSync(path.join(ROOT, relativePath), 'utf8'))
  assert.equal(config.ollama.defaultModel, CORE_OLLAMA_MODEL, `${relativePath} Ollama default drifted`)
}

const trainingConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'etc/training.json'), 'utf8'))
assert.equal(trainingConfig.base_model, CORE_TRAINING_MODEL)
assert.equal(trainingConfig.load_in_4bit, true)
assert.equal(trainingConfig.load_in_16bit, false)
assert.equal(trainingConfig.lora_dropout, 0)

const trainerDockerfile = fs.readFileSync(path.join(ROOT, 'docker/runpod-trainer/Dockerfile'), 'utf8')
assert.match(trainerDockerfile, /requirements\.txt/)
const requirements = fs.readFileSync(path.join(ROOT, 'docker/runpod-trainer/requirements.txt'), 'utf8')
assert.match(requirements, /^transformers==5\./m)
assert.match(requirements, /^torchvision==/m)
assert.match(requirements, /^pillow==/m)
assert.doesNotMatch(trainerDockerfile, /facebookresearch\/xformers/)

for (const removedPath of [
  'apps/site/src/lib/client/model-defaults.ts',
  'docker/runpod-trainer/train_full_finetune.py',
  'etc/training-local.json',
  'etc/fine-tune-config.json',
  'etc/modes/dual-config.json',
  'etc/modes/emulation-config.json',
  'etc/modes/agent-config.json',
  'scripts/update-models-json.ts',
  'etc/model_map.json',
  'etc/models-qwen-coder-30b-bu.json',
  'etc/agent -quen-coder.json',
  'etc/agent.json.template',
]) {
  assert.equal(fs.existsSync(path.join(ROOT, removedPath)), false, `${removedPath} should remain deleted`)
}

console.log('model default contracts passed')
