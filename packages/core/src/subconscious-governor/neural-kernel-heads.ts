import {
  BODY_COMPUTE_SCALAR_DIM,
  CANONICAL_AUTONOMY_OPERATIONS,
  CORTEX_ESCALATION_ACTIONS,
  DRIVE_CHANNELS,
  FAST_SOCIAL_SPEECH_ACTS,
  OBJECTIVE_MODULATION_ACTIONS,
  PERSONA_AFFECT_SCALAR_DIM,
  REFLEX_FACE_EXPRESSIONS,
  SUBCONSCIOUS_CONTRACT_VERSION,
  type CanonicalAutonomyOperationId,
  type CortexEscalationOutput,
  type DriveChannelId,
  type DriveSalienceOutput,
  type HomeostaticAffectState,
  type MemoryDesireResonanceOutput,
  type ObjectiveModulationOutput,
  type ParallelReflexSocialOutput,
  type StateTokenSet,
  type SubconsciousHeadsOutput,
} from './types.js';
import {
  ESCALATION_OP_MAP,
  PTR_MASK_NEG_VALUE,
  type SubconsciousArchitectureSpec,
  type SubconsciousCoreDims,
  type SubconsciousCoreManifest,
  type SubconsciousRawStepOutput,
  type SubconsciousRecurrentState,
  type SubconsciousScratchBuffers,
  type UnpackedCoreWeights,
} from './neural-kernel-types.js';
import {
  argmaxFirstN,
  dotRow,
  linear1D,
  sigmoidScalar,
  siluScalar,
  softmax1D,
} from './neural-kernel-math.js';

export function runFactorizedOutputHeads(
  arch: SubconsciousArchitectureSpec,
  w: UnpackedCoreWeights,
  dims: SubconsciousCoreDims,
  buf: SubconsciousScratchBuffers,
  bodyScalars: Float32Array,
  personaScalars: Float32Array,
  sceneMask: Float32Array,
  goalMask: Float32Array,
  streamMask: Float32Array,
  hOut: Float32Array,
): SubconsciousRawStepOutput {
  const D = arch.d_model;
  const Hh = dims.dHeadHidden;
  const Dp = dims.dPtr;
  const S = arch.max_scene;
  const G = arch.max_goals;
  const M = arch.max_stream;
  const ptrScale = 1 / Math.sqrt(Dp);


    const bodyFocus = buf.summarySlots.subarray(0, D);
    const socialFocus = buf.summarySlots.subarray(D, 2 * D);
    const goalFocus = buf.summarySlots.subarray(2 * D, 3 * D);
    const memoryFocus = buf.summarySlots.subarray(3 * D, 4 * D);
    const halfHh = Hh / 2;

    // Head 1: DriveSalienceHead
    buf.concatBuf.set(buf.zTBuf, 0);
    buf.concatBuf.set(bodyFocus, D);
    linear1D(w.driveFc1, buf.concatBuf, 0, 2 * D, buf.vecA, 0, Hh);
    for (let i = 0; i < Hh; i += 1) buf.vecA[i] = siluScalar(buf.vecA[i]!);
    const driveLogits = new Float32Array(DRIVE_CHANNELS.length);
    const opLogits = new Float32Array(CANONICAL_AUTONOMY_OPERATIONS.length);
    linear1D(w.driveFc2, buf.vecA, 0, Hh, driveLogits, 0, driveLogits.length);
    linear1D(w.opFc2, buf.vecA, 0, Hh, opLogits, 0, opLogits.length);

    // Head 2: ParallelReflexSocialHead
    buf.concatBuf.set(buf.zTBuf, 0);
    buf.concatBuf.set(socialFocus, D);
    buf.concatBuf.set(bodyScalars, 2 * D);
    buf.concatBuf.set(personaScalars, 2 * D + BODY_COMPUTE_SCALAR_DIM);
    linear1D(
      w.socialFc1,
      buf.concatBuf,
      0,
      2 * D + BODY_COMPUTE_SCALAR_DIM + PERSONA_AFFECT_SCALAR_DIM,
      buf.vecA,
      0,
      Hh,
    );
    for (let i = 0; i < Hh; i += 1) buf.vecA[i] = siluScalar(buf.vecA[i]!);

    const faceLogits = new Float32Array(REFLEX_FACE_EXPRESSIONS.length);
    const speechLogits = new Float32Array(FAST_SOCIAL_SPEECH_ACTS.length);
    linear1D(w.faceFc, buf.vecA, 0, Hh, faceLogits, 0, faceLogits.length);
    linear1D(w.speechFc, buf.vecA, 0, Hh, speechLogits, 0, speechLogits.length);

    linear1D(w.qSocial, buf.vecA, 0, Hh, buf.vecB, 0, Dp);
    const entityPointerLogits = new Float32Array(S);
    for (let s = 0; s < S; s += 1) {
      if (sceneMask[s]! <= 0.5) {
        entityPointerLogits[s] = PTR_MASK_NEG_VALUE;
      } else {
        linear1D(w.kSocial, buf.sceneTok1, s * D, D, buf.vecC, 0, Dp);
        linear1D(w.socialEntBias, buf.sceneTok1, s * D, D, buf.tmp1, 0, 1);
        entityPointerLogits[s] =
          20.0 * Math.tanh((dotRow(buf.vecB, 0, buf.vecC, 0, Dp) * ptrScale + buf.tmp1[0]!) * 0.05);
      }
    }

    softmax1D(entityPointerLogits, S, buf.attnProbs);
    buf.ctxBuf.fill(0);
    for (let s = 0; s < S; s += 1) {
      const p = buf.attnProbs[s]! * sceneMask[s]!;
      if (p === 0) continue;
      for (let i = 0; i < D; i += 1) {
        buf.ctxBuf[i] += p * buf.sceneTok1[s * D + i]!;
      }
    }
    buf.concatBuf.set(buf.vecA.subarray(0, Hh), 0);
    buf.concatBuf.set(buf.ctxBuf, Hh);
    linear1D(w.motionFc1, buf.concatBuf, 0, Hh + D, buf.vecB, 0, halfHh);
    for (let i = 0; i < halfHh; i += 1) buf.vecB[i] = siluScalar(buf.vecB[i]!);
    const motionMod = new Float32Array(3);
    linear1D(w.motionFc2, buf.vecB, 0, halfHh, motionMod, 0, 3);
    motionMod[0] = 0.2 + 0.8 * sigmoidScalar(motionMod[0]!);
    motionMod[1] = 45.0 * Math.tanh(motionMod[1]!);

    // Head 4: MemoryDesireResonanceHead
    buf.concatBuf.set(buf.zTBuf, 0);
    buf.concatBuf.set(memoryFocus, D);
    linear1D(w.desireCueCtx, buf.concatBuf, 0, 2 * D, buf.vecD, 0, halfHh);

    const desireCueLogits = new Float32Array(G);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) {
        desireCueLogits[g] = PTR_MASK_NEG_VALUE;
      } else {
        buf.concatBuf.set(buf.goalTok1.subarray(g * D, (g + 1) * D), 0);
        buf.concatBuf.set(buf.goalSimFeats.subarray(g * 8, (g + 1) * 8), D);
        linear1D(w.desireCueGoal, buf.concatBuf, 0, D + 8, buf.vecB, 0, halfHh);
        for (let i = 0; i < halfHh; i += 1) {
          buf.vecB[i] = siluScalar(buf.vecB[i]! + buf.vecD[i]!);
        }
        linear1D(w.desireCueOut, buf.vecB, 0, halfHh, buf.tmp1, 0, 1);
        desireCueLogits[g] = 20.0 * Math.tanh(buf.tmp1[0]! * 0.05);
      }
    }

    buf.concatBuf.set(buf.zTBuf, 0);
    buf.concatBuf.set(memoryFocus, D);
    buf.concatBuf.set(socialFocus, 2 * D);
    linear1D(w.affectFc1, buf.concatBuf, 0, 3 * D, buf.vecA, 0, halfHh);
    for (let i = 0; i < halfHh; i += 1) buf.vecA[i] = siluScalar(buf.vecA[i]!);
    const affectDelta = new Float32Array(6);
    linear1D(w.affectFc2, buf.vecA, 0, halfHh, affectDelta, 0, 6);
    for (let i = 0; i < 6; i += 1) {
      affectDelta[i] = 0.25 * Math.tanh(affectDelta[i]!);
    }

    // Head 3: ObjectiveModulationHead
    buf.concatBuf.set(buf.zTBuf, 0);
    buf.concatBuf.set(goalFocus, D);
    buf.concatBuf.set(socialFocus, 2 * D);
    buf.concatBuf.set(bodyScalars, 3 * D);
    buf.concatBuf.set(personaScalars, 3 * D + BODY_COMPUTE_SCALAR_DIM);
    linear1D(
      w.objFc1,
      buf.concatBuf,
      0,
      3 * D + BODY_COMPUTE_SCALAR_DIM + PERSONA_AFFECT_SCALAR_DIM,
      buf.vecA,
      0,
      Hh,
    );
    for (let i = 0; i < Hh; i += 1) buf.vecA[i] = siluScalar(buf.vecA[i]!);

    const objActionLogits = new Float32Array(OBJECTIVE_MODULATION_ACTIONS.length);
    linear1D(w.objActionFc, buf.vecA, 0, Hh, objActionLogits, 0, objActionLogits.length);

    linear1D(w.qObjProj, buf.vecA, 0, Hh, buf.vecB, 0, Dp);
    const objPointerLogits = new Float32Array(G);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) {
        objPointerLogits[g] = PTR_MASK_NEG_VALUE;
      } else {
        linear1D(w.kObjProj, buf.goalTok1, g * D, D, buf.vecC, 0, Dp);
        linear1D(w.objSlotBias, buf.goalTok1, g * D, D, buf.tmp1, 0, 1);
        objPointerLogits[g] =
          20.0 * Math.tanh((dotRow(buf.vecB, 0, buf.vecC, 0, Dp) * ptrScale + buf.tmp1[0]!) * 0.05);
      }
    }

    linear1D(w.qCueProj, buf.vecA, 0, Hh, buf.vecB, 0, Dp);
    const cueEntityPointerLogits = new Float32Array(S);
    for (let s = 0; s < S; s += 1) {
      if (sceneMask[s]! <= 0.5) {
        cueEntityPointerLogits[s] = PTR_MASK_NEG_VALUE;
      } else {
        linear1D(w.kCueProj, buf.sceneTok1, s * D, D, buf.vecC, 0, Dp);
        linear1D(w.cueSlotBias, buf.sceneTok1, s * D, D, buf.tmp1, 0, 1);
        cueEntityPointerLogits[s] =
          20.0 * Math.tanh((dotRow(buf.vecB, 0, buf.vecC, 0, Dp) * ptrScale + buf.tmp1[0]!) * 0.05);
      }
    }

    // Head 5: CortexEscalationHead
    let maxCueProb = 0;
    buf.ctxBuf.fill(0);
    for (let g = 0; g < G; g += 1) {
      const cp = sigmoidScalar(desireCueLogits[g]!) * goalMask[g]!;
      buf.attnProbs[g] = cp;
      if (cp > maxCueProb) maxCueProb = cp;
      if (cp > 0) {
        for (let i = 0; i < D; i += 1) {
          buf.ctxBuf[i] += cp * buf.goalTok1[g * D + i]!;
        }
      }
    }

    buf.concatBuf.set(buf.zTBuf, 0);
    buf.concatBuf.set(bodyFocus, D);
    buf.concatBuf.set(goalFocus, 2 * D);
    buf.concatBuf.set(memoryFocus, 3 * D);
    buf.concatBuf.set(buf.ctxBuf, 4 * D);
    buf.concatBuf[5 * D] = maxCueProb;
    buf.concatBuf.set(bodyScalars, 5 * D + 1);
    buf.concatBuf.set(personaScalars, 5 * D + 1 + BODY_COMPUTE_SCALAR_DIM);

    linear1D(
      w.escFc1,
      buf.concatBuf,
      0,
      5 * D + 1 + BODY_COMPUTE_SCALAR_DIM + PERSONA_AFFECT_SCALAR_DIM,
      buf.vecA,
      0,
      Hh,
    );
    for (let i = 0; i < Hh; i += 1) buf.vecA[i] = siluScalar(buf.vecA[i]!);

    const escalationLogits = new Float32Array(CORTEX_ESCALATION_ACTIONS.length);
    linear1D(w.escActionFc, buf.vecA, 0, Hh, escalationLogits, 0, escalationLogits.length);
    linear1D(w.escEvcFc, buf.vecA, 0, Hh, buf.tmp1, 0, 1);
    const evcScore = new Float32Array([sigmoidScalar(buf.tmp1[0]!)]);

    linear1D(w.qEscProj, buf.vecA, 0, Hh, buf.vecB, 0, Dp);
    const escalationTargetLogits = new Float32Array(G);
    for (let g = 0; g < G; g += 1) {
      if (goalMask[g]! <= 0.5) {
        escalationTargetLogits[g] = PTR_MASK_NEG_VALUE;
      } else {
        linear1D(w.kEscProj, buf.goalTok1, g * D, D, buf.vecC, 0, Dp);
        linear1D(w.escSlotBias, buf.goalTok1, g * D, D, buf.tmp1, 0, 1);
        escalationTargetLogits[g] =
          20.0
          * Math.tanh(
            (dotRow(buf.vecB, 0, buf.vecC, 0, Dp) * ptrScale + buf.tmp1[0]! + 2.0 * buf.attnProbs[g]!) * 0.05,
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

export function decodeSubconsciousHeadsOutput(
  manifest: SubconsciousCoreManifest,
  tokens: StateTokenSet,
  raw: SubconsciousRawStepOutput,
  recState: SubconsciousRecurrentState,
  nScene: number,
  nGoals: number,
  nStream: number,
  rawLatencyMs: number,
): {
  heads: SubconsciousHeadsOutput;
  raw: SubconsciousRawStepOutput;
  state: SubconsciousRecurrentState;
} {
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

    const latencyMs = Math.round(rawLatencyMs * 1000) / 1000;
    const heads: SubconsciousHeadsOutput = {
      policyId: manifest.modelId,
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
