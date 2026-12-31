import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { listLocalModelArtifacts } from './model-artifacts.js'

const modelsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-model-artifacts-'))
try {
  const manifestDir = path.join(modelsDir, 'manifests', 'registry.ollama.ai', 'library', 'example')
  const blobsDir = path.join(modelsDir, 'blobs')
  fs.mkdirSync(manifestDir, { recursive: true })
  fs.mkdirSync(blobsDir, { recursive: true })

  const modelHex = 'a'.repeat(64)
  const configHex = 'b'.repeat(64)
  const modelDigest = `sha256:${modelHex}`
  const configDigest = `sha256:${configHex}`
  fs.writeFileSync(path.join(blobsDir, `sha256-${modelHex}`), Buffer.from('GGUFtest'))
  fs.writeFileSync(path.join(blobsDir, `sha256-${configHex}`), JSON.stringify({
    model_family: 'example_arch',
    model_type: '9B',
    file_type: 'Q4_K_M',
  }))
  fs.writeFileSync(path.join(manifestDir, 'latest'), JSON.stringify({
    config: { digest: configDigest },
    layers: [{
      mediaType: 'application/vnd.ollama.image.model',
      digest: modelDigest,
      size: 8,
    }],
  }))

  const artifacts = listLocalModelArtifacts(modelsDir)
  assert.equal(artifacts.length, 1)
  const ollamaArtifact = artifacts.find(artifact => artifact.source === 'ollama-store')
  assert.equal(ollamaArtifact?.architecture, 'example_arch')
  assert.equal(ollamaArtifact?.modelType, '9B')
  assert.equal(ollamaArtifact?.quantization, 'Q4_K_M')
  assert.deepEqual(ollamaArtifact?.compatibleProviders, ['ollama', 'llama-cpp'])

} finally {
  fs.rmSync(modelsDir, { recursive: true })
}

console.log('local model artifact metadata checks passed')
