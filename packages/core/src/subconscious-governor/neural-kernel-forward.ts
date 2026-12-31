import {
  BODY_COMPUTE_SCALAR_DIM,
  GOAL_OBJECTIVE_SCALAR_DIM,
  PERSONA_AFFECT_SCALAR_DIM,
  SCENE_ENTITY_SCALAR_DIM,
  STREAM_MEMORY_SCALAR_DIM,
} from './types.js';
import {
  type SubconsciousArchitectureSpec,
  type SubconsciousCoreDims,
  type SubconsciousScratchBuffers,
  type UnpackedCoreWeights,
} from './neural-kernel-types.js';
import {
  dotRow,
  expertMlp1D,
  linear1D,
  rmsNormRow,
  sigmoidScalar,
  siluScalar,
  softmax1D,
  softplusScalar,
} from './neural-kernel-math.js';
import { runCrossAttention } from './neural-kernel-weights.js';

export function runBackboneFromPreprojected(
  arch: SubconsciousArchitectureSpec,
  w: UnpackedCoreWeights,
  dims: SubconsciousCoreDims,
  buf: SubconsciousScratchBuffers,
  sceneScalars: Float32Array,
  sceneMask: Float32Array,
  bodyScalars: Float32Array,
  personaScalars: Float32Array,
  goalScalars: Float32Array,
  goalMask: Float32Array,
  streamScalars: Float32Array,
  streamMask: Float32Array,
  hPrev: Float32Array,
): Float32Array {
    const D = arch.d_model;
    const Hs = dims.dScalarHidden;
    const Hh = dims.dHeadHidden;
    const Dp = dims.dPtr;
    const Rssm = dims.dSsmRank;
    const S = arch.max_scene;
    const G = arch.max_goals;
    const M = arch.max_stream;
    const E = arch.sem_dim;
    const ptrScale = 1 / Math.sqrt(Dp);

    buf.simGS.fill(0);
    buf.psimGS.fill(0);
    buf.simSG.fill(0);
    buf.psimSG.fill(0);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) continue;
      for (let s = 0; s < S; s += 1) {
        if (sceneMask[s]! <= 0.5) continue;
        const rawDot = dotRow(buf.goalU, g * E, buf.sceneU, s * E, E);
        const projDot = dotRow(buf.goalShU, g * D, buf.sceneShU, s * D, D);
        buf.simGS[g * S + s] = rawDot;
        buf.psimGS[g * S + s] = projDot;
        buf.simSG[s * G + g] = rawDot;
        buf.psimSG[s * G + g] = projDot;
      }
    }

    buf.simGM.fill(0);
    buf.psimGM.fill(0);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) continue;
      for (let m = 0; m < M; m += 1) {
        if (streamMask[m]! <= 0.5) continue;
        buf.simGM[g * M + m] = dotRow(buf.goalU, g * E, buf.streamU, m * E, E);
        buf.psimGM[g * M + m] = dotRow(buf.goalShU, g * D, buf.streamShU, m * D, D);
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

    buf.goalSimFeats.fill(0);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) continue;
      let maxGS = -2;
      let sumGS = 0;
      let maxObjGS = -2;
      let maxPGS = -2;
      for (let s = 0; s < S; s += 1) {
        const sm = sceneMask[s]!;
        const v = buf.simGS[g * S + s]!;
        const pv = buf.psimGS[g * S + s]!;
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
        const v = buf.simGM[g * M + m]!;
        const pv = buf.psimGM[g * M + m]!;
        const mv = v * mm + (1 - mm) * -2;
        if (mv > maxGM) maxGM = mv;
        sumGM += v * mm;
        const mpv = pv * mm + (1 - mm) * -2;
        if (mpv > maxPGM) maxPGM = mpv;
      }

      const base = g * 8;
      buf.goalSimFeats[base] = sceneSum > 0.5 ? maxGS : 0;
      buf.goalSimFeats[base + 1] = sumGS / (sceneSum + 1e-6);
      buf.goalSimFeats[base + 2] = objSceneSum > 0.5 ? maxObjGS : 0;
      buf.goalSimFeats[base + 3] = streamSum > 0.5 ? maxGM : 0;
      buf.goalSimFeats[base + 4] = sumGM / (streamSum + 1e-6);
      buf.goalSimFeats[base + 5] = sceneSum > 0.5 ? maxPGS : 0;
      buf.goalSimFeats[base + 6] = streamSum > 0.5 ? maxPGM : 0;
      buf.goalSimFeats[base + 7] = goalScalars[g * GOAL_OBJECTIVE_SCALAR_DIM + 13]!;
    }

    buf.sceneSimFeats.fill(0);
    for (let s = 0; s < S; s += 1) {
      if (sceneMask[s]! <= 0.5) continue;
      let maxSG = -2;
      let sumSG = 0;
      let maxPSG = -2;
      for (let g = 0; g < G; g += 1) {
        const gm = goalMask[g]!;
        const v = buf.simSG[s * G + g]!;
        const pv = buf.psimSG[s * G + g]!;
        const mv = v * gm + (1 - gm) * -2;
        if (mv > maxSG) maxSG = mv;
        sumSG += v * gm;
        const mpv = pv * gm + (1 - gm) * -2;
        if (mpv > maxPSG) maxPSG = mpv;
      }
      const base = s * 4;
      buf.sceneSimFeats[base] = goalSum > 0.5 ? maxSG : 0;
      buf.sceneSimFeats[base + 1] = sumSG / (goalSum + 1e-6);
      buf.sceneSimFeats[base + 2] = goalSum > 0.5 ? maxPSG : 0;
      buf.sceneSimFeats[base + 3] = sceneScalars[s * SCENE_ENTITY_SCALAR_DIM]!;
    }

    const gEmb = w.groupEmb;

    buf.sceneTok0.fill(0);
    for (let s = 0; s < S; s += 1) {
      if (sceneMask[s]! <= 0.5) continue;
      linear1D(w.sceneScalFc1, sceneScalars, s * SCENE_ENTITY_SCALAR_DIM, SCENE_ENTITY_SCALAR_DIM, buf.vecA, 0, Hs);
      for (let i = 0; i < Hs; i += 1) buf.vecA[i] = siluScalar(buf.vecA[i]!);
      linear1D(w.sceneScalFc2, buf.vecA, 0, Hs, buf.vecC, 0, D);
      linear1D(w.sceneSimProj, buf.sceneSimFeats, s * 4, 4, buf.vecD, 0, D);
      for (let i = 0; i < D; i += 1) {
        buf.vecA[i] = buf.sceneSemCombBuf[s * D + i]! + buf.vecC[i]! + buf.vecD[i]! + gEmb[i]!;
      }
      rmsNormRow(buf.vecA, 0, w.sceneNormW, buf.sceneTok0, s * D, D);
    }

    linear1D(w.bodyScalFc1, bodyScalars, 0, BODY_COMPUTE_SCALAR_DIM, buf.vecA, 0, Hs);
    for (let i = 0; i < Hs; i += 1) buf.vecA[i] = siluScalar(buf.vecA[i]!);
    linear1D(w.bodyScalFc2, buf.vecA, 0, Hs, buf.vecB, 0, D);
    for (let i = 0; i < D; i += 1) buf.vecB[i] += gEmb[D + i]!;
    rmsNormRow(buf.vecB, 0, w.bodyNormW, buf.bodyTok0, 0, D);

    linear1D(w.personaScalFc1, personaScalars, 0, PERSONA_AFFECT_SCALAR_DIM, buf.vecA, 0, Hs);
    for (let i = 0; i < Hs; i += 1) buf.vecA[i] = siluScalar(buf.vecA[i]!);
    linear1D(w.personaScalFc2, buf.vecA, 0, Hs, buf.vecC, 0, D);
    for (let i = 0; i < D; i += 1) {
      buf.vecA[i] = buf.personaSemCombBuf[i]! + buf.vecC[i]! + gEmb[2 * D + i]!;
    }
    rmsNormRow(buf.vecA, 0, w.personaNormW, buf.personaTok0, 0, D);

    buf.goalTok0.fill(0);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) continue;
      linear1D(w.goalScalFc1, goalScalars, g * GOAL_OBJECTIVE_SCALAR_DIM, GOAL_OBJECTIVE_SCALAR_DIM, buf.vecA, 0, Hs);
      for (let i = 0; i < Hs; i += 1) buf.vecA[i] = siluScalar(buf.vecA[i]!);
      linear1D(w.goalScalFc2, buf.vecA, 0, Hs, buf.vecC, 0, D);
      linear1D(w.goalSimProj, buf.goalSimFeats, g * 8, 8, buf.vecD, 0, D);
      for (let i = 0; i < D; i += 1) {
        buf.vecA[i] = buf.goalSemCombBuf[g * D + i]! + buf.vecC[i]! + buf.vecD[i]! + gEmb[3 * D + i]!;
      }
      rmsNormRow(buf.vecA, 0, w.goalNormW, buf.goalTok0, g * D, D);
    }

    buf.streamTok0.fill(0);
    for (let m = 0; m < M; m += 1) {
      if (streamMask[m]! <= 0.5) continue;
      linear1D(w.streamScalFc1, streamScalars, m * STREAM_MEMORY_SCALAR_DIM, STREAM_MEMORY_SCALAR_DIM, buf.vecA, 0, Hs);
      for (let i = 0; i < Hs; i += 1) buf.vecA[i] = siluScalar(buf.vecA[i]!);
      linear1D(w.streamScalFc2, buf.vecA, 0, Hs, buf.vecC, 0, D);
      for (let i = 0; i < D; i += 1) {
        buf.vecA[i] = buf.streamSemCombBuf[m * D + i]! + buf.vecC[i]! + gEmb[4 * D + i]!;
      }
      rmsNormRow(buf.vecA, 0, w.streamNormW, buf.streamTok0, m * D, D);
    }

    // Layer 1 Cross-Attention
    const kLenGoal = 2 + S + M;
    buf.kvBuf.set(buf.personaTok0, 0);
    buf.kvBuf.set(buf.bodyTok0, D);
    buf.kvBuf.set(buf.sceneTok0, 2 * D);
    buf.kvBuf.set(buf.streamTok0, (2 + S) * D);
    buf.kvMaskBuf[0] = 1;
    buf.kvMaskBuf[1] = 1;
    buf.kvMaskBuf.set(sceneMask, 2);
    buf.kvMaskBuf.set(streamMask, 2 + S);

    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) continue;
      const rowOff = g * kLenGoal;
      buf.simBiasBuf[rowOff] = 0;
      buf.simBiasBuf[rowOff + 1] = 0;
      for (let s = 0; s < S; s += 1) buf.simBiasBuf[rowOff + 2 + s] = buf.simGS[g * S + s]!;
      for (let m = 0; m < M; m += 1) buf.simBiasBuf[rowOff + 2 + S + m] = buf.simGM[g * M + m]!;
    }
    runCrossAttention(arch, dims, buf, 
      w.goalCrossAttn,
      buf.goalTok0,
      G,
      goalMask,
      buf.kvBuf,
      kLenGoal,
      buf.kvMaskBuf,
      buf.simBiasBuf,
      buf.goalTok1,
    );

    const kLenScene = 2 + G;
    buf.kvBuf.set(buf.personaTok0, 0);
    buf.kvBuf.set(buf.bodyTok0, D);
    buf.kvBuf.set(buf.goalTok0, 2 * D);
    buf.kvMaskBuf[0] = 1;
    buf.kvMaskBuf[1] = 1;
    buf.kvMaskBuf.set(goalMask, 2);

    for (let s = 0; s < S; s += 1) {
      if (sceneMask[s]! <= 0.5) continue;
      const rowOff = s * kLenScene;
      buf.simBiasBuf[rowOff] = 0;
      buf.simBiasBuf[rowOff + 1] = 0;
      for (let g = 0; g < G; g += 1) buf.simBiasBuf[rowOff + 2 + g] = buf.simSG[s * G + g]!;
    }
    runCrossAttention(arch, dims, buf, 
      w.sceneCrossAttn,
      buf.sceneTok0,
      S,
      sceneMask,
      buf.kvBuf,
      kLenScene,
      buf.kvMaskBuf,
      buf.simBiasBuf,
      buf.sceneTok1,
    );

    // Layer 2 Summary Pooling
    const kLenAll = 2 + S + G + M;
    buf.kvBuf.set(buf.bodyTok0, 0);
    buf.kvBuf.set(buf.personaTok0, D);
    buf.kvBuf.set(buf.sceneTok1, 2 * D);
    buf.kvBuf.set(buf.goalTok1, (2 + S) * D);
    buf.kvBuf.set(buf.streamTok0, (2 + S + G) * D);
    buf.kvMaskBuf[0] = 1;
    buf.kvMaskBuf[1] = 1;
    buf.kvMaskBuf.set(sceneMask, 2);
    buf.kvMaskBuf.set(goalMask, 2 + S);
    buf.kvMaskBuf.set(streamMask, 2 + S + G);

    runCrossAttention(arch, dims, buf, 
      w.summaryPoolAttn,
      w.summaryQueries,
      arch.n_summary_queries,
      null,
      buf.kvBuf,
      kLenAll,
      buf.kvMaskBuf,
      null,
      buf.summarySlots,
    );

    const flatDim = arch.n_summary_queries * D;
    linear1D(w.fusionFc1, buf.summarySlots, 0, flatDim, buf.vecA, 0, Hh);
    for (let i = 0; i < Hh; i += 1) buf.vecA[i] = siluScalar(buf.vecA[i]!);
    linear1D(w.fusionFc2, buf.vecA, 0, Hh, buf.vecB, 0, D);
    rmsNormRow(buf.vecB, 0, w.fusionNormW, buf.x0Buf, 0, D);

    // 4 Selective State-Space + Top-2 Sparse MoE Blocks
    const dtS = Math.max(0, Math.min(1, bodyScalars[29]!)) * 2.0;
    const dtFactor = 0.2 + dtS;
    const hOut = new Float32Array(arch.n_recurrent_layers * D);
    buf.xCur.set(buf.x0Buf);

    for (let l = 0; l < arch.n_recurrent_layers; l += 1) {
      const blk = w.recurrentBlocks[l]!;
      const hOff = l * D;

      rmsNormRow(buf.xCur, 0, blk.ssmNormW, buf.vecA, 0, D);
      linear1D(blk.dtIn, buf.vecA, 0, D, buf.vecB, 0, Rssm);
      linear1D(blk.dtOut, buf.vecB, 0, Rssm, buf.fusedSsmOut, 0, D);
      linear1D(blk.bIn, buf.vecA, 0, D, buf.vecB, 0, Rssm);
      linear1D(blk.bOut, buf.vecB, 0, Rssm, buf.fusedSsmOut, D, D);
      linear1D(
        { w: blk.fusedUxCW, b: blk.fusedUxCB },
        buf.vecA,
        0,
        D,
        buf.fusedSsmOut,
        2 * D,
        2 * D,
      );
      linear1D(blk.wUH1, hPrev, hOff, D, buf.vecB, 0, Rssm);
      linear1D(blk.wUH2, buf.vecB, 0, Rssm, buf.ctxBuf, 0, D);

      for (let i = 0; i < D; i += 1) {
        const dtStep = softplusScalar(buf.fusedSsmOut[i]!) * dtFactor;
        const prod = Math.max(0, Math.min(20, dtStep * blk.expClampLogA[i]!));
        const alpha = Math.exp(-prod);
        const beta = sigmoidScalar(buf.fusedSsmOut[D + i]!);
        const u = Math.tanh(buf.fusedSsmOut[2 * D + i]! + buf.ctxBuf[i]!);
        const hNextI = alpha * hPrev[hOff + i]! + (1 - alpha) * beta * u;
        hOut[hOff + i] = hNextI;
        buf.vecB[i] = hNextI * siluScalar(buf.fusedSsmOut[3 * D + i]!);
      }

      linear1D(blk.wOut, buf.vecB, 0, D, buf.vecC, 0, D);
      for (let i = 0; i < D; i += 1) {
        buf.vecD[i] = buf.xCur[i]! + buf.vecC[i]!;
      }

      rmsNormRow(buf.vecD, 0, blk.moeNormW, buf.vecA, 0, D);
      expertMlp1D(blk.sharedExpert, buf.vecA, 0, D, buf.mlpScratch, buf.vecB, 0);

      linear1D(blk.router, buf.vecA, 0, D, buf.routerLogits, 0, arch.n_experts);
      softmax1D(buf.routerLogits, arch.n_experts, buf.routerProbs);

      let idx0 = -1;
      let idx1 = -1;
      let val0 = -1;
      let val1 = -1;
      for (let e = 0; e < arch.n_experts; e += 1) {
        const pv = buf.routerProbs[e]!;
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

      expertMlp1D(blk.experts[idx0]!, buf.vecA, 0, D, buf.mlpScratch, buf.vecC, 0);
      expertMlp1D(blk.experts[idx1]!, buf.vecA, 0, D, buf.mlpScratch, buf.ctxBuf, 0);

      for (let i = 0; i < D; i += 1) {
        buf.xCur[i] = buf.vecD[i]! + buf.vecB[i]! + w0 * buf.vecC[i]! + w1 * buf.ctxBuf[i]!;
      }
    }

    linear1D(w.skipProj, buf.x0Buf, 0, D, buf.vecA, 0, D);
    for (let i = 0; i < D; i += 1) buf.vecA[i] += buf.xCur[i]!;
    rmsNormRow(buf.vecA, 0, w.finalNormW, buf.zTBuf, 0, D);

  return hOut;
}
