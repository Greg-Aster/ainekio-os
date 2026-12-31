import {
  MODEL_D_DIM,
  NUM_RECURRENT_LAYERS,
  SUBCONSCIOUS_CONTRACT_VERSION,
  type CanonicalAutonomyOperationId,
  type CortexEscalationAction,
  type DriveChannelId,
  type FastSocialSpeechAct,
  type ObjectiveModulationAction,
  type ReflexFaceExpression,
} from './types.js';

export const PTR_MASK_NEG_VALUE = -100.0;
export const RMS_NORM_EPS = 1e-5;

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

export interface ExpertMLPWeights {
  fc1W: Float32Array;
  fc2W: Float32Array;
  dFf: number;
}

export interface LinearWeights {
  w: Float32Array;
  b: Float32Array | null;
}

export interface CrossAttnWeights {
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

export interface RecurrentMoEBlockWeights {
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

export interface CachedSemBundle {
  u: Float32Array;       // [1024] L2-normalized raw semantic vector
  sh: Float32Array;      // [D] sem_shared(sem)
  shU: Float32Array;     // [D] L2-normalized sem_shared(sem)
  sceneProj?: Float32Array;   // [D] sem_shared(sem) + scene_sem_proj(sem)
  personaProj?: Float32Array; // [D] sem_shared(sem) + persona_sem_proj(sem)
  goalProj?: Float32Array;    // [D] sem_shared(sem) + goal_sem_proj(sem)
  streamProj?: Float32Array;  // [D] sem_shared(sem) + stream_sem_proj(sem)
}

export interface UnpackedCoreWeights {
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

export const ESCALATION_OP_MAP: Record<CortexEscalationAction, CanonicalAutonomyOperationId | null> = {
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


export interface SubconsciousCoreDims {
  nKvHeads: number;
  headDim: number;
  dPtr: number;
  dHeadHidden: number;
  dScalarHidden: number;
  dSsmRank: number;
}

export interface SubconsciousScratchBuffers {
  sceneU: Float32Array;
  goalU: Float32Array;
  streamU: Float32Array;
  simGS: Float32Array;
  simGM: Float32Array;
  simSG: Float32Array;
  sceneSh: Float32Array;
  personaSh: Float32Array;
  goalSh: Float32Array;
  streamSh: Float32Array;
  sceneShU: Float32Array;
  goalShU: Float32Array;
  streamShU: Float32Array;
  sceneSemCombBuf: Float32Array;
  personaSemCombBuf: Float32Array;
  goalSemCombBuf: Float32Array;
  streamSemCombBuf: Float32Array;
  psimGS: Float32Array;
  psimGM: Float32Array;
  psimSG: Float32Array;
  goalSimFeats: Float32Array;
  sceneSimFeats: Float32Array;
  sceneScalScratch: Float32Array;
  bodyScalScratch: Float32Array;
  personaScalScratch: Float32Array;
  goalScalScratch: Float32Array;
  streamScalScratch: Float32Array;
  sceneTok0: Float32Array;
  bodyTok0: Float32Array;
  personaTok0: Float32Array;
  goalTok0: Float32Array;
  streamTok0: Float32Array;
  goalTok1: Float32Array;
  sceneTok1: Float32Array;
  summarySlots: Float32Array;
  kvBuf: Float32Array;
  kvMaskBuf: Float32Array;
  activeKIdx: Int32Array;
  simBiasBuf: Float32Array;
  qNormBuf: Float32Array;
  kvNormBuf: Float32Array;
  qProjBuf: Float32Array;
  kProjBuf: Float32Array;
  vProjBuf: Float32Array;
  attnScores: Float32Array;
  attnProbs: Float32Array;
  ctxBuf: Float32Array;
  mlpScratch: Float32Array;
  fusedSsmOut: Float32Array;
  routerLogits: Float32Array;
  routerProbs: Float32Array;
  vecA: Float32Array;
  vecB: Float32Array;
  vecC: Float32Array;
  vecD: Float32Array;
  x0Buf: Float32Array;
  xCur: Float32Array;
  zTBuf: Float32Array;
  concatBuf: Float32Array;
  semMlpScratch: Float32Array;
  tmp1: Float32Array;
}
