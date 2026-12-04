import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { REPOSITORY_ROOT, assertContainedPath, runChildProcess, withProcessAbortSignal } from './corpus.js'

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

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

async function resolveModelfileContextLength(
  trainingConfig: Record<string, unknown>,
  adapterPath: string,
  outputPath: string,
): Promise<number> {
  const fromConfig = positiveInteger(trainingConfig.max_seq_length)
  if (fromConfig !== undefined) return fromConfig
  try {
    const result = JSON.parse(await readFile(resolve(adapterPath, 'training-result.json'), 'utf8')) as Record<string, unknown>
    const fromReceipt = positiveInteger(result.maxSequenceTokens) ?? positiveInteger(result.maxSeqLength)
    if (fromReceipt !== undefined) return fromReceipt
  } catch {
    // training-result.json may not exist for older checkpoints
  }
  try {
    const mergedConfig = JSON.parse(await readFile(resolve(outputPath, 'config.json'), 'utf8')) as Record<string, unknown>
    const fromModel = positiveInteger(mergedConfig.max_position_embeddings)
    if (fromModel !== undefined) return Math.min(fromModel, 8192)
  } catch {
    // Fall back to the exporter's default context length below
  }
  return 4096
}

function resolveModelfileNumPredict(
  trainingConfig: Record<string, unknown>,
  specialist?: 'intent' | 'task' | 'triage',
): number {
  const fromConfig = positiveInteger(trainingConfig.generation_max_new_tokens)
  if (fromConfig !== undefined) return fromConfig
  if (specialist === 'task') return 768
  if (specialist === 'triage') return 128
  return 384
}

async function runExporter(
  adapterPath: string,
  outputPath: string,
  loraOnly = false,
  signal?: AbortSignal,
): Promise<void> {
  await runChildProcess({
    command: PYTHON_PATH,
    args: [
      EXPORTER_PATH,
      '--adapter', adapterPath,
      '--output', outputPath,
      ...(loraOnly ? ['--lora-only'] : []),
    ],
    cwd: REPOSITORY_ROOT,
    env: process.env,
    label: 'Merged GGUF exporter',
    signal,
  })
}

export async function main(arguments_: string[] = process.argv.slice(2), externalSignal?: AbortSignal): Promise<void> {
  const { root, loraOnly, stage } = parseOptions(arguments_)
  const safeRoot = await assertContainedPath(root, OUTPUT_ROOT, 'Export root')
  const finalPath = await assertContainedPath(resolve(safeRoot, stage), safeRoot, 'Export stage directory')
  const adapterPath = await assertContainedPath(resolve(finalPath, 'adapter'), finalPath, 'Export adapter directory')
  const outputPath = await assertContainedPath(resolve(finalPath, 'merged-gguf'), finalPath, 'Export output directory')
  const trainingConfigPath = await assertContainedPath(resolve(finalPath, 'training-config.json'), finalPath, 'Training config')
  const provenancePath = await assertContainedPath(resolve(finalPath, 'run-provenance.json'), finalPath, 'Run provenance')
  const trainingConfig = JSON.parse(await readFile(trainingConfigPath, 'utf8')) as Record<string, unknown>
  const provenance = JSON.parse(await readFile(provenancePath, 'utf8')) as FinalProvenance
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
  await withProcessAbortSignal(externalSignal, async signal => {
    await runExporter(adapterPath, outputPath, loraOnly, signal)
  })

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
  const numCtx = await resolveModelfileContextLength(trainingConfig, adapterPath, outputPath)
  const numPredict = resolveModelfileNumPredict(trainingConfig, provenance.specialist)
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
      `PARAMETER num_ctx ${numCtx}`,
      `PARAMETER num_predict ${numPredict}`,
      'PARAMETER temperature 0',
      '',
    ].join('\n')),
  ])
  console.log(`Merged action-selector GGUF: ${artifactPath}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
