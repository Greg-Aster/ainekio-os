import {
  BODY_COMPUTE_SCALAR_DIM,
  GOAL_OBJECTIVE_SCALAR_DIM,
  MAX_GOAL_DESIRE_OBJECTIVES,
  MAX_SCENE_ENTITIES,
  MAX_STREAM_MEMORY_TOKENS,
  PERSONA_AFFECT_SCALAR_DIM,
  SCENE_ENTITY_SCALAR_DIM,
  SEMANTIC_EMBED_DIM,
  STREAM_MEMORY_SCALAR_DIM,
  type StateTokenSet,
} from './types.js';
import {
  RMS_NORM_EPS,
  type ExpertMLPWeights,
  type LinearWeights,
  type SubconsciousRawStepInput,
} from './neural-kernel-types.js';

export function sigmoidScalar(x: number): number {
  const c = x < -40 ? -40 : x > 40 ? 40 : x;
  return 1 / (1 + Math.exp(-c));
}

export function siluScalar(x: number): number {
  const c = x < -40 ? -40 : x > 40 ? 40 : x;
  return x / (1 + Math.exp(-c));
}

export function softplusScalar(x: number): number {
  if (x > 20) return x;
  const c = x < -40 ? -40 : x;
  return Math.log1p(Math.exp(c));
}

/**
 * 4-Row Instruction-Level-Parallel Register-Blocked MatVec (`1.5x` faster in V8 TurboFan!).
 */
export function linear1D(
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

export function expertMlp1D(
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

export function rmsNormRow(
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

export function l2NormalizeRow(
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

export function dotRow(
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

export function softmax1D(inp: Float32Array, len: number, out: Float32Array): void {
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

export function argmaxFirstN(vec: Float32Array, count: number): number {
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

