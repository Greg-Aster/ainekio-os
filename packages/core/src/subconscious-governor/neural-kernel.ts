/**
 * Zero-Dependency IEEE-754 Float32 Neural Kernel for `SubconsciousCore` (`subconscious_core_v1`).
 *
 * Implements the Generation 5 Hybrid Set-Cross-Attention + Continuous-Time Selective
 * State-Space + Top-2 Sparse MoE + 5 Parallel Factorized Output Heads architecture
 * in pure `Float32Array` typed arrays (`~4–6 ms` CPU per tick, `< 1e-4` parity with ONNX Runtime).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { systemPaths } from '../storage/path-builder.js';
import {
  BODY_COMPUTE_SCALAR_DIM,
  CANONICAL_AUTONOMY_OPERATIONS,
  CORTEX_ESCALATION_ACTIONS,
  DRIVE_CHANNELS,
  FAST_SOCIAL_SPEECH_ACTS,
  GOAL_OBJECTIVE_SCALAR_DIM,
  MAX_GOAL_DESIRE_OBJECTIVES,
  MAX_SCENE_ENTITIES,
  MAX_STREAM_MEMORY_TOKENS,
  MODEL_D_DIM,
  NUM_RECURRENT_LAYERS,
  OBJECTIVE_MODULATION_ACTIONS,
  PERSONA_AFFECT_SCALAR_DIM,
  REFLEX_FACE_EXPRESSIONS,
  SCENE_ENTITY_SCALAR_DIM,
  SEMANTIC_EMBED_DIM,
  STREAM_MEMORY_SCALAR_DIM,
  SUBCONSCIOUS_CONTRACT_VERSION,
  type CanonicalAutonomyOperationId,
  type CortexEscalationAction,
  type CortexEscalationOutput,
  type DriveChannelId,
  type DriveSalienceOutput,
  type FastSocialSpeechAct,
  type HomeostaticAffectState,
  type MemoryDesireResonanceOutput,
  type ObjectiveModulationAction,
  type ObjectiveModulationOutput,
  type ParallelReflexSocialOutput,
  type ReflexFaceExpression,
  type StateTokenSet,
  type SubconsciousHeadsOutput,
} from './types.js';

const PTR_MASK_NEG_VALUE = -100.0;
const RMS_NORM_EPS = 1e-5;

export interface SubconsciousTensorDescriptor {
  name: string;
  shape: number[];
  floatOffset: number;
  floatLength: number;
}

export interface SubconsciousGoldenStep {
  scenePhrases: string[];
  sceneScalars: number[][];
  bodyScalars: number[];
  personaPhrase: string;
  personaScalars: number[];
  goalPhrases: string[];
  goalScalars: number[][];
  streamPhrases: string[];
  streamScalars: number[][];
  ortOutputs: Record<string, number[]>;
  ortHiddenLayer0Head8: number[];
  ortHiddenLayer3Head8: number[];
}

export interface SubconsciousArchitectureSpec {
  d_model: number;
  n_heads: number;
  n_kv_heads?: number;
  head_dim?: number;
  d_ptr?: number;
  d_head_hidden?: number;
  n_summary_queries: number;
  n_recurrent_layers: number;
  n_experts: number;
  top_k_experts: number;
  d_expert_ff: number;
  d_shared_ff?: number;
  d_attn_ff: number;
  d_scalar_hidden?: number;
  d_ssm_rank?: number;
  sem_dim: number;
  max_scene: number;
  max_goals: number;
  max_stream: number;
}

export interface SubconsciousCoreManifest {
  modelId: string;
  contractVersion: string;
  schemaVersion: number;
  architecture: SubconsciousArchitectureSpec;
  enums?: {
    driveChannels: DriveChannelId[];
    canonicalOperations: CanonicalAutonomyOperationId[];
    faceExpressions: ReflexFaceExpression[];
    speechActs: FastSocialSpeechAct[];
    objectiveActions: ObjectiveModulationAction[];
    escalationActions: CortexEscalationAction[];
  };
  onnxFile: string;
  onnxSha256: string;
  weightsFile: string;
  weightsSha256: string;
  totalFloats: number;
  parameterCount: number;
  tensors: SubconsciousTensorDescriptor[];
  training?: Record<string, unknown>;
  evaluation?: Record<string, unknown>;
  ortKernelMaxAbsDiff?: number;
  goldenRollout?: {
    archetype: string;
    embeddingMode: string;
    steps: SubconsciousGoldenStep[];
  };
}

export interface SubconsciousRawStepInput {
  sceneSem: Float32Array;
  sceneScalars: Float32Array;
  sceneMask: Float32Array;
  bodyScalars: Float32Array;
  personaSem: Float32Array;
  personaScalars: Float32Array;
  goalSem: Float32Array;
  goalScalars: Float32Array;
  goalMask: Float32Array;
  streamSem: Float32Array;
  streamScalars: Float32Array;
  streamMask: Float32Array;
}

export interface SubconsciousRawStepOutput {
  driveLogits: Float32Array;
  opLogits: Float32Array;
  faceLogits: Float32Array;
  speechLogits: Float32Array;
  entityPointerLogits: Float32Array;
  motionMod: Float32Array;
  objActionLogits: Float32Array;
  objPointerLogits: Float32Array;
  cueEntityPointerLogits: Float32Array;
  desireCueLogits: Float32Array;
  affectDelta: Float32Array;
  escalationLogits: Float32Array;
  evcScore: Float32Array;
  escalationTargetLogits: Float32Array;
  hOut: Float32Array;
}

export interface SerializedSubconsciousState {
  version: 1;
  contractVersion: string;
  numLayers: number;
  dModel: number;
  tickCount: number;
  updatedAt: string | null;
  hidden: number[];
}

export class SubconsciousRecurrentState {
  readonly numLayers: number;
  readonly dModel: number;
  readonly data: Float32Array;
  tickCount: number;
  updatedAt: string | null;

  constructor(
    numLayers = NUM_RECURRENT_LAYERS,
    dModel = MODEL_D_DIM,
    initialData?: Float32Array,
    tickCount = 0,
    updatedAt: string | null = null,
  ) {
    this.numLayers = numLayers;
    this.dModel = dModel;
    this.data = new Float32Array(numLayers * dModel);
    if (initialData) {
      const len = Math.min(this.data.length, initialData.length);
      this.data.set(initialData.subarray(0, len), 0);
    }
    this.tickCount = tickCount;
    this.updatedAt = updatedAt;
  }

  reset(): void {
    this.data.fill(0);
    this.tickCount = 0;
    this.updatedAt = null;
  }

  clone(): SubconsciousRecurrentState {
    return new SubconsciousRecurrentState(
      this.numLayers,
      this.dModel,
      this.data,
      this.tickCount,
      this.updatedAt,
    );
  }

  layerSlice(layerIdx: number): Float32Array {
    const start = layerIdx * this.dModel;
    return this.data.subarray(start, start + this.dModel);
  }

  serialize(): SerializedSubconsciousState {
    return {
      version: 1,
      contractVersion: SUBCONSCIOUS_CONTRACT_VERSION,
      numLayers: this.numLayers,
      dModel: this.dModel,
      tickCount: this.tickCount,
      updatedAt: this.updatedAt,
      hidden: Array.from(this.data),
    };
  }

  static deserialize(
    raw: unknown,
    expectedLayers = NUM_RECURRENT_LAYERS,
    expectedDim = MODEL_D_DIM,
  ): SubconsciousRecurrentState {
    if (!raw || typeof raw !== 'object') {
      return new SubconsciousRecurrentState(expectedLayers, expectedDim);
    }
    const rec = raw as Partial<SerializedSubconsciousState>;
    if (
      rec.version !== 1
      || rec.numLayers !== expectedLayers
      || rec.dModel !== expectedDim
      || !Array.isArray(rec.hidden)
      || rec.hidden.length !== expectedLayers * expectedDim
    ) {
      return new SubconsciousRecurrentState(expectedLayers, expectedDim);
    }
    const arr = new Float32Array(expectedLayers * expectedDim);
    for (let i = 0; i < arr.length; i += 1) {
      const v = Number(rec.hidden[i]);
      arr[i] = Number.isFinite(v) ? v : 0;
    }
    return new SubconsciousRecurrentState(
      expectedLayers,
      expectedDim,
      arr,
      typeof rec.tickCount === 'number' && Number.isFinite(rec.tickCount) ? rec.tickCount : 0,
      typeof rec.updatedAt === 'string' ? rec.updatedAt : null,
    );
  }
}

interface ExpertMLPWeights {
  fc1W: Float32Array;
  fc2W: Float32Array;
  dFf: number;
}

interface LinearWeights {
  w: Float32Array;
  b: Float32Array | null;
}

interface CrossAttnWeights {
  qNormW: Float32Array;
  kvNormW: Float32Array;
  qProj: LinearWeights;
  kProj: LinearWeights;
  vProj: LinearWeights;
  oProj: LinearWeights;
  simScale: Float32Array | null;
  ffnNormW: Float32Array | null;
  ffn: ExpertMLPWeights | null;
}

interface RecurrentMoEBlockWeights {
  ssmNormW: Float32Array;
  dtIn: LinearWeights;
  dtOut: LinearWeights;
  bIn: LinearWeights;
  bOut: LinearWeights;
  fusedUxCW: Float32Array;
  fusedUxCB: Float32Array;
  expClampLogA: Float32Array;
  wUH1: LinearWeights;
  wUH2: LinearWeights;
  wOut: LinearWeights;
  moeNormW: Float32Array;
  router: LinearWeights;
  sharedExpert: ExpertMLPWeights;
  experts: ExpertMLPWeights[];
}

interface CachedSemBundle {
  u: Float32Array;       // [1024] L2-normalized raw semantic vector
  sh: Float32Array;      // [D] sem_shared(sem)
  shU: Float32Array;     // [D] L2-normalized sem_shared(sem)
  sceneProj?: Float32Array;   // [D] sem_shared(sem) + scene_sem_proj(sem)
  personaProj?: Float32Array; // [D] sem_shared(sem) + persona_sem_proj(sem)
  goalProj?: Float32Array;    // [D] sem_shared(sem) + goal_sem_proj(sem)
  streamProj?: Float32Array;  // [D] sem_shared(sem) + stream_sem_proj(sem)
}

interface UnpackedCoreWeights {
  semShared: LinearWeights;
  sceneSemFc1: LinearWeights;
  sceneSemFc2: LinearWeights;
  personaSemFc1: LinearWeights;
  personaSemFc2: LinearWeights;
  goalSemFc1: LinearWeights;
  goalSemFc2: LinearWeights;
  streamSemFc1: LinearWeights;
  streamSemFc2: LinearWeights;
  sceneScalFc1: LinearWeights;
  sceneScalFc2: LinearWeights;
  bodyScalFc1: LinearWeights;
  bodyScalFc2: LinearWeights;
  personaScalFc1: LinearWeights;
  personaScalFc2: LinearWeights;
  goalScalFc1: LinearWeights;
  goalScalFc2: LinearWeights;
  streamScalFc1: LinearWeights;
  streamScalFc2: LinearWeights;
  sceneSimProj: LinearWeights;
  goalSimProj: LinearWeights;
  groupEmb: Float32Array;
  sceneNormW: Float32Array;
  bodyNormW: Float32Array;
  personaNormW: Float32Array;
  goalNormW: Float32Array;
  streamNormW: Float32Array;
  goalCrossAttn: CrossAttnWeights;
  sceneCrossAttn: CrossAttnWeights;
  summaryQueries: Float32Array;
  summaryPoolAttn: CrossAttnWeights;
  fusionFc1: LinearWeights;
  fusionFc2: LinearWeights;
  fusionNormW: Float32Array;
  recurrentBlocks: RecurrentMoEBlockWeights[];
  skipProj: LinearWeights;
  finalNormW: Float32Array;
  driveFc1: LinearWeights;
  driveFc2: LinearWeights;
  opFc2: LinearWeights;
  socialFc1: LinearWeights;
  faceFc: LinearWeights;
  speechFc: LinearWeights;
  qSocial: LinearWeights;
  kSocial: LinearWeights;
  socialEntBias: LinearWeights;
  motionFc1: LinearWeights;
  motionFc2: LinearWeights;
  desireCueGoal: LinearWeights;
  desireCueCtx: LinearWeights;
  desireCueOut: LinearWeights;
  affectFc1: LinearWeights;
  affectFc2: LinearWeights;
  objFc1: LinearWeights;
  objActionFc: LinearWeights;
  qObjProj: LinearWeights;
  kObjProj: LinearWeights;
  objSlotBias: LinearWeights;
  qCueProj: LinearWeights;
  kCueProj: LinearWeights;
  cueSlotBias: LinearWeights;
  escFc1: LinearWeights;
  escActionFc: LinearWeights;
  escEvcFc: LinearWeights;
  qEscProj: LinearWeights;
  kEscProj: LinearWeights;
  escSlotBias: LinearWeights;
}

const ESCALATION_OP_MAP: Record<CortexEscalationAction, CanonicalAutonomyOperationId | null> = {
  hold_subconscious: null,
  escalate_embodied_loop: 'robot-autonomy-executor',
  dispatch_desire_agent: 'desire-agent',
  dispatch_reflector: 'reflector',
  dispatch_train_of_thought: 'train-of-thought',
  dispatch_dreamer: 'dreamer',
  dispatch_curiosity: 'curiosity',
  dispatch_mood: 'mood',
  dispatch_sleep: 'sleep-workflow',
};

function sigmoidScalar(x: number): number {
  const c = x < -40 ? -40 : x > 40 ? 40 : x;
  return 1 / (1 + Math.exp(-c));
}

function siluScalar(x: number): number {
  const c = x < -40 ? -40 : x > 40 ? 40 : x;
  return x / (1 + Math.exp(-c));
}

function softplusScalar(x: number): number {
  if (x > 20) return x;
  const c = x < -40 ? -40 : x;
  return Math.log1p(Math.exp(c));
}

/**
 * 4-Row Instruction-Level-Parallel Register-Blocked MatVec (`1.5x` faster in V8 TurboFan!).
 */
function linear1D(
  lin: LinearWeights,
  inp: Float32Array,
  inOffset: number,
  inDim: number,
  out: Float32Array,
  outOffset: number,
  outDim: number,
): void {
  const w = lin.w;
  const b = lin.b;
  let r = 0;
  const rEnd4 = outDim & ~3;
  const cEnd4 = inDim & ~3;

  for (; r < rEnd4; r += 4) {
    let a0 = b ? b[r]! : 0;
    let a1 = b ? b[r + 1]! : 0;
    let a2 = b ? b[r + 2]! : 0;
    let a3 = b ? b[r + 3]! : 0;
    const b0 = r * inDim;
    const b1 = b0 + inDim;
    const b2 = b1 + inDim;
    const b3 = b2 + inDim;
    let c = 0;
    for (; c < cEnd4; c += 4) {
      const x0 = inp[inOffset + c]!;
      const x1 = inp[inOffset + c + 1]!;
      const x2 = inp[inOffset + c + 2]!;
      const x3 = inp[inOffset + c + 3]!;
      a0 += w[b0 + c]! * x0 + w[b0 + c + 1]! * x1 + w[b0 + c + 2]! * x2 + w[b0 + c + 3]! * x3;
      a1 += w[b1 + c]! * x0 + w[b1 + c + 1]! * x1 + w[b1 + c + 2]! * x2 + w[b1 + c + 3]! * x3;
      a2 += w[b2 + c]! * x0 + w[b2 + c + 1]! * x1 + w[b2 + c + 2]! * x2 + w[b2 + c + 3]! * x3;
      a3 += w[b3 + c]! * x0 + w[b3 + c + 1]! * x1 + w[b3 + c + 2]! * x2 + w[b3 + c + 3]! * x3;
    }
    for (; c < inDim; c += 1) {
      const xv = inp[inOffset + c]!;
      a0 += w[b0 + c]! * xv;
      a1 += w[b1 + c]! * xv;
      a2 += w[b2 + c]! * xv;
      a3 += w[b3 + c]! * xv;
    }
    out[outOffset + r] = a0;
    out[outOffset + r + 1] = a1;
    out[outOffset + r + 2] = a2;
    out[outOffset + r + 3] = a3;
  }

  for (; r < outDim; r += 1) {
    let acc = b ? b[r]! : 0;
    const wBase = r * inDim;
    for (let c = 0; c < inDim; c += 1) {
      acc += w[wBase + c]! * inp[inOffset + c]!;
    }
    out[outOffset + r] = acc;
  }
}

function expertMlp1D(
  mlp: ExpertMLPWeights,
  inp: Float32Array,
  inOff: number,
  dModel: number,
  scratchHidden: Float32Array,
  out: Float32Array,
  outOff: number,
): void {
  const w1 = mlp.fc1W;
  const w2 = mlp.fc2W;
  const dFf = mlp.dFf;
  const cEnd4 = dModel & ~3;
  const jEnd4 = dFf & ~3;

  let f = 0;
  const fEnd4 = dFf & ~3;
  for (; f < fEnd4; f += 4) {
    let a0 = 0;
    let a1 = 0;
    let a2 = 0;
    let a3 = 0;
    const b0 = f * dModel;
    const b1 = b0 + dModel;
    const b2 = b1 + dModel;
    const b3 = b2 + dModel;
    let c = 0;
    for (; c < cEnd4; c += 4) {
      const x0 = inp[inOff + c]!;
      const x1 = inp[inOff + c + 1]!;
      const x2 = inp[inOff + c + 2]!;
      const x3 = inp[inOff + c + 3]!;
      a0 += w1[b0 + c]! * x0 + w1[b0 + c + 1]! * x1 + w1[b0 + c + 2]! * x2 + w1[b0 + c + 3]! * x3;
      a1 += w1[b1 + c]! * x0 + w1[b1 + c + 1]! * x1 + w1[b1 + c + 2]! * x2 + w1[b1 + c + 3]! * x3;
      a2 += w1[b2 + c]! * x0 + w1[b2 + c + 1]! * x1 + w1[b2 + c + 2]! * x2 + w1[b2 + c + 3]! * x3;
      a3 += w1[b3 + c]! * x0 + w1[b3 + c + 1]! * x1 + w1[b3 + c + 2]! * x2 + w1[b3 + c + 3]! * x3;
    }
    for (; c < dModel; c += 1) {
      const xv = inp[inOff + c]!;
      a0 += w1[b0 + c]! * xv;
      a1 += w1[b1 + c]! * xv;
      a2 += w1[b2 + c]! * xv;
      a3 += w1[b3 + c]! * xv;
    }
    scratchHidden[f] = siluScalar(a0);
    scratchHidden[f + 1] = siluScalar(a1);
    scratchHidden[f + 2] = siluScalar(a2);
    scratchHidden[f + 3] = siluScalar(a3);
  }
  for (; f < dFf; f += 1) {
    let a0 = 0;
    const b0 = f * dModel;
    for (let c = 0; c < dModel; c += 1) {
      a0 += w1[b0 + c]! * inp[inOff + c]!;
    }
    scratchHidden[f] = siluScalar(a0);
  }

  let r = 0;
  const rEnd4 = dModel & ~3;
  for (; r < rEnd4; r += 4) {
    let d0 = 0;
    let d1 = 0;
    let d2 = 0;
    let d3 = 0;
    const b0 = r * dFf;
    const b1 = b0 + dFf;
    const b2 = b1 + dFf;
    const b3 = b2 + dFf;
    let j = 0;
    for (; j < jEnd4; j += 4) {
      const h0 = scratchHidden[j]!;
      const h1 = scratchHidden[j + 1]!;
      const h2 = scratchHidden[j + 2]!;
      const h3 = scratchHidden[j + 3]!;
      d0 += w2[b0 + j]! * h0 + w2[b0 + j + 1]! * h1 + w2[b0 + j + 2]! * h2 + w2[b0 + j + 3]! * h3;
      d1 += w2[b1 + j]! * h0 + w2[b1 + j + 1]! * h1 + w2[b1 + j + 2]! * h2 + w2[b1 + j + 3]! * h3;
      d2 += w2[b2 + j]! * h0 + w2[b2 + j + 1]! * h1 + w2[b2 + j + 2]! * h2 + w2[b2 + j + 3]! * h3;
      d3 += w2[b3 + j]! * h0 + w2[b3 + j + 1]! * h1 + w2[b3 + j + 2]! * h2 + w2[b3 + j + 3]! * h3;
    }
    for (; j < dFf; j += 1) {
      const hv = scratchHidden[j]!;
      d0 += w2[b0 + j]! * hv;
      d1 += w2[b1 + j]! * hv;
      d2 += w2[b2 + j]! * hv;
      d3 += w2[b3 + j]! * hv;
    }
    out[outOff + r] = d0;
    out[outOff + r + 1] = d1;
    out[outOff + r + 2] = d2;
    out[outOff + r + 3] = d3;
  }
  for (; r < dModel; r += 1) {
    let d0 = 0;
    const b0 = r * dFf;
    for (let j = 0; j < dFf; j += 1) {
      d0 += w2[b0 + j]! * scratchHidden[j]!;
    }
    out[outOff + r] = d0;
  }
}

function rmsNormRow(
  inp: Float32Array,
  inOffset: number,
  weight: Float32Array,
  out: Float32Array,
  outOffset: number,
  dim: number,
): void {
  let sq = 0;
  for (let i = 0; i < dim; i += 1) {
    const v = inp[inOffset + i]!;
    sq += v * v;
  }
  const invRms = 1 / Math.sqrt(sq / dim + RMS_NORM_EPS);
  for (let i = 0; i < dim; i += 1) {
    out[outOffset + i] = inp[inOffset + i]! * invRms * weight[i]!;
  }
}

function l2NormalizeRow(
  inp: Float32Array,
  inOffset: number,
  out: Float32Array,
  outOffset: number,
  dim: number,
): void {
  let sq = 0;
  for (let i = 0; i < dim; i += 1) {
    const v = inp[inOffset + i]!;
    sq += v * v;
  }
  const inv = 1 / Math.sqrt(sq + 1e-8);
  for (let i = 0; i < dim; i += 1) {
    out[outOffset + i] = inp[inOffset + i]! * inv;
  }
}

function dotRow(
  a: Float32Array,
  aOff: number,
  b: Float32Array,
  bOff: number,
  dim: number,
): number {
  let acc = 0;
  for (let i = 0; i < dim; i += 1) {
    acc += a[aOff + i]! * b[bOff + i]!;
  }
  return acc;
}

function softmax1D(inp: Float32Array, len: number, out: Float32Array): void {
  let mx = -Infinity;
  for (let i = 0; i < len; i += 1) {
    if (inp[i]! > mx) mx = inp[i]!;
  }
  let denom = 0;
  for (let i = 0; i < len; i += 1) {
    const e = Math.exp(inp[i]! - mx);
    out[i] = e;
    denom += e;
  }
  const inv = denom > 0 ? 1 / denom : 0;
  for (let i = 0; i < len; i += 1) {
    out[i] *= inv;
  }
}

function argmaxFirstN(vec: Float32Array, count: number): number {
  let best = 0;
  let bestVal = vec[0] ?? -Infinity;
  for (let i = 1; i < count; i += 1) {
    if (vec[i]! > bestVal) {
      bestVal = vec[i]!;
      best = i;
    }
  }
  return best;
}

export function packStateTokenSetInputs(tokens: StateTokenSet): SubconsciousRawStepInput {
  const sceneSem = new Float32Array(MAX_SCENE_ENTITIES * SEMANTIC_EMBED_DIM);
  const sceneScalars = new Float32Array(MAX_SCENE_ENTITIES * SCENE_ENTITY_SCALAR_DIM);
  const sceneMask = new Float32Array(MAX_SCENE_ENTITIES);

  const nScene = Math.min(MAX_SCENE_ENTITIES, tokens.sceneEntities.length);
  for (let i = 0; i < nScene; i += 1) {
    const ent = tokens.sceneEntities[i]!;
    sceneSem.set(ent.semanticEmbedding.subarray(0, SEMANTIC_EMBED_DIM), i * SEMANTIC_EMBED_DIM);
    sceneScalars.set(ent.scalars.subarray(0, SCENE_ENTITY_SCALAR_DIM), i * SCENE_ENTITY_SCALAR_DIM);
    sceneMask[i] = 1;
  }

  const bodyScalars = new Float32Array(BODY_COMPUTE_SCALAR_DIM);
  bodyScalars.set(tokens.bodyAndCompute.scalars.subarray(0, BODY_COMPUTE_SCALAR_DIM), 0);

  const personaSem = new Float32Array(SEMANTIC_EMBED_DIM);
  personaSem.set(tokens.personaAffect.semanticEmbedding.subarray(0, SEMANTIC_EMBED_DIM), 0);
  const personaScalars = new Float32Array(PERSONA_AFFECT_SCALAR_DIM);
  personaScalars.set(tokens.personaAffect.scalars.subarray(0, PERSONA_AFFECT_SCALAR_DIM), 0);

  const goalSem = new Float32Array(MAX_GOAL_DESIRE_OBJECTIVES * SEMANTIC_EMBED_DIM);
  const goalScalars = new Float32Array(MAX_GOAL_DESIRE_OBJECTIVES * GOAL_OBJECTIVE_SCALAR_DIM);
  const goalMask = new Float32Array(MAX_GOAL_DESIRE_OBJECTIVES);
  const nGoals = Math.min(MAX_GOAL_DESIRE_OBJECTIVES, tokens.goalsDesiresObjectives.length);
  for (let i = 0; i < nGoals; i += 1) {
    const g = tokens.goalsDesiresObjectives[i]!;
    goalSem.set(g.semanticEmbedding.subarray(0, SEMANTIC_EMBED_DIM), i * SEMANTIC_EMBED_DIM);
    goalScalars.set(g.scalars.subarray(0, GOAL_OBJECTIVE_SCALAR_DIM), i * GOAL_OBJECTIVE_SCALAR_DIM);
    goalMask[i] = 1;
  }

  const streamSem = new Float32Array(MAX_STREAM_MEMORY_TOKENS * SEMANTIC_EMBED_DIM);
  const streamScalars = new Float32Array(MAX_STREAM_MEMORY_TOKENS * STREAM_MEMORY_SCALAR_DIM);
  const streamMask = new Float32Array(MAX_STREAM_MEMORY_TOKENS);
  const nStream = Math.min(MAX_STREAM_MEMORY_TOKENS, tokens.streamMemories.length);
  for (let i = 0; i < nStream; i += 1) {
    const m = tokens.streamMemories[i]!;
    streamSem.set(m.semanticEmbedding.subarray(0, SEMANTIC_EMBED_DIM), i * SEMANTIC_EMBED_DIM);
    streamScalars.set(m.scalars.subarray(0, STREAM_MEMORY_SCALAR_DIM), i * STREAM_MEMORY_SCALAR_DIM);
    streamMask[i] = 1;
  }

  return {
    sceneSem,
    sceneScalars,
    sceneMask,
    bodyScalars,
    personaSem,
    personaScalars,
    goalSem,
    goalScalars,
    goalMask,
    streamSem,
    streamScalars,
    streamMask,
  };
}

export class SubconsciousCoreModel {
  readonly manifest: SubconsciousCoreManifest;
  private readonly w: UnpackedCoreWeights;
  private readonly nKvHeads: number;
  private readonly headDim: number;
  private readonly dPtr: number;
  private readonly dHeadHidden: number;
  private readonly dScalarHidden: number;
  private readonly dSsmRank: number;
  private readonly semWeakCache = new WeakMap<Float32Array, CachedSemBundle>();

  private readonly sceneU: Float32Array;
  private readonly goalU: Float32Array;
  private readonly streamU: Float32Array;
  private readonly simGS: Float32Array;
  private readonly simGM: Float32Array;
  private readonly simSG: Float32Array;
  private readonly sceneSh: Float32Array;
  private readonly personaSh: Float32Array;
  private readonly goalSh: Float32Array;
  private readonly streamSh: Float32Array;
  private readonly sceneShU: Float32Array;
  private readonly goalShU: Float32Array;
  private readonly streamShU: Float32Array;
  private readonly sceneSemCombBuf: Float32Array;
  private readonly personaSemCombBuf: Float32Array;
  private readonly goalSemCombBuf: Float32Array;
  private readonly streamSemCombBuf: Float32Array;
  private readonly psimGS: Float32Array;
  private readonly psimGM: Float32Array;
  private readonly psimSG: Float32Array;
  private readonly goalSimFeats: Float32Array;
  private readonly sceneSimFeats: Float32Array;

  private readonly sceneScalScratch: Float32Array;
  private readonly bodyScalScratch: Float32Array;
  private readonly personaScalScratch: Float32Array;
  private readonly goalScalScratch: Float32Array;
  private readonly streamScalScratch: Float32Array;

  private readonly sceneTok0: Float32Array;
  private readonly bodyTok0: Float32Array;
  private readonly personaTok0: Float32Array;
  private readonly goalTok0: Float32Array;
  private readonly streamTok0: Float32Array;
  private readonly goalTok1: Float32Array;
  private readonly sceneTok1: Float32Array;
  private readonly summarySlots: Float32Array;

  private readonly kvBuf: Float32Array;
  private readonly kvMaskBuf: Float32Array;
  private readonly activeKIdx: Int32Array;
  private readonly simBiasBuf: Float32Array;
  private readonly qNormBuf: Float32Array;
  private readonly kvNormBuf: Float32Array;
  private readonly qProjBuf: Float32Array;
  private readonly kProjBuf: Float32Array;
  private readonly vProjBuf: Float32Array;
  private readonly attnScores: Float32Array;
  private readonly attnProbs: Float32Array;
  private readonly ctxBuf: Float32Array;
  private readonly mlpScratch: Float32Array;
  private readonly fusedSsmOut: Float32Array;
  private readonly routerLogits: Float32Array;
  private readonly routerProbs: Float32Array;

  private readonly vecA: Float32Array;
  private readonly vecB: Float32Array;
  private readonly vecC: Float32Array;
  private readonly vecD: Float32Array;
  private readonly x0Buf: Float32Array;
  private readonly xCur: Float32Array;
  private readonly zTBuf: Float32Array;
  private readonly concatBuf: Float32Array;
  private readonly semMlpScratch: Float32Array;

  constructor(manifest: SubconsciousCoreManifest, rawFloats: Float32Array) {
    if (manifest.schemaVersion !== 1 || manifest.contractVersion !== SUBCONSCIOUS_CONTRACT_VERSION) {
      throw new Error(
        `Unsupported SubconsciousCore manifest: contract=${manifest.contractVersion} schema=${manifest.schemaVersion}`,
      );
    }
    if (rawFloats.length !== manifest.totalFloats) {
      throw new Error(
        `SubconsciousCore weight float count mismatch: expected ${manifest.totalFloats}, got ${rawFloats.length}`,
      );
    }

    const byName = new Map<string, Float32Array>();
    for (const t of manifest.tensors) {
      if (t.floatOffset < 0 || t.floatOffset + t.floatLength > rawFloats.length) {
        throw new Error(`Invalid tensor slice for ${t.name}`);
      }
      byName.set(t.name, rawFloats.subarray(t.floatOffset, t.floatOffset + t.floatLength));
    }

    const req = (name: string): Float32Array => {
      const arr = byName.get(name);
      if (!arr) throw new Error(`Missing tensor in SubconsciousCore bundle: ${name}`);
      return arr;
    };

    const lin = (prefix: string, hasBias = true): LinearWeights => ({
      w: req(`${prefix}.weight`),
      b: hasBias ? req(`${prefix}.bias`) : null,
    });

    const arch = manifest.architecture;
    const D = arch.d_model;
    this.nKvHeads = arch.n_kv_heads ?? 2;
    this.headDim = arch.head_dim ?? 32;
    this.dPtr = arch.d_ptr ?? 64;
    this.dHeadHidden = arch.d_head_hidden ?? 128;
    const dExpertFf = arch.d_expert_ff;
    const dSharedFf = arch.d_shared_ff ?? 96;
    const dAttnFf = arch.d_attn_ff;
    this.dScalarHidden = arch.d_scalar_hidden ?? 96;
    this.dSsmRank = arch.d_ssm_rank ?? 64;

    const expertMlp = (prefix: string, dFf: number): ExpertMLPWeights => ({
      fc1W: req(`${prefix}.fc1.weight`),
      fc2W: req(`${prefix}.fc2.weight`),
      dFf,
    });

    const crossAttn = (prefix: string, useSimBias: boolean, hasFfn: boolean): CrossAttnWeights => ({
      qNormW: req(`${prefix}.q_norm.weight`),
      kvNormW: req(`${prefix}.kv_norm.weight`),
      qProj: lin(`${prefix}.q_proj`),
      kProj: lin(`${prefix}.k_proj`),
      vProj: lin(`${prefix}.v_proj`),
      oProj: lin(`${prefix}.o_proj`),
      simScale: useSimBias ? req(`${prefix}.sim_scale`) : null,
      ffnNormW: hasFfn ? req(`${prefix}.ffn_norm.weight`) : null,
      ffn: hasFfn ? expertMlp(`${prefix}.ffn`, dAttnFf) : null,
    });

    const recurrentBlocks: RecurrentMoEBlockWeights[] = [];
    for (let l = 0; l < arch.n_recurrent_layers; l += 1) {
      const p = `recurrent_blocks.${l}`;
      const logA = req(`${p}.log_A`);
      const expClampLogA = new Float32Array(logA.length);
      for (let i = 0; i < logA.length; i += 1) {
        const cl = Math.max(-5.0, Math.min(3.0, logA[i]!));
        expClampLogA[i] = Math.exp(cl);
      }

      const wUX = lin(`${p}.w_u_x`);
      const wC = lin(`${p}.w_c`);
      const fusedUxCW = new Float32Array(2 * D * D);
      fusedUxCW.set(wUX.w, 0);
      fusedUxCW.set(wC.w, D * D);
      const fusedUxCB = new Float32Array(2 * D);
      fusedUxCB.set(wUX.b!, 0);
      fusedUxCB.set(wC.b!, D);

      const experts: ExpertMLPWeights[] = [];
      for (let e = 0; e < arch.n_experts; e += 1) {
        experts.push(expertMlp(`${p}.experts.${e}`, dExpertFf));
      }

      recurrentBlocks.push({
        ssmNormW: req(`${p}.ssm_norm.weight`),
        dtIn: lin(`${p}.dt_in`, false),
        dtOut: lin(`${p}.dt_out`),
        bIn: lin(`${p}.b_in`, false),
        bOut: lin(`${p}.b_out`),
        fusedUxCW,
        fusedUxCB,
        expClampLogA,
        wUH1: lin(`${p}.w_u_h1`, false),
        wUH2: lin(`${p}.w_u_h2`, false),
        wOut: lin(`${p}.w_out`),
        moeNormW: req(`${p}.moe_norm.weight`),
        router: lin(`${p}.router`),
        sharedExpert: expertMlp(`${p}.shared_expert`, dSharedFf),
        experts,
      });
    }

    const semShared = lin('sem_shared');

    this.manifest = manifest;
    this.w = {
      semShared,
      sceneSemFc1: lin('scene_sem_fc1'),
      sceneSemFc2: lin('scene_sem_fc2'),
      personaSemFc1: lin('persona_sem_fc1'),
      personaSemFc2: lin('persona_sem_fc2'),
      goalSemFc1: lin('goal_sem_fc1'),
      goalSemFc2: lin('goal_sem_fc2'),
      streamSemFc1: lin('stream_sem_fc1'),
      streamSemFc2: lin('stream_sem_fc2'),
      sceneScalFc1: lin('scene_scal_fc1'),
      sceneScalFc2: lin('scene_scal_fc2'),
      bodyScalFc1: lin('body_scal_fc1'),
      bodyScalFc2: lin('body_scal_fc2'),
      personaScalFc1: lin('persona_scal_fc1'),
      personaScalFc2: lin('persona_scal_fc2'),
      goalScalFc1: lin('goal_scal_fc1'),
      goalScalFc2: lin('goal_scal_fc2'),
      streamScalFc1: lin('stream_scal_fc1'),
      streamScalFc2: lin('stream_scal_fc2'),
      sceneSimProj: lin('scene_sim_proj'),
      goalSimProj: lin('goal_sim_proj'),
      groupEmb: req('group_emb'),
      sceneNormW: req('scene_norm.weight'),
      bodyNormW: req('body_norm.weight'),
      personaNormW: req('persona_norm.weight'),
      goalNormW: req('goal_norm.weight'),
      streamNormW: req('stream_norm.weight'),
      goalCrossAttn: crossAttn('goal_cross_attn', true, false),
      sceneCrossAttn: crossAttn('scene_cross_attn', true, false),
      summaryQueries: req('summary_queries'),
      summaryPoolAttn: crossAttn('summary_pool_attn', false, true),
      fusionFc1: lin('fusion_fc1'),
      fusionFc2: lin('fusion_fc2'),
      fusionNormW: req('fusion_norm.weight'),
      recurrentBlocks,
      skipProj: lin('skip_proj'),
      finalNormW: req('final_norm.weight'),
      driveFc1: lin('drive_fc1'),
      driveFc2: lin('drive_fc2'),
      opFc2: lin('op_fc2'),
      socialFc1: lin('social_fc1'),
      faceFc: lin('face_fc'),
      speechFc: lin('speech_fc'),
      qSocial: lin('q_social'),
      kSocial: lin('k_social'),
      socialEntBias: lin('social_ent_bias'),
      motionFc1: lin('motion_fc1'),
      motionFc2: lin('motion_fc2'),
      desireCueGoal: lin('desire_cue_goal'),
      desireCueCtx: lin('desire_cue_ctx', false),
      desireCueOut: lin('desire_cue_out'),
      affectFc1: lin('affect_fc1'),
      affectFc2: lin('affect_fc2'),
      objFc1: lin('obj_fc1'),
      objActionFc: lin('obj_action_fc'),
      qObjProj: lin('q_obj_proj'),
      kObjProj: lin('k_obj_proj'),
      objSlotBias: lin('obj_slot_bias'),
      qCueProj: lin('q_cue_proj'),
      kCueProj: lin('k_cue_proj'),
      cueSlotBias: lin('cue_slot_bias'),
      escFc1: lin('esc_fc1'),
      escActionFc: lin('esc_action_fc'),
      escEvcFc: lin('esc_evc_fc'),
      qEscProj: lin('q_esc_proj'),
      kEscProj: lin('k_esc_proj'),
      escSlotBias: lin('esc_slot_bias'),
    };

    const S = arch.max_scene;
    const G = arch.max_goals;
    const M = arch.max_stream;
    const E = arch.sem_dim;
    const maxKV = 2 + S + G + M;
    const maxQ = Math.max(S, G, arch.n_summary_queries);
    const maxFF = Math.max(dAttnFf, dExpertFf, dSharedFf, D * 2);

    this.sceneU = new Float32Array(S * E);
    this.goalU = new Float32Array(G * E);
    this.streamU = new Float32Array(M * E);
    this.simGS = new Float32Array(G * S);
    this.simGM = new Float32Array(G * M);
    this.simSG = new Float32Array(S * G);
    this.sceneSh = new Float32Array(S * D);
    this.personaSh = new Float32Array(D);
    this.goalSh = new Float32Array(G * D);
    this.streamSh = new Float32Array(M * D);
    this.sceneShU = new Float32Array(S * D);
    this.goalShU = new Float32Array(G * D);
    this.streamShU = new Float32Array(M * D);
    this.sceneSemCombBuf = new Float32Array(S * D);
    this.personaSemCombBuf = new Float32Array(D);
    this.goalSemCombBuf = new Float32Array(G * D);
    this.streamSemCombBuf = new Float32Array(M * D);
    this.psimGS = new Float32Array(G * S);
    this.psimGM = new Float32Array(G * M);
    this.psimSG = new Float32Array(S * G);
    this.goalSimFeats = new Float32Array(G * 8);
    this.sceneSimFeats = new Float32Array(S * 4);

    this.sceneScalScratch = new Float32Array(S * SCENE_ENTITY_SCALAR_DIM);
    this.bodyScalScratch = new Float32Array(BODY_COMPUTE_SCALAR_DIM);
    this.personaScalScratch = new Float32Array(PERSONA_AFFECT_SCALAR_DIM);
    this.goalScalScratch = new Float32Array(G * GOAL_OBJECTIVE_SCALAR_DIM);
    this.streamScalScratch = new Float32Array(M * STREAM_MEMORY_SCALAR_DIM);

    this.sceneTok0 = new Float32Array(S * D);
    this.bodyTok0 = new Float32Array(D);
    this.personaTok0 = new Float32Array(D);
    this.goalTok0 = new Float32Array(G * D);
    this.streamTok0 = new Float32Array(M * D);
    this.goalTok1 = new Float32Array(G * D);
    this.sceneTok1 = new Float32Array(S * D);
    this.summarySlots = new Float32Array(arch.n_summary_queries * D);

    this.kvBuf = new Float32Array(maxKV * D);
    this.kvMaskBuf = new Float32Array(maxKV);
    this.activeKIdx = new Int32Array(maxKV);
    this.simBiasBuf = new Float32Array(maxQ * maxKV);
    this.qNormBuf = new Float32Array(maxQ * D);
    this.kvNormBuf = new Float32Array(maxKV * D);
    this.qProjBuf = new Float32Array(maxQ * D);
    this.kProjBuf = new Float32Array(maxKV * D);
    this.vProjBuf = new Float32Array(maxKV * D);
    this.attnScores = new Float32Array(maxKV);
    this.attnProbs = new Float32Array(maxKV);
    this.ctxBuf = new Float32Array(D);
    this.mlpScratch = new Float32Array(maxFF);
    this.fusedSsmOut = new Float32Array(4 * D);
    this.routerLogits = new Float32Array(arch.n_experts);
    this.routerProbs = new Float32Array(arch.n_experts);

    this.vecA = new Float32Array(D * 2);
    this.vecB = new Float32Array(D * 2);
    this.vecC = new Float32Array(D * 2);
    this.vecD = new Float32Array(D * 2);
    this.x0Buf = new Float32Array(D);
    this.xCur = new Float32Array(D);
    this.zTBuf = new Float32Array(D);
    this.concatBuf = new Float32Array(D * 6 + BODY_COMPUTE_SCALAR_DIM + PERSONA_AFFECT_SCALAR_DIM + 16);
    this.semMlpScratch = new Float32Array(2048);
    this.tmp1 = new Float32Array(1);
  }

  private readonly tmp1: Float32Array;

  private computeCombinedSem(
    emb: Float32Array,
    embOff: number,
    shVec: Float32Array,
    shOff: number,
    fc1: LinearWeights,
    fc2: LinearWeights,
    out: Float32Array,
    outOff: number,
  ): void {
    const D = this.manifest.architecture.d_model;
    const E = this.manifest.architecture.sem_dim;
    const dSemH = fc1.b!.length;
    linear1D(fc1, emb, embOff, E, this.semMlpScratch, 0, dSemH);
    for (let i = 0; i < dSemH; i += 1) {
      this.semMlpScratch[i] = siluScalar(this.semMlpScratch[i]!);
    }
    linear1D(fc2, this.semMlpScratch, 0, dSemH, out, outOff, D);
    for (let i = 0; i < D; i += 1) {
      out[outOff + i] += shVec[shOff + i]!;
    }
  }

  createState(): SubconsciousRecurrentState {
    return new SubconsciousRecurrentState(
      this.manifest.architecture.n_recurrent_layers,
      this.manifest.architecture.d_model,
    );
  }

  private getOrComputeSemBundle(
    emb: Float32Array,
    group: 'scene' | 'persona' | 'goal' | 'stream',
  ): CachedSemBundle {
    const D = this.manifest.architecture.d_model;
    const E = this.manifest.architecture.sem_dim;
    let entry = this.semWeakCache.get(emb);
    if (!entry) {
      const u = new Float32Array(E);
      const sh = new Float32Array(D);
      const shU = new Float32Array(D);
      l2NormalizeRow(emb, 0, u, 0, E);
      linear1D(this.w.semShared, emb, 0, E, sh, 0, D);
      l2NormalizeRow(sh, 0, shU, 0, D);
      entry = { u, sh, shU };
      this.semWeakCache.set(emb, entry);
    }
    if (group === 'scene' && !entry.sceneProj) {
      const p = new Float32Array(D);
      this.computeCombinedSem(emb, 0, entry.sh, 0, this.w.sceneSemFc1, this.w.sceneSemFc2, p, 0);
      entry.sceneProj = p;
    } else if (group === 'persona' && !entry.personaProj) {
      const p = new Float32Array(D);
      this.computeCombinedSem(emb, 0, entry.sh, 0, this.w.personaSemFc1, this.w.personaSemFc2, p, 0);
      entry.personaProj = p;
    } else if (group === 'goal' && !entry.goalProj) {
      const p = new Float32Array(D);
      this.computeCombinedSem(emb, 0, entry.sh, 0, this.w.goalSemFc1, this.w.goalSemFc2, p, 0);
      entry.goalProj = p;
    } else if (group === 'stream' && !entry.streamProj) {
      const p = new Float32Array(D);
      this.computeCombinedSem(emb, 0, entry.sh, 0, this.w.streamSemFc1, this.w.streamSemFc2, p, 0);
      entry.streamProj = p;
    }
    return entry;
  }

  private runCrossAttention(
    block: CrossAttnWeights,
    qIn: Float32Array,
    qLen: number,
    qMask: Float32Array | null,
    kvIn: Float32Array,
    kLen: number,
    kvMask: Float32Array,
    pairSim: Float32Array | null,
    out: Float32Array,
  ): void {
    const D = this.manifest.architecture.d_model;
    const H = this.manifest.architecture.n_heads;
    const nKv = this.nKvHeads;
    const kvRepeat = H / nKv;
    const headDim = this.headDim;
    const qDim = H * headDim;
    const kvDim = nKv * headDim;
    const scale = 1 / Math.sqrt(headDim);

    let activeKCount = 0;
    for (let k = 0; k < kLen; k += 1) {
      if (kvMask[k]! > 0.5) {
        this.activeKIdx[activeKCount] = k;
        activeKCount += 1;
        rmsNormRow(kvIn, k * D, block.kvNormW, this.kvNormBuf, k * D, D);
        linear1D(block.kProj, this.kvNormBuf, k * D, D, this.kProjBuf, k * kvDim, kvDim);
        linear1D(block.vProj, this.kvNormBuf, k * D, D, this.vProjBuf, k * kvDim, kvDim);
      }
    }

    for (let q = 0; q < qLen; q += 1) {
      if (qMask && qMask[q]! <= 0.5) {
        out.fill(0, q * D, (q + 1) * D);
        continue;
      }
      const qOff = q * D;
      const qProjOff = q * qDim;
      rmsNormRow(qIn, qOff, block.qNormW, this.qNormBuf, qOff, D);
      linear1D(block.qProj, this.qNormBuf, qOff, D, this.qProjBuf, qProjOff, qDim);

      this.ctxBuf.fill(0, 0, qDim);
      for (let h = 0; h < H; h += 1) {
        const hOff = h * headDim;
        const kvH = Math.floor(h / kvRepeat);
        const kvHOff = kvH * headDim;
        const simW = block.simScale ? block.simScale[h]! : 0;
        const qBase = qProjOff + hOff;

        let mx = -Infinity;
        for (let a = 0; a < activeKCount; a += 1) {
          const k = this.activeKIdx[a]!;
          const kBase = k * kvDim + kvHOff;
          let d = 0;
          for (let c = 0; c < headDim; c += 1) {
            d += this.qProjBuf[qBase + c]! * this.kProjBuf[kBase + c]!;
          }
          let sc = d * scale;
          if (pairSim && block.simScale) {
            sc += simW * pairSim[q * kLen + k]!;
          }
          this.attnScores[a] = sc;
          if (sc > mx) mx = sc;
        }

        let denom = 0;
        for (let a = 0; a < activeKCount; a += 1) {
          const e = Math.exp(this.attnScores[a]! - mx);
          this.attnProbs[a] = e;
          denom += e;
        }
        const inv = denom > 0 ? 1 / denom : 0;

        for (let a = 0; a < activeKCount; a += 1) {
          const p = this.attnProbs[a]! * inv;
          const k = this.activeKIdx[a]!;
          const vBase = k * kvDim + kvHOff;
          for (let c = 0; c < headDim; c += 1) {
            this.ctxBuf[hOff + c] += p * this.vProjBuf[vBase + c]!;
          }
        }
      }

      linear1D(block.oProj, this.ctxBuf, 0, qDim, this.vecA, 0, D);
      if (block.ffn && block.ffnNormW) {
        for (let c = 0; c < D; c += 1) {
          this.vecB[c] = qIn[qOff + c]! + this.vecA[c]!;
        }
        rmsNormRow(this.vecB, 0, block.ffnNormW, this.vecA, 0, D);
        expertMlp1D(block.ffn, this.vecA, 0, D, this.mlpScratch, this.vecC, 0);
        for (let c = 0; c < D; c += 1) {
          out[qOff + c] = this.vecB[c]! + this.vecC[c]!;
        }
      } else {
        for (let c = 0; c < D; c += 1) {
          out[qOff + c] = qIn[qOff + c]! + this.vecA[c]!;
        }
      }
    }
  }

  private forwardCoreFromPreprojected(
    sceneScalars: Float32Array,
    sceneMask: Float32Array,
    bodyScalars: Float32Array,
    personaScalars: Float32Array,
    goalScalars: Float32Array,
    goalMask: Float32Array,
    streamScalars: Float32Array,
    streamMask: Float32Array,
    hPrev: Float32Array,
  ): SubconsciousRawStepOutput {
    const arch = this.manifest.architecture;
    const D = arch.d_model;
    const Hs = this.dScalarHidden;
    const Hh = this.dHeadHidden;
    const Dp = this.dPtr;
    const Rssm = this.dSsmRank;
    const S = arch.max_scene;
    const G = arch.max_goals;
    const M = arch.max_stream;
    const E = arch.sem_dim;
    const ptrScale = 1 / Math.sqrt(Dp);

    this.simGS.fill(0);
    this.psimGS.fill(0);
    this.simSG.fill(0);
    this.psimSG.fill(0);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) continue;
      for (let s = 0; s < S; s += 1) {
        if (sceneMask[s]! <= 0.5) continue;
        const rawDot = dotRow(this.goalU, g * E, this.sceneU, s * E, E);
        const projDot = dotRow(this.goalShU, g * D, this.sceneShU, s * D, D);
        this.simGS[g * S + s] = rawDot;
        this.psimGS[g * S + s] = projDot;
        this.simSG[s * G + g] = rawDot;
        this.psimSG[s * G + g] = projDot;
      }
    }

    this.simGM.fill(0);
    this.psimGM.fill(0);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) continue;
      for (let m = 0; m < M; m += 1) {
        if (streamMask[m]! <= 0.5) continue;
        this.simGM[g * M + m] = dotRow(this.goalU, g * E, this.streamU, m * E, E);
        this.psimGM[g * M + m] = dotRow(this.goalShU, g * D, this.streamShU, m * D, D);
      }
    }

    let sceneSum = 0;
    let objSceneSum = 0;
    for (let s = 0; s < S; s += 1) {
      sceneSum += sceneMask[s]!;
      const isPerson = Math.max(0, Math.min(1, sceneScalars[s * SCENE_ENTITY_SCALAR_DIM]!));
      objSceneSum += sceneMask[s]! * (1 - isPerson);
    }
    let streamSum = 0;
    for (let m = 0; m < M; m += 1) streamSum += streamMask[m]!;
    let goalSum = 0;
    for (let g = 0; g < G; g += 1) goalSum += goalMask[g]!;

    this.goalSimFeats.fill(0);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) continue;
      let maxGS = -2;
      let sumGS = 0;
      let maxObjGS = -2;
      let maxPGS = -2;
      for (let s = 0; s < S; s += 1) {
        const sm = sceneMask[s]!;
        const v = this.simGS[g * S + s]!;
        const pv = this.psimGS[g * S + s]!;
        const mv = v * sm + (1 - sm) * -2;
        if (mv > maxGS) maxGS = mv;
        sumGS += v * sm;
        const mpv = pv * sm + (1 - sm) * -2;
        if (mpv > maxPGS) maxPGS = mpv;

        const isPerson = Math.max(0, Math.min(1, sceneScalars[s * SCENE_ENTITY_SCALAR_DIM]!));
        const om = sm * (1 - isPerson);
        const omv = v * om + (1 - om) * -2;
        if (omv > maxObjGS) maxObjGS = omv;
      }

      let maxGM = -2;
      let sumGM = 0;
      let maxPGM = -2;
      for (let m = 0; m < M; m += 1) {
        const mm = streamMask[m]!;
        const v = this.simGM[g * M + m]!;
        const pv = this.psimGM[g * M + m]!;
        const mv = v * mm + (1 - mm) * -2;
        if (mv > maxGM) maxGM = mv;
        sumGM += v * mm;
        const mpv = pv * mm + (1 - mm) * -2;
        if (mpv > maxPGM) maxPGM = mpv;
      }

      const base = g * 8;
      this.goalSimFeats[base] = sceneSum > 0.5 ? maxGS : 0;
      this.goalSimFeats[base + 1] = sumGS / (sceneSum + 1e-6);
      this.goalSimFeats[base + 2] = objSceneSum > 0.5 ? maxObjGS : 0;
      this.goalSimFeats[base + 3] = streamSum > 0.5 ? maxGM : 0;
      this.goalSimFeats[base + 4] = sumGM / (streamSum + 1e-6);
      this.goalSimFeats[base + 5] = sceneSum > 0.5 ? maxPGS : 0;
      this.goalSimFeats[base + 6] = streamSum > 0.5 ? maxPGM : 0;
      this.goalSimFeats[base + 7] = goalScalars[g * GOAL_OBJECTIVE_SCALAR_DIM + 13]!;
    }

    this.sceneSimFeats.fill(0);
    for (let s = 0; s < S; s += 1) {
      if (sceneMask[s]! <= 0.5) continue;
      let maxSG = -2;
      let sumSG = 0;
      let maxPSG = -2;
      for (let g = 0; g < G; g += 1) {
        const gm = goalMask[g]!;
        const v = this.simSG[s * G + g]!;
        const pv = this.psimSG[s * G + g]!;
        const mv = v * gm + (1 - gm) * -2;
        if (mv > maxSG) maxSG = mv;
        sumSG += v * gm;
        const mpv = pv * gm + (1 - gm) * -2;
        if (mpv > maxPSG) maxPSG = mpv;
      }
      const base = s * 4;
      this.sceneSimFeats[base] = goalSum > 0.5 ? maxSG : 0;
      this.sceneSimFeats[base + 1] = sumSG / (goalSum + 1e-6);
      this.sceneSimFeats[base + 2] = goalSum > 0.5 ? maxPSG : 0;
      this.sceneSimFeats[base + 3] = sceneScalars[s * SCENE_ENTITY_SCALAR_DIM]!;
    }

    const gEmb = this.w.groupEmb;

    this.sceneTok0.fill(0);
    for (let s = 0; s < S; s += 1) {
      if (sceneMask[s]! <= 0.5) continue;
      linear1D(this.w.sceneScalFc1, sceneScalars, s * SCENE_ENTITY_SCALAR_DIM, SCENE_ENTITY_SCALAR_DIM, this.vecA, 0, Hs);
      for (let i = 0; i < Hs; i += 1) this.vecA[i] = siluScalar(this.vecA[i]!);
      linear1D(this.w.sceneScalFc2, this.vecA, 0, Hs, this.vecC, 0, D);
      linear1D(this.w.sceneSimProj, this.sceneSimFeats, s * 4, 4, this.vecD, 0, D);
      for (let i = 0; i < D; i += 1) {
        this.vecA[i] = this.sceneSemCombBuf[s * D + i]! + this.vecC[i]! + this.vecD[i]! + gEmb[i]!;
      }
      rmsNormRow(this.vecA, 0, this.w.sceneNormW, this.sceneTok0, s * D, D);
    }

    linear1D(this.w.bodyScalFc1, bodyScalars, 0, BODY_COMPUTE_SCALAR_DIM, this.vecA, 0, Hs);
    for (let i = 0; i < Hs; i += 1) this.vecA[i] = siluScalar(this.vecA[i]!);
    linear1D(this.w.bodyScalFc2, this.vecA, 0, Hs, this.vecB, 0, D);
    for (let i = 0; i < D; i += 1) this.vecB[i] += gEmb[D + i]!;
    rmsNormRow(this.vecB, 0, this.w.bodyNormW, this.bodyTok0, 0, D);

    linear1D(this.w.personaScalFc1, personaScalars, 0, PERSONA_AFFECT_SCALAR_DIM, this.vecA, 0, Hs);
    for (let i = 0; i < Hs; i += 1) this.vecA[i] = siluScalar(this.vecA[i]!);
    linear1D(this.w.personaScalFc2, this.vecA, 0, Hs, this.vecC, 0, D);
    for (let i = 0; i < D; i += 1) {
      this.vecA[i] = this.personaSemCombBuf[i]! + this.vecC[i]! + gEmb[2 * D + i]!;
    }
    rmsNormRow(this.vecA, 0, this.w.personaNormW, this.personaTok0, 0, D);

    this.goalTok0.fill(0);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) continue;
      linear1D(this.w.goalScalFc1, goalScalars, g * GOAL_OBJECTIVE_SCALAR_DIM, GOAL_OBJECTIVE_SCALAR_DIM, this.vecA, 0, Hs);
      for (let i = 0; i < Hs; i += 1) this.vecA[i] = siluScalar(this.vecA[i]!);
      linear1D(this.w.goalScalFc2, this.vecA, 0, Hs, this.vecC, 0, D);
      linear1D(this.w.goalSimProj, this.goalSimFeats, g * 8, 8, this.vecD, 0, D);
      for (let i = 0; i < D; i += 1) {
        this.vecA[i] = this.goalSemCombBuf[g * D + i]! + this.vecC[i]! + this.vecD[i]! + gEmb[3 * D + i]!;
      }
      rmsNormRow(this.vecA, 0, this.w.goalNormW, this.goalTok0, g * D, D);
    }

    this.streamTok0.fill(0);
    for (let m = 0; m < M; m += 1) {
      if (streamMask[m]! <= 0.5) continue;
      linear1D(this.w.streamScalFc1, streamScalars, m * STREAM_MEMORY_SCALAR_DIM, STREAM_MEMORY_SCALAR_DIM, this.vecA, 0, Hs);
      for (let i = 0; i < Hs; i += 1) this.vecA[i] = siluScalar(this.vecA[i]!);
      linear1D(this.w.streamScalFc2, this.vecA, 0, Hs, this.vecC, 0, D);
      for (let i = 0; i < D; i += 1) {
        this.vecA[i] = this.streamSemCombBuf[m * D + i]! + this.vecC[i]! + gEmb[4 * D + i]!;
      }
      rmsNormRow(this.vecA, 0, this.w.streamNormW, this.streamTok0, m * D, D);
    }

    // Layer 1 Cross-Attention
    const kLenGoal = 2 + S + M;
    this.kvBuf.set(this.personaTok0, 0);
    this.kvBuf.set(this.bodyTok0, D);
    this.kvBuf.set(this.sceneTok0, 2 * D);
    this.kvBuf.set(this.streamTok0, (2 + S) * D);
    this.kvMaskBuf[0] = 1;
    this.kvMaskBuf[1] = 1;
    this.kvMaskBuf.set(sceneMask, 2);
    this.kvMaskBuf.set(streamMask, 2 + S);

    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) continue;
      const rowOff = g * kLenGoal;
      this.simBiasBuf[rowOff] = 0;
      this.simBiasBuf[rowOff + 1] = 0;
      for (let s = 0; s < S; s += 1) this.simBiasBuf[rowOff + 2 + s] = this.simGS[g * S + s]!;
      for (let m = 0; m < M; m += 1) this.simBiasBuf[rowOff + 2 + S + m] = this.simGM[g * M + m]!;
    }
    this.runCrossAttention(
      this.w.goalCrossAttn,
      this.goalTok0,
      G,
      goalMask,
      this.kvBuf,
      kLenGoal,
      this.kvMaskBuf,
      this.simBiasBuf,
      this.goalTok1,
    );

    const kLenScene = 2 + G;
    this.kvBuf.set(this.personaTok0, 0);
    this.kvBuf.set(this.bodyTok0, D);
    this.kvBuf.set(this.goalTok0, 2 * D);
    this.kvMaskBuf[0] = 1;
    this.kvMaskBuf[1] = 1;
    this.kvMaskBuf.set(goalMask, 2);

    for (let s = 0; s < S; s += 1) {
      if (sceneMask[s]! <= 0.5) continue;
      const rowOff = s * kLenScene;
      this.simBiasBuf[rowOff] = 0;
      this.simBiasBuf[rowOff + 1] = 0;
      for (let g = 0; g < G; g += 1) this.simBiasBuf[rowOff + 2 + g] = this.simSG[s * G + g]!;
    }
    this.runCrossAttention(
      this.w.sceneCrossAttn,
      this.sceneTok0,
      S,
      sceneMask,
      this.kvBuf,
      kLenScene,
      this.kvMaskBuf,
      this.simBiasBuf,
      this.sceneTok1,
    );

    // Layer 2 Summary Pooling
    const kLenAll = 2 + S + G + M;
    this.kvBuf.set(this.bodyTok0, 0);
    this.kvBuf.set(this.personaTok0, D);
    this.kvBuf.set(this.sceneTok1, 2 * D);
    this.kvBuf.set(this.goalTok1, (2 + S) * D);
    this.kvBuf.set(this.streamTok0, (2 + S + G) * D);
    this.kvMaskBuf[0] = 1;
    this.kvMaskBuf[1] = 1;
    this.kvMaskBuf.set(sceneMask, 2);
    this.kvMaskBuf.set(goalMask, 2 + S);
    this.kvMaskBuf.set(streamMask, 2 + S + G);

    this.runCrossAttention(
      this.w.summaryPoolAttn,
      this.w.summaryQueries,
      arch.n_summary_queries,
      null,
      this.kvBuf,
      kLenAll,
      this.kvMaskBuf,
      null,
      this.summarySlots,
    );

    const flatDim = arch.n_summary_queries * D;
    linear1D(this.w.fusionFc1, this.summarySlots, 0, flatDim, this.vecA, 0, Hh);
    for (let i = 0; i < Hh; i += 1) this.vecA[i] = siluScalar(this.vecA[i]!);
    linear1D(this.w.fusionFc2, this.vecA, 0, Hh, this.vecB, 0, D);
    rmsNormRow(this.vecB, 0, this.w.fusionNormW, this.x0Buf, 0, D);

    // 4 Selective State-Space + Top-2 Sparse MoE Blocks
    const dtS = Math.max(0, Math.min(1, bodyScalars[29]!)) * 2.0;
    const dtFactor = 0.2 + dtS;
    const hOut = new Float32Array(arch.n_recurrent_layers * D);
    this.xCur.set(this.x0Buf);

    for (let l = 0; l < arch.n_recurrent_layers; l += 1) {
      const blk = this.w.recurrentBlocks[l]!;
      const hOff = l * D;

      rmsNormRow(this.xCur, 0, blk.ssmNormW, this.vecA, 0, D);
      linear1D(blk.dtIn, this.vecA, 0, D, this.vecB, 0, Rssm);
      linear1D(blk.dtOut, this.vecB, 0, Rssm, this.fusedSsmOut, 0, D);
      linear1D(blk.bIn, this.vecA, 0, D, this.vecB, 0, Rssm);
      linear1D(blk.bOut, this.vecB, 0, Rssm, this.fusedSsmOut, D, D);
      linear1D(
        { w: blk.fusedUxCW, b: blk.fusedUxCB },
        this.vecA,
        0,
        D,
        this.fusedSsmOut,
        2 * D,
        2 * D,
      );
      linear1D(blk.wUH1, hPrev, hOff, D, this.vecB, 0, Rssm);
      linear1D(blk.wUH2, this.vecB, 0, Rssm, this.ctxBuf, 0, D);

      for (let i = 0; i < D; i += 1) {
        const dtStep = softplusScalar(this.fusedSsmOut[i]!) * dtFactor;
        const prod = Math.max(0, Math.min(20, dtStep * blk.expClampLogA[i]!));
        const alpha = Math.exp(-prod);
        const beta = sigmoidScalar(this.fusedSsmOut[D + i]!);
        const u = Math.tanh(this.fusedSsmOut[2 * D + i]! + this.ctxBuf[i]!);
        const hNextI = alpha * hPrev[hOff + i]! + (1 - alpha) * beta * u;
        hOut[hOff + i] = hNextI;
        this.vecB[i] = hNextI * siluScalar(this.fusedSsmOut[3 * D + i]!);
      }

      linear1D(blk.wOut, this.vecB, 0, D, this.vecC, 0, D);
      for (let i = 0; i < D; i += 1) {
        this.vecD[i] = this.xCur[i]! + this.vecC[i]!;
      }

      rmsNormRow(this.vecD, 0, blk.moeNormW, this.vecA, 0, D);
      expertMlp1D(blk.sharedExpert, this.vecA, 0, D, this.mlpScratch, this.vecB, 0);

      linear1D(blk.router, this.vecA, 0, D, this.routerLogits, 0, arch.n_experts);
      softmax1D(this.routerLogits, arch.n_experts, this.routerProbs);

      let idx0 = -1;
      let idx1 = -1;
      let val0 = -1;
      let val1 = -1;
      for (let e = 0; e < arch.n_experts; e += 1) {
        const pv = this.routerProbs[e]!;
        if (pv > val0) {
          val1 = val0;
          idx1 = idx0;
          val0 = pv;
          idx0 = e;
        } else if (pv > val1) {
          val1 = pv;
          idx1 = e;
        }
      }
      const denom = val0 + val1 + 1e-6;
      const w0 = val0 / denom;
      const w1 = val1 / denom;

      expertMlp1D(blk.experts[idx0]!, this.vecA, 0, D, this.mlpScratch, this.vecC, 0);
      expertMlp1D(blk.experts[idx1]!, this.vecA, 0, D, this.mlpScratch, this.ctxBuf, 0);

      for (let i = 0; i < D; i += 1) {
        this.xCur[i] = this.vecD[i]! + this.vecB[i]! + w0 * this.vecC[i]! + w1 * this.ctxBuf[i]!;
      }
    }

    linear1D(this.w.skipProj, this.x0Buf, 0, D, this.vecA, 0, D);
    for (let i = 0; i < D; i += 1) this.vecA[i] += this.xCur[i]!;
    rmsNormRow(this.vecA, 0, this.w.finalNormW, this.zTBuf, 0, D);

    const bodyFocus = this.summarySlots.subarray(0, D);
    const socialFocus = this.summarySlots.subarray(D, 2 * D);
    const goalFocus = this.summarySlots.subarray(2 * D, 3 * D);
    const memoryFocus = this.summarySlots.subarray(3 * D, 4 * D);
    const halfHh = Hh / 2;

    // Head 1: DriveSalienceHead
    this.concatBuf.set(this.zTBuf, 0);
    this.concatBuf.set(bodyFocus, D);
    linear1D(this.w.driveFc1, this.concatBuf, 0, 2 * D, this.vecA, 0, Hh);
    for (let i = 0; i < Hh; i += 1) this.vecA[i] = siluScalar(this.vecA[i]!);
    const driveLogits = new Float32Array(DRIVE_CHANNELS.length);
    const opLogits = new Float32Array(CANONICAL_AUTONOMY_OPERATIONS.length);
    linear1D(this.w.driveFc2, this.vecA, 0, Hh, driveLogits, 0, driveLogits.length);
    linear1D(this.w.opFc2, this.vecA, 0, Hh, opLogits, 0, opLogits.length);

    // Head 2: ParallelReflexSocialHead
    this.concatBuf.set(this.zTBuf, 0);
    this.concatBuf.set(socialFocus, D);
    this.concatBuf.set(bodyScalars, 2 * D);
    this.concatBuf.set(personaScalars, 2 * D + BODY_COMPUTE_SCALAR_DIM);
    linear1D(
      this.w.socialFc1,
      this.concatBuf,
      0,
      2 * D + BODY_COMPUTE_SCALAR_DIM + PERSONA_AFFECT_SCALAR_DIM,
      this.vecA,
      0,
      Hh,
    );
    for (let i = 0; i < Hh; i += 1) this.vecA[i] = siluScalar(this.vecA[i]!);

    const faceLogits = new Float32Array(REFLEX_FACE_EXPRESSIONS.length);
    const speechLogits = new Float32Array(FAST_SOCIAL_SPEECH_ACTS.length);
    linear1D(this.w.faceFc, this.vecA, 0, Hh, faceLogits, 0, faceLogits.length);
    linear1D(this.w.speechFc, this.vecA, 0, Hh, speechLogits, 0, speechLogits.length);

    linear1D(this.w.qSocial, this.vecA, 0, Hh, this.vecB, 0, Dp);
    const entityPointerLogits = new Float32Array(S);
    for (let s = 0; s < S; s += 1) {
      if (sceneMask[s]! <= 0.5) {
        entityPointerLogits[s] = PTR_MASK_NEG_VALUE;
      } else {
        linear1D(this.w.kSocial, this.sceneTok1, s * D, D, this.vecC, 0, Dp);
        linear1D(this.w.socialEntBias, this.sceneTok1, s * D, D, this.tmp1, 0, 1);
        entityPointerLogits[s] =
          20.0 * Math.tanh((dotRow(this.vecB, 0, this.vecC, 0, Dp) * ptrScale + this.tmp1[0]!) * 0.05);
      }
    }

    softmax1D(entityPointerLogits, S, this.attnProbs);
    this.ctxBuf.fill(0);
    for (let s = 0; s < S; s += 1) {
      const p = this.attnProbs[s]! * sceneMask[s]!;
      if (p === 0) continue;
      for (let i = 0; i < D; i += 1) {
        this.ctxBuf[i] += p * this.sceneTok1[s * D + i]!;
      }
    }
    this.concatBuf.set(this.vecA.subarray(0, Hh), 0);
    this.concatBuf.set(this.ctxBuf, Hh);
    linear1D(this.w.motionFc1, this.concatBuf, 0, Hh + D, this.vecB, 0, halfHh);
    for (let i = 0; i < halfHh; i += 1) this.vecB[i] = siluScalar(this.vecB[i]!);
    const motionMod = new Float32Array(3);
    linear1D(this.w.motionFc2, this.vecB, 0, halfHh, motionMod, 0, 3);
    motionMod[0] = 0.2 + 0.8 * sigmoidScalar(motionMod[0]!);
    motionMod[1] = 45.0 * Math.tanh(motionMod[1]!);

    // Head 4: MemoryDesireResonanceHead
    this.concatBuf.set(this.zTBuf, 0);
    this.concatBuf.set(memoryFocus, D);
    linear1D(this.w.desireCueCtx, this.concatBuf, 0, 2 * D, this.vecD, 0, halfHh);

    const desireCueLogits = new Float32Array(G);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) {
        desireCueLogits[g] = PTR_MASK_NEG_VALUE;
      } else {
        this.concatBuf.set(this.goalTok1.subarray(g * D, (g + 1) * D), 0);
        this.concatBuf.set(this.goalSimFeats.subarray(g * 8, (g + 1) * 8), D);
        linear1D(this.w.desireCueGoal, this.concatBuf, 0, D + 8, this.vecB, 0, halfHh);
        for (let i = 0; i < halfHh; i += 1) {
          this.vecB[i] = siluScalar(this.vecB[i]! + this.vecD[i]!);
        }
        linear1D(this.w.desireCueOut, this.vecB, 0, halfHh, this.tmp1, 0, 1);
        desireCueLogits[g] = 20.0 * Math.tanh(this.tmp1[0]! * 0.05);
      }
    }

    this.concatBuf.set(this.zTBuf, 0);
    this.concatBuf.set(memoryFocus, D);
    this.concatBuf.set(socialFocus, 2 * D);
    linear1D(this.w.affectFc1, this.concatBuf, 0, 3 * D, this.vecA, 0, halfHh);
    for (let i = 0; i < halfHh; i += 1) this.vecA[i] = siluScalar(this.vecA[i]!);
    const affectDelta = new Float32Array(6);
    linear1D(this.w.affectFc2, this.vecA, 0, halfHh, affectDelta, 0, 6);
    for (let i = 0; i < 6; i += 1) {
      affectDelta[i] = 0.25 * Math.tanh(affectDelta[i]!);
    }

    // Head 3: ObjectiveModulationHead
    this.concatBuf.set(this.zTBuf, 0);
    this.concatBuf.set(goalFocus, D);
    this.concatBuf.set(socialFocus, 2 * D);
    this.concatBuf.set(bodyScalars, 3 * D);
    this.concatBuf.set(personaScalars, 3 * D + BODY_COMPUTE_SCALAR_DIM);
    linear1D(
      this.w.objFc1,
      this.concatBuf,
      0,
      3 * D + BODY_COMPUTE_SCALAR_DIM + PERSONA_AFFECT_SCALAR_DIM,
      this.vecA,
      0,
      Hh,
    );
    for (let i = 0; i < Hh; i += 1) this.vecA[i] = siluScalar(this.vecA[i]!);

    const objActionLogits = new Float32Array(OBJECTIVE_MODULATION_ACTIONS.length);
    linear1D(this.w.objActionFc, this.vecA, 0, Hh, objActionLogits, 0, objActionLogits.length);

    linear1D(this.w.qObjProj, this.vecA, 0, Hh, this.vecB, 0, Dp);
    const objPointerLogits = new Float32Array(G);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) {
        objPointerLogits[g] = PTR_MASK_NEG_VALUE;
      } else {
        linear1D(this.w.kObjProj, this.goalTok1, g * D, D, this.vecC, 0, Dp);
        linear1D(this.w.objSlotBias, this.goalTok1, g * D, D, this.tmp1, 0, 1);
        objPointerLogits[g] =
          20.0 * Math.tanh((dotRow(this.vecB, 0, this.vecC, 0, Dp) * ptrScale + this.tmp1[0]!) * 0.05);
      }
    }

    linear1D(this.w.qCueProj, this.vecA, 0, Hh, this.vecB, 0, Dp);
    const cueEntityPointerLogits = new Float32Array(S);
    for (let s = 0; s < S; s += 1) {
      if (sceneMask[s]! <= 0.5) {
        cueEntityPointerLogits[s] = PTR_MASK_NEG_VALUE;
      } else {
        linear1D(this.w.kCueProj, this.sceneTok1, s * D, D, this.vecC, 0, Dp);
        linear1D(this.w.cueSlotBias, this.sceneTok1, s * D, D, this.tmp1, 0, 1);
        cueEntityPointerLogits[s] =
          20.0 * Math.tanh((dotRow(this.vecB, 0, this.vecC, 0, Dp) * ptrScale + this.tmp1[0]!) * 0.05);
      }
    }

    // Head 5: CortexEscalationHead
    let maxCueProb = 0;
    this.ctxBuf.fill(0);
    for (let g = 0; g < G; g += 1) {
      const cp = sigmoidScalar(desireCueLogits[g]!) * goalMask[g]!;
      this.attnProbs[g] = cp;
      if (cp > maxCueProb) maxCueProb = cp;
      if (cp > 0) {
        for (let i = 0; i < D; i += 1) {
          this.ctxBuf[i] += cp * this.goalTok1[g * D + i]!;
        }
      }
    }

    this.concatBuf.set(this.zTBuf, 0);
    this.concatBuf.set(bodyFocus, D);
    this.concatBuf.set(goalFocus, 2 * D);
    this.concatBuf.set(memoryFocus, 3 * D);
    this.concatBuf.set(this.ctxBuf, 4 * D);
    this.concatBuf[5 * D] = maxCueProb;
    this.concatBuf.set(bodyScalars, 5 * D + 1);
    this.concatBuf.set(personaScalars, 5 * D + 1 + BODY_COMPUTE_SCALAR_DIM);

    linear1D(
      this.w.escFc1,
      this.concatBuf,
      0,
      5 * D + 1 + BODY_COMPUTE_SCALAR_DIM + PERSONA_AFFECT_SCALAR_DIM,
      this.vecA,
      0,
      Hh,
    );
    for (let i = 0; i < Hh; i += 1) this.vecA[i] = siluScalar(this.vecA[i]!);

    const escalationLogits = new Float32Array(CORTEX_ESCALATION_ACTIONS.length);
    linear1D(this.w.escActionFc, this.vecA, 0, Hh, escalationLogits, 0, escalationLogits.length);
    linear1D(this.w.escEvcFc, this.vecA, 0, Hh, this.tmp1, 0, 1);
    const evcScore = new Float32Array([sigmoidScalar(this.tmp1[0]!)]);

    linear1D(this.w.qEscProj, this.vecA, 0, Hh, this.vecB, 0, Dp);
    const escalationTargetLogits = new Float32Array(G);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) {
        escalationTargetLogits[g] = PTR_MASK_NEG_VALUE;
      } else {
        linear1D(this.w.kEscProj, this.goalTok1, g * D, D, this.vecC, 0, Dp);
        linear1D(this.w.escSlotBias, this.goalTok1, g * D, D, this.tmp1, 0, 1);
        escalationTargetLogits[g] =
          20.0
          * Math.tanh(
            (dotRow(this.vecB, 0, this.vecC, 0, Dp) * ptrScale + this.tmp1[0]! + 2.0 * this.attnProbs[g]!) * 0.05,
          );
      }
    }

    return {
      driveLogits,
      opLogits,
      faceLogits,
      speechLogits,
      entityPointerLogits,
      motionMod,
      objActionLogits,
      objPointerLogits,
      cueEntityPointerLogits,
      desireCueLogits,
      affectDelta,
      escalationLogits,
      evcScore,
      escalationTargetLogits,
      hOut,
    };
  }

  stepRaw(
    input: SubconsciousRawStepInput,
    state?: SubconsciousRecurrentState | Float32Array | null,
  ): SubconsciousRawStepOutput {
    const arch = this.manifest.architecture;
    const D = arch.d_model;
    const S = arch.max_scene;
    const G = arch.max_goals;
    const M = arch.max_stream;
    const E = arch.sem_dim;

    const hPrev = state instanceof SubconsciousRecurrentState
      ? state.data
      : state instanceof Float32Array && state.length === arch.n_recurrent_layers * D
        ? state
        : new Float32Array(arch.n_recurrent_layers * D);

    const {
      sceneSem,
      sceneScalars,
      sceneMask,
      bodyScalars,
      personaSem,
      personaScalars,
      goalSem,
      goalScalars,
      goalMask,
      streamSem,
      streamScalars,
      streamMask,
    } = input;

    this.sceneU.fill(0);
    this.sceneSh.fill(0);
    this.sceneShU.fill(0);
    this.sceneSemCombBuf.fill(0);
    for (let s = 0; s < S; s += 1) {
      if (sceneMask[s]! > 0.5) {
        l2NormalizeRow(sceneSem, s * E, this.sceneU, s * E, E);
        linear1D(this.w.semShared, sceneSem, s * E, E, this.sceneSh, s * D, D);
        l2NormalizeRow(this.sceneSh, s * D, this.sceneShU, s * D, D);
        this.computeCombinedSem(sceneSem, s * E, this.sceneSh, s * D, this.w.sceneSemFc1, this.w.sceneSemFc2, this.sceneSemCombBuf, s * D);
      }
    }

    linear1D(this.w.semShared, personaSem, 0, E, this.personaSh, 0, D);
    this.computeCombinedSem(personaSem, 0, this.personaSh, 0, this.w.personaSemFc1, this.w.personaSemFc2, this.personaSemCombBuf, 0);

    this.goalU.fill(0);
    this.goalSh.fill(0);
    this.goalShU.fill(0);
    this.goalSemCombBuf.fill(0);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! > 0.5) {
        l2NormalizeRow(goalSem, g * E, this.goalU, g * E, E);
        linear1D(this.w.semShared, goalSem, g * E, E, this.goalSh, g * D, D);
        l2NormalizeRow(this.goalSh, g * D, this.goalShU, g * D, D);
        this.computeCombinedSem(goalSem, g * E, this.goalSh, g * D, this.w.goalSemFc1, this.w.goalSemFc2, this.goalSemCombBuf, g * D);
      }
    }

    this.streamU.fill(0);
    this.streamSh.fill(0);
    this.streamShU.fill(0);
    this.streamSemCombBuf.fill(0);
    for (let m = 0; m < M; m += 1) {
      if (streamMask[m]! > 0.5) {
        l2NormalizeRow(streamSem, m * E, this.streamU, m * E, E);
        linear1D(this.w.semShared, streamSem, m * E, E, this.streamSh, m * D, D);
        l2NormalizeRow(this.streamSh, m * D, this.streamShU, m * D, D);
        this.computeCombinedSem(streamSem, m * E, this.streamSh, m * D, this.w.streamSemFc1, this.w.streamSemFc2, this.streamSemCombBuf, m * D);
      }
    }

    return this.forwardCoreFromPreprojected(
      sceneScalars,
      sceneMask,
      bodyScalars,
      personaScalars,
      goalScalars,
      goalMask,
      streamScalars,
      streamMask,
      hPrev,
    );
  }

  evaluate(
    tokens: StateTokenSet,
    state?: SubconsciousRecurrentState | null,
  ): {
    heads: SubconsciousHeadsOutput;
    raw: SubconsciousRawStepOutput;
    state: SubconsciousRecurrentState;
  } {
    const t0 = performance.now();
    const recState = state ?? this.createState();
    const arch = this.manifest.architecture;
    const D = arch.d_model;
    const S = arch.max_scene;
    const G = arch.max_goals;
    const M = arch.max_stream;
    const E = arch.sem_dim;

    const nScene = Math.min(S, tokens.sceneEntities.length);
    const nGoals = Math.min(G, tokens.goalsDesiresObjectives.length);
    const nStream = Math.min(M, tokens.streamMemories.length);

    // Zero-allocation in-place token assembly + WeakMap cached 1024->256 projections!
    const sceneMask = new Float32Array(S);
    this.sceneU.fill(0);
    this.sceneSh.fill(0);
    this.sceneShU.fill(0);
    this.sceneSemCombBuf.fill(0);
    this.sceneScalScratch.fill(0);
    for (let s = 0; s < nScene; s += 1) {
      const ent = tokens.sceneEntities[s]!;
      const bundle = this.getOrComputeSemBundle(ent.semanticEmbedding, 'scene');
      this.sceneU.set(bundle.u, s * E);
      this.sceneSh.set(bundle.sh, s * D);
      this.sceneShU.set(bundle.shU, s * D);
      this.sceneSemCombBuf.set(bundle.sceneProj!, s * D);
      this.sceneScalScratch.set(ent.scalars.subarray(0, SCENE_ENTITY_SCALAR_DIM), s * SCENE_ENTITY_SCALAR_DIM);
      sceneMask[s] = 1;
    }

    this.bodyScalScratch.set(tokens.bodyAndCompute.scalars.subarray(0, BODY_COMPUTE_SCALAR_DIM), 0);

    const pBundle = this.getOrComputeSemBundle(tokens.personaAffect.semanticEmbedding, 'persona');
    this.personaSh.set(pBundle.sh, 0);
    this.personaSemCombBuf.set(pBundle.personaProj!, 0);
    this.personaScalScratch.set(tokens.personaAffect.scalars.subarray(0, PERSONA_AFFECT_SCALAR_DIM), 0);

    const goalMask = new Float32Array(G);
    this.goalU.fill(0);
    this.goalSh.fill(0);
    this.goalShU.fill(0);
    this.goalSemCombBuf.fill(0);
    this.goalScalScratch.fill(0);
    for (let g = 0; g < nGoals; g += 1) {
      const gt = tokens.goalsDesiresObjectives[g]!;
      const bundle = this.getOrComputeSemBundle(gt.semanticEmbedding, 'goal');
      this.goalU.set(bundle.u, g * E);
      this.goalSh.set(bundle.sh, g * D);
      this.goalShU.set(bundle.shU, g * D);
      this.goalSemCombBuf.set(bundle.goalProj!, g * D);
      this.goalScalScratch.set(gt.scalars.subarray(0, GOAL_OBJECTIVE_SCALAR_DIM), g * GOAL_OBJECTIVE_SCALAR_DIM);
      goalMask[g] = 1;
    }

    const streamMask = new Float32Array(M);
    this.streamU.fill(0);
    this.streamSh.fill(0);
    this.streamShU.fill(0);
    this.streamSemCombBuf.fill(0);
    this.streamScalScratch.fill(0);
    for (let m = 0; m < nStream; m += 1) {
      const st = tokens.streamMemories[m]!;
      const bundle = this.getOrComputeSemBundle(st.semanticEmbedding, 'stream');
      this.streamU.set(bundle.u, m * E);
      this.streamSh.set(bundle.sh, m * D);
      this.streamShU.set(bundle.shU, m * D);
      this.streamSemCombBuf.set(bundle.streamProj!, m * D);
      this.streamScalScratch.set(st.scalars.subarray(0, STREAM_MEMORY_SCALAR_DIM), m * STREAM_MEMORY_SCALAR_DIM);
      streamMask[m] = 1;
    }

    const raw = this.forwardCoreFromPreprojected(
      this.sceneScalScratch,
      sceneMask,
      this.bodyScalScratch,
      this.personaScalScratch,
      this.goalScalScratch,
      goalMask,
      this.streamScalScratch,
      streamMask,
      recState.data,
    );

    recState.data.set(raw.hOut);
    recState.tickCount += 1;
    recState.updatedAt = tokens.observedAt;

    // 1. DriveSalienceHead
    const driveScores = {} as Record<DriveChannelId, number>;
    let dominantDrive: DriveChannelId = DRIVE_CHANNELS[0];
    let bestDriveScore = -1;
    for (let i = 0; i < DRIVE_CHANNELS.length; i += 1) {
      const ch = DRIVE_CHANNELS[i]!;
      const sc = Math.round(sigmoidScalar(raw.driveLogits[i]!) * 1000) / 10;
      driveScores[ch] = sc;
      if (sc > bestDriveScore) {
        bestDriveScore = sc;
        dominantDrive = ch;
      }
    }

    const operationScores = {} as Record<CanonicalAutonomyOperationId, number>;
    for (let i = 0; i < CANONICAL_AUTONOMY_OPERATIONS.length; i += 1) {
      const op = CANONICAL_AUTONOMY_OPERATIONS[i]!;
      operationScores[op] = Math.round(sigmoidScalar(raw.opLogits[i]!) * 1000) / 10;
    }

    const driveSalience: DriveSalienceOutput = {
      driveScores,
      operationScores,
      dominantDrive,
    };

    // 2. ParallelReflexSocialHead
    const faceProbs = new Float32Array(REFLEX_FACE_EXPRESSIONS.length);
    softmax1D(raw.faceLogits, REFLEX_FACE_EXPRESSIONS.length, faceProbs);
    const bestFaceIdx = argmaxFirstN(faceProbs, REFLEX_FACE_EXPRESSIONS.length);
    const faceExpression = REFLEX_FACE_EXPRESSIONS[bestFaceIdx] ?? 'maintain';

    const speechProbs = new Float32Array(FAST_SOCIAL_SPEECH_ACTS.length);
    softmax1D(raw.speechLogits, FAST_SOCIAL_SPEECH_ACTS.length, speechProbs);
    const bestSpeechIdx = argmaxFirstN(speechProbs, FAST_SOCIAL_SPEECH_ACTS.length);
    const fastSocialSpeech = FAST_SOCIAL_SPEECH_ACTS[bestSpeechIdx] ?? 'silent';

    const targetEntityIndex = nScene > 0 ? argmaxFirstN(raw.entityPointerLogits, nScene) : null;
    const targetEnt = targetEntityIndex !== null ? tokens.sceneEntities[targetEntityIndex] : undefined;
    const targetPersonName = targetEnt?.personName ?? null;

    const parallelReflex: ParallelReflexSocialOutput = {
      faceExpression,
      faceConfidence: faceProbs[bestFaceIdx] ?? 0,
      fastSocialSpeech,
      speechConfidence: speechProbs[bestSpeechIdx] ?? 0,
      targetEntityIndex,
      targetPersonName,
      motionModulation: {
        speedScale: raw.motionMod[0]!,
        glanceBearingDeg: raw.motionMod[1]!,
        attentiveYield: sigmoidScalar(raw.motionMod[2]!) >= 0.5,
      },
    };

    // 3. ObjectiveModulationHead
    const objProbs = new Float32Array(OBJECTIVE_MODULATION_ACTIONS.length);
    softmax1D(raw.objActionLogits, OBJECTIVE_MODULATION_ACTIONS.length, objProbs);
    const bestObjActIdx = argmaxFirstN(objProbs, OBJECTIVE_MODULATION_ACTIONS.length);
    const objAction = OBJECTIVE_MODULATION_ACTIONS[bestObjActIdx] ?? 'maintain';
    const objPtrIdx = nGoals > 0 ? argmaxFirstN(raw.objPointerLogits, nGoals) : null;
    const targetObjTok = objPtrIdx !== null ? tokens.goalsDesiresObjectives[objPtrIdx] : undefined;
    const cueEntIdx = nScene > 0 ? argmaxFirstN(raw.cueEntityPointerLogits, nScene) : null;
    const cueEnt = cueEntIdx !== null ? tokens.sceneEntities[cueEntIdx] : undefined;

    let deltaSummary: string | null = null;
    if (objAction === 'steer_with_delta') {
      const steerDeltas: string[] = [];
      if (cueEnt) {
        const locParts: string[] = [];
        if (Number.isFinite(cueEnt.bearingDeg)) locParts.push(`${Number(cueEnt.bearingDeg.toFixed(1))}°`);
        if (typeof cueEnt.rangeMeters === 'number' && Number.isFinite(cueEnt.rangeMeters)) {
          locParts.push(`(${Number(cueEnt.rangeMeters.toFixed(2))}m)`);
        }
        const locSuffix = locParts.length > 0 ? ` at ${locParts.join(' ')}` : '';
        if (cueEnt.personName) {
          if (cueEnt.justAppeared && cueEnt.personName !== targetPersonName) {
            steerDeltas.push(`${cueEnt.personName} entered camera view${locSuffix}`);
          }
        } else if (cueEnt.justAppeared && cueEnt.label && !/^sector_\d+/i.test(cueEnt.label)) {
          steerDeltas.push(`newly observed ${cueEnt.label}${locSuffix}`);
        }
      }
      if (parallelReflex.motionModulation.attentiveYield) {
        steerDeltas.push('attentive yield active');
      }
      if ((tokens.bodyAndCompute.scalars[11] ?? 0) >= 0.5) {
        steerDeltas.push('servo stall or posture resistance detected');
      }
      const centerClearanceMeters = (tokens.bodyAndCompute.scalars[14] ?? 1) * 4.0;
      if ((tokens.bodyAndCompute.moving || tokens.bodyAndCompute.walking) && centerClearanceMeters < 0.45) {
        steerDeltas.push(`forward obstacle clearance ${centerClearanceMeters.toFixed(2)}m`);
      }
      deltaSummary = steerDeltas.length > 0 ? `${steerDeltas.join('; ')}.` : null;
    } else if (objAction !== 'maintain') {
      const objLabel = targetObjTok?.title ?? 'active objective';
      const cueLabel = cueEnt ? (cueEnt.personName ?? cueEnt.label) : null;
      deltaSummary = cueLabel
        ? `${objAction}: "${objLabel}" (cue: ${cueLabel})`
        : `${objAction}: "${objLabel}"`;
    }

    const objectiveModulation: ObjectiveModulationOutput = {
      action: objAction,
      confidence: objProbs[bestObjActIdx] ?? 0,
      targetTokenIndex: objPtrIdx,
      targetObjectiveId: targetObjTok ? (targetObjTok.objectiveId ?? targetObjTok.id) : null,
      targetExecutionId: targetObjTok?.executionId ?? null,
      cueEntityIndex: cueEntIdx,
      deltaSummary,
    };

    // 4. MemoryDesireResonanceHead
    const desireResonanceScores: MemoryDesireResonanceOutput['desireResonanceScores'] = [];
    let topDesireTitle: string | null = null;
    let topDesireScore = 0;

    const cosineUnit = (a: Float32Array, b: Float32Array): number => {
      const len = Math.min(a.length, b.length);
      if (len === 0) return 0;
      let dot = 0;
      let normA = 0;
      let normB = 0;
      for (let i = 0; i < len; i += 1) {
        const va = a[i]!;
        const vb = b[i]!;
        dot += va * vb;
        normA += va * va;
        normB += vb * vb;
      }
      const denom = Math.sqrt(normA) * Math.sqrt(normB);
      return Number.isFinite(denom) && denom > 1e-12 ? Math.max(-1, Math.min(1, dot / denom)) : 0;
    };

    for (let g = 0; g < nGoals; g += 1) {
      const gTok = tokens.goalsDesiresObjectives[g]!;
      const isDesire = gTok.kind === 'desire' || (gTok.scalars[1] ?? 0) >= 0.5;
      if (!isDesire) continue;
      const sc = sigmoidScalar(raw.desireCueLogits[g]!);
      if (sc > topDesireScore) {
        topDesireScore = sc;
        topDesireTitle = gTok.title;
      }
      let bestCueLabel = 'contextual memory';
      let bestCueSim = -1;
      for (const entity of tokens.sceneEntities) {
        const sim = cosineUnit(gTok.semanticEmbedding, entity.semanticEmbedding);
        if (sim > bestCueSim) {
          bestCueSim = sim;
          bestCueLabel = entity.personName ?? entity.label;
        }
      }
      for (const mem of tokens.streamMemories) {
        if (
          mem.sourceKind === 'foreground_mind'
          || mem.sourceKind === 'assistant_turn'
          || mem.sourceKind === 'agent_output'
        ) {
          continue;
        }
        const sim = cosineUnit(gTok.semanticEmbedding, mem.semanticEmbedding);
        if (sim > bestCueSim) {
          bestCueSim = sim;
          bestCueLabel = `memory (${mem.sourceKind})`;
        }
      }
      desireResonanceScores.push({
        tokenIndex: g,
        desireId: gTok.desireId ?? gTok.id,
        title: gTok.title,
        score: sc,
        cueReason: sc >= 0.5 ? `Cue resonance (${(sc * 100).toFixed(0)}%) via ${bestCueLabel}` : 'dormant',
      });
    }

    const affectDelta: HomeostaticAffectState = {
      valence: raw.affectDelta[0]!,
      arousal: raw.affectDelta[1]!,
      socialWarmth: raw.affectDelta[2]!,
      curiosityDrive: raw.affectDelta[3]!,
      restlessness: raw.affectDelta[4]!,
      cognitiveLoad: raw.affectDelta[5]!,
    };

    const foregroundFocusSummary =
      topDesireTitle && topDesireScore >= 0.55
        ? `Cue-activated desire "${topDesireTitle}" (${(topDesireScore * 100).toFixed(0)}%) | dominant drive: ${dominantDrive}`
        : `Dominant drive: ${dominantDrive} (${bestDriveScore.toFixed(1)}%)`;

    const memoryResonance: MemoryDesireResonanceOutput = {
      desireResonanceScores,
      affectDelta,
      foregroundFocusSummary,
    };

    // 5. CortexEscalationHead
    const escProbs = new Float32Array(CORTEX_ESCALATION_ACTIONS.length);
    softmax1D(raw.escalationLogits, CORTEX_ESCALATION_ACTIONS.length, escProbs);
    const bestEscIdx = argmaxFirstN(escProbs, CORTEX_ESCALATION_ACTIONS.length);
    const escAction = CORTEX_ESCALATION_ACTIONS[bestEscIdx] ?? 'hold_subconscious';
    const escConf = escProbs[bestEscIdx] ?? 0;
    const evc = raw.evcScore[0] ?? 0;
    const escTargetIdx = nGoals > 0 ? argmaxFirstN(raw.escalationTargetLogits, nGoals) : null;

    const cortexEscalation: CortexEscalationOutput = {
      action: escAction,
      confidence: escConf,
      expectedValueOfControl: evc,
      selectedOperationId: ESCALATION_OP_MAP[escAction],
      targetTokenIndex: escTargetIdx,
      reason: `SubconsciousCore ${escAction} (conf=${(escConf * 100).toFixed(1)}%, EVC=${evc.toFixed(2)}, drive=${dominantDrive})`,
    };

    const latencyMs = Math.round((performance.now() - t0) * 1000) / 1000;
    const heads: SubconsciousHeadsOutput = {
      policyId: this.manifest.modelId,
      evaluatedAt: tokens.observedAt,
      latencyMs,
      driveSalience,
      parallelReflex,
      objectiveModulation,
      memoryResonance,
      cortexEscalation,
    };

    return { heads, raw, state: recState };
  }
}

export interface SubconsciousGovernorSessionOptions {
  resetGapSeconds?: number;
}

export class SubconsciousGovernorSession {
  readonly model: SubconsciousCoreModel;
  private state: SubconsciousRecurrentState;
  private readonly resetGapSeconds: number;

  constructor(model: SubconsciousCoreModel, options?: SubconsciousGovernorSessionOptions) {
    this.model = model;
    this.state = model.createState();
    this.resetGapSeconds = options?.resetGapSeconds ?? 900;
  }

  step(tokens: StateTokenSet): SubconsciousHeadsOutput {
    if (tokens.bodyAndCompute.dtSeconds > this.resetGapSeconds) {
      this.state.reset();
    }
    const { heads } = this.model.evaluate(tokens, this.state);
    return heads;
  }

  reset(): void {
    this.state.reset();
  }

  getState(): SubconsciousRecurrentState {
    return this.state;
  }

  cloneState(): SubconsciousRecurrentState {
    return this.state.clone();
  }

  serializeState(): SerializedSubconsciousState {
    return this.state.serialize();
  }

  restoreState(serialized: unknown): void {
    this.state = SubconsciousRecurrentState.deserialize(
      serialized,
      this.model.manifest.architecture.n_recurrent_layers,
      this.model.manifest.architecture.d_model,
    );
  }
}

interface CachedSubconsciousBundle {
  manifestPath: string;
  mtimeMs: number;
  model: SubconsciousCoreModel;
}

let cachedSubconsciousBundle: CachedSubconsciousBundle | null = null;

export function resolveDefaultSubconsciousModelDir(): string {
  return path.join(systemPaths.out, 'subconscious-governor', 'active');
}

export function loadSubconsciousCoreFromDir(modelDir?: string): SubconsciousCoreModel {
  const dir = modelDir ?? resolveDefaultSubconsciousModelDir();
  const manifestPath = path.join(dir, 'subconscious_core_v1.manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as SubconsciousCoreManifest;
  const weightsPath = path.join(dir, manifest.weightsFile);
  const buf = fs.readFileSync(weightsPath);

  const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
  if (actualSha !== manifest.weightsSha256) {
    throw new Error(
      `SubconsciousCore weight SHA-256 mismatch: expected ${manifest.weightsSha256}, got ${actualSha}`,
    );
  }
  if (buf.byteLength % 4 !== 0) {
    throw new Error(`SubconsciousCore weight file size (${buf.byteLength}) is not a multiple of 4 bytes`);
  }

  const aligned = new ArrayBuffer(buf.byteLength);
  new Uint8Array(aligned).set(buf);
  const rawFloats = new Float32Array(aligned);
  return new SubconsciousCoreModel(manifest, rawFloats);
}

export function getDefaultSubconsciousCoreModel(overrideDir?: string): SubconsciousCoreModel | null {
  const dir = overrideDir ?? resolveDefaultSubconsciousModelDir();
  const manifestPath = path.join(dir, 'subconscious_core_v1.manifest.json');
  try {
    if (!fs.existsSync(manifestPath)) return null;
    const stat = fs.statSync(manifestPath);
    if (
      cachedSubconsciousBundle
      && cachedSubconsciousBundle.manifestPath === manifestPath
      && cachedSubconsciousBundle.mtimeMs === stat.mtimeMs
    ) {
      return cachedSubconsciousBundle.model;
    }
    const model = loadSubconsciousCoreFromDir(dir);
    cachedSubconsciousBundle = { manifestPath, mtimeMs: stat.mtimeMs, model };
    return model;
  } catch {
    return null;
  }
}
