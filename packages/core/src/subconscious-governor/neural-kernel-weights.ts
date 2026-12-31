import {
  BODY_COMPUTE_SCALAR_DIM,
  PERSONA_AFFECT_SCALAR_DIM,
  SCENE_ENTITY_SCALAR_DIM,
  GOAL_OBJECTIVE_SCALAR_DIM,
  STREAM_MEMORY_SCALAR_DIM,
  SUBCONSCIOUS_CONTRACT_VERSION,
} from './types.js';
import {
  type CachedSemBundle,
  type CrossAttnWeights,
  type ExpertMLPWeights,
  type LinearWeights,
  type RecurrentMoEBlockWeights,
  type SubconsciousArchitectureSpec,
  type SubconsciousCoreDims,
  type SubconsciousCoreManifest,
  type SubconsciousScratchBuffers,
  type UnpackedCoreWeights,
} from './neural-kernel-types.js';
import {
  expertMlp1D,
  l2NormalizeRow,
  linear1D,
  rmsNormRow,
  siluScalar,
} from './neural-kernel-math.js';

export function unpackSubconsciousCoreWeights(
  manifest: SubconsciousCoreManifest,
  rawFloats: Float32Array,
): {
  w: UnpackedCoreWeights;
  dims: SubconsciousCoreDims;
  buf: SubconsciousScratchBuffers;
} {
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
    const nKvHeads = arch.n_kv_heads ?? 2;
    const headDim = arch.head_dim ?? 32;
    const dPtr = arch.d_ptr ?? 64;
    const dHeadHidden = arch.d_head_hidden ?? 128;
    const dExpertFf = arch.d_expert_ff;
    const dSharedFf = arch.d_shared_ff ?? 96;
    const dAttnFf = arch.d_attn_ff;
    const dScalarHidden = arch.d_scalar_hidden ?? 96;
    const dSsmRank = arch.d_ssm_rank ?? 64;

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

    
    const w: UnpackedCoreWeights = {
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

    const sceneU = new Float32Array(S * E);
    const goalU = new Float32Array(G * E);
    const streamU = new Float32Array(M * E);
    const simGS = new Float32Array(G * S);
    const simGM = new Float32Array(G * M);
    const simSG = new Float32Array(S * G);
    const sceneSh = new Float32Array(S * D);
    const personaSh = new Float32Array(D);
    const goalSh = new Float32Array(G * D);
    const streamSh = new Float32Array(M * D);
    const sceneShU = new Float32Array(S * D);
    const goalShU = new Float32Array(G * D);
    const streamShU = new Float32Array(M * D);
    const sceneSemCombBuf = new Float32Array(S * D);
    const personaSemCombBuf = new Float32Array(D);
    const goalSemCombBuf = new Float32Array(G * D);
    const streamSemCombBuf = new Float32Array(M * D);
    const psimGS = new Float32Array(G * S);
    const psimGM = new Float32Array(G * M);
    const psimSG = new Float32Array(S * G);
    const goalSimFeats = new Float32Array(G * 8);
    const sceneSimFeats = new Float32Array(S * 4);

    const sceneScalScratch = new Float32Array(S * SCENE_ENTITY_SCALAR_DIM);
    const bodyScalScratch = new Float32Array(BODY_COMPUTE_SCALAR_DIM);
    const personaScalScratch = new Float32Array(PERSONA_AFFECT_SCALAR_DIM);
    const goalScalScratch = new Float32Array(G * GOAL_OBJECTIVE_SCALAR_DIM);
    const streamScalScratch = new Float32Array(M * STREAM_MEMORY_SCALAR_DIM);

    const sceneTok0 = new Float32Array(S * D);
    const bodyTok0 = new Float32Array(D);
    const personaTok0 = new Float32Array(D);
    const goalTok0 = new Float32Array(G * D);
    const streamTok0 = new Float32Array(M * D);
    const goalTok1 = new Float32Array(G * D);
    const sceneTok1 = new Float32Array(S * D);
    const summarySlots = new Float32Array(arch.n_summary_queries * D);

    const kvBuf = new Float32Array(maxKV * D);
    const kvMaskBuf = new Float32Array(maxKV);
    const activeKIdx = new Int32Array(maxKV);
    const simBiasBuf = new Float32Array(maxQ * maxKV);
    const qNormBuf = new Float32Array(maxQ * D);
    const kvNormBuf = new Float32Array(maxKV * D);
    const qProjBuf = new Float32Array(maxQ * D);
    const kProjBuf = new Float32Array(maxKV * D);
    const vProjBuf = new Float32Array(maxKV * D);
    const attnScores = new Float32Array(maxKV);
    const attnProbs = new Float32Array(maxKV);
    const ctxBuf = new Float32Array(D);
    const mlpScratch = new Float32Array(maxFF);
    const fusedSsmOut = new Float32Array(4 * D);
    const routerLogits = new Float32Array(arch.n_experts);
    const routerProbs = new Float32Array(arch.n_experts);

    const vecA = new Float32Array(D * 2);
    const vecB = new Float32Array(D * 2);
    const vecC = new Float32Array(D * 2);
    const vecD = new Float32Array(D * 2);
    const x0Buf = new Float32Array(D);
    const xCur = new Float32Array(D);
    const zTBuf = new Float32Array(D);
    const concatBuf = new Float32Array(D * 6 + BODY_COMPUTE_SCALAR_DIM + PERSONA_AFFECT_SCALAR_DIM + 16);
    const semMlpScratch = new Float32Array(2048);
    const tmp1 = new Float32Array(1);

  const dims: SubconsciousCoreDims = {
    nKvHeads,
    headDim,
    dPtr,
    dHeadHidden,
    dScalarHidden,
    dSsmRank,
  };

  const buf: SubconsciousScratchBuffers = {
    sceneU,
    goalU,
    streamU,
    simGS,
    simGM,
    simSG,
    sceneSh,
    personaSh,
    goalSh,
    streamSh,
    sceneShU,
    goalShU,
    streamShU,
    sceneSemCombBuf,
    personaSemCombBuf,
    goalSemCombBuf,
    streamSemCombBuf,
    psimGS,
    psimGM,
    psimSG,
    goalSimFeats,
    sceneSimFeats,
    sceneScalScratch,
    bodyScalScratch,
    personaScalScratch,
    goalScalScratch,
    streamScalScratch,
    sceneTok0,
    bodyTok0,
    personaTok0,
    goalTok0,
    streamTok0,
    goalTok1,
    sceneTok1,
    summarySlots,
    kvBuf,
    kvMaskBuf,
    activeKIdx,
    simBiasBuf,
    qNormBuf,
    kvNormBuf,
    qProjBuf,
    kProjBuf,
    vProjBuf,
    attnScores,
    attnProbs,
    ctxBuf,
    mlpScratch,
    fusedSsmOut,
    routerLogits,
    routerProbs,
    vecA,
    vecB,
    vecC,
    vecD,
    x0Buf,
    xCur,
    zTBuf,
    concatBuf,
    semMlpScratch,
    tmp1,
  };

  return { w, dims, buf };
}

export function computeCombinedSem(
  arch: SubconsciousArchitectureSpec,
  buf: SubconsciousScratchBuffers,
    emb: Float32Array,
    embOff: number,
    shVec: Float32Array,
    shOff: number,
    fc1: LinearWeights,
    fc2: LinearWeights,
    out: Float32Array,
    outOff: number,
  ): void {
    const D = arch.d_model;
    const E = arch.sem_dim;
    const dSemH = fc1.b!.length;
    linear1D(fc1, emb, embOff, E, buf.semMlpScratch, 0, dSemH);
    for (let i = 0; i < dSemH; i += 1) {
      buf.semMlpScratch[i] = siluScalar(buf.semMlpScratch[i]!);
    }
    linear1D(fc2, buf.semMlpScratch, 0, dSemH, out, outOff, D);
    for (let i = 0; i < D; i += 1) {
      out[outOff + i] += shVec[shOff + i]!;
    }
  }

export function getOrComputeSemBundle(
  arch: SubconsciousArchitectureSpec,
  w: UnpackedCoreWeights,
  buf: SubconsciousScratchBuffers,
  semWeakCache: WeakMap<Float32Array, CachedSemBundle>,
    emb: Float32Array,
    group: 'scene' | 'persona' | 'goal' | 'stream',
  ): CachedSemBundle {
    const D = arch.d_model;
    const E = arch.sem_dim;
    let entry = semWeakCache.get(emb);
    if (!entry) {
      const u = new Float32Array(E);
      const sh = new Float32Array(D);
      const shU = new Float32Array(D);
      l2NormalizeRow(emb, 0, u, 0, E);
      linear1D(w.semShared, emb, 0, E, sh, 0, D);
      l2NormalizeRow(sh, 0, shU, 0, D);
      entry = { u, sh, shU };
      semWeakCache.set(emb, entry);
    }
    if (group === 'scene' && !entry.sceneProj) {
      const p = new Float32Array(D);
      computeCombinedSem(arch, buf, emb, 0, entry.sh, 0, w.sceneSemFc1, w.sceneSemFc2, p, 0);
      entry.sceneProj = p;
    } else if (group === 'persona' && !entry.personaProj) {
      const p = new Float32Array(D);
      computeCombinedSem(arch, buf, emb, 0, entry.sh, 0, w.personaSemFc1, w.personaSemFc2, p, 0);
      entry.personaProj = p;
    } else if (group === 'goal' && !entry.goalProj) {
      const p = new Float32Array(D);
      computeCombinedSem(arch, buf, emb, 0, entry.sh, 0, w.goalSemFc1, w.goalSemFc2, p, 0);
      entry.goalProj = p;
    } else if (group === 'stream' && !entry.streamProj) {
      const p = new Float32Array(D);
      computeCombinedSem(arch, buf, emb, 0, entry.sh, 0, w.streamSemFc1, w.streamSemFc2, p, 0);
      entry.streamProj = p;
    }
    return entry;
  }

export function runCrossAttention(
  arch: SubconsciousArchitectureSpec,
  dims: SubconsciousCoreDims,
  buf: SubconsciousScratchBuffers,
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
    const D = arch.d_model;
    const H = arch.n_heads;
    const nKv = dims.nKvHeads;
    const kvRepeat = H / nKv;
    const headDim = dims.headDim;
    const qDim = H * headDim;
    const kvDim = nKv * headDim;
    const scale = 1 / Math.sqrt(headDim);

    let activeKCount = 0;
    for (let k = 0; k < kLen; k += 1) {
      if (kvMask[k]! > 0.5) {
        buf.activeKIdx[activeKCount] = k;
        activeKCount += 1;
        rmsNormRow(kvIn, k * D, block.kvNormW, buf.kvNormBuf, k * D, D);
        linear1D(block.kProj, buf.kvNormBuf, k * D, D, buf.kProjBuf, k * kvDim, kvDim);
        linear1D(block.vProj, buf.kvNormBuf, k * D, D, buf.vProjBuf, k * kvDim, kvDim);
      }
    }

    for (let q = 0; q < qLen; q += 1) {
      if (qMask && qMask[q]! <= 0.5) {
        out.fill(0, q * D, (q + 1) * D);
        continue;
      }
      const qOff = q * D;
      const qProjOff = q * qDim;
      rmsNormRow(qIn, qOff, block.qNormW, buf.qNormBuf, qOff, D);
      linear1D(block.qProj, buf.qNormBuf, qOff, D, buf.qProjBuf, qProjOff, qDim);

      buf.ctxBuf.fill(0, 0, qDim);
      for (let h = 0; h < H; h += 1) {
        const hOff = h * headDim;
        const kvH = Math.floor(h / kvRepeat);
        const kvHOff = kvH * headDim;
        const simW = block.simScale ? block.simScale[h]! : 0;
        const qBase = qProjOff + hOff;

        let mx = -Infinity;
        for (let a = 0; a < activeKCount; a += 1) {
          const k = buf.activeKIdx[a]!;
          const kBase = k * kvDim + kvHOff;
          let d = 0;
          for (let c = 0; c < headDim; c += 1) {
            d += buf.qProjBuf[qBase + c]! * buf.kProjBuf[kBase + c]!;
          }
          let sc = d * scale;
          if (pairSim && block.simScale) {
            sc += simW * pairSim[q * kLen + k]!;
          }
          buf.attnScores[a] = sc;
          if (sc > mx) mx = sc;
        }

        let denom = 0;
        for (let a = 0; a < activeKCount; a += 1) {
          const e = Math.exp(buf.attnScores[a]! - mx);
          buf.attnProbs[a] = e;
          denom += e;
        }
        const inv = denom > 0 ? 1 / denom : 0;

        for (let a = 0; a < activeKCount; a += 1) {
          const p = buf.attnProbs[a]! * inv;
          const k = buf.activeKIdx[a]!;
          const vBase = k * kvDim + kvHOff;
          for (let c = 0; c < headDim; c += 1) {
            buf.ctxBuf[hOff + c] += p * buf.vProjBuf[vBase + c]!;
          }
        }
      }

      linear1D(block.oProj, buf.ctxBuf, 0, qDim, buf.vecA, 0, D);
      if (block.ffn && block.ffnNormW) {
        for (let c = 0; c < D; c += 1) {
          buf.vecB[c] = qIn[qOff + c]! + buf.vecA[c]!;
        }
        rmsNormRow(buf.vecB, 0, block.ffnNormW, buf.vecA, 0, D);
        expertMlp1D(block.ffn, buf.vecA, 0, D, buf.mlpScratch, buf.vecC, 0);
        for (let c = 0; c < D; c += 1) {
          out[qOff + c] = buf.vecB[c]! + buf.vecC[c]!;
        }
      } else {
        for (let c = 0; c < D; c += 1) {
          out[qOff + c] = qIn[qOff + c]! + buf.vecA[c]!;
        }
      }
    }
  }
