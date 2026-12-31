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
  GOAL_OBJECTIVE_SCALAR_DIM,
  PERSONA_AFFECT_SCALAR_DIM,
  SCENE_ENTITY_SCALAR_DIM,
  STREAM_MEMORY_SCALAR_DIM,
  type StateTokenSet,
  type SubconsciousHeadsOutput,
} from './types.js';
import {
  SubconsciousRecurrentState,
  type CachedSemBundle,
  type SerializedSubconsciousState,
  type SubconsciousArchitectureSpec,
  type SubconsciousCoreDims,
  type SubconsciousCoreManifest,
  type SubconsciousGoldenStep,
  type SubconsciousRawStepInput,
  type SubconsciousRawStepOutput,
  type SubconsciousScratchBuffers,
  type SubconsciousTensorDescriptor,
  type UnpackedCoreWeights,
} from './neural-kernel-types.js';
import {
  l2NormalizeRow,
  linear1D,
  packStateTokenSetInputs,
} from './neural-kernel-math.js';
import {
  computeCombinedSem,
  getOrComputeSemBundle,
  unpackSubconsciousCoreWeights,
} from './neural-kernel-weights.js';
import { runBackboneFromPreprojected } from './neural-kernel-forward.js';
import {
  decodeSubconsciousHeadsOutput,
  runFactorizedOutputHeads,
} from './neural-kernel-heads.js';

export {
  SubconsciousRecurrentState,
  packStateTokenSetInputs,
  type SerializedSubconsciousState,
  type SubconsciousArchitectureSpec,
  type SubconsciousCoreManifest,
  type SubconsciousGoldenStep,
  type SubconsciousRawStepInput,
  type SubconsciousRawStepOutput,
  type SubconsciousTensorDescriptor,
};

export class SubconsciousCoreModel {
  readonly manifest: SubconsciousCoreManifest;
  private readonly w: UnpackedCoreWeights;
  private readonly dims: SubconsciousCoreDims;
  private readonly buf: SubconsciousScratchBuffers;
  private readonly semWeakCache = new WeakMap<Float32Array, CachedSemBundle>();

  constructor(manifest: SubconsciousCoreManifest, rawFloats: Float32Array) {
    this.manifest = manifest;
    const unpacked = unpackSubconsciousCoreWeights(manifest, rawFloats);
    this.w = unpacked.w;
    this.dims = unpacked.dims;
    this.buf = unpacked.buf;
  }

  createState(): SubconsciousRecurrentState {
    const arch = this.manifest.architecture;
    return new SubconsciousRecurrentState(arch.n_recurrent_layers, arch.d_model);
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
    const hOut = runBackboneFromPreprojected(
      this.manifest.architecture,
      this.w,
      this.dims,
      this.buf,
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
    return runFactorizedOutputHeads(
      this.manifest.architecture,
      this.w,
      this.dims,
      this.buf,
      bodyScalars,
      personaScalars,
      sceneMask,
      goalMask,
      streamMask,
      hOut,
    );
  }

  stepRaw(
    input: SubconsciousRawStepInput,
    state?: SubconsciousRecurrentState | Float32Array | null,
  ): SubconsciousRawStepOutput {
    const arch = this.manifest.architecture;
    const w = this.w;
    const buf = this.buf;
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

    buf.sceneU.fill(0);
    buf.sceneSh.fill(0);
    buf.sceneShU.fill(0);
    buf.sceneSemCombBuf.fill(0);
    for (let s = 0; s < S; s += 1) {
      if (sceneMask[s]! > 0.5) {
        l2NormalizeRow(sceneSem, s * E, buf.sceneU, s * E, E);
        linear1D(w.semShared, sceneSem, s * E, E, buf.sceneSh, s * D, D);
        l2NormalizeRow(buf.sceneSh, s * D, buf.sceneShU, s * D, D);
        computeCombinedSem(arch, buf, sceneSem, s * E, buf.sceneSh, s * D, w.sceneSemFc1, w.sceneSemFc2, buf.sceneSemCombBuf, s * D);
      }
    }

    linear1D(w.semShared, personaSem, 0, E, buf.personaSh, 0, D);
    computeCombinedSem(arch, buf, personaSem, 0, buf.personaSh, 0, w.personaSemFc1, w.personaSemFc2, buf.personaSemCombBuf, 0);

    buf.goalU.fill(0);
    buf.goalSh.fill(0);
    buf.goalShU.fill(0);
    buf.goalSemCombBuf.fill(0);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! > 0.5) {
        l2NormalizeRow(goalSem, g * E, buf.goalU, g * E, E);
        linear1D(w.semShared, goalSem, g * E, E, buf.goalSh, g * D, D);
        l2NormalizeRow(buf.goalSh, g * D, buf.goalShU, g * D, D);
        computeCombinedSem(arch, buf, goalSem, g * E, buf.goalSh, g * D, w.goalSemFc1, w.goalSemFc2, buf.goalSemCombBuf, g * D);
      }
    }

    buf.streamU.fill(0);
    buf.streamSh.fill(0);
    buf.streamShU.fill(0);
    buf.streamSemCombBuf.fill(0);
    for (let m = 0; m < M; m += 1) {
      if (streamMask[m]! > 0.5) {
        l2NormalizeRow(streamSem, m * E, buf.streamU, m * E, E);
        linear1D(w.semShared, streamSem, m * E, E, buf.streamSh, m * D, D);
        l2NormalizeRow(buf.streamSh, m * D, buf.streamShU, m * D, D);
        computeCombinedSem(arch, buf, streamSem, m * E, buf.streamSh, m * D, w.streamSemFc1, w.streamSemFc2, buf.streamSemCombBuf, m * D);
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
    const w = this.w;
    const buf = this.buf;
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
    buf.sceneU.fill(0);
    buf.sceneSh.fill(0);
    buf.sceneShU.fill(0);
    buf.sceneSemCombBuf.fill(0);
    buf.sceneScalScratch.fill(0);
    for (let s = 0; s < nScene; s += 1) {
      const ent = tokens.sceneEntities[s]!;
      const bundle = getOrComputeSemBundle(arch, w, buf, this.semWeakCache, ent.semanticEmbedding, 'scene');
      buf.sceneU.set(bundle.u, s * E);
      buf.sceneSh.set(bundle.sh, s * D);
      buf.sceneShU.set(bundle.shU, s * D);
      buf.sceneSemCombBuf.set(bundle.sceneProj!, s * D);
      buf.sceneScalScratch.set(ent.scalars.subarray(0, SCENE_ENTITY_SCALAR_DIM), s * SCENE_ENTITY_SCALAR_DIM);
      sceneMask[s] = 1;
    }

    buf.bodyScalScratch.set(tokens.bodyAndCompute.scalars.subarray(0, BODY_COMPUTE_SCALAR_DIM), 0);

    const pBundle = getOrComputeSemBundle(arch, w, buf, this.semWeakCache, tokens.personaAffect.semanticEmbedding, 'persona');
    buf.personaSh.set(pBundle.sh, 0);
    buf.personaSemCombBuf.set(pBundle.personaProj!, 0);
    buf.personaScalScratch.set(tokens.personaAffect.scalars.subarray(0, PERSONA_AFFECT_SCALAR_DIM), 0);

    const goalMask = new Float32Array(G);
    buf.goalU.fill(0);
    buf.goalSh.fill(0);
    buf.goalShU.fill(0);
    buf.goalSemCombBuf.fill(0);
    buf.goalScalScratch.fill(0);
    for (let g = 0; g < nGoals; g += 1) {
      const gt = tokens.goalsDesiresObjectives[g]!;
      const bundle = getOrComputeSemBundle(arch, w, buf, this.semWeakCache, gt.semanticEmbedding, 'goal');
      buf.goalU.set(bundle.u, g * E);
      buf.goalSh.set(bundle.sh, g * D);
      buf.goalShU.set(bundle.shU, g * D);
      buf.goalSemCombBuf.set(bundle.goalProj!, g * D);
      buf.goalScalScratch.set(gt.scalars.subarray(0, GOAL_OBJECTIVE_SCALAR_DIM), g * GOAL_OBJECTIVE_SCALAR_DIM);
      goalMask[g] = 1;
    }

    const streamMask = new Float32Array(M);
    buf.streamU.fill(0);
    buf.streamSh.fill(0);
    buf.streamShU.fill(0);
    buf.streamSemCombBuf.fill(0);
    buf.streamScalScratch.fill(0);
    for (let m = 0; m < nStream; m += 1) {
      const st = tokens.streamMemories[m]!;
      const bundle = getOrComputeSemBundle(arch, w, buf, this.semWeakCache, st.semanticEmbedding, 'stream');
      buf.streamU.set(bundle.u, m * E);
      buf.streamSh.set(bundle.sh, m * D);
      buf.streamShU.set(bundle.shU, m * D);
      buf.streamSemCombBuf.set(bundle.streamProj!, m * D);
      buf.streamScalScratch.set(st.scalars.subarray(0, STREAM_MEMORY_SCALAR_DIM), m * STREAM_MEMORY_SCALAR_DIM);
      streamMask[m] = 1;
    }

    const raw = this.forwardCoreFromPreprojected(
      buf.sceneScalScratch,
      sceneMask,
      buf.bodyScalScratch,
      buf.personaScalScratch,
      buf.goalScalScratch,
      goalMask,
      buf.streamScalScratch,
      streamMask,
      recState.data,
    );

    recState.data.set(raw.hOut);

    return decodeSubconsciousHeadsOutput(
      this.manifest,
      tokens,
      raw,
      recState,
      nScene,
      nGoals,
      nStream,
      performance.now() - t0,
    );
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
