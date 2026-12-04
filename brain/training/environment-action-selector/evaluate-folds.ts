import { access, readFile, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  ACTION_SELECTOR_DIRECTORY,
  REPOSITORY_ROOT,
  assertContainedPath,
  runChildProcess,
  withProcessAbortSignal,
} from './corpus.js'
import { DEVELOPMENT_FOLD_COUNT } from './generate-training-data.js'

const CONFIG_PATH = resolve(ACTION_SELECTOR_DIRECTORY, 'training-qwen3.5-0.8b.json')
const EVALUATOR_PATH = resolve(ACTION_SELECTOR_DIRECTORY, 'evaluate_qwen_checkpoint.py')
const PYTHON_PATH = resolve(REPOSITORY_ROOT, 'venv/bin/python')
const OUTPUT_ROOT = resolve(REPOSITORY_ROOT, 'out/environment-action-selector/training')

interface Options {
  root: string
  folds: number[]
  dryRun: boolean
  checkpointPolicy: 'best-loss' | 'epoch-1' | 'epoch-2' | 'final-epoch'
}

function parseOptions(arguments_: string[]): Options {
  const options: Options = {
    root: resolve(OUTPUT_ROOT, 'intent-cv-001'),
    folds: [...Array(DEVELOPMENT_FOLD_COUNT).keys()],
    dryRun: false,
    checkpointPolicy: 'best-loss',
  }
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]
    const value = arguments_[index + 1]
    if (argument === '--') continue
    if (argument === '--dry-run') options.dryRun = true
    else if (argument === '--checkpoint-policy' && (value === 'best-loss' || value === 'epoch-1' || value === 'epoch-2' || value === 'final-epoch')) {
      options.checkpointPolicy = value
      index += 1
    }
    else if (argument === '--root' && value) {
      options.root = resolve(value)
      index += 1
    } else if (argument === '--fold' && value) {
      if (!/^\d+$/.test(value)) throw new Error('invalid --fold')
      const fold = Number(value)
      if (!Number.isSafeInteger(fold) || fold < 0 || fold >= DEVELOPMENT_FOLD_COUNT) throw new Error('invalid --fold')
      options.folds = [fold]
      index += 1
    } else throw new Error(`Unknown or incomplete argument: ${argument}`)
  }
  return options
}

async function selectAdapter(
  foldRoot: string,
  checkpointPolicy: Options['checkpointPolicy'],
  configuredEpochs: number,
): Promise<string> {
  const adapterRoot = await assertContainedPath(resolve(foldRoot, 'adapter'), foldRoot, 'Fold adapter directory')
  if (checkpointPolicy === 'best-loss') return adapterRoot
  const checkpoints = (await readdir(adapterRoot, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && /^checkpoint-\d+$/.test(entry.name))
    .map(entry => ({ name: entry.name, step: Number.parseInt(entry.name.slice('checkpoint-'.length), 10) }))
    .sort((left, right) => left.step - right.step)
  const requiredCount = checkpointPolicy === 'epoch-1' ? 1
    : checkpointPolicy === 'epoch-2' ? 2
      : configuredEpochs
  if (checkpoints.length < requiredCount) {
    throw new Error(`Expected at least ${requiredCount} retained checkpoint(s) under ${adapterRoot}, found ${checkpoints.length}`)
  }
  const selected = checkpointPolicy === 'epoch-1' ? checkpoints[0]
    : checkpointPolicy === 'epoch-2' ? checkpoints[1] : checkpoints.at(-1)
  return assertContainedPath(resolve(adapterRoot, selected!.name), adapterRoot, 'Selected checkpoint directory')
}

async function runFold(
  root: string,
  fold: number,
  checkpointPolicy: Options['checkpointPolicy'],
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  const foldRoot = await assertContainedPath(resolve(root, `fold-${fold}`), root, `Fold ${fold} directory`)
  const provenancePath = await assertContainedPath(resolve(foldRoot, 'run-provenance.json'), foldRoot, `Fold ${fold} provenance`)
  const configPath = await assertContainedPath(resolve(foldRoot, 'training-config.json'), foldRoot, `Fold ${fold} training config`)
  const [provenance, foldConfig] = await Promise.all([
    readFile(provenancePath, 'utf8').then(text => JSON.parse(text)),
    readFile(configPath, 'utf8').then(text => JSON.parse(text) as { num_train_epochs?: unknown }),
  ])
  if (
    provenance.owner !== 'environment-action-selector'
    || provenance.fold !== fold
    || provenance.priorHeldOutUsed !== false
  ) {
    throw new Error(`fold ${fold}: invalid development-only provenance`)
  }
  const configuredEpochs = Number(foldConfig.num_train_epochs)
  if (!Number.isSafeInteger(configuredEpochs) || configuredEpochs < 1) {
    throw new Error(`fold ${fold}: training-config.json has invalid num_train_epochs`)
  }
  const adapter = await selectAdapter(foldRoot, checkpointPolicy, configuredEpochs)
  const validation = await assertContainedPath(resolve(foldRoot, 'validation.jsonl'), foldRoot, `Fold ${fold} validation set`)
  const output = await assertContainedPath(
    resolve(foldRoot, checkpointPolicy === 'best-loss'
      ? 'validation-predictions.jsonl'
      : `validation-predictions-${checkpointPolicy}.jsonl`),
    foldRoot,
    `Fold ${fold} predictions output`,
  )
  await Promise.all([access(resolve(adapter, 'adapter_config.json')), access(validation)])
  await runChildProcess({
    command: PYTHON_PATH,
    args: [
      EVALUATOR_PATH,
      '--data', validation,
      '--adapter', adapter,
      '--config', configPath,
      '--output', output,
      '--fold', String(fold),
    ],
    cwd: REPOSITORY_ROOT,
    env: process.env,
    label: `fold ${fold}: evaluator`,
    signal,
  })
}

export async function main(arguments_: string[] = process.argv.slice(2), externalSignal?: AbortSignal): Promise<void> {
  const options = parseOptions(arguments_)
  const safeRoot = await assertContainedPath(options.root, OUTPUT_ROOT, 'Evaluation root')
  await Promise.all([access(PYTHON_PATH), access(EVALUATOR_PATH), access(CONFIG_PATH)])
  console.log(`Evaluation folds: ${options.folds.join(', ')}${options.folds.length > 1 ? ' (sequential GPU jobs)' : ''}; checkpoint policy: ${options.checkpointPolicy}`)
  if (options.dryRun) return
  await withProcessAbortSignal(externalSignal, async signal => {
    for (const fold of options.folds) await runFold(safeRoot, fold, options.checkpointPolicy, signal)
  })
  console.log('Development-fold evaluation complete')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
