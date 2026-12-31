/**
 * Generation 5 Continuous Subconscious Neural Governor (`SubconsciousCore`)
 * Canonical Multimodal State-Token, Foreground Mind, and Parallel Output Contracts.
 *
 * Shared across:
 * - `packages/core/src/subconscious-governor/*` (live 5 Hz token bus, foreground mind, Float32 neural kernel)
 * - `packages/core/src/environment-interface/parallel-reflex.ts` (non-blocking reflex/social & objective modulation)
 * - `packages/core/src/nodes/robot-operator/*` (`salience_governor` & `active_operator_dispatch`)
 * - `brain/training/subconscious-governor/*` (PyTorch SetCrossAttention + SelectiveSSM + Sparse-MoE training & ONNX export)
 */

export const SUBCONSCIOUS_CONTRACT_VERSION = 'subconscious_core_v1' as const;

export const SEMANTIC_EMBED_DIM = 1024;
export const MODEL_D_DIM = 256;
export const NUM_RECURRENT_LAYERS = 4;

export const MAX_SCENE_ENTITIES = 16;
export const MAX_GOAL_DESIRE_OBJECTIVES = 16;
export const MAX_STREAM_MEMORY_TOKENS = 16;

export const SCENE_ENTITY_SCALAR_DIM = 16;
export const BODY_COMPUTE_SCALAR_DIM = 32;
export const PERSONA_AFFECT_SCALAR_DIM = 16;
export const GOAL_OBJECTIVE_SCALAR_DIM = 16;
export const STREAM_MEMORY_SCALAR_DIM = 16;

export const DRIVE_CHANNELS = [
  'social_engagement',
  'spatial_exploration',
  'object_inspection',
  'desire_pursuit',
  'desire_synthesis',
  'reflection',
  'train_of_thought',
  'daydream',
  'curiosity_question',
  'mood_check',
  'rest_recovery',
  'sleep_consolidation',
] as const;

export type DriveChannelId = (typeof DRIVE_CHANNELS)[number];

export const CANONICAL_AUTONOMY_OPERATIONS = [
  'robot-autonomy-executor',
  'reflector',
  'curiosity',
  'train-of-thought',
  'desire-agent',
  'dreamer',
  'mood',
  'sleep-workflow',
] as const;

export type CanonicalAutonomyOperationId = (typeof CANONICAL_AUTONOMY_OPERATIONS)[number];

export const REFLEX_FACE_EXPRESSIONS = [
  'maintain',
  'happy',
  'curious',
  'surprised',
  'thinking',
  'sleepy',
  'overwhelmed',
] as const;

export type ReflexFaceExpression = (typeof REFLEX_FACE_EXPRESSIONS)[number];

export const FAST_SOCIAL_SPEECH_ACTS = [
  'silent',
  'greet_person',
  'status_aside_while_working',
  'brief_acknowledge',
  'overwhelm_hold_moment',
] as const;

export type FastSocialSpeechAct = (typeof FAST_SOCIAL_SPEECH_ACTS)[number];

export const OBJECTIVE_MODULATION_ACTIONS = [
  'maintain',
  'steer_with_delta',
  'park_objective',
  'resume_parked_objective',
  'stop_or_replan',
] as const;

export type ObjectiveModulationAction = (typeof OBJECTIVE_MODULATION_ACTIONS)[number];

export const CORTEX_ESCALATION_ACTIONS = [
  'hold_subconscious',
  'escalate_embodied_loop',
  'dispatch_desire_agent',
  'dispatch_reflector',
  'dispatch_train_of_thought',
  'dispatch_dreamer',
  'dispatch_curiosity',
  'dispatch_mood',
  'dispatch_sleep',
] as const;

export type CortexEscalationAction = (typeof CORTEX_ESCALATION_ACTIONS)[number];

export type GoalObjectiveTokenKind =
  | 'standing_goal'
  | 'desire'
  | 'active_objective'
  | 'parked_objective';

export interface ForegroundHumanPresenceState {
  personName: string;
  relationship: 'owner' | 'known' | 'unknown';
  currentlyVisible: boolean;
  lastSeenAt?: string | null;
  lastHeardAt?: string | null;
  secondsSinceLastSeen?: number | null;
  secondsSinceLastHeard?: number | null;
  egocentricBearingDeg?: number | null;
  worldDirectionDeg?: number | null;
  rangeMeters?: number | null;
  unansweredAutonomousCount: number;
  lastAutonomousSpeechAt?: string | null;
  secondsSinceLastAutonomousSpeech?: number | null;
}

export type StreamMemorySourceKind =
  | 'human_turn'
  | 'assistant_turn'
  | 'reflection'
  | 'thought'
  | 'daydream'
  | 'overnight_dream'
  | 'agent_output'
  | 'foreground_mind';

/**
 * 1. SceneEntityToken (`[0..16]`):
 * `scalars` (length 16, exact index contract shared with Python `contract.py`):
 *  [0] is_person (0/1)
 *  [1] is_owner (0/1)
 *  [2] is_known_person (0/1)
 *  [3] face_conf [0..1]
 *  [4] det_conf [0..1]
 *  [5] sin_bearing [-1..1]
 *  [6] cos_bearing [-1..1]
 *  [7] range_m_norm [0..1] (clamped metres / 6.0, or estimated from box height)
 *  [8] box_height [0..1]
 *  [9] rel_bearing_vel [-1..1] (rad/s clamped)
 * [10] approach_vel [-1..1] (+approaching, -receding)
 * [11] track_age_log [0..1] (log1p(age_s) / log1p(600))
 * [12] novelty [0..1]
 * [13] just_appeared (0/1 within last 2.5s)
 * [14] inspected_flag (0/1)
 * [15] greeted_recently_flag (0/1 within social cooldown window)
 */
export interface SceneEntityToken {
  trackId: string;
  label: string;
  personName?: string | null;
  relationship?: 'owner' | 'known' | 'unknown' | null;
  bearingDeg: number;
  rangeMeters: number | null;
  confidence: number;
  faceConfidence: number;
  justAppeared: boolean;
  greetedRecently: boolean;
  semanticText: string;
  semanticEmbedding: Float32Array;
  scalars: Float32Array;
}

/**
 * 2. BodyAndComputeToken (`[1]`):
 * `scalars` (length 32, exact index contract shared with Python `contract.py`):
 *  [0] body_connected (0/1)
 *  [1] camera_ready (0/1)
 *  [2] motion_available (0/1)
 *  [3] active_walk (0/1)
 *  [4] active_turn (0/1)
 *  [5] active_freestyle (0/1)
 *  [6] forward_speed_norm [-1..1]
 *  [7] turn_rate_norm [-1..1]
 *  [8] imu_roll_norm [-1..1] (deg / 45)
 *  [9] imu_pitch_norm [-1..1] (deg / 45)
 * [10] imu_gyro_norm [0..1] (dps / 180)
 * [11] stall_flag (0/1)
 * [12] battery_norm [0..1] ((vbat - 6.4) / 2.0, or 0.8 when plugged/sim)
 * [13] battery_low_flag (0/1)
 * [14] center_clearance_norm [0..1] (metres / 4.0)
 * [15] unexplored_sector_ratio [0..1] (count / 8)
 * [16] blocked_sector_ratio [0..1] (count / 8)
 * [17] max_affordance_novelty [0..1]
 * [18] seconds_stationary_log [0..1] (log1p(s) / log1p(1800))
 * [19] mic_vad_active (0/1)
 * [20] open_user_request (0/1)
 * [21] kokoro_tts_speaking (0/1)
 * [22] llm_08b_busy (0/1)
 * [23] llm_9b_busy (0/1)
 * [24] active_embodied_exec (0/1)
 * [25] active_background_agent_norm [0..1] (count / 4)
 * [26] queue_pressure_norm [0..1] (queued count / 8)
 * [27] last_latency_norm [0..1] (seconds / 30)
 * [28] recent_failure_norm [0..1] (count / 3)
 * [29] dt_s_norm [0..1] (clamped dt_s / 2.0)
 * [30] sec_since_human_speech_log [0..1] (log1p(s) / log1p(3600))
 * [31] sec_since_last_Escalation_log [0..1] (log1p(s) / log1p(1800))
 */
export interface BodyAndComputeToken {
  sessionId?: string | null;
  connected: boolean;
  moving: boolean;
  walking: boolean;
  turning: boolean;
  speakingAloud: boolean;
  voiceActive: boolean;
  openUserRequest: boolean;
  llm9bBusy: boolean;
  llm08bBusy: boolean;
  dtSeconds: number;
  scalars: Float32Array;
}

export interface HomeostaticAffectState {
  valence: number;        // [-1..1]
  arousal: number;        // [0..1]
  socialWarmth: number;   // [0..1]
  curiosityDrive: number; // [0..1]
  restlessness: number;   // [0..1]
  cognitiveLoad: number;  // [0..1]
}

/**
 * 3. PersonaAffectToken (`[1]`):
 * `scalars` (length 16, exact index contract shared with Python `contract.py`):
 *  [0] valence [-1..1]
 *  [1] arousal [0..1]
 *  [2] social_warmth [0..1]
 *  [3] curiosity_drive [0..1]
 *  [4] restlessness [0..1]
 *  [5] cognitive_load [0..1]
 *  [6] sin_local_hour [-1..1]
 *  [7] cos_local_hour [-1..1]
 *  [8] sleep_window_active (0/1)
 *  [9] quiet_hours_active (0/1)
 * [10] semi_mode (0/1)
 * [11] full_mode (0/1)
 * [12] has_parked_objective (0/1)
 * [13] has_dream_residue (0/1)
 * [14] owner_present (0/1)
 * [15] body_connected (0/1)
 */
export interface PersonaAffectToken {
  personaName: string;
  activeFacet: string;
  personaSummary: string;
  affect: HomeostaticAffectState;
  semanticEmbedding: Float32Array;
  scalars: Float32Array;
}

/**
 * 4. GoalDesireObjectiveToken (`[0..16]`):
 * `scalars` (length 16, exact index contract shared with Python `contract.py`):
 *  [0] is_standing_goal (0/1)
 *  [1] is_desire (0/1)
 *  [2] is_active_objective (0/1)
 *  [3] is_parked_objective (0/1)
 *  [4] strength_or_priority [0..1]
 *  [5] is_dormant_or_paused (0/1)
 *  [6] is_nascent (0/1)
 *  [7] is_active_ready (0/1)
 *  [8] is_embodied (0/1)
 *  [9] progress_norm [0..1]
 * [10] stalled_flag (0/1)
 * [11] steerable_flag (0/1)
 * [12] age_log [0..1] (log1p(age_s) / log1p(86400))
 * [13] cue_resonance_prior [0..1] (cosine match with current scene/stream)
 * [14] interrupted_by_user (0/1)
 * [15] actionable_now (0/1)
 */
export interface GoalDesireObjectiveToken {
  id: string;
  kind: GoalObjectiveTokenKind;
  title: string;
  description: string;
  status: string;
  executionId?: string;
  objectiveId?: string;
  desireId?: string;
  strength: number;
  isDormant: boolean;
  steerable: boolean;
  semanticText: string;
  semanticEmbedding: Float32Array;
  scalars: Float32Array;
}

/**
 * 5. StreamMemoryToken (`[0..16]`):
 * `scalars` (length 16, exact index contract shared with Python `contract.py`):
 *  [0] is_human_turn (0/1)
 *  [1] is_assistant_turn (0/1)
 *  [2] is_reflection (0/1)
 *  [3] is_thought (0/1)
 *  [4] is_daydream (0/1)
 *  [5] is_overnight_dream (0/1)
 *  [6] is_agent_output (0/1)
 *  [7] is_foreground_mind (0/1)
 *  [8] age_log [0..1] (log1p(age_s) / log1p(86400))
 *  [9] is_question (0/1)
 * [10] is_request_or_command (0/1)
 * [11] is_wish_or_desire_seed (0/1)
 * [12] sentiment_valence [-1..1]
 * [13] importance [0..1]
 * [14] unanswered_flag (0/1)
 * [15] dream_or_imagination_vividness [0..1]
 */
export interface StreamMemoryToken {
  id: string;
  sourceKind: StreamMemorySourceKind;
  speaker: string;
  text: string;
  timestamp: string;
  ageSeconds: number;
  semanticEmbedding: Float32Array;
  scalars: Float32Array;
}

export interface StateTokenSet {
  contractVersion: typeof SUBCONSCIOUS_CONTRACT_VERSION;
  observedAt: string;
  tickIndex: number;
  sceneEntities: SceneEntityToken[];
  bodyAndCompute: BodyAndComputeToken;
  personaAffect: PersonaAffectToken;
  goalsDesiresObjectives: GoalDesireObjectiveToken[];
  streamMemories: StreamMemoryToken[];
}

export interface CueRecalledDesire {
  desireId: string;
  title: string;
  status: string;
  resonanceScore: number;
  cueSource: string;
  recalledAt: string;
}

export interface ForegroundSocialEncounter {
  personName: string;
  trackId?: string;
  relationship: 'owner' | 'known' | 'unknown';
  bearingDeg: number;
  rangeMeters: number | null;
  lastSeenAt: string;
  lastGreetedAt?: string | null;
}

export interface ForegroundEnvironmentContext {
  sessionId: string | null;
  robotId: string | null;
  environmentId: string | null;
  isSimulated: boolean;
  enteredAt: string;
  lastObservedAt: string;
  previousRobotId?: string | null;
  previousEnvironmentId?: string | null;
  transitionedAt?: string | null;
  sceneSummary?: string;
}

export interface ForegroundShortTermGoalOutcome {
  objectiveId: string;
  executionId: string;
  objective: string;
  status: 'completed' | 'failed';
  summary: string;
  sessionId: string | null;
  robotId: string | null;
  completedAt: string;
}

/**
 * Shared continuous working-mind state persisted at `<profile>/state/foreground-mind.json`
 * so `SubconsciousCore`, `Environment Mode`, `Reflector`, `Train of Thought`, `Dreamer`,
 * `Mood`, and `Desire Agent` carry one connected train of consciousness.
 */
export interface ForegroundMindState {
  version: 1;
  updatedAt: string;
  activeInnerThread: string;
  recentOvernightDream: {
    summary: string;
    themes: string[];
    recordedAt: string;
  } | null;
  recentDaydream: {
    summary: string;
    desireSeed?: string;
    recordedAt: string;
  } | null;
  recentReflection: {
    summary: string;
    recordedAt: string;
  } | null;
  cueRecalledDesires: CueRecalledDesire[];
  recentEncounters: Record<string, ForegroundSocialEncounter>;
  parkedObjectiveSummary: {
    objectiveId: string;
    executionId: string;
    objective: string;
    parkedAt: string;
    reason: string;
    sessionId?: string | null;
    robotId?: string | null;
  } | null;
  environmentContext?: ForegroundEnvironmentContext | null;
  recentShortTermOutcomes?: ForegroundShortTermGoalOutcome[];
  humanPresence?: ForegroundHumanPresenceState | null;
  affect: HomeostaticAffectState;
  activeFacet: string;
}

export interface DriveSalienceOutput {
  driveScores: Record<DriveChannelId, number>; // [0..100]
  operationScores: Record<CanonicalAutonomyOperationId, number>; // [0..100]
  dominantDrive: DriveChannelId;
}

export interface ParallelReflexSocialOutput {
  faceExpression: ReflexFaceExpression;
  faceConfidence: number;
  fastSocialSpeech: FastSocialSpeechAct;
  speechConfidence: number;
  targetEntityIndex: number | null;
  targetPersonName: string | null;
  motionModulation: {
    speedScale: number;       // [0.2..1.0]
    glanceBearingDeg: number; // [-45..+45]
    attentiveYield: boolean;
  };
}

export interface ObjectiveModulationOutput {
  action: ObjectiveModulationAction;
  confidence: number;
  targetTokenIndex: number | null;
  targetObjectiveId: string | null;
  targetExecutionId: string | null;
  cueEntityIndex: number | null;
  deltaSummary: string | null;
}

export interface MemoryDesireResonanceOutput {
  desireResonanceScores: Array<{
    tokenIndex: number;
    desireId: string;
    title: string;
    score: number;
    cueReason: string;
  }>;
  affectDelta: HomeostaticAffectState;
  foregroundFocusSummary: string;
}

export interface CortexEscalationOutput {
  action: CortexEscalationAction;
  confidence: number;
  expectedValueOfControl: number;
  selectedOperationId: CanonicalAutonomyOperationId | null;
  targetTokenIndex: number | null;
  reason: string;
}

export interface SubconsciousHeadsOutput {
  policyId: string;
  evaluatedAt: string;
  latencyMs: number;
  driveSalience: DriveSalienceOutput;
  parallelReflex: ParallelReflexSocialOutput;
  objectiveModulation: ObjectiveModulationOutput;
  memoryResonance: MemoryDesireResonanceOutput;
  cortexEscalation: CortexEscalationOutput;
}

export interface SubconsciousSituationPacket {
  evaluatedAt: string;
  escalationAction: CortexEscalationAction;
  reason: string;
  activeInnerThread: string;
  affect: HomeostaticAffectState;
  activeFacet: string;
  visiblePeople: Array<{ name: string; relationship: string; bearingDeg: number; rangeMeters: number | null }>;
  salientEntities: Array<{ label: string; bearingDeg: number; rangeMeters: number | null; novelty: number }>;
  cueRecalledDesires: CueRecalledDesire[];
  recentDreamSummary: string | null;
  recentDaydreamSummary: string | null;
  parkedObjective: ForegroundMindState['parkedObjectiveSummary'];
  environmentContext?: ForegroundEnvironmentContext | null;
  humanPresence?: ForegroundHumanPresenceState | null;
  bodyStance?: string | null;
  lastMoveReceipt?: string | null;
}

/**
 * Deterministic signed word + character-3gram feature hashing into L2-normalized R^1024.
 * Shared byte-for-byte with `brain/training/subconscious-governor/contract.py` so cold-start
 * ticks and isolated unit tests operate in the exact co-trained fallback space before async
 * `callEmbeddings` resolves.
 */
export function hashSemanticText1024(rawText: string): Float32Array {
  const vec = new Float32Array(SEMANTIC_EMBED_DIM);
  const normalized = rawText.toLowerCase().replace(/[^a-z0-9_:\s-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!normalized) return vec;

  const fnv1a = (str: string, seed: number): number => {
    let h = seed >>> 0;
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  };

  const addFeature = (token: string, weight: number) => {
    const h1 = fnv1a(token, 0x811c9dc5);
    const h2 = fnv1a(token, 0x9e3779b9);
    const idx1 = h1 & (SEMANTIC_EMBED_DIM - 1);
    const sign1 = (h1 >>> 16) & 1 ? -1 : 1;
    vec[idx1] += sign1 * weight;

    const idx2 = h2 & (SEMANTIC_EMBED_DIM - 1);
    const sign2 = (h2 >>> 16) & 1 ? -1 : 1;
    vec[idx2] += sign2 * weight * 0.5;
  };

  const words = normalized.split(' ').filter(Boolean);
  for (let w = 0; w < words.length; w += 1) {
    const word = words[w]!;
    addFeature(`w:${word}`, 1.5);
    if (w + 1 < words.length) {
      addFeature(`bg:${word}_${words[w + 1]}`, 1.0);
    }
    const padded = `<${word}>`;
    for (let i = 0; i + 3 <= padded.length; i += 1) {
      addFeature(`c3:${padded.slice(i, i + 3)}`, 0.45);
    }
  }

  let normSq = 0;
  for (let i = 0; i < SEMANTIC_EMBED_DIM; i += 1) {
    normSq += vec[i]! * vec[i]!;
  }
  if (normSq > 1e-12) {
    const inv = 1 / Math.sqrt(normSq);
    for (let i = 0; i < SEMANTIC_EMBED_DIM; i += 1) {
      vec[i] *= inv;
    }
  }
  return vec;
}
