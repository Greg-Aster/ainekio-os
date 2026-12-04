import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { systemPaths } from '../path-builder.js'
import {
  SALIENCE_FEATURE_COUNT,
  SALIENCE_FEATURE_VERSION,
  type SalienceObservationVector,
} from './salience-features.js'
import type { GovernorGateAction, SaliencePolicyEvaluator } from './salience-replay.js'

export interface SalienceTensorDescriptor {
  name: string
  shape: number[]
  floatOffset: number
  floatLength: number
}

export interface SalienceGoldenStep {
  obs: number[]
  ortGateLogits: number[]
  ortActivityScores: number[]
}

export interface SalienceGruManifest {
  modelId: string
  schemaVersion: number
  featureVersion: number
  obsDim: number
  numFeatures: number
  hiddenDim: number
  numLayers: number
  featureNames: string[]
  gateActions: GovernorGateAction[]
  operationIds: string[]
  onnxFile: string
  onnxSha256: string
  weightsFile: string
  weightsSha256: string
  totalFloats: number
  parameterCount: number
  tensors: SalienceTensorDescriptor[]
  training?: Record<string, unknown>
  evaluation?: Record<string, unknown>
  ortKernelMaxAbsDiff?: number
  goldenRollout?: {
    archetype: string
    steps: SalienceGoldenStep[]
    finalHiddenLayer0Head8: number[]
    finalHiddenLayer1Head8: number[]
  }
}

export interface SalienceGruStepOutput {
  gateLogits: Float32Array
  gateProbs: Float32Array
  activityScores: Float32Array
  operationScores: Record<string, number>
  predictedGate: GovernorGateAction
  hNext: Float32Array
}

interface UnpackedGruWeights {
  inputProjW: Float32Array
  inputProjB: Float32Array
  inputLnW: Float32Array
  inputLnB: Float32Array
  gruLayers: Array<{
    wIh: Float32Array
    wHh: Float32Array
    bIh: Float32Array
    bHh: Float32Array
  }>
  headLnW: Float32Array
  headLnB: Float32Array
  gateHeadW: Float32Array
  gateHeadB: Float32Array
  actHeadW: Float32Array
  actHeadB: Float32Array
}

function sigmoid(x: number): number {
  const clamped = x < -40 ? -40 : x > 40 ? 40 : x
  return 1 / (1 + Math.exp(-clamped))
}

function linearForward(
  weight: Float32Array,
  bias: Float32Array,
  input: Float32Array,
  outDim: number,
  inDim: number,
  out: Float32Array,
): void {
  for (let row = 0; row < outDim; row += 1) {
    let sum = bias[row]
    const rowOffset = row * inDim
    for (let col = 0; col < inDim; col += 1) {
      sum += weight[rowOffset + col] * input[col]
    }
    out[row] = sum
  }
}

function layerNormInPlace(
  vec: Float32Array,
  weight: Float32Array,
  bias: Float32Array,
  eps = 1e-5,
): void {
  const n = vec.length
  let sum = 0
  for (let i = 0; i < n; i += 1) sum += vec[i]
  const mean = sum / n
  let sq = 0
  for (let i = 0; i < n; i += 1) {
    const d = vec[i] - mean
    sq += d * d
  }
  const invStd = 1 / Math.sqrt(sq / n + eps)
  for (let i = 0; i < n; i += 1) {
    vec[i] = (vec[i] - mean) * invStd * weight[i] + bias[i]
  }
}

function softmax3(logits: Float32Array): Float32Array {
  const maxLogit = Math.max(logits[0], logits[1], logits[2])
  const e0 = Math.exp(logits[0] - maxLogit)
  const e1 = Math.exp(logits[1] - maxLogit)
  const e2 = Math.exp(logits[2] - maxLogit)
  const denom = e0 + e1 + e2
  const out = new Float32Array(3)
  out[0] = e0 / denom
  out[1] = e1 / denom
  out[2] = e2 / denom
  return out
}

export function packSalienceObservationInput(vector: SalienceObservationVector): Float32Array {
  const out = new Float32Array(SALIENCE_FEATURE_COUNT * 2)
  out.set(vector.features, 0)
  for (let i = 0; i < SALIENCE_FEATURE_COUNT; i += 1) {
    out[SALIENCE_FEATURE_COUNT + i] = vector.validMask[i] ? 1 : 0
  }
  return out
}

/**
 * Zero-dependency IEEE-754 Float32 inference kernel for the 2-layer PyTorch/ONNX
 * `SalienceGovernorGRU` (`salience_gru_v1`). Verified to `< 1e-5` max abs diff
 * against `onnxruntime.InferenceSession` across multi-step rollouts.
 */
export class SalienceGruModel {
  readonly manifest: SalienceGruManifest
  private readonly weights: UnpackedGruWeights
  private readonly opIndexMap: Map<string, number>

  constructor(manifest: SalienceGruManifest, rawFloats: Float32Array) {
    if (manifest.schemaVersion !== 1 || manifest.featureVersion !== SALIENCE_FEATURE_VERSION) {
      throw new Error(`Unsupported salience_gru manifest version: schema=${manifest.schemaVersion} feature=${manifest.featureVersion}`)
    }
    if (manifest.obsDim !== SALIENCE_FEATURE_COUNT * 2) {
      throw new Error(`Expected obsDim=${SALIENCE_FEATURE_COUNT * 2}, got ${manifest.obsDim}`)
    }
    if (rawFloats.length !== manifest.totalFloats) {
      throw new Error(`Weight float length mismatch: expected ${manifest.totalFloats}, got ${rawFloats.length}`)
    }

    const byName = new Map<string, Float32Array>()
    for (const desc of manifest.tensors) {
      if (desc.floatOffset < 0 || desc.floatOffset + desc.floatLength > rawFloats.length) {
        throw new Error(`Invalid tensor slice for ${desc.name}`)
      }
      byName.set(desc.name, rawFloats.subarray(desc.floatOffset, desc.floatOffset + desc.floatLength))
    }

    const req = (name: string): Float32Array => {
      const t = byName.get(name)
      if (!t) throw new Error(`Missing tensor in salience_gru bundle: ${name}`)
      return t
    }

    const gruLayers: UnpackedGruWeights['gruLayers'] = []
    for (let l = 0; l < manifest.numLayers; l += 1) {
      gruLayers.push({
        wIh: req(`gru.weight_ih_l${l}`),
        wHh: req(`gru.weight_hh_l${l}`),
        bIh: req(`gru.bias_ih_l${l}`),
        bHh: req(`gru.bias_hh_l${l}`),
      })
    }

    this.manifest = manifest
    this.weights = {
      inputProjW: req('input_proj.weight'),
      inputProjB: req('input_proj.bias'),
      inputLnW: req('input_ln.weight'),
      inputLnB: req('input_ln.bias'),
      gruLayers,
      headLnW: req('head_ln.weight'),
      headLnB: req('head_ln.bias'),
      gateHeadW: req('gate_head.weight'),
      gateHeadB: req('gate_head.bias'),
      actHeadW: req('activity_head.weight'),
      actHeadB: req('activity_head.bias'),
    }
    this.opIndexMap = new Map(manifest.operationIds.map((id, idx) => [id, idx]))
  }

  createZeroHidden(): Float32Array {
    return new Float32Array(this.manifest.numLayers * this.manifest.hiddenDim)
  }

  step(obs: Float32Array, hPrev?: Float32Array | null): SalienceGruStepOutput {
    const { obsDim, hiddenDim: H, numLayers, gateActions, operationIds } = this.manifest
    if (obs.length !== obsDim) {
      throw new Error(`Expected obs length ${obsDim}, got ${obs.length}`)
    }
    const prev = hPrev && hPrev.length === numLayers * H ? hPrev : this.createZeroHidden()

    // 1. Input projection + LayerNorm + SiLU
    const cur = new Float32Array(H)
    linearForward(this.weights.inputProjW, this.weights.inputProjB, obs, H, obsDim, cur)
    layerNormInPlace(cur, this.weights.inputLnW, this.weights.inputLnB)
    for (let i = 0; i < H; i += 1) {
      cur[i] = cur[i] * sigmoid(cur[i])
    }

    // 2. Stacked GRU layers (exact PyTorch/ONNX linear_before_reset=1 gate order: r, z, n)
    const hNext = new Float32Array(numLayers * H)
    const gi = new Float32Array(3 * H)
    const gh = new Float32Array(3 * H)

    for (let layer = 0; layer < numLayers; layer += 1) {
      const lw = this.weights.gruLayers[layer]
      const hPrevLayer = prev.subarray(layer * H, (layer + 1) * H)
      linearForward(lw.wIh, lw.bIh, cur, 3 * H, H, gi)
      linearForward(lw.wHh, lw.bHh, hPrevLayer, 3 * H, H, gh)

      const hOutOffset = layer * H
      for (let j = 0; j < H; j += 1) {
        const r = sigmoid(gi[j] + gh[j])
        const z = sigmoid(gi[H + j] + gh[H + j])
        const n = Math.tanh(gi[2 * H + j] + r * gh[2 * H + j])
        const hj = (1 - z) * n + z * hPrevLayer[j]
        hNext[hOutOffset + j] = hj
        cur[j] = hj
      }
    }

    // 3. Output LayerNorm + Gate & Activity Heads
    layerNormInPlace(cur, this.weights.headLnW, this.weights.headLnB)

    const gateLogits = new Float32Array(gateActions.length)
    linearForward(this.weights.gateHeadW, this.weights.gateHeadB, cur, gateActions.length, H, gateLogits)
    const gateProbs = softmax3(gateLogits)

    const actLogits = new Float32Array(operationIds.length)
    linearForward(this.weights.actHeadW, this.weights.actHeadB, cur, operationIds.length, H, actLogits)

    const activityScores = new Float32Array(operationIds.length)
    const operationScores: Record<string, number> = {}
    for (let k = 0; k < operationIds.length; k += 1) {
      const score = sigmoid(actLogits[k]) * 100
      activityScores[k] = score
      operationScores[operationIds[k]] = score
    }

    let bestGateIdx = 0
    for (let g = 1; g < gateLogits.length; g += 1) {
      if (gateLogits[g] > gateLogits[bestGateIdx]) bestGateIdx = g
    }

    return {
      gateLogits,
      gateProbs,
      activityScores,
      operationScores,
      predictedGate: gateActions[bestGateIdx] ?? 'stay_available',
      hNext,
    }
  }
}

interface CachedModelRecord {
  manifestPath: string
  mtimeMs: number
  model: SalienceGruModel
}

let cachedDefaultModel: CachedModelRecord | null = null

export function resolveDefaultSalienceGruDir(): string {
  return path.join(systemPaths.out, 'salience-governor', 'active')
}

function resolveManifestPath(modelDir: string): string | null {
  for (const name of ['salience_gru_v2.manifest.json', 'salience_gru_v1.manifest.json']) {
    const candidate = path.join(modelDir, name)
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

export function loadSalienceGruModelFromDir(modelDir: string): SalienceGruModel {
  const manifestPath = resolveManifestPath(modelDir) ?? path.join(modelDir, 'salience_gru_v1.manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as SalienceGruManifest
  const weightsPath = path.join(modelDir, manifest.weightsFile)
  const buf = fs.readFileSync(weightsPath)

  const actualSha = crypto.createHash('sha256').update(buf).digest('hex')
  if (actualSha !== manifest.weightsSha256) {
    throw new Error(`Salience GRU weight SHA-256 mismatch: expected ${manifest.weightsSha256}, got ${actualSha}`)
  }
  if (buf.byteLength % 4 !== 0) {
    throw new Error(`Salience GRU weight file size (${buf.byteLength}) is not a multiple of 4 bytes`)
  }

  // Copy into aligned ArrayBuffer on little-endian host
  const aligned = new ArrayBuffer(buf.byteLength)
  new Uint8Array(aligned).set(buf)
  const floats = new Float32Array(aligned)
  return new SalienceGruModel(manifest, floats)
}

export function getDefaultSalienceGruModel(overrideDir?: string): SalienceGruModel | null {
  const dir = overrideDir ?? resolveDefaultSalienceGruDir()
  const manifestPath = resolveManifestPath(dir)
  try {
    if (!manifestPath) return null
    const stat = fs.statSync(manifestPath)
    if (
      cachedDefaultModel
      && cachedDefaultModel.manifestPath === manifestPath
      && cachedDefaultModel.mtimeMs === stat.mtimeMs
    ) {
      return cachedDefaultModel.model
    }
    const model = loadSalienceGruModelFromDir(dir)
    cachedDefaultModel = { manifestPath, mtimeMs: stat.mtimeMs, model }
    return model
  } catch {
    return null
  }
}

export interface SalienceGruEvaluatorOptions {
  minSwitchActivityScore?: number
  resetGapSeconds?: number
  coldStartSettleTicks?: number
}

/**
 * Wraps a `SalienceGruModel` into a stateful 1 Hz `SaliencePolicyEvaluator`
 * maintaining hidden state `h_t` across ticks while honoring Layer A `gatedOperations`.
 */
export function createSalienceGruPolicyEvaluator(
  model: SalienceGruModel,
  options?: SalienceGruEvaluatorOptions,
): SaliencePolicyEvaluator & { resetHiddenState: () => void; getHiddenState: () => Float32Array } {
  const minSwitchScore = options?.minSwitchActivityScore ?? 52
  const resetGapSec = options?.resetGapSeconds ?? 900
  const coldStartSettleTicks = Math.max(0, options?.coldStartSettleTicks ?? 5)
  let hState: Float32Array = model.createZeroHidden()
  let ticksSinceReset = 0

  const evaluator: SaliencePolicyEvaluator = ({
    vector,
    tickInput,
    candidateOperationIds,
    gatedOperations,
    activeOperationIds,
    switchingMargin,
  }) => {
    if (vector.dtSeconds > resetGapSec) {
      hState = model.createZeroHidden()
      ticksSinceReset = 0
    }
    const obs = packSalienceObservationInput(vector)
    const stepOut = model.step(obs, hState)
    hState = stepOut.hNext
    ticksSinceReset += 1

    const continueScore = Math.round(stepOut.gateProbs[0] * 1000) / 10
    const stayAvailableScore = Math.round(stepOut.gateProbs[1] * 1000) / 10
    const proposeSwitchProbScore = Math.round(stepOut.gateProbs[2] * 1000) / 10

    const operationScores: Record<string, number> = {}
    let bestOp: string | null = null
    let bestOpScore = 0

    for (const opId of candidateOperationIds) {
      if (opId in gatedOperations) {
        operationScores[opId] = 0
        continue
      }
      const raw = stepOut.operationScores[opId]
        ?? (opId === 'dreamer'
          ? stepOut.operationScores.daydreamer
          : opId === 'daydreamer'
            ? stepOut.operationScores.dreamer
            : opId === 'inner-curiosity'
              ? stepOut.operationScores.curiosity
              : undefined)
        ?? 0
      const rounded = Math.round(Math.max(0, Math.min(100, raw)) * 10) / 10
      operationScores[opId] = rounded
      if (rounded > bestOpScore) {
        bestOpScore = rounded
        bestOp = opId
      }
    }

    const marginAdjust = Math.max(-10, Math.min(20, switchingMargin - 12))
    const requiredActivityScore = minSwitchScore + marginAdjust * 0.5
    const gruWantsSwitch = stepOut.predictedGate === 'propose_switch'
      || proposeSwitchProbScore >= Math.max(continueScore, stayAvailableScore) + Math.max(4, switchingMargin * 0.5)

    const inColdStartWarmup = ticksSinceReset <= coldStartSettleTicks

    if (!inColdStartWarmup && bestOp && gruWantsSwitch && bestOpScore >= requiredActivityScore) {
      return {
        action: 'propose_switch',
        continueScore,
        stayAvailableScore,
        operationScores,
        selectedOperationId: bestOp,
        gatedOperations,
        reason: `GRU selected ${bestOp} (opScore=${bestOpScore}, P(switch)=${proposeSwitchProbScore}%)`,
      }
    }

    const hasActiveWork = activeOperationIds.length > 0 || tickInput.activeEmbodiedExecution === true
    if (hasActiveWork && (stepOut.predictedGate === 'continue' || continueScore >= stayAvailableScore)) {
      return {
        action: 'continue',
        continueScore,
        stayAvailableScore,
        operationScores,
        selectedOperationId: null,
        gatedOperations,
        reason: `GRU continuing active work (P(continue)=${continueScore}%, bestOp=${bestOp ?? 'none'}:${bestOpScore})`,
      }
    }

    return {
      action: 'stay_available',
      continueScore,
      stayAvailableScore,
      operationScores,
      selectedOperationId: null,
      gatedOperations,
      reason: `GRU staying available (P(stay)=${stayAvailableScore}%, bestOp=${bestOp ?? 'none'}:${bestOpScore})`,
    }
  }

  return Object.assign(evaluator, {
    resetHiddenState: () => {
      hState = model.createZeroHidden()
      ticksSinceReset = 0
    },
    getHiddenState: () => new Float32Array(hState),
  })
}
