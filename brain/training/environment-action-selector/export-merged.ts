import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'

import { REPOSITORY_ROOT } from './corpus.js'

const OUTPUT_ROOT = resolve(REPOSITORY_ROOT, 'out/environment-action-selector/training')
const PYTHON_PATH = resolve(REPOSITORY_ROOT, 'venv/bin/python')
const EXPORTER_PATH = resolve(REPOSITORY_ROOT, 'brain/training/environment-action-selector/export-merged-gguf.py')

interface FinalProvenance {
  owner?: string
  specialist?: 'intent' | 'task' | 'triage'
  mode?: string
  baseModel?: string
  priorHeldOutUsed?: boolean
  selectionEvidence?: { digest?: string; checkpointPolicy?: string }
  settingsSource?: { baseModel?: string; selectionEvidence?: { digest?: string; checkpointPolicy?: string }; [key: string]: unknown }
  reviewedDataDigest?: string
}

function parseOptions(arguments_: string[]): { root: string; loraOnly: boolean; stage: 'final' | 'reviewed' } {
  let root = ''
  let loraOnly = false
  let stage: 'final' | 'reviewed' | undefined
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]
    const value = arguments_[index + 1]
    if (argument === '--') continue
    if (argument === '--root' && value) { root = resolve(value); index += 1 }
    else if (argument === '--lora-only') loraOnly = true
    else if (argument === '--stage' && (value === 'final' || value === 'reviewed')) { stage = value; index += 1 }
    else throw new Error(`Unknown or incomplete argument: ${argument}`)
  }
  if (!root) throw new Error('Usage: --root out/environment-action-selector/training/<run> [--lora-only] [--stage final|reviewed]')
  return { root, loraOnly, stage: stage ?? (loraOnly ? 'reviewed' : 'final') }
}

async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256')
  const stream = createReadStream(path)
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
}

async function runExporter(adapterPath: string, outputPath: string, loraOnly = false): Promise<void> {
  const child = spawn(PYTHON_PATH, [
    EXPORTER_PATH,
    '--adapter', adapterPath,
    '--output', outputPath,
    ...(loraOnly ? ['--lora-only'] : []),
  ], {
    cwd: REPOSITORY_ROOT,
    env: process.env,
    stdio: 'inherit',
  })
  const exitCode = await new Promise<number>((resolveExit, reject) => {
    child.once('error', reject)
    child.once('exit', code => resolveExit(code ?? 1))
  })
  if (exitCode !== 0) throw new Error(`Merged GGUF exporter exited with code ${exitCode}`)
}

export async function main(arguments_: string[] = process.argv.slice(2)): Promise<void> {
  const { root, loraOnly, stage } = parseOptions(arguments_)
  if (!root.startsWith(`${OUTPUT_ROOT}${sep}`)) {
    throw new Error(`Export root must remain under ${OUTPUT_ROOT}`)
  }
  const finalPath = resolve(root, stage)
  const adapterPath = resolve(finalPath, 'adapter')
  const outputPath = resolve(finalPath, 'merged-gguf')
  const trainingConfig = JSON.parse(await readFile(resolve(finalPath, 'training-config.json'), 'utf8'))
  const provenance = JSON.parse(await readFile(resolve(finalPath, 'run-provenance.json'), 'utf8')) as FinalProvenance
  if (
    provenance.owner !== 'environment-action-selector'
    || (stage === 'reviewed' ? provenance.mode !== 'reviewed-training' : !['final-development-training', 'reused-development-settings-training'].includes(provenance.mode ?? ''))
    || !['unsloth/Qwen3.5-0.8B', 'unsloth/Qwen3.5-2B', 'unsloth/Qwen3.5-9B'].includes(provenance.baseModel ?? '')
    || trainingConfig.base_model !== provenance.baseModel
    || provenance.priorHeldOutUsed !== false
    || (stage === 'final' && !(provenance.mode === 'reused-development-settings-training' ? provenance.settingsSource?.selectionEvidence?.digest : provenance.selectionEvidence?.digest))
    || (stage === 'reviewed' && !provenance.reviewedDataDigest)
  ) throw new Error('Final action-selector provenance is invalid')
  await Promise.all([
    access(resolve(adapterPath, 'adapter_model.safetensors')),
    access(PYTHON_PATH),
    access(EXPORTER_PATH),
  ])
  await runExporter(adapterPath, outputPath, loraOnly)

  if (loraOnly) {
    const loraDirectory = resolve(outputPath, 'adapter-gguf')
    const loraFiles = (await readdir(loraDirectory)).filter(name => name.endsWith('.gguf'))
    if (loraFiles.length !== 1) throw new Error('Expected one GGUF LoRA export')
    const loraPath = resolve(loraDirectory, loraFiles[0]!)
    await writeFile(resolve(outputPath, 'export-provenance.json'), `${JSON.stringify({
      version: 1, owner: 'environment-action-selector', purpose: stage === 'reviewed' ? 'reviewed-runtime-lora' : 'development-runtime-lora',
      specialist: provenance.specialist, baseModel: provenance.baseModel,
      reviewedDataDigest: provenance.reviewedDataDigest,
      selectionEvidence: provenance.selectionEvidence,
      ...(provenance.settingsSource ? { settingsSource: provenance.settingsSource } : {}),
      loraArtifact: `adapter-gguf/${loraFiles[0]}`,
      loraSha256: await fileDigest(loraPath), exportedAt: new Date().toISOString(),
    }, null, 2)}\n`)
    console.log(`Action-selector GGUF LoRA: ${loraPath}`)
    return
  }

  const outputs = (await readdir(outputPath)).filter(name => name.endsWith('.gguf')).sort()
  const deployable = outputs.filter(name => name.toLowerCase().includes('no-mtp')
    && name.toLowerCase().includes('q4_k_m')
    && !name.toLowerCase().includes('mmproj'))
  if (deployable.length !== 1) throw new Error(`Expected one deployable Q4_K_M GGUF, found ${deployable.length}`)
  const loraDirectory = resolve(outputPath, 'adapter-gguf')
  const loraFiles = (await readdir(loraDirectory)).filter(name => name.endsWith('.gguf'))
  if (loraFiles.length !== 1) throw new Error('Expected one GGUF LoRA export')
  const artifact = deployable[0]!
  const artifactPath = resolve(outputPath, artifact)
  const artifactStat = await stat(artifactPath)
  await Promise.all([
    writeFile(resolve(outputPath, 'export-provenance.json'), `${JSON.stringify({
      version: 1,
      owner: 'environment-action-selector',
      purpose: 'merged-quantized-runtime-artifact',
      specialist: provenance.specialist,
      model: `environment-${provenance.specialist}-${provenance.baseModel!.split('Qwen3.5-')[1]!.toLowerCase()}`,
      baseModel: provenance.baseModel,
      selectionEvidence: provenance.selectionEvidence,
      ...(provenance.settingsSource ? { settingsSource: provenance.settingsSource } : {}),
      quantization: 'Q4_K_M',
      artifact,
      artifactBytes: artifactStat.size,
      artifactSha256: await fileDigest(artifactPath),
      mtpIncluded: false,
      projector: 'mmproj-base.BF16.gguf',
      projectorSha256: await fileDigest(resolve(outputPath, 'mmproj-base.BF16.gguf')),
      visualTraining: false,
      loraArtifact: `adapter-gguf/${loraFiles[0]}`,
      loraSha256: await fileDigest(resolve(loraDirectory, loraFiles[0]!)),
      exportedAt: new Date().toISOString(),
    }, null, 2)}\n`),
    writeFile(resolve(outputPath, 'Modelfile'), [
      `FROM ./${artifact}`,
      'FROM ./mmproj-base.BF16.gguf',
      'TEMPLATE {{ .Prompt }}',
      'RENDERER qwen3.5',
      'PARSER qwen3.5',
      `PARAMETER num_ctx ${trainingConfig.max_seq_length}`,
      `PARAMETER num_predict ${trainingConfig.generation_max_new_tokens}`,
      'PARAMETER temperature 0',
      '',
    ].join('\n')),
  ])
  console.log(`Merged action-selector GGUF: ${artifactPath}`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
