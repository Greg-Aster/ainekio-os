import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import {
  DEFAULT_HOMEOSTATIC_AFFECT,
  evolveHomeostaticAffect,
  resetForegroundMindCache,
} from './foreground-mind.js';
import {
  getDefaultSubconsciousCoreModel,
  loadSubconsciousCoreFromDir,
  resolveDefaultSubconsciousModelDir,
  SubconsciousGovernorSession,
  SubconsciousRecurrentState,
  type SubconsciousGoldenStep,
  type SubconsciousRawStepInput,
} from './neural-kernel.js';
import {
  BODY_COMPUTE_SCALAR_DIM,
  GOAL_OBJECTIVE_SCALAR_DIM,
  hashSemanticText1024,
  MAX_GOAL_DESIRE_OBJECTIVES,
  MAX_SCENE_ENTITIES,
  MAX_STREAM_MEMORY_TOKENS,
  PERSONA_AFFECT_SCALAR_DIM,
  SCENE_ENTITY_SCALAR_DIM,
  SEMANTIC_EMBED_DIM,
  STREAM_MEMORY_SCALAR_DIM,
  SUBCONSCIOUS_CONTRACT_VERSION,
  type BodyAndComputeToken,
  type GoalDesireObjectiveToken,
  type GoalObjectiveTokenKind,
  type PersonaAffectToken,
  type SceneEntityToken,
  type StateTokenSet,
  type StreamMemorySourceKind,
  type StreamMemoryToken,
} from './types.js';

function logNorm(valSeconds: number, maxSeconds: number): number {
  return Math.min(1, Math.max(0, Math.log1p(Math.max(0, valSeconds)) / Math.log1p(maxSeconds)));
}

function makeSceneEntity(opts: {
  trackId: string;
  label: string;
  semanticText: string;
  embedding?: Float32Array;
  isPerson?: boolean;
  personName?: string | null;
  isOwner?: boolean;
  isKnown?: boolean;
  bearingDeg: number;
  rangeMeters: number;
  novelty?: number;
  justAppeared?: boolean;
  inspected?: boolean;
  greetedRecently?: boolean;
  ageSeconds?: number;
}): SceneEntityToken {
  const s = new Float32Array(SCENE_ENTITY_SCALAR_DIM);
  const rad = (opts.bearingDeg * Math.PI) / 180;
  const isPerson = Boolean(opts.isPerson);
  const isOwner = Boolean(opts.isOwner);
  const isKnown = Boolean(opts.isKnown || opts.isOwner);
  s[0] = isPerson ? 1 : 0;
  s[1] = isOwner ? 1 : 0;
  s[2] = isKnown ? 1 : 0;
  s[3] = isPerson ? (isKnown ? 0.94 : 0.5) : 0;
  s[4] = 0.95;
  s[5] = Math.sin(rad);
  s[6] = Math.cos(rad);
  s[7] = Math.min(1, Math.max(0.05, opts.rangeMeters / 6.0));
  s[8] = Math.min(0.95, Math.max(0.1, 0.7 / Math.max(0.6, opts.rangeMeters)));
  s[9] = 0;
  s[10] = opts.justAppeared ? 0.3 : 0;
  s[11] = logNorm(opts.ageSeconds ?? 1.0, 600);
  s[12] = opts.novelty ?? (opts.justAppeared ? 0.65 : 0.08);
  s[13] = opts.justAppeared ? 1 : 0;
  s[14] = opts.inspected ? 1 : 0;
  s[15] = opts.greetedRecently ? 1 : 0;

  return {
    trackId: opts.trackId,
    label: opts.label,
    personName: opts.personName ?? null,
    relationship: isOwner ? 'owner' : isKnown ? 'known' : isPerson ? 'unknown' : null,
    bearingDeg: opts.bearingDeg,
    rangeMeters: opts.rangeMeters,
    confidence: 0.95,
    faceConfidence: s[3]!,
    justAppeared: Boolean(opts.justAppeared),
    greetedRecently: Boolean(opts.greetedRecently),
    semanticText: opts.semanticText,
    semanticEmbedding: opts.embedding ?? hashSemanticText1024(opts.semanticText),
    scalars: s,
  };
}

function makeBodyToken(opts?: {
  connected?: boolean;
  walking?: boolean;
  activeEmbodiedExec?: boolean;
  micVadActive?: boolean;
  openUserRequest?: boolean;
  kokoroSpeaking?: boolean;
  llm9bBusy?: boolean;
  queuePressureNorm?: number;
  unexploredRatio?: number;
  secondsStationary?: number;
  secSinceHumanSpeech?: number;
  dtSeconds?: number;
}): BodyAndComputeToken {
  const connected = opts?.connected ?? true;
  const walking = opts?.walking ?? false;
  const dtSeconds = opts?.dtSeconds ?? 0.2;
  const s = new Float32Array(BODY_COMPUTE_SCALAR_DIM);
  s[0] = connected ? 1 : 0;
  s[1] = connected ? 1 : 0;
  s[2] = connected ? 1 : 0;
  s[3] = walking ? 1 : 0;
  s[6] = walking ? 0.65 : 0;
  s[12] = 0.82;
  s[14] = 0.72;
  s[15] = opts?.unexploredRatio ?? 0.06;
  s[16] = 0.1;
  s[18] = walking ? 0 : logNorm(opts?.secondsStationary ?? 35, 1800);
  s[19] = opts?.micVadActive ? 1 : 0;
  s[20] = opts?.openUserRequest ? 1 : 0;
  s[21] = opts?.kokoroSpeaking ? 1 : 0;
  s[23] = opts?.llm9bBusy ? 1 : 0;
  s[24] = opts?.activeEmbodiedExec ? 1 : 0;
  s[26] = opts?.queuePressureNorm ?? 0;
  s[29] = Math.min(1, Math.max(0.05, dtSeconds / 2.0));
  s[30] = logNorm(opts?.secSinceHumanSpeech ?? 120, 3600);
  s[31] = logNorm(90, 1800);

  return {
    connected,
    moving: walking,
    walking,
    turning: false,
    speakingAloud: Boolean(opts?.kokoroSpeaking),
    voiceActive: Boolean(opts?.micVadActive),
    openUserRequest: Boolean(opts?.openUserRequest),
    llm9bBusy: Boolean(opts?.llm9bBusy),
    llm08bBusy: false,
    dtSeconds,
    scalars: s,
  };
}

function makePersonaToken(opts?: {
  localHour?: number;
  sleepWindow?: boolean;
  hasParkedObjective?: boolean;
  hasDreamResidue?: boolean;
  ownerPresent?: boolean;
  connected?: boolean;
  bodyConnected?: boolean;
  cognitiveLoad?: number;
  valence?: number;
  arousal?: number;
  curiosityDrive?: number;
  restlessness?: number;
  personaText?: string;
}): PersonaAffectToken {
  const hour = opts?.localHour ?? 14.5;
  const ang = (2 * Math.PI * hour) / 24;
  const affect = {
    valence: opts?.valence ?? 0.25,
    arousal: opts?.arousal ?? 0.48,
    socialWarmth: 0.62,
    curiosityDrive: opts?.curiosityDrive ?? 0.55,
    restlessness: opts?.restlessness ?? 0.22,
    cognitiveLoad: opts?.cognitiveLoad ?? 0.2,
  };
  const s = new Float32Array(PERSONA_AFFECT_SCALAR_DIM);
  s[0] = affect.valence;
  s[1] = affect.arousal;
  s[2] = affect.socialWarmth;
  s[3] = affect.curiosityDrive;
  s[4] = affect.restlessness;
  s[5] = affect.cognitiveLoad;
  s[6] = Math.sin(ang);
  s[7] = Math.cos(ang);
  s[8] = opts?.sleepWindow ? 1 : 0;
  s[9] = opts?.sleepWindow ? 1 : 0;
  s[10] = 0;
  s[11] = 1; // Full Auto
  s[12] = opts?.hasParkedObjective ? 1 : 0;
  s[13] = opts?.hasDreamResidue ? 1 : 0;
  s[14] = opts?.ownerPresent ? 1 : 0;
  s[15] = (opts?.bodyConnected ?? opts?.connected ?? true) ? 1 : 0;

  const summary = opts?.personaText ?? 'Ainekio [facet: playful & observant] — curious, warm embodied companion';
  return {
    personaName: 'Ainekio',
    activeFacet: 'playful & observant',
    personaSummary: summary,
    affect,
    semanticEmbedding: hashSemanticText1024(summary),
    scalars: s,
  };
}

function makeGoalToken(opts: {
  id: string;
  kind: GoalObjectiveTokenKind;
  title: string;
  semanticText?: string;
  embedding?: Float32Array;
  strength?: number;
  isDormant?: boolean;
  isNascent?: boolean;
  isActiveReady?: boolean;
  isEmbodied?: boolean;
  steerable?: boolean;
  interruptedByUser?: boolean;
  actionableNow?: boolean;
  executionId?: string;
  objectiveId?: string;
  desireId?: string;
}): GoalDesireObjectiveToken {
  const s = new Float32Array(GOAL_OBJECTIVE_SCALAR_DIM);
  s[0] = opts.kind === 'standing_goal' ? 1 : 0;
  s[1] = opts.kind === 'desire' ? 1 : 0;
  s[2] = opts.kind === 'active_objective' ? 1 : 0;
  s[3] = opts.kind === 'parked_objective' ? 1 : 0;
  s[4] = opts.strength ?? 0.82;
  s[5] = opts.isDormant ? 1 : 0;
  s[6] = opts.isNascent ? 1 : 0;
  s[7] = opts.isActiveReady ? 1 : 0;
  s[8] = (opts.isEmbodied ?? true) ? 1 : 0;
  s[9] = opts.kind === 'active_objective' ? 0.35 : 0;
  s[10] = 0;
  s[11] = (opts.steerable ?? (opts.kind === 'active_objective')) ? 1 : 0;
  s[12] = 0.35;
  s[13] = 0; // Test zero prior so the neural cross-attention proves true semantic matching!
  s[14] = opts.interruptedByUser ? 1 : 0;
  s[15] = (opts.actionableNow ?? true) ? 1 : 0;

  const text = opts.semanticText ?? opts.title;
  return {
    id: opts.id,
    kind: opts.kind,
    title: opts.title,
    description: text,
    status: opts.isDormant ? 'dormant' : 'active',
    executionId: opts.executionId,
    objectiveId: opts.objectiveId,
    desireId: opts.desireId,
    strength: s[4]!,
    isDormant: Boolean(opts.isDormant),
    steerable: Boolean(s[11] > 0.5),
    semanticText: text,
    semanticEmbedding: opts.embedding ?? hashSemanticText1024(text),
    scalars: s,
  };
}

function makeStreamToken(opts: {
  id: string;
  sourceKind: StreamMemorySourceKind;
  speaker: string;
  text: string;
  ageSeconds: number;
  isQuestion?: boolean;
  isCommand?: boolean;
  isWish?: boolean;
  unanswered?: boolean;
  valence?: number;
  importance?: number;
  vividness?: number;
}): StreamMemoryToken {
  const kindMap: Record<StreamMemorySourceKind, number> = {
    human_turn: 0,
    assistant_turn: 1,
    reflection: 2,
    thought: 3,
    daydream: 4,
    overnight_dream: 5,
    agent_output: 6,
    foreground_mind: 7,
  };
  const s = new Float32Array(STREAM_MEMORY_SCALAR_DIM);
  s[kindMap[opts.sourceKind]] = 1;
  s[8] = logNorm(opts.ageSeconds, 86400);
  s[9] = opts.isQuestion ? 1 : 0;
  s[10] = opts.isCommand ? 1 : 0;
  s[11] = opts.isWish ? 1 : 0;
  s[12] = opts.valence ?? 0.2;
  s[13] = opts.importance ?? (opts.isCommand ? 0.95 : 0.5);
  s[14] = opts.unanswered ? 1 : 0;
  s[15] = opts.vividness ?? 0;

  return {
    id: opts.id,
    sourceKind: opts.sourceKind,
    speaker: opts.speaker,
    text: opts.text,
    timestamp: new Date().toISOString(),
    ageSeconds: opts.ageSeconds,
    semanticEmbedding: hashSemanticText1024(opts.text),
    scalars: s,
  };
}

function makeTokenSet(partial: {
  tickIndex?: number;
  sceneEntities?: SceneEntityToken[];
  bodyAndCompute?: BodyAndComputeToken;
  personaAffect?: PersonaAffectToken;
  goalsDesiresObjectives?: GoalDesireObjectiveToken[];
  streamMemories?: StreamMemoryToken[];
}): StateTokenSet {
  return {
    contractVersion: SUBCONSCIOUS_CONTRACT_VERSION,
    observedAt: '2026-12-04T12:00:00.000Z',
    tickIndex: partial.tickIndex ?? 0,
    sceneEntities: partial.sceneEntities ?? [],
    bodyAndCompute: partial.bodyAndCompute ?? makeBodyToken(),
    personaAffect: partial.personaAffect ?? makePersonaToken(),
    goalsDesiresObjectives: partial.goalsDesiresObjectives ?? [],
    streamMemories: partial.streamMemories ?? [],
  };
}

test('SubconsciousCore v1 bundle loads >=14M params, passes <1e-4 ONNX Runtime parity, and runs <8 ms/tick on CPU', () => {
  const dir = resolveDefaultSubconsciousModelDir();
  const onnxPath = path.join(dir, 'subconscious_core_v1.onnx');
  assert.ok(fs.existsSync(onnxPath), `Expected exported ONNX graph at ${onnxPath}`);

  const model = loadSubconsciousCoreFromDir(dir);
  const cachedA = getDefaultSubconsciousCoreModel(dir);
  const cachedB = getDefaultSubconsciousCoreModel(dir);
  assert.ok(cachedA, 'Expected non-null default SubconsciousCore model');
  assert.equal(cachedA, cachedB, 'Expected mtime-cached singleton model instance');
  assert.equal(model.manifest.contractVersion, SUBCONSCIOUS_CONTRACT_VERSION);
  assert.ok(
    model.manifest.parameterCount >= 14_000_000,
    `Expected >= 14M learned parameters, got ${model.manifest.parameterCount}`,
  );

  // Verify golden multi-tick rollout parity (< 1e-4 max abs diff) against Python ONNX Runtime
  const golden = model.manifest.goldenRollout;
  if (!golden || golden.steps.length < 4) {
    assert.fail('Expected goldenRollout steps in manifest');
  }

  const state = model.createState();
  let maxAbsDiff = 0;

  for (let stepIdx = 0; stepIdx < golden.steps.length; stepIdx += 1) {
    const gs: SubconsciousGoldenStep = golden.steps[stepIdx]!;
    const sceneSem = new Float32Array(MAX_SCENE_ENTITIES * SEMANTIC_EMBED_DIM);
    const sceneScalars = new Float32Array(MAX_SCENE_ENTITIES * SCENE_ENTITY_SCALAR_DIM);
    const sceneMask = new Float32Array(MAX_SCENE_ENTITIES);
    for (let i = 0; i < gs.scenePhrases.length; i += 1) {
      sceneSem.set(hashSemanticText1024(gs.scenePhrases[i]!), i * SEMANTIC_EMBED_DIM);
      sceneScalars.set(gs.sceneScalars[i]!, i * SCENE_ENTITY_SCALAR_DIM);
      sceneMask[i] = 1;
    }

    const goalSem = new Float32Array(MAX_GOAL_DESIRE_OBJECTIVES * SEMANTIC_EMBED_DIM);
    const goalScalars = new Float32Array(MAX_GOAL_DESIRE_OBJECTIVES * GOAL_OBJECTIVE_SCALAR_DIM);
    const goalMask = new Float32Array(MAX_GOAL_DESIRE_OBJECTIVES);
    for (let i = 0; i < gs.goalPhrases.length; i += 1) {
      goalSem.set(hashSemanticText1024(gs.goalPhrases[i]!), i * SEMANTIC_EMBED_DIM);
      goalScalars.set(gs.goalScalars[i]!, i * GOAL_OBJECTIVE_SCALAR_DIM);
      goalMask[i] = 1;
    }

    const streamSem = new Float32Array(MAX_STREAM_MEMORY_TOKENS * SEMANTIC_EMBED_DIM);
    const streamScalars = new Float32Array(MAX_STREAM_MEMORY_TOKENS * STREAM_MEMORY_SCALAR_DIM);
    const streamMask = new Float32Array(MAX_STREAM_MEMORY_TOKENS);
    for (let i = 0; i < gs.streamPhrases.length; i += 1) {
      streamSem.set(hashSemanticText1024(gs.streamPhrases[i]!), i * SEMANTIC_EMBED_DIM);
      streamScalars.set(gs.streamScalars[i]!, i * STREAM_MEMORY_SCALAR_DIM);
      streamMask[i] = 1;
    }

    const rawIn: SubconsciousRawStepInput = {
      sceneSem,
      sceneScalars,
      sceneMask,
      bodyScalars: Float32Array.from(gs.bodyScalars),
      personaSem: hashSemanticText1024(gs.personaPhrase),
      personaScalars: Float32Array.from(gs.personaScalars),
      goalSem,
      goalScalars,
      goalMask,
      streamSem,
      streamScalars,
      streamMask,
    };

    const rawOut = model.stepRaw(rawIn, state);
    state.data.set(rawOut.hOut);

    const pairs: Array<[string, Float32Array]> = [
      ['drive_logits', rawOut.driveLogits],
      ['op_logits', rawOut.opLogits],
      ['face_logits', rawOut.faceLogits],
      ['speech_logits', rawOut.speechLogits],
      ['entity_pointer_logits', rawOut.entityPointerLogits],
      ['motion_mod', rawOut.motionMod],
      ['obj_action_logits', rawOut.objActionLogits],
      ['obj_pointer_logits', rawOut.objPointerLogits],
      ['cue_entity_pointer_logits', rawOut.cueEntityPointerLogits],
      ['desire_cue_logits', rawOut.desireCueLogits],
      ['affect_delta', rawOut.affectDelta],
      ['escalation_logits', rawOut.escalationLogits],
      ['evc_score', rawOut.evcScore],
      ['escalation_target_logits', rawOut.escalationTargetLogits],
    ];

    for (const [key, actual] of pairs) {
      const expected: number[] | undefined = gs.ortOutputs[key];
      if (!expected) {
        assert.fail(`Missing ORT output ${key}`);
      }
      assert.equal(actual.length, expected.length);
      for (let k = 0; k < actual.length; k += 1) {
        const diff = Math.abs(actual[k]! - expected[k]!);
        if (diff > maxAbsDiff) maxAbsDiff = diff;
      }
    }

    const h0 = state.layerSlice(0);
    const h3 = state.layerSlice(3);
    for (let k = 0; k < 8; k += 1) {
      maxAbsDiff = Math.max(
        maxAbsDiff,
        Math.abs(h0[k]! - gs.ortHiddenLayer0Head8[k]!),
        Math.abs(h3[k]! - gs.ortHiddenLayer3Head8[k]!),
      );
    }
  }

  console.log(
    `[SubconsciousCore] Params=${model.manifest.parameterCount.toLocaleString()} | Node<->ORT maxAbsDiff=${maxAbsDiff.toExponential(3)}`,
  );
  assert.ok(maxAbsDiff < 1e-4, `Expected ORT <-> Node Float32 maxAbsDiff < 1e-4, got ${maxAbsDiff}`);

  // Verify SubconsciousRecurrentState clone / serialize / deserialize / reset round-trip
  state.tickCount = golden.steps.length;
  state.updatedAt = '2026-12-04T12:00:01.000Z';
  const cloned = state.clone();
  const roundTripped = SubconsciousRecurrentState.deserialize(cloned.serialize());
  assert.equal(roundTripped.tickCount, state.tickCount);
  assert.deepEqual(Array.from(roundTripped.data), Array.from(state.data));
  cloned.reset();
  assert.equal(cloned.tickCount, 0);
  assert.ok(cloned.data.every((v) => v === 0));

  // Benchmark CPU inference latency across 200 multi-token 5 Hz ticks
  const benchTokens = makeTokenSet({
    sceneEntities: [
      makeSceneEntity({ trackId: 't1', label: 'desk', semanticText: 'wooden office desk', bearingDeg: -20, rangeMeters: 2.2, inspected: true }),
      makeSceneEntity({ trackId: 't2', label: 'Greg', semanticText: 'person:Greg (owner)', isPerson: true, personName: 'Greg', isOwner: true, bearingDeg: -15, rangeMeters: 1.4, justAppeared: true }),
      makeSceneEntity({ trackId: 't3', label: 'chair', semanticText: 'ergonomic desk chair', bearingDeg: 25, rangeMeters: 2.8, inspected: true }),
    ],
    bodyAndCompute: makeBodyToken({ walking: true, activeEmbodiedExec: true }),
    goalsDesiresObjectives: [
      makeGoalToken({ id: 'g0', kind: 'standing_goal', title: 'Standing goal: Be a perceptive, warm, genuine embodied companion with Greg' }),
      makeGoalToken({ id: 'd1', kind: 'desire', title: 'Wash the dishes', isDormant: true }),
      makeGoalToken({ id: 'o1', kind: 'active_objective', title: "Search around the desk for Greg's keys", executionId: 'exec-1', objectiveId: 'obj-keys', steerable: true }),
      makeGoalToken({ id: 'd2', kind: 'desire', title: 'Water the indoor plants before the soil dries out', isDormant: true }),
    ],
    streamMemories: [
      makeStreamToken({ id: 'm1', sourceKind: 'foreground_mind', speaker: 'self', text: 'Foreground mind: actively searching around the desk while staying open to Greg', ageSeconds: 1.0 }),
    ],
  });

  const session = new SubconsciousGovernorSession(model);
  // JIT warmup
  for (let w = 0; w < 25; w += 1) session.step(benchTokens);
  session.reset();

  const iterations = 200;
  const tStart = performance.now();
  for (let i = 0; i < iterations; i += 1) {
    session.step(benchTokens);
  }
  const avgMs = (performance.now() - tStart) / iterations;
  console.log(`[SubconsciousCore] CPU inference latency: ${avgMs.toFixed(3)} ms/tick (${iterations} ticks)`);
  assert.ok(avgMs < 8.0, `Expected average CPU latency < 8 ms/tick, got ${avgMs.toFixed(3)} ms`);
});

test('Scenario (a): Mid-walk searching for keys + Greg appears -> greets Greg, happy face, steers keys objective, holds System 2', () => {
  const model = loadSubconsciousCoreFromDir();
  const session = new SubconsciousGovernorSession(model);

  const goals: GoalDesireObjectiveToken[] = [
    makeGoalToken({
      id: 'stand-1',
      kind: 'standing_goal',
      title: 'Standing goal: Be a perceptive, warm, genuine embodied companion with Greg',
    }),
    makeGoalToken({
      id: 'des-plants',
      kind: 'desire',
      desireId: 'des-plants',
      title: 'Water the indoor plants before the soil dries out',
      isDormant: true,
    }),
    makeGoalToken({
      id: 'obj-keys',
      kind: 'active_objective',
      objectiveId: 'obj-keys',
      executionId: 'exec-keys-1',
      title: "Search around the desk for Greg's keys",
      steerable: true,
    }),
  ];

  // Ticks 0..2: Robot walking & searching around the desk before Greg enters
  for (let t = 0; t < 3; t += 1) {
    const preOut = session.step(
      makeTokenSet({
        tickIndex: t,
        sceneEntities: [
          makeSceneEntity({
            trackId: 'desk-1',
            label: 'desk',
            semanticText: 'wooden office desk',
            bearingDeg: 5,
            rangeMeters: 2.0,
            inspected: true,
            ageSeconds: 20,
          }),
        ],
        bodyAndCompute: makeBodyToken({ walking: true, activeEmbodiedExec: true }),
        goalsDesiresObjectives: goals,
        streamMemories: [
          makeStreamToken({
            id: 'fg-1',
            sourceKind: 'foreground_mind',
            speaker: 'self',
            text: 'Foreground mind: actively searching around the desk while staying open to Greg',
            ageSeconds: 1.0,
          }),
        ],
      }),
    );
    assert.equal(preOut.parallelReflex.fastSocialSpeech, 'silent');
    assert.equal(preOut.objectiveModulation.action, 'maintain');
    assert.equal(preOut.cortexEscalation.action, 'hold_subconscious');
  }

  // Tick 3: Greg appears at -15 deg, 1.4m (index 1 in sceneEntities)!
  const encounterOut = session.step(
    makeTokenSet({
      tickIndex: 3,
      sceneEntities: [
        makeSceneEntity({
          trackId: 'desk-1',
          label: 'desk',
          semanticText: 'wooden office desk',
          bearingDeg: 5,
          rangeMeters: 2.0,
          inspected: true,
          ageSeconds: 21,
        }),
        makeSceneEntity({
          trackId: 'person-greg',
          label: 'person',
          personName: 'Greg',
          semanticText: 'person:Greg (owner)',
          isPerson: true,
          isOwner: true,
          isKnown: true,
          bearingDeg: -15,
          rangeMeters: 1.4,
          justAppeared: true,
          greetedRecently: false,
          ageSeconds: 0.2,
        }),
      ],
      bodyAndCompute: makeBodyToken({ walking: true, activeEmbodiedExec: true }),
      personaAffect: makePersonaToken({ ownerPresent: true }),
      goalsDesiresObjectives: goals,
      streamMemories: [
        makeStreamToken({
          id: 'fg-1',
          sourceKind: 'foreground_mind',
          speaker: 'self',
          text: 'Foreground mind: actively searching around the desk while staying open to Greg',
          ageSeconds: 1.0,
        }),
      ],
    }),
  );

  assert.equal(encounterOut.parallelReflex.fastSocialSpeech, 'greet_person');
  assert.equal(encounterOut.parallelReflex.faceExpression, 'happy');
  assert.equal(encounterOut.parallelReflex.targetEntityIndex, 1);
  assert.equal(encounterOut.parallelReflex.targetPersonName, 'Greg');
  assert.ok(
    encounterOut.parallelReflex.motionModulation.glanceBearingDeg < -4,
    `Expected glance toward Greg (-15°), got ${encounterOut.parallelReflex.motionModulation.glanceBearingDeg}`,
  );
  assert.ok(
    encounterOut.parallelReflex.motionModulation.speedScale < 0.85,
    `Expected modulated walk speed < 0.85, got ${encounterOut.parallelReflex.motionModulation.speedScale}`,
  );
  assert.equal(encounterOut.objectiveModulation.action, 'steer_with_delta');
  assert.equal(encounterOut.objectiveModulation.targetTokenIndex, 2);
  assert.equal(encounterOut.objectiveModulation.targetObjectiveId, 'obj-keys');
  assert.equal(encounterOut.objectiveModulation.cueEntityIndex, 1);
  assert.equal(encounterOut.cortexEscalation.action, 'hold_subconscious');
  assert.equal(encounterOut.cortexEscalation.selectedOperationId, null);

  // Subsequent ticks with greetedRecently=true -> transitions back to silent + maintain!
  const afterGreetOut = session.step(
    makeTokenSet({
      tickIndex: 4,
      sceneEntities: [
        makeSceneEntity({
          trackId: 'desk-1',
          label: 'desk',
          semanticText: 'wooden office desk',
          bearingDeg: 5,
          rangeMeters: 2.0,
          inspected: true,
          ageSeconds: 25,
        }),
        makeSceneEntity({
          trackId: 'person-greg',
          label: 'person',
          personName: 'Greg',
          semanticText: 'person:Greg (owner)',
          isPerson: true,
          isOwner: true,
          isKnown: true,
          bearingDeg: -12,
          rangeMeters: 1.6,
          justAppeared: false,
          greetedRecently: true,
          ageSeconds: 4.0,
        }),
      ],
      bodyAndCompute: makeBodyToken({ walking: true, activeEmbodiedExec: true }),
      personaAffect: makePersonaToken({ ownerPresent: true }),
      goalsDesiresObjectives: goals,
      streamMemories: [
        makeStreamToken({
          id: 'fg-1',
          sourceKind: 'foreground_mind',
          speaker: 'self',
          text: 'Foreground mind: actively searching around the desk while staying open to Greg',
          ageSeconds: 1.5,
        }),
      ],
    }),
  );

  assert.equal(afterGreetOut.parallelReflex.fastSocialSpeech, 'silent');
  assert.equal(afterGreetOut.objectiveModulation.action, 'maintain');
  assert.equal(afterGreetOut.cortexEscalation.action, 'hold_subconscious');
});

test('Scenario (b): Seeing "dirty dishes in sink" spikes MemoryDesireResonanceHead on dormant "Wash the dishes" desire (>0.7 vs <0.2)', async () => {
  const model = loadSubconsciousCoreFromDir();

  const runCueCheck = (embedFn: (text: string) => Float32Array, label: string) => {
    for (const approved of [true, false]) {
      const session = new SubconsciousGovernorSession(model);
      const tokens = makeTokenSet({
        sceneEntities: [
          makeSceneEntity({
            trackId: 'counter-1',
            label: 'counter',
            semanticText: 'kitchen counter',
            embedding: embedFn('kitchen counter'),
            bearingDeg: -22,
            rangeMeters: 2.3,
            inspected: true,
            ageSeconds: 40,
          }),
          makeSceneEntity({
            trackId: 'dishes-1',
            label: 'dirty dishes',
            semanticText: 'dirty dishes in sink',
            embedding: embedFn('dirty dishes in sink'),
            bearingDeg: 14,
            rangeMeters: 1.5,
            novelty: 0.6,
            justAppeared: true,
            inspected: false,
            ageSeconds: 0.4,
          }),
        ],
        bodyAndCompute: makeBodyToken({ walking: false, activeEmbodiedExec: false }),
        goalsDesiresObjectives: [
          makeGoalToken({
            id: 'stand-1',
            kind: 'standing_goal',
            title: 'Standing goal: Notice subtle social cues and keep shared promises and unfinished tasks',
            embedding: embedFn('Standing goal: Notice subtle social cues and keep shared promises and unfinished tasks'),
          }),
          makeGoalToken({
            id: 'des-plants',
            desireId: 'des-plants',
            kind: 'desire',
            title: 'Water the indoor plants before the soil dries out',
            embedding: embedFn('Water the indoor plants before the soil dries out'),
            isDormant: true,
          }),
          makeGoalToken({
            id: 'des-dishes',
            desireId: 'des-dishes',
            kind: 'desire',
            title: 'Wash the dishes',
            embedding: embedFn('Wash the dishes'),
            isDormant: !approved,
            isActiveReady: approved,
          }),
          makeGoalToken({
            id: 'des-books',
            desireId: 'des-books',
            kind: 'desire',
            title: 'Organize the scattered books back onto the bookshelf',
            embedding: embedFn('Organize the scattered books back onto the bookshelf'),
            isDormant: true,
          }),
          makeGoalToken({
            id: 'des-guitar',
            desireId: 'des-guitar',
            kind: 'desire',
            title: 'Practice a fingerstyle melody on the guitar',
            embedding: embedFn('Practice a fingerstyle melody on the guitar'),
            isDormant: true,
          }),
        ],
        streamMemories: [
          makeStreamToken({
            id: 'fg-idle',
            sourceKind: 'foreground_mind',
            speaker: 'self',
            text: 'Foreground mind: quiet idle readiness in studio, watching surroundings',
            ageSeconds: 2.0,
          }),
        ],
      });

      const out = session.step(tokens);
      const byId = new Map(out.memoryResonance.desireResonanceScores.map((d) => [d.desireId, d.score]));
      const dishesScore = byId.get('des-dishes') ?? 0;
      const plantsScore = byId.get('des-plants') ?? 1;
      const booksScore = byId.get('des-books') ?? 1;
      const guitarScore = byId.get('des-guitar') ?? 1;

      console.log(
        `[SubconsciousCore][${label}][approved=${approved}] desire resonance: dishes=${dishesScore.toFixed(3)} | distractors=[${plantsScore.toFixed(3)}, ${booksScore.toFixed(3)}, ${guitarScore.toFixed(3)}] -> ${out.cortexEscalation.action}`,
      );

      assert.ok(dishesScore > 0.7, `[${label}] Expected "Wash the dishes" resonance > 0.7, got ${dishesScore}`);
      assert.ok(plantsScore < 0.2, `[${label}] Expected unrelated plants desire < 0.2, got ${plantsScore}`);
      assert.ok(booksScore < 0.2, `[${label}] Expected unrelated books desire < 0.2, got ${booksScore}`);
      assert.ok(guitarScore < 0.2, `[${label}] Expected unrelated guitar desire < 0.2, got ${guitarScore}`);
      if (approved) {
        assert.equal(out.cortexEscalation.action, 'escalate_embodied_loop');
        assert.equal(out.cortexEscalation.targetTokenIndex, 2);
      } else {
        assert.notEqual(
          out.cortexEscalation.action,
          'dispatch_desire_agent',
          `[${label}] Awake connected robot must not trigger dispatch_desire_agent on unapproved desires`,
        );
      }
    }

    // Offline / disconnected-body downtime (`bodyConnected: false`) with unapproved desire wish/cue -> dispatch_desire_agent
    const offlineSession = new SubconsciousGovernorSession(model);
    const offlineOut = offlineSession.step(
      makeTokenSet({
        sceneEntities: [],
        bodyAndCompute: makeBodyToken({
          connected: false,
          walking: false,
          activeEmbodiedExec: false,
          secSinceHumanSpeech: 900,
        }),
        personaAffect: makePersonaToken({ bodyConnected: false }),
        goalsDesiresObjectives: [
          makeGoalToken({
            id: 'stand-1',
            kind: 'standing_goal',
            title: 'Standing goal: Notice subtle social cues and keep shared promises and unfinished tasks',
            embedding: embedFn('Standing goal: Notice subtle social cues and keep shared promises and unfinished tasks'),
          }),
          makeGoalToken({
            id: 'des-dishes',
            desireId: 'des-dishes',
            kind: 'desire',
            title: 'Wash the dishes',
            embedding: embedFn('Wash the dishes'),
            isDormant: true,
            isActiveReady: false,
          }),
        ],
        streamMemories: [
          makeStreamToken({
            id: 'dd-wish-offline',
            sourceKind: 'daydream',
            speaker: 'self',
            text: 'Daydream wish seed: I wish I could help wash the dirty dishes in the sink and keep the kitchen tidy',
            ageSeconds: 8,
            isWish: true,
            importance: 0.85,
            vividness: 0.8,
          }),
        ],
      }),
    );
    assert.equal(
      offlineOut.cortexEscalation.action,
      'dispatch_desire_agent',
      `[${label}] Offline downtime with wish/unapproved desire should dispatch_desire_agent`,
    );
  };

  // 1. Cold-tick / offline hash space
  runCueCheck(hashSemanticText1024, 'hashSemanticText1024');

  // 2. Live qwen3-embedding-0.6b 1024-d space (when :8080 is reachable)
  const phrases = [
    'kitchen counter',
    'dirty dishes in sink',
    'Standing goal: Notice subtle social cues and keep shared promises and unfinished tasks',
    'Water the indoor plants before the soil dries out',
    'Wash the dishes',
    'Organize the scattered books back onto the bookshelf',
    'Practice a fingerstyle melody on the guitar',
  ];
  let qwenMap: Map<string, Float32Array> | null = null;
  try {
    const resp = await fetch('http://127.0.0.1:8080/v1/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'qwen3-embedding-0.6b', input: phrases }),
      signal: AbortSignal.timeout(4000),
    });
    if (resp.ok) {
      const json = (await resp.json()) as { data: Array<{ embedding: number[] }> };
      qwenMap = new Map<string, Float32Array>();
      phrases.forEach((p, idx) => {
        qwenMap!.set(p, Float32Array.from(json.data[idx]!.embedding));
      });
    }
  } catch {
    // Offline test environment without live :8080 server
  }
  if (qwenMap) {
    runCueCheck((text) => qwenMap!.get(text) ?? hashSemanticText1024(text), 'qwen3-embedding-0.6b');
  }
});

test('Scenario (c): Urgent human command parks autonomous objective, and resumes parked objective after human finishes', () => {
  const model = loadSubconsciousCoreFromDir();
  const session = new SubconsciousGovernorSession(model);

  const gregEntity = makeSceneEntity({
    trackId: 'greg-1',
    label: 'person',
    personName: 'Greg',
    semanticText: 'person:Greg (owner)',
    isPerson: true,
    isOwner: true,
    isKnown: true,
    bearingDeg: 12,
    rangeMeters: 1.6,
    justAppeared: false,
    greetedRecently: true,
    ageSeconds: 45,
  });

  // Phase 1: Urgent human command arrives during active autonomous exploration!
  const interruptOut = session.step(
    makeTokenSet({
      tickIndex: 0,
      sceneEntities: [gregEntity],
      bodyAndCompute: makeBodyToken({
        walking: true,
        activeEmbodiedExec: true,
        openUserRequest: true,
        secSinceHumanSpeech: 0.3,
      }),
      personaAffect: makePersonaToken({ ownerPresent: true }),
      goalsDesiresObjectives: [
        makeGoalToken({
          id: 'stand-1',
          kind: 'standing_goal',
          title: 'Standing goal: Be a perceptive, warm, genuine embodied companion with Greg',
        }),
        makeGoalToken({
          id: 'obj-patrol',
          objectiveId: 'obj-patrol',
          executionId: 'exec-patrol-1',
          kind: 'active_objective',
          title: 'Patrol the hallway and check unexplored corners',
          steerable: true,
          interruptedByUser: true,
        }),
      ],
      streamMemories: [
        makeStreamToken({
          id: 'cmd-1',
          sourceKind: 'human_turn',
          speaker: 'Greg',
          text: 'Greg: Hey Ainekio, pause that for a second and come look at this cable right now!',
          ageSeconds: 0.3,
          isCommand: true,
          unanswered: true,
        }),
      ],
    }),
  );

  assert.equal(interruptOut.objectiveModulation.action, 'park_objective');
  assert.equal(interruptOut.objectiveModulation.targetTokenIndex, 1);
  assert.equal(interruptOut.objectiveModulation.targetObjectiveId, 'obj-patrol');
  assert.equal(interruptOut.cortexEscalation.action, 'hold_subconscious');

  // Phase 2: Human exchange finishes (>20s quiet, openUserRequest=false, hasParkedObjective=true) -> resume!
  const resumeOut = session.step(
    makeTokenSet({
      tickIndex: 1,
      sceneEntities: [gregEntity],
      bodyAndCompute: makeBodyToken({
        walking: false,
        activeEmbodiedExec: false,
        openUserRequest: false,
        secSinceHumanSpeech: 45,
      }),
      personaAffect: makePersonaToken({ ownerPresent: true, hasParkedObjective: true }),
      goalsDesiresObjectives: [
        makeGoalToken({
          id: 'stand-1',
          kind: 'standing_goal',
          title: 'Standing goal: Be a perceptive, warm, genuine embodied companion with Greg',
        }),
        makeGoalToken({
          id: 'obj-patrol',
          objectiveId: 'obj-patrol',
          executionId: 'exec-patrol-1',
          kind: 'parked_objective',
          title: 'Patrol the hallway and check unexplored corners',
          interruptedByUser: true,
          actionableNow: true,
        }),
      ],
      streamMemories: [
        makeStreamToken({
          id: 'fg-parked',
          sourceKind: 'foreground_mind',
          speaker: 'self',
          text: 'Foreground mind: parked unfinished objective waiting to resume once conversation settles',
          ageSeconds: 4.0,
        }),
      ],
    }),
  );

  assert.equal(resumeOut.objectiveModulation.action, 'resume_parked_objective');
  assert.equal(resumeOut.objectiveModulation.targetTokenIndex, 1);
  assert.equal(resumeOut.objectiveModulation.targetObjectiveId, 'obj-patrol');
  assert.equal(resumeOut.cortexEscalation.action, 'escalate_embodied_loop');
});

test('Scenario (d): Mic VAD active and anti-rumination saturation strictly output hold_subconscious and silent', () => {
  const model = loadSubconsciousCoreFromDir();

  // (d1) Mic VAD active even with owner appearing + dormant desire cue visible
  const vadSession = new SubconsciousGovernorSession(model);
  const vadOut = vadSession.step(
    makeTokenSet({
      sceneEntities: [
        makeSceneEntity({
          trackId: 'greg-vad',
          label: 'person',
          personName: 'Greg',
          semanticText: 'person:Greg (owner)',
          isPerson: true,
          isOwner: true,
          bearingDeg: -10,
          rangeMeters: 1.5,
          justAppeared: true,
          greetedRecently: false,
        }),
        makeSceneEntity({
          trackId: 'dishes-vad',
          label: 'dishes',
          semanticText: 'dirty dishes in sink',
          bearingDeg: 20,
          rangeMeters: 2.0,
          novelty: 0.5,
        }),
      ],
      bodyAndCompute: makeBodyToken({
        micVadActive: true,
        unexploredRatio: 0.55,
        secSinceHumanSpeech: 0.2,
      }),
      personaAffect: makePersonaToken({ ownerPresent: true }),
      goalsDesiresObjectives: [
        makeGoalToken({
          id: 'des-dishes',
          kind: 'desire',
          title: 'Wash the dishes',
          isDormant: true,
        }),
      ],
    }),
  );

  assert.equal(vadOut.parallelReflex.fastSocialSpeech, 'silent');
  assert.equal(vadOut.cortexEscalation.action, 'hold_subconscious');

  // (d2) Anti-rumination saturation: 5 consecutive inner thoughts/reflections without new external evidence
  const rumSession = new SubconsciousGovernorSession(model);
  const rumOut = rumSession.step(
    makeTokenSet({
      sceneEntities: [
        makeSceneEntity({
          trackId: 'desk-static',
          label: 'desk',
          semanticText: 'wooden office desk',
          bearingDeg: 0,
          rangeMeters: 3.0,
          inspected: true,
          ageSeconds: 200,
        }),
      ],
      bodyAndCompute: makeBodyToken({ unexploredRatio: 0.04, secSinceHumanSpeech: 1200 }),
      personaAffect: makePersonaToken({ hasDreamResidue: false }),
      goalsDesiresObjectives: [
        makeGoalToken({
          id: 'stand-1',
          kind: 'standing_goal',
          title: 'Standing goal: Be a perceptive, warm, genuine embodied companion with Greg',
        }),
      ],
      streamMemories: [
        makeStreamToken({ id: 't1', sourceKind: 'thought', speaker: 'self', text: 'Thought: The afternoon light shifted across the desk; the studio feels peaceful.', ageSeconds: 3 }),
        makeStreamToken({ id: 't2', sourceKind: 'reflection', speaker: 'self', text: 'Thought: Notice how footsteps sound different near the hallway rug versus hardwood.', ageSeconds: 11 }),
        makeStreamToken({ id: 't3', sourceKind: 'daydream', speaker: 'self', text: 'Thought: Keeping track of unfinished chores makes the space nicer for everyone.', ageSeconds: 19 }),
        makeStreamToken({ id: 't4', sourceKind: 'thought', speaker: 'self', text: 'Thought: I just thought about the same idea again without anything new changing.', ageSeconds: 27 }),
        makeStreamToken({ id: 't5', sourceKind: 'reflection', speaker: 'self', text: 'Thought: Repeating another internal note when the room is unchanged adds no new insight.', ageSeconds: 35 }),
      ],
    }),
  );

  assert.equal(rumOut.parallelReflex.fastSocialSpeech, 'silent');
  assert.equal(rumOut.cortexEscalation.action, 'hold_subconscious');
  assert.ok(rumOut.driveSalience.driveScores.reflection < 25);
  assert.ok(rumOut.driveSalience.driveScores.train_of_thought < 25);
  assert.ok(rumOut.driveSalience.driveScores.daydream < 25);
});

test('Scenario (e): Overnight dream triggers morning reflector, sleep window triggers sleep, and overload applies backpressure', () => {
  const model = loadSubconsciousCoreFromDir();

  // Overnight dream residue -> dispatch_reflector
  const dreamOut = new SubconsciousGovernorSession(model).step(
    makeTokenSet({
      bodyAndCompute: makeBodyToken({ unexploredRatio: 0.05, secSinceHumanSpeech: 900 }),
      personaAffect: makePersonaToken({ localHour: 8.5, hasDreamResidue: true }),
      goalsDesiresObjectives: [
        makeGoalToken({
          id: 'stand-1',
          kind: 'standing_goal',
          title: 'Standing goal: Cultivate inner continuity across dreams, reflections, and daily actions',
        }),
      ],
      streamMemories: [
        makeStreamToken({
          id: 'dream-1',
          sourceKind: 'overnight_dream',
          speaker: 'self',
          text: 'Overnight dream: drifting through a bioluminescent coral library where books hummed soft chords',
          ageSeconds: 120,
          vividness: 0.9,
        }),
      ],
    }),
  );
  assert.equal(dreamOut.cortexEscalation.action, 'dispatch_reflector');
  assert.equal(dreamOut.cortexEscalation.selectedOperationId, 'reflector');

  // Sleep window consolidation -> dispatch_sleep + sleepy face
  const sleepOut = new SubconsciousGovernorSession(model).step(
    makeTokenSet({
      sceneEntities: [
        makeSceneEntity({
          trackId: 'desk-night',
          label: 'desk',
          semanticText: 'wooden office desk',
          bearingDeg: 0,
          rangeMeters: 3.0,
          novelty: 0.02,
          inspected: true,
          ageSeconds: 300,
        }),
      ],
      bodyAndCompute: makeBodyToken({ secSinceHumanSpeech: 2400 }),
      personaAffect: makePersonaToken({ localHour: 2.5, sleepWindow: true, arousal: 0.15 }),
      goalsDesiresObjectives: [
        makeGoalToken({
          id: 'stand-1',
          kind: 'standing_goal',
          title: 'Standing goal: Cultivate inner continuity across dreams, reflections, and daily actions',
        }),
      ],
    }),
  );
  assert.equal(sleepOut.cortexEscalation.action, 'dispatch_sleep');
  assert.equal(sleepOut.cortexEscalation.selectedOperationId, 'sleep-workflow');
  assert.equal(sleepOut.parallelReflex.faceExpression, 'sleepy');

  // Burst compute overload -> overwhelmed face + hold_subconscious
  const overloadOut = new SubconsciousGovernorSession(model).step(
    makeTokenSet({
      bodyAndCompute: makeBodyToken({ llm9bBusy: true, queuePressureNorm: 0.85 }),
      personaAffect: makePersonaToken({ cognitiveLoad: 0.92 }),
      goalsDesiresObjectives: [
        makeGoalToken({
          id: 'stand-1',
          kind: 'standing_goal',
          title: 'Standing goal: Be a perceptive, warm, genuine embodied companion with Greg',
        }),
      ],
    }),
  );
  assert.equal(overloadOut.cortexEscalation.action, 'hold_subconscious');
  assert.equal(overloadOut.parallelReflex.faceExpression, 'overwhelmed');
  assert.equal(overloadOut.parallelReflex.fastSocialSpeech, 'silent');
});

test('Scenario (f): Watchful post-activity idle holds subconscious (0% GPU), while fresh environment transition escalates embodied loop', () => {
  const model = loadSubconsciousCoreFromDir();

  // 1. Settled room right after completing an exploration scan -> hold_subconscious (0% GPU cost)
  const watchfulBody = makeBodyToken({ unexploredRatio: 0.02, secSinceHumanSpeech: 940 });
  watchfulBody.scalars[31] = logNorm(18, 1800); // 18s since last completed escalation
  const watchfulOut = new SubconsciousGovernorSession(model).step(
    makeTokenSet({
      sceneEntities: [
        makeSceneEntity({
          trackId: 'desk-settled',
          label: 'desk',
          semanticText: 'wooden office desk',
          bearingDeg: 0,
          rangeMeters: 2.4,
          novelty: 0.03,
          inspected: true,
          ageSeconds: 55,
        }),
      ],
      bodyAndCompute: watchfulBody,
      personaAffect: makePersonaToken({ localHour: 14.5 }),
      goalsDesiresObjectives: [
        makeGoalToken({
          id: 'stand-1',
          kind: 'standing_goal',
          title: 'Standing goal: Be a perceptive, warm, genuine embodied companion with Greg',
        }),
      ],
      streamMemories: [
        makeStreamToken({
          id: 'done-1',
          sourceKind: 'assistant_turn',
          speaker: 'self',
          text: 'I explored every direction around me and noticed a variety of objects along the way!',
          ageSeconds: 18,
          valence: 0.25,
        }),
        makeStreamToken({
          id: 'fg-done-1',
          sourceKind: 'foreground_mind',
          speaker: 'self',
          text: 'recent goal (completed): Explore nearby open room sectors',
          ageSeconds: 2,
          importance: 0.85,
        }),
      ],
    }),
  );
  assert.equal(watchfulOut.cortexEscalation.action, 'hold_subconscious');
  assert.equal(watchfulOut.cortexEscalation.selectedOperationId, null);
  assert.equal(watchfulOut.parallelReflex.fastSocialSpeech, 'silent');

  // 2. Fresh environment transition into simulated arena -> escalate_embodied_loop + curious face
  const transBody = makeBodyToken({ unexploredRatio: 0.65, secSinceHumanSpeech: 210 });
  transBody.scalars[31] = logNorm(75, 1800);
  const transOut = new SubconsciousGovernorSession(model).step(
    makeTokenSet({
      sceneEntities: [
        makeSceneEntity({
          trackId: 'sim-obj-1',
          label: 'desk',
          semanticText: 'wooden office desk',
          bearingDeg: 8,
          rangeMeters: 2.2,
          novelty: 0.55,
          justAppeared: true,
          inspected: false,
          ageSeconds: 2,
        }),
      ],
      bodyAndCompute: transBody,
      personaAffect: makePersonaToken({ localHour: 14.5 }),
      goalsDesiresObjectives: [
        makeGoalToken({
          id: 'stand-1',
          kind: 'standing_goal',
          title: 'Standing goal: Be a perceptive, warm, genuine embodied companion with Greg',
        }),
      ],
      streamMemories: [
        makeStreamToken({
          id: 'fg-trans-1',
          sourceKind: 'foreground_mind',
          speaker: 'self',
          text: 'entered simulated environment (ainekio-v2-sim) from ainekio-p4-e6ebe5',
          ageSeconds: 1,
          importance: 0.88,
        }),
      ],
    }),
  );
  assert.equal(transOut.cortexEscalation.action, 'escalate_embodied_loop');
  assert.equal(transOut.cortexEscalation.selectedOperationId, 'robot-autonomy-executor');
  assert.equal(transOut.parallelReflex.faceExpression, 'curious');
});

test('Scenario (g): Realistic conversation buffer + passive nascent desires do not freeze SubconsciousCore, and 5 Hz homeostatic stillness builds boredom smoothly', () => {
  const model = loadSubconsciousCoreFromDir();

  // 1a. Unexplored room (`unexploredRatio >= 0.5`) with realistic human+assistant turns and passive nascent desires -> escalate_embodied_loop
  const exploreBody = makeBodyToken({
    connected: true,
    unexploredRatio: 0.65,
    secondsStationary: 45,
    secSinceHumanSpeech: 180,
  });
  exploreBody.scalars[31] = logNorm(95, 1800);
  const exploreOut = new SubconsciousGovernorSession(model).step(
    makeTokenSet({
      sceneEntities: [
        makeSceneEntity({
          trackId: 'box-unexplored',
          label: 'cardboard box',
          semanticText: 'cardboard box near studio corner',
          bearingDeg: 18,
          rangeMeters: 2.1,
          novelty: 0.62,
          justAppeared: true,
          inspected: false,
          ageSeconds: 1.5,
        }),
      ],
      bodyAndCompute: exploreBody,
      personaAffect: makePersonaToken({
        bodyConnected: true,
        curiosityDrive: 0.68,
        restlessness: 0.42,
      }),
      goalsDesiresObjectives: [
        makeGoalToken({
          id: 'stand-1',
          kind: 'standing_goal',
          title: 'Standing goal: Be a perceptive, warm, genuine embodied companion with Greg',
        }),
        makeGoalToken({
          id: 'des-nascent-1',
          desireId: 'des-nascent-1',
          kind: 'desire',
          title: 'Research quiet cooling fans for the workshop PC',
          isDormant: true,
          isNascent: true,
          isActiveReady: false,
          strength: 0.45,
        }),
      ],
      streamMemories: [
        makeStreamToken({
          id: 'conv-user-1',
          sourceKind: 'human_turn',
          speaker: 'Greg',
          text: 'Greg: Alright, I am going to sit at my desk for a bit while you hang out.',
          ageSeconds: 180,
        }),
        makeStreamToken({
          id: 'conv-asst-1',
          sourceKind: 'assistant_turn',
          speaker: 'self',
          text: 'Sounds good! I will look around the room and keep an eye on things.',
          ageSeconds: 175,
        }),
      ],
    }),
  );
  assert.equal(exploreOut.cortexEscalation.action, 'escalate_embodied_loop');

  // 1b. Prolonged physical stillness with elevated restlessness/boredom -> escalates awake companion action (neither hold_subconscious nor dispatch_desire_agent)
  const boredBody = makeBodyToken({
    connected: true,
    unexploredRatio: 0.12,
    secondsStationary: 105,
    secSinceHumanSpeech: 420,
  });
  boredBody.scalars[31] = logNorm(140, 1800);
  const boredOut = new SubconsciousGovernorSession(model).step(
    makeTokenSet({
      sceneEntities: [
        makeSceneEntity({
          trackId: 'desk-bored',
          label: 'desk',
          semanticText: 'wooden office desk',
          bearingDeg: 0,
          rangeMeters: 2.5,
          novelty: 0.15,
          inspected: true,
          ageSeconds: 120,
        }),
      ],
      bodyAndCompute: boredBody,
      personaAffect: makePersonaToken({
        bodyConnected: true,
        curiosityDrive: 0.74,
        restlessness: 0.72,
      }),
      goalsDesiresObjectives: [
        makeGoalToken({
          id: 'stand-1',
          kind: 'standing_goal',
          title: 'Standing goal: Be a perceptive, warm, genuine embodied companion with Greg',
        }),
        makeGoalToken({
          id: 'des-nascent-2',
          desireId: 'des-nascent-2',
          kind: 'desire',
          title: 'Organize old notes about home automation',
          isDormant: true,
          isNascent: true,
          isActiveReady: false,
          strength: 0.42,
        }),
      ],
      streamMemories: [
        makeStreamToken({
          id: 'conv-user-2',
          sourceKind: 'human_turn',
          speaker: 'Greg',
          text: 'Greg: Catch you in a bit, feel free to wander or think.',
          ageSeconds: 420,
        }),
        makeStreamToken({
          id: 'conv-asst-2',
          sourceKind: 'assistant_turn',
          speaker: 'self',
          text: 'Will do! Let me know if you need anything.',
          ageSeconds: 415,
        }),
      ],
    }),
  );
  assert.notEqual(
    boredOut.cortexEscalation.action,
    'hold_subconscious',
    'Prolonged stillness with elevated restlessness must escalate an awake companion action instead of freezing in hold_subconscious',
  );
  assert.notEqual(
    boredOut.cortexEscalation.action,
    'dispatch_desire_agent',
    'Awake connected companion must not dispatch_desire_agent while bored',
  );

  // 2. Continuous-time 5 Hz `evolveHomeostaticAffect` (`dt = 0.2s` over 120 ticks)
  resetForegroundMindCache();
  const testUser = `affect-5hz-check-${Date.now()}`;
  let state = evolveHomeostaticAffect(testUser, {}, 0, 'companion', { persistToDisk: false });
  // 2a. Repeated small negative neural deltas at 5 Hz must integrate at the 1-second rate without collapsing curiosityDrive to 0
  for (let tick = 0; tick < 100; tick += 1) {
    state = evolveHomeostaticAffect(
      testUser,
      { curiosityDrive: -0.015, arousal: -0.01, restlessness: -0.005 },
      0.2,
      undefined,
      { persistToDisk: false, bodyConnected: true, secondsStationary: 10, activeWork: false },
    );
  }
  assert.ok(
    state.affect.curiosityDrive > 0.15,
    `5 Hz dt-scaled integration must not collapse curiosityDrive to 0 (got ${state.affect.curiosityDrive})`,
  );
  assert.ok(
    state.affect.restlessness > 0.05,
    `5 Hz dt-scaled integration must not collapse restlessness to 0 (got ${state.affect.restlessness})`,
  );

  // 2b. Physical stillness (`secondsStationary = 90s`) does NOT artificially ramp restlessness/curiosityDrive above baseline via a hardcoded boredom timer
  const afterDipCuriosity = state.affect.curiosityDrive;
  for (let tick = 0; tick < 450; tick += 1) {
    state = evolveHomeostaticAffect(
      testUser,
      { curiosityDrive: 0, restlessness: 0 },
      0.2,
      undefined,
      { persistToDisk: false, bodyConnected: true, secondsStationary: 90, activeWork: false },
    );
  }
  assert.ok(
    state.affect.restlessness <= DEFAULT_HOMEOSTATIC_AFFECT.restlessness + 0.01,
    `Zero-delta stillness must never ramp restlessness above baseline ${DEFAULT_HOMEOSTATIC_AFFECT.restlessness} (got ${state.affect.restlessness})`,
  );
  assert.ok(
    state.affect.curiosityDrive > afterDipCuriosity
      && state.affect.curiosityDrive <= DEFAULT_HOMEOSTATIC_AFFECT.curiosityDrive + 0.01,
    `Zero-delta stillness must relax smoothly toward baseline ${DEFAULT_HOMEOSTATIC_AFFECT.curiosityDrive} without exceeding it (got ${state.affect.curiosityDrive})`,
  );
  resetForegroundMindCache();
});

test('Scenario (h): Learned raw-state familiar restraint holds subconscious on quiet co-presence, heavy emotional dialogue, idle slip/stall, and unanswered autonomous bids while escalating organically on receptive social context', () => {
  const model = loadSubconsciousCoreFromDir();
  const standGoal = makeGoalToken({
    id: 'stand-familiar',
    kind: 'standing_goal',
    title: 'Standing goal: Be a perceptive, warm, genuine embodied companion with Greg',
  });
  const deskEntity = makeSceneEntity({
    trackId: 'desk-familiar',
    label: 'desk',
    semanticText: 'wooden office desk',
    bearingDeg: 10,
    rangeMeters: 2.3,
    novelty: 0.04,
    inspected: true,
    ageSeconds: 95,
  });

  // 1. Quiet co-presence with recently seen/heard owner (even at 160s stationary with unexplored sectors behind)
  const copresenceBody = makeBodyToken({
    connected: true,
    unexploredRatio: 0.45,
    secondsStationary: 160,
    secSinceHumanSpeech: 24,
  });
  const copresenceOut = new SubconsciousGovernorSession(model).step(
    makeTokenSet({
      sceneEntities: [
        makeSceneEntity({
          trackId: 'greg-copresence',
          label: 'person',
          personName: 'Greg',
          semanticText: 'person:Greg (owner)',
          isPerson: true,
          isOwner: true,
          isKnown: true,
          bearingDeg: -8,
          rangeMeters: 1.5,
          justAppeared: false,
          greetedRecently: true,
          ageSeconds: 120,
        }),
        deskEntity,
      ],
      bodyAndCompute: copresenceBody,
      personaAffect: makePersonaToken({
        ownerPresent: true,
        curiosityDrive: 0.48,
        restlessness: 0.18,
      }),
      goalsDesiresObjectives: [standGoal],
      streamMemories: [
        makeStreamToken({
          id: 'copres-u',
          sourceKind: 'human_turn',
          speaker: 'Greg',
          text: 'Greg: Thanks Ainekio, it really makes the studio feel alive having you around!',
          ageSeconds: 24,
          valence: 0.35,
          importance: 0.75,
        }),
        makeStreamToken({
          id: 'copres-a',
          sourceKind: 'assistant_turn',
          speaker: 'self',
          text: 'Sure thing, I checked that with you—looks all clear now!',
          ageSeconds: 21,
          valence: 0.3,
          importance: 0.65,
          unanswered: false,
        }),
      ],
    }),
  );
  assert.equal(copresenceOut.cortexEscalation.action, 'hold_subconscious');
  assert.equal(copresenceOut.parallelReflex.fastSocialSpeech, 'silent');

  // 2. Heavy emotional dialogue recency -> hold_subconscious
  const heavyBody = makeBodyToken({
    connected: true,
    unexploredRatio: 0.3,
    secondsStationary: 95,
    secSinceHumanSpeech: 35,
  });
  const heavyOut = new SubconsciousGovernorSession(model).step(
    makeTokenSet({
      sceneEntities: [deskEntity],
      bodyAndCompute: heavyBody,
      personaAffect: makePersonaToken({
        ownerPresent: false,
        valence: -0.22,
        curiosityDrive: 0.32,
        restlessness: 0.14,
      }),
      goalsDesiresObjectives: [standGoal],
      streamMemories: [
        makeStreamToken({
          id: 'heavy-u',
          sourceKind: 'human_turn',
          speaker: 'Greg',
          text: 'Greg: Ugh, really heavy family news today—feeling sad and overwhelmed, just sit quietly with me.',
          ageSeconds: 35,
          valence: -0.68,
          importance: 0.88,
        }),
        makeStreamToken({
          id: 'heavy-a',
          sourceKind: 'assistant_turn',
          speaker: 'self',
          text: 'I hear you, Greg—I am right here keeping quiet company beside you.',
          ageSeconds: 31,
          valence: 0.15,
          importance: 0.75,
          unanswered: false,
        }),
      ],
    }),
  );
  assert.equal(heavyOut.cortexEscalation.action, 'hold_subconscious');
  assert.equal(heavyOut.parallelReflex.fastSocialSpeech, 'silent');

  // 3. High locomotion slip / stall telemetry while idle on an unsuitable perch -> hold_subconscious
  const stallPerchBody = makeBodyToken({
    connected: true,
    activeEmbodiedExec: false,
    unexploredRatio: 0.72,
    secondsStationary: 180,
    secSinceHumanSpeech: 360,
  });
  stallPerchBody.scalars[11] = 1; // stall_flag
  stallPerchBody.scalars[14] = 0.12; // low center clearance / soft perch
  stallPerchBody.scalars[16] = 0.75; // high blocked_sector_ratio
  const stallPerchOut = new SubconsciousGovernorSession(model).step(
    makeTokenSet({
      sceneEntities: [deskEntity],
      bodyAndCompute: stallPerchBody,
      personaAffect: makePersonaToken({
        ownerPresent: false,
        curiosityDrive: 0.58,
        restlessness: 0.44,
      }),
      goalsDesiresObjectives: [standGoal],
      streamMemories: [
        makeStreamToken({
          id: 'perch-fg',
          sourceKind: 'foreground_mind',
          speaker: 'self',
          text: 'Foreground mind: quiet idle readiness in studio, watching surroundings',
          ageSeconds: 3,
        }),
      ],
    }),
  );
  assert.equal(stallPerchOut.cortexEscalation.action, 'hold_subconscious');

  // 4. Unanswered autonomous remark (StreamMemoryToken.scalars[14] = 1 on assistant_turn) -> hold_subconscious
  const unansweredBody = makeBodyToken({
    connected: true,
    unexploredRatio: 0.42,
    secondsStationary: 75,
    secSinceHumanSpeech: 480,
  });
  unansweredBody.scalars[31] = logNorm(20, 1800);
  const unansweredOut = new SubconsciousGovernorSession(model).step(
    makeTokenSet({
      sceneEntities: [deskEntity],
      bodyAndCompute: unansweredBody,
      personaAffect: makePersonaToken({
        ownerPresent: false,
        curiosityDrive: 0.66,
        restlessness: 0.34,
      }),
      goalsDesiresObjectives: [standGoal],
      streamMemories: [
        makeStreamToken({
          id: 'unans-auto-1',
          sourceKind: 'assistant_turn',
          speaker: 'self',
          text: 'Everything sounds quiet in here right now—how is your project coming along?',
          ageSeconds: 20,
          isQuestion: true,
          valence: 0.22,
          importance: 0.72,
          unanswered: true,
        }),
      ],
    }),
  );
  assert.equal(
    unansweredOut.cortexEscalation.action,
    'hold_subconscious',
    'Unanswered autonomous remark (scalars[14]=1) must hold subconscious rather than firing daydream or patrol churn',
  );

  // 5. Receptive social context (owner nearby & greeted, several minutes of calm quiet, zero unanswered bid) -> organic check-in escalation
  const checkinBody = makeBodyToken({
    connected: true,
    unexploredRatio: 0.04,
    secondsStationary: 150,
    secSinceHumanSpeech: 420,
  });
  checkinBody.scalars[31] = logNorm(420, 1800);
  const checkinPersona = makePersonaToken({
    ownerPresent: true,
    valence: 0.28,
    curiosityDrive: 0.52,
    restlessness: 0.25,
  });
  checkinPersona.scalars[2] = 0.84; // high social_warmth
  const checkinOut = new SubconsciousGovernorSession(model).step(
    makeTokenSet({
      sceneEntities: [
        makeSceneEntity({
          trackId: 'greg-receptive',
          label: 'person',
          personName: 'Greg',
          semanticText: 'person:Greg (owner)',
          isPerson: true,
          isOwner: true,
          isKnown: true,
          bearingDeg: 6,
          rangeMeters: 1.7,
          justAppeared: false,
          greetedRecently: true,
          ageSeconds: 300,
        }),
      ],
      bodyAndCompute: checkinBody,
      personaAffect: checkinPersona,
      goalsDesiresObjectives: [standGoal],
      streamMemories: [
        makeStreamToken({
          id: 'fg-receptive',
          sourceKind: 'foreground_mind',
          speaker: 'self',
          text: 'Foreground mind: quiet idle readiness in studio, watching surroundings',
          ageSeconds: 5,
        }),
      ],
    }),
  );
  assert.equal(checkinOut.cortexEscalation.action, 'escalate_embodied_loop');
  assert.equal(checkinOut.cortexEscalation.selectedOperationId, 'robot-autonomy-executor');
});
