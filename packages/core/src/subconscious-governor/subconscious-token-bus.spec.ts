import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, mock, test } from 'node:test';

const previousRoot = process.env.METAHUMAN_ROOT;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-subconscious-token-bus-'));
process.env.METAHUMAN_ROOT = tempRoot;

fs.mkdirSync(path.join(tempRoot, 'etc'), { recursive: true });
fs.mkdirSync(path.join(tempRoot, 'logs', 'run'), { recursive: true });
fs.mkdirSync(path.join(tempRoot, 'profiles'), { recursive: true });

const repoRoot = path.resolve(import.meta.dirname, '../../../..');
for (const cfgFile of ['agents.json', 'services.json', 'active-operator.json']) {
  const src = path.join(repoRoot, 'etc', cfgFile);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(tempRoot, 'etc', cfgFile));
  }
}

interface MockEmbedCallRecord {
  text: string;
  userId?: string;
  cognitiveMode?: string;
}

const embedCalls: MockEmbedCallRecord[] = [];
let mockEmbedImpl: (opts: MockEmbedCallRecord) => Promise<number[]> = async ({ text }) => {
  const lower = text.toLowerCase();
  if (lower.includes('dish') || lower.includes('plate') || lower.includes('sink')) {
    return [0.9, 0.3, 0.1, 0.0, 0.2, 0.0, 0.0, 0.1];
  }
  if (lower.includes('key') || lower.includes('greg')) {
    return [0.1, 0.9, 0.2, 0.0, 0.0, 0.3, 0.0, 0.0];
  }
  return [0.0, 0.1, 0.1, 0.9, 0.0, 0.0, 0.2, 0.0];
};

const actualRouter = await import('../models/model-router.js');
mock.module('../models/model-router.js', {
  namedExports: {
    ...actualRouter,
    callEmbeddings: async (options: MockEmbedCallRecord) => {
      embedCalls.push({
        text: options.text,
        userId: options.userId,
        cognitiveMode: options.cognitiveMode,
      });
      const embeddings = await mockEmbedImpl(options);
      return {
        embeddings,
        model: 'fixture-embedder',
        modelId: 'fixture-embedder-role',
        provider: 'fixture',
        dimensions: embeddings.length,
        latencyMs: 1,
      };
    },
  },
});

const actualWorkSubmission = await import('../queue/work-submission.js');
mock.module('../queue/work-submission.js', {
  namedExports: {
    ...actualWorkSubmission,
    submitCoordinatorWork: async () => ({ id: 'fixture-work' }),
  },
});

const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const subscribedAgencyListeners: Array<(event: any) => void> = [];
const originalSubscribe = eventBus.subscribe.bind(eventBus);
eventBus.subscribe = ((listener: (event: any) => void) => {
  subscribedAgencyListeners.push(listener);
  return originalSubscribe(listener);
}) as typeof eventBus.subscribe;
const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);

const { createUser } = await import('../auth/users.js');
const { withUserContext } = await import('../storage/context.js');
const { captureEventWithDetails } = await import('../memory/memory.js');
const { loadPersonaCore } = await import('../auth/identity.js');
const { storageClient } = await import('../storage/storage-client.js');
const { getBufferPathForUser, loadBufferForUser } = await import('../buffers/conversation-buffer.js');
const { saveDesire } = await import('../agency/storage.js');
const { initializeDesireMetrics } = await import('../agency/types.js');
const { openExecutionStore } = await import('../durable-execution/storage.js');

const {
  SEMANTIC_EMBED_DIM,
  SCENE_ENTITY_SCALAR_DIM,
  BODY_COMPUTE_SCALAR_DIM,
  PERSONA_AFFECT_SCALAR_DIM,
  GOAL_OBJECTIVE_SCALAR_DIM,
  STREAM_MEMORY_SCALAR_DIM,
} = await import('./types.js');

const {
  getSemanticEmbeddingSync,
  warmSemanticEmbeddings,
  cosineSimilarityFloat32,
  foldEmbeddingTo1024,
  getSemanticEmbeddingSource,
  resetSemanticEmbeddingCache,
} = await import('./semantic-cache.js');

const {
  DEFAULT_HOMEOSTATIC_AFFECT,
  getForegroundMindPath,
  readForegroundMindState,
  recordDreamInForegroundMind,
  recordInnerThoughtInForegroundMind,
  recordSocialEncounterInForegroundMind,
  recordCueRecalledDesires,
  recordParkedObjectiveInForegroundMind,
  observeEnvironmentInForegroundMind,
  recordShortTermGoalOutcomeInForegroundMind,
  evolveHomeostaticAffect,
  isPersonGreetedRecently,
  isOperationalStatusInnerEntry,
  isOperationalStatusSummaryText,
  buildSubconsciousCompanionContext,
  resetForegroundMindCache,
} = await import('./foreground-mind.js');
const { InnerDialogueSaverNode } = await import('../nodes/cognitive/inner-dialogue-saver.node.js');

const {
  assembleStateTokenSet,
  resetTokenBusSessionState,
} = await import('./token-bus.js');

const ownerUser = createUser('greggles', 'fixture-password-123', 'owner', {
  displayName: 'Greg',
});

function appendTestBufferMessage(
  username: string,
  mode: 'conversation' | 'inner',
  entry: { role: string; content: string; timestamp: number; meta?: Record<string, unknown> },
): void {
  const bufPath = getBufferPathForUser(username, mode);
  fs.mkdirSync(path.dirname(bufPath), { recursive: true });
  const current = loadBufferForUser(username, mode);
  current.messages.push(entry as any);
  current.lastUpdated = new Date(entry.timestamp).toISOString();
  fs.writeFileSync(bufPath, JSON.stringify(current, null, 2), 'utf8');
}

function l2Norm(vec: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < vec.length; i += 1) {
    sum += vec[i]! * vec[i]!;
  }
  return Math.sqrt(sum);
}

function boxAtBearingDeg(bearingDeg: number, width = 0.18, height = 0.42) {
  // Matches `tool-loop.ts`: bearingDeg = (0.5 - cx) * 62 => cx = 0.5 - bearingDeg / 62
  const cx = 0.5 - bearingDeg / 62;
  const x = Math.max(0.01, Math.min(0.99 - width, cx - width / 2));
  return {
    x: Number(x.toFixed(6)),
    y: 0.22,
    width,
    height,
  };
}

after(() => {
  eventBus.disconnect();
  fs.rmSync(tempRoot, { recursive: true, force: true });
  if (previousRoot === undefined) {
    delete process.env.METAHUMAN_ROOT;
  } else {
    process.env.METAHUMAN_ROOT = previousRoot;
  }
});

test('semantic-cache: < 0.5 ms synchronous hash_fallback, lexical ordering, async callEmbeddings upgrade, and D != 1024 folding', async () => {
  resetSemanticEmbeddingCache();
  embedCalls.length = 0;

  // Warm JIT once so latency measurement reflects steady-state synchronous execution
  getSemanticEmbeddingSync('warmup token', { triggerWarm: false });
  resetSemanticEmbeddingCache();

  const t0 = performance.now();
  const vecWashDishes = getSemanticEmbeddingSync('wash dirty dishes', { triggerWarm: false });
  const elapsedMs = performance.now() - t0;

  assert.equal(vecWashDishes.length, SEMANTIC_EMBED_DIM);
  assert.ok(elapsedMs < 0.5, `Expected synchronous hot-path < 0.5 ms, measured ${elapsedMs.toFixed(4)} ms`);
  assert.ok(Math.abs(l2Norm(vecWashDishes) - 1.0) < 1e-5, 'hash_fallback vector must be L2-normalized');
  assert.equal(getSemanticEmbeddingSource('wash dirty dishes'), 'hash_fallback');
  assert.equal(embedCalls.length, 0, 'triggerWarm: false must not invoke callEmbeddings');

  const vecDirtySink = getSemanticEmbeddingSync('dirty plates in kitchen sink', { triggerWarm: false });
  const vecBattery = getSemanticEmbeddingSync('battery voltage', { triggerWarm: false });

  const simDishesToSink = cosineSimilarityFloat32(vecWashDishes, vecDirtySink);
  const simDishesToBattery = cosineSimilarityFloat32(vecWashDishes, vecBattery);
  assert.ok(
    simDishesToSink > simDishesToBattery + 0.15,
    `Expected lexical similarity ("wash dirty dishes" vs "dirty plates in kitchen sink" = ${simDishesToSink.toFixed(3)}) > ("battery voltage" = ${simDishesToBattery.toFixed(3)})`,
  );

  // Async background upgrade via mocked callEmbeddings returning 8-dim vector (D < 1024 tiling)
  let releaseEmbed!: () => void;
  const gatePromise = new Promise<void>(resolve => {
    releaseEmbed = resolve;
  });
  mockEmbedImpl = async ({ text }) => {
    await gatePromise;
    return text.includes('dishes')
      ? [0.95, 0.25, 0.0, 0.0, 0.1, 0.0, 0.0, 0.0]
      : [0.0, 0.0, 0.95, 0.25, 0.0, 0.1, 0.0, 0.0];
  };

  resetSemanticEmbeddingCache();
  const coldStartVec = getSemanticEmbeddingSync('clean the dishes', {
    username: ownerUser.username,
    triggerWarm: true,
  });
  assert.equal(getSemanticEmbeddingSource('clean the dishes'), 'hash_fallback');
  assert.equal(coldStartVec.length, SEMANTIC_EMBED_DIM);

  releaseEmbed();
  await warmSemanticEmbeddings(['clean the dishes'], ownerUser.username);

  assert.equal(getSemanticEmbeddingSource('clean the dishes'), 'embedder');
  assert.equal(embedCalls.at(-1)?.userId, ownerUser.username);
  assert.equal(embedCalls.at(-1)?.cognitiveMode, 'environment');

  const hitStart = performance.now();
  const upgradedVec = getSemanticEmbeddingSync('clean the dishes', { username: ownerUser.username });
  const hitElapsedMs = performance.now() - hitStart;
  assert.ok(hitElapsedMs < 0.3, `Expected LRU embedder hit < 0.3 ms, measured ${hitElapsedMs.toFixed(4)} ms`);
  assert.equal(upgradedVec.length, SEMANTIC_EMBED_DIM);
  assert.ok(Math.abs(l2Norm(upgradedVec) - 1.0) < 1e-5);

  // Dimension folding when D > 1024 (e.g. 1536-dim custom embedder)
  const raw1536 = Array.from({ length: 1536 }, (_, idx) => Math.sin(idx * 0.13));
  const folded = foldEmbeddingTo1024(raw1536);
  assert.equal(folded.length, SEMANTIC_EMBED_DIM);
  assert.ok(Math.abs(l2Norm(folded) - 1.0) < 1e-5);

  // Offline / failing embedder keeps hash_fallback without unhandled rejection
  mockEmbedImpl = async () => {
    throw new Error('Embedder offline in test');
  };
  await warmSemanticEmbeddings(['offline resilience phrase'], ownerUser.username);
  assert.equal(getSemanticEmbeddingSource('offline resilience phrase'), 'hash_fallback');
});

test('foreground-mind: cold-boot dream recovery, disk persistence across reloads, social greeting cooldown, and bounded homeostatic affect', () => {
  const coldUser = createUser('dream-continuity-user', 'fixture-password-123', 'standard');
  resetForegroundMindCache();

  // Seed an overnight dream in episodic memory BEFORE foreground-mind.json exists
  withUserContext(
    { userId: coldUser.id, username: coldUser.username, role: 'standard' },
    () => {
      captureEventWithDetails(
        'I dreamed of bioluminescent tides carrying brass keys across a quiet workshop floor.',
        {
          type: 'dream',
          timestamp: '2026-12-03T05:30:00.000Z',
          tags: ['dream', 'ocean', 'brass-keys'],
          metadata: { dialogueSource: 'dreamer' },
        },
      );
    },
  );

  const coldState = readForegroundMindState(coldUser.username);
  assert.deepEqual(coldState.affect, DEFAULT_HOMEOSTATIC_AFFECT);
  assert.ok(coldState.recentOvernightDream, 'Cold boot must recover last night overnight dream from episodic memory');
  assert.match(coldState.recentOvernightDream!.summary, /bioluminescent tides/);
  assert.ok(coldState.recentOvernightDream!.themes.includes('ocean'));

  // Progress overnight dream -> waking daydream -> waking reflection and verify atomic disk persistence
  recordDreamInForegroundMind(coldUser.username, {
    kind: 'dream',
    summary: 'Walking across a sunlit atrium where mechanical birds sorted loose screws.',
    themes: ['atrium', 'organization'],
    timestamp: '2026-12-03T06:10:00.000Z',
  });
  recordDreamInForegroundMind(coldUser.username, {
    kind: 'daydream',
    summary: 'Wondering whether organizing the workbench trays would help Greg find parts faster.',
    desireSeed: 'Tidy workbench trays',
    timestamp: '2026-12-03T09:15:00.000Z',
  });
  recordInnerThoughtInForegroundMind(coldUser.username, {
    kind: 'reflection',
    summary: 'Last night dream about sorting screws connects to keeping our shared workspace clear.',
    timestamp: '2026-12-03T09:20:00.000Z',
  });

  // Social encounter & 180s greeting cooldown
  const encounterTimeMs = Date.parse('2026-12-03T09:21:00.000Z');
  recordSocialEncounterInForegroundMind(coldUser.username, {
    personName: 'Greg',
    trackId: 'trk-1',
    relationship: 'owner',
    bearingDeg: -12,
    rangeMeters: 1.5,
    greeted: true,
    timestamp: new Date(encounterTimeMs).toISOString(),
  });
  // Sight update without greeting must preserve `lastGreetedAt`
  recordSocialEncounterInForegroundMind(coldUser.username, {
    personName: 'Greg',
    trackId: 'trk-1',
    relationship: 'owner',
    bearingDeg: -4,
    rangeMeters: 1.3,
    greeted: false,
    timestamp: new Date(encounterTimeMs + 5_000).toISOString(),
  });

  recordCueRecalledDesires(coldUser.username, [
    {
      desireId: 'desire-dishes-1',
      title: 'Wash the dishes in the sink',
      status: 'paused',
      resonanceScore: 0.82,
      cueSource: 'scene:dirty dishes',
      recalledAt: '2026-12-03T09:21:10.000Z',
    },
  ]);

  recordParkedObjectiveInForegroundMind(coldUser.username, {
    objectiveId: 'obj-hallway-1',
    executionId: 'exec-hallway-1',
    objective: 'Check hallway shelf',
    parkedAt: '2026-12-03T09:21:15.000Z',
    reason: 'User asked a direct question',
  });

  // Bounded homeostatic affect integration & relaxation
  const spiked = evolveHomeostaticAffect(
    coldUser.username,
    {
      valence: 2.5,
      arousal: 1.8,
      socialWarmth: 0.4,
      curiosityDrive: -2.0,
      restlessness: 1.5,
      cognitiveLoad: 1.4,
    },
    1.0,
    'playful',
  );
  assert.equal(spiked.affect.valence, 1);
  assert.equal(spiked.affect.arousal, 1);
  assert.equal(spiked.affect.curiosityDrive, 0);
  assert.equal(spiked.affect.restlessness, 1);
  assert.equal(spiked.affect.cognitiveLoad, 1);
  assert.equal(spiked.activeFacet, 'playful');

  const relaxed = evolveHomeostaticAffect(coldUser.username, {}, 600);
  assert.ok(relaxed.affect.valence < 1 && relaxed.affect.valence > DEFAULT_HOMEOSTATIC_AFFECT.valence);
  assert.ok(relaxed.affect.arousal < 1 && relaxed.affect.arousal > DEFAULT_HOMEOSTATIC_AFFECT.arousal);
  assert.ok(relaxed.affect.curiosityDrive > 0 && relaxed.affect.curiosityDrive < DEFAULT_HOMEOSTATIC_AFFECT.curiosityDrive);

  // Evict in-memory cache to verify full reload from `<profile>/state/foreground-mind.json`
  const statePath = getForegroundMindPath(coldUser.username);
  assert.ok(statePath && fs.existsSync(statePath), 'foreground-mind.json must exist under <profile>/state/');
  resetForegroundMindCache();

  const reloaded = readForegroundMindState(coldUser.username);
  assert.match(reloaded.recentOvernightDream?.summary ?? '', /mechanical birds/);
  assert.equal(reloaded.recentDaydream?.desireSeed, 'Tidy workbench trays');
  assert.match(reloaded.recentReflection?.summary ?? '', /sorting screws connects/);
  assert.equal(reloaded.cueRecalledDesires[0]?.desireId, 'desire-dishes-1');
  assert.equal(reloaded.parkedObjectiveSummary?.objectiveId, 'obj-hallway-1');
  assert.equal(reloaded.activeFacet, 'playful');

  assert.equal(isPersonGreetedRecently(reloaded, 'Greg', encounterTimeMs + 60_000), true);
  assert.equal(isPersonGreetedRecently(reloaded, 'Greg', encounterTimeMs + 200_000), false);

  const companionCtx = buildSubconsciousCompanionContext(coldUser.username);
  assert.equal(companionCtx.activeFacet, 'playful');
  assert.equal(companionCtx.cueRecalledDesires.length, 1);
  assert.equal(companionCtx.parkedObjective?.executionId, 'exec-hallway-1');
});

test('token-bus: assembles all 5 multimodal token groups with live velocity tracking, dormant desire cue resonance, and stream one-hots', async () => {
  resetSemanticEmbeddingCache();
  resetForegroundMindCache();
  resetTokenBusSessionState();

  const t0 = Date.parse('2026-12-03T14:00:00.000Z');
  const username = ownerUser.username;

  // 1. Initialize Persona with a standing goal
  const persona = loadPersonaCore(username);
  persona.identity.name = 'Ainekio';
  persona.identity.humanName = 'Greg';
  persona.goals.shortTerm = [
    {
      id: 'standing-goal-tidy',
      goal: 'Keep the shared studio helpful and welcoming for Greg',
      status: 'active',
    },
  ];
  storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'core.json',
    data: JSON.stringify(persona, null, 2),
    encoding: 'utf8',
  });

  // 2. Persist both an active desire and a dormant/paused desire ("Wash the dishes in the sink")
  const nowIso = new Date(t0 - 3_600_000).toISOString();
  await saveDesire(
    {
      id: 'desire-active-notes',
      title: 'Organize research notes on locomotion',
      description: 'Summarize gait stability observations into semantic notes',
      reason: 'Keep technical notes tidy',
      metrics: initializeDesireMetrics(),
      source: 'reflection',
      strength: 0.76,
      baseWeight: 0.35,
      threshold: 0.7,
      decayRate: 0.03,
      lastReviewedAt: nowIso,
      reinforcements: 2,
      runCount: 2,
      risk: 'none',
      requiredTrustLevel: 'suggest',
      status: 'approved',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    username,
  );

  await saveDesire(
    {
      id: 'desire-dormant-dishes',
      title: 'Wash the dishes in the sink',
      description: 'Help clean the dirty dishes piled in the kitchen sink',
      reason: 'Spotted unfinished kitchen cleanup earlier',
      metrics: initializeDesireMetrics(),
      source: 'curiosity',
      strength: 0.42,
      baseWeight: 0.4,
      threshold: 0.7,
      decayRate: 0.03,
      lastReviewedAt: nowIso,
      reinforcements: 1,
      runCount: 1,
      risk: 'low',
      requiredTrustLevel: 'supervised_auto',
      status: 'paused',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
    username,
  );

  // 3. Seed ExecutionStore with an active objective ("Search for Greg's keys") and a parked objective
  const store = openExecutionStore(username);
  const execDef = {
    graphId: 'environment-mode',
    graphHash: 'hash-env-v1',
    runtimeVersion: '1.0.0',
    checkpointSchemaVersion: 3,
    nodeVersions: {},
  };
  try {
    const activeRec = store.create(username, execDef);
    store.db.prepare('UPDATE executions SET status=? WHERE execution_id=?').run('running', activeRec.executionId);
    const activeObjective = {
      objectiveId: 'obj-find-keys',
      executionId: activeRec.executionId,
      completionCriteria: 'Locate Greg keys near the desk',
      objective: "Search for Greg's keys",
      instruction: "Walk toward the desk and look for Greg's keys",
      source: 'user',
      decision: {
        outcome: 'continue',
        reason: 'Walking toward desk to scan for keys',
        objectiveComplete: false,
      },
      selectedAction: {
        type: 'move',
        direction: 'forward',
        description: 'Walk forward while scanning',
      },
      actionId: 'act-walk-1',
      actionStatus: 'running',
      feedback: null,
      baselineFrame: null,
      updatedAt: new Date(t0 - 4_000).toISOString(),
    };
    store.db
      .prepare('INSERT INTO execution_task VALUES (?, ?, ?)')
      .run(activeRec.executionId, 'cp-active', store.codec.encode(activeObjective));

    const parkedRec = store.create(username, execDef);
    store.db.prepare('UPDATE executions SET status=? WHERE execution_id=?').run('idle', parkedRec.executionId);
    const parkedObjective = {
      objectiveId: 'obj-parked-plants',
      executionId: parkedRec.executionId,
      completionCriteria: 'Check moisture of window plants',
      objective: 'Inspect window plants',
      instruction: 'Check the window planter',
      source: 'autonomy',
      decision: {
        outcome: 'wait',
        reason: 'Parked for user interruption when Greg asked for keys',
        objectiveComplete: false,
      },
      selectedAction: null,
      actionId: 'act-parked-1',
      actionStatus: 'completed',
      feedback: null,
      baselineFrame: null,
      updatedAt: new Date(t0 - 45_000).toISOString(),
    };
    store.db
      .prepare('INSERT INTO execution_task VALUES (?, ?, ?)')
      .run(parkedRec.executionId, 'cp-parked', store.codec.encode(parkedObjective));
  } finally {
    store.close();
  }

  // 4. Populate conversation & inner buffers + ForegroundMindState (dream, daydream, reflection, thought, human dialogue)
  appendTestBufferMessage(username, 'conversation', {
    role: 'user',
    content: 'Can you help me search for my keys near the desk?',
    timestamp: t0 - 15_000,
  });
  appendTestBufferMessage(username, 'conversation', {
    role: 'assistant',
    content: 'On it! Walking over toward the desk to look for your keys now.',
    timestamp: t0 - 12_000,
  });

  appendTestBufferMessage(username, 'inner', {
    role: 'dream',
    content: 'Silver keys were floating above a porcelain sink like tiny compass needles.',
    timestamp: t0 - 25_000_000,
    meta: { type: 'dream', dialogueSource: 'dreamer' },
  });
  appendTestBufferMessage(username, 'inner', {
    role: 'daydream',
    content: 'Maybe I could tidy up around the kitchen counter once the morning rush settles.',
    timestamp: t0 - 3_600_000,
    meta: { type: 'daydream', desireSeed: 'Tidy kitchen counter' },
  });
  appendTestBufferMessage(username, 'inner', {
    role: 'reflection',
    content: 'Greg often leaves his keys near the desk lamp after working late.',
    timestamp: t0 - 600_000,
    meta: { type: 'reflection', dialogueSource: 'reflector' },
  });
  appendTestBufferMessage(username, 'inner', {
    role: 'thought',
    content: 'I wonder what else is sitting on the counter to my left.',
    timestamp: t0 - 30_000,
    meta: { type: 'thought', dialogueSource: 'train-of-thought' },
  });

  recordDreamInForegroundMind(username, {
    kind: 'dream',
    summary: 'Silver keys were floating above a porcelain sink like tiny compass needles.',
    themes: ['keys', 'sink'],
    timestamp: new Date(t0 - 25_000_000).toISOString(),
  });
  recordDreamInForegroundMind(username, {
    kind: 'daydream',
    summary: 'Maybe I could tidy up around the kitchen counter once the morning rush settles.',
    desireSeed: 'Tidy kitchen counter',
    timestamp: new Date(t0 - 3_600_000).toISOString(),
  });

  // 5. Tick 1: Greg appears at bearing -15 deg (range 2.2m) + OWLv2 detects "dirty dishes" (score 0.84) while walking
  const makeObservation = (obsMs: number, gregBearingDeg: number, gregRangeM: number) => ({
    environmentId: 'ainekio-v2',
    adapter: 'body-control',
    sessionId: 'sess-live-1',
    timestamp: new Date(obsMs).toISOString(),
    capabilities: {
      actions: ['move', 'requestMotion', 'faceExpression', 'captureImage'] as any,
      movement: true,
      visual: true,
    },
    state: {
      adapterConnected: true,
      activeWalk: true,
      forwardSpeed: 0.65,
      depthClearanceMeters: 2.4,
      powerMonitorReady: true,
      batteryVoltage: 7.8,
      body: {
        authenticated: true,
        cameraReady: true,
        motionAvailable: true,
        robotId: 'ainekio-v2-1',
      },
      imu: {
        rollDeg: 1.5,
        pitchDeg: -2.0,
        rotationDps: 18,
      },
      spatialCuriosity: {
        headingDeg: 0,
        currentSector: 0,
        secondsStationary: 0,
        secondsSinceHumanActivity: 15,
        sectors: Array.from({ length: 8 }, (_, s) => ({
          sector: s,
          centerDeg: s * 45,
          lastSeenSecAgo: s < 4 ? 10 : null,
          freeFloorMeters: s === 2 ? 0.25 : 2.4,
          objects: [],
        })),
        trackedObjects: [],
      },
      perception: {
        version: 1,
        robotId: 'ainekio-v2-1',
        epoch: 1,
        gatewayInstance: 'gw-1',
        frameCounter: 101,
        timeBasis: 'gateway_receipt',
        observedAt: new Date(obsMs).toISOString(),
        expiresAt: new Date(obsMs + 5_000).toISOString(),
        backend: 'rtdetrv2+owlv2+sface',
        model: 'rtdetrv2',
        summary: 'Greg and dirty dishes visible',
        uncertainties: [],
        objects: [
          {
            label: 'person',
            score: 0.96,
            trackId: 'trk-greg',
            box: boxAtBearingDeg(gregBearingDeg, 0.2, 0.45),
            rangeMeters: gregRangeM,
            identity: {
              trackId: 'trk-greg',
              state: 'face_match',
              personId: 'greg',
              name: 'Greg',
              faceAgeMs: 0,
              similarity: 0.91,
            },
          },
          {
            label: 'dirty dishes',
            score: 0.84,
            trackId: 'owl-dishes-1',
            box: boxAtBearingDeg(12, 0.16, 0.22),
            rangeMeters: 1.7,
          },
        ],
      },
    },
  });

  const tick1 = await assembleStateTokenSet({
    username,
    nowMs: t0,
    mode: 'full',
    bodyConnected: true,
    sessionId: 'sess-live-1',
    observation: makeObservation(t0, -15, 2.2) as any,
    triggerEmbeddingWarm: false,
  });

  // Verify Group 1: SceneEntityTokens on Tick 1
  assert.equal(tick1.sceneEntities.length, 2);
  const gregTick1 = tick1.sceneEntities.find(e => e.personName === 'Greg');
  const dishesTick1 = tick1.sceneEntities.find(e => e.label === 'dirty dishes');
  assert.ok(gregTick1, 'Greg SceneEntityToken must be present');
  assert.ok(dishesTick1, 'dirty dishes SceneEntityToken must be present');
  assert.equal(gregTick1!.scalars.length, SCENE_ENTITY_SCALAR_DIM);
  assert.equal(gregTick1!.relationship, 'owner');
  assert.equal(gregTick1!.scalars[0], 1, 'is_person must be 1');
  assert.equal(gregTick1!.scalars[1], 1, 'is_owner must be 1');
  assert.equal(gregTick1!.scalars[2], 1, 'is_known_person must be 1');
  assert.ok(Math.abs(gregTick1!.scalars[3]! - 0.91) < 1e-4, 'face_conf must match 0.91');
  assert.ok(Math.abs(gregTick1!.bearingDeg - (-15)) < 0.2, `bearingDeg expected ~ -15, got ${gregTick1!.bearingDeg}`);
  assert.equal(gregTick1!.justAppeared, true);
  assert.equal(gregTick1!.scalars[13], 1, 'just_appeared must be 1 on tick 1');
  assert.equal(gregTick1!.scalars[15], 0, 'greeted_recently_flag must be 0 before greeting');

  assert.equal(dishesTick1!.scalars[0], 0, 'dirty dishes is_person must be 0');
  assert.ok(Math.abs(dishesTick1!.scalars[4]! - 0.84) < 1e-4, 'dirty dishes det_conf must match 0.84');
  assert.equal(dishesTick1!.scalars[13], 1, 'dirty dishes just_appeared must be 1 on tick 1');

  // Verify Group 2: BodyAndComputeToken
  assert.equal(tick1.bodyAndCompute.scalars.length, BODY_COMPUTE_SCALAR_DIM);
  assert.equal(tick1.bodyAndCompute.connected, true);
  assert.equal(tick1.bodyAndCompute.walking, true);
  assert.equal(tick1.bodyAndCompute.scalars[0], 1, 'body_connected must be 1');
  assert.equal(tick1.bodyAndCompute.scalars[1], 1, 'camera_ready must be 1');
  assert.equal(tick1.bodyAndCompute.scalars[3], 1, 'active_walk must be 1');
  assert.ok(Math.abs(tick1.bodyAndCompute.scalars[6]! - 0.65) < 1e-4, 'forward_speed_norm must be 0.65');
  assert.equal(tick1.bodyAndCompute.scalars[24], 1, 'active_embodied_exec must be 1');

  // Verify Group 3: PersonaAffectToken
  assert.equal(tick1.personaAffect.scalars.length, PERSONA_AFFECT_SCALAR_DIM);
  assert.equal(tick1.personaAffect.personaName, 'Ainekio');
  assert.equal(tick1.personaAffect.scalars[11], 1, 'full_mode must be 1');
  assert.equal(tick1.personaAffect.scalars[12], 1, 'has_parked_objective must be 1');
  assert.equal(tick1.personaAffect.scalars[13], 1, 'has_dream_residue must be 1');
  assert.equal(tick1.personaAffect.scalars[14], 1, 'owner_present must be 1');
  assert.equal(tick1.personaAffect.scalars[15], 1, 'body_connected must be 1');

  // Verify Group 4: GoalDesireObjectiveTokens (standing goal + active desire + dormant desire + active objective + parked objective)
  const kinds = new Set(tick1.goalsDesiresObjectives.map(g => g.kind));
  assert.ok(kinds.has('standing_goal'), 'must include standing persona goal');
  assert.ok(kinds.has('desire'), 'must include desires');
  assert.ok(kinds.has('active_objective'), 'must include active ExecutionStore objective');
  assert.ok(kinds.has('parked_objective'), 'must include parked ExecutionStore objective');

  const activeObjTok = tick1.goalsDesiresObjectives.find(g => g.kind === 'active_objective');
  const parkedObjTok = tick1.goalsDesiresObjectives.find(g => g.kind === 'parked_objective');
  const dishesDesireTok = tick1.goalsDesiresObjectives.find(g => g.desireId === 'desire-dormant-dishes');
  const notesDesireTok = tick1.goalsDesiresObjectives.find(g => g.desireId === 'desire-active-notes');

  assert.ok(activeObjTok && activeObjTok.scalars.length === GOAL_OBJECTIVE_SCALAR_DIM);
  assert.match(activeObjTok!.title, /Search for Greg's keys/);
  assert.equal(activeObjTok!.scalars[2], 1, 'is_active_objective must be 1');
  assert.equal(activeObjTok!.scalars[11], 1, 'steerable_flag must be 1');

  assert.ok(parkedObjTok);
  assert.equal(parkedObjTok!.scalars[3], 1, 'is_parked_objective must be 1');
  assert.equal(parkedObjTok!.scalars[5], 1, 'parked objective is_dormant_or_paused must be 1');
  assert.equal(parkedObjTok!.scalars[14], 1, 'interrupted_by_user must be 1');

  assert.ok(dishesDesireTok, 'dormant/paused dishes desire must be populated in GoalDesireObjectiveTokens');
  assert.ok(notesDesireTok, 'active notes desire must be populated in GoalDesireObjectiveTokens');
  assert.equal(dishesDesireTok!.isDormant, true);
  assert.equal(dishesDesireTok!.scalars[1], 1, 'is_desire must be 1');
  assert.equal(dishesDesireTok!.scalars[5], 1, 'is_dormant_or_paused must be 1 for paused desire');

  const dishesResonance = dishesDesireTok!.scalars[13]!;
  const notesResonance = notesDesireTok!.scalars[13]!;
  assert.ok(
    dishesResonance > 0.25 && dishesResonance > notesResonance + 0.15,
    `Expected high cue_resonance_prior on dishes desire (${dishesResonance.toFixed(3)}) vs unrelated notes desire (${notesResonance.toFixed(3)})`,
  );

  // Verify Group 5: StreamMemoryTokens exact source one-hots
  const streamKinds = new Set(tick1.streamMemories.map(m => m.sourceKind));
  for (const expectedKind of [
    'human_turn',
    'assistant_turn',
    'overnight_dream',
    'daydream',
    'reflection',
    'thought',
    'foreground_mind',
  ] as const) {
    assert.ok(streamKinds.has(expectedKind), `StreamMemoryTokens missing ${expectedKind}`);
  }
  const oneHotIndexByKind: Record<string, number> = {
    human_turn: 0,
    assistant_turn: 1,
    reflection: 2,
    thought: 3,
    daydream: 4,
    overnight_dream: 5,
    agent_output: 6,
    foreground_mind: 7,
  };
  for (const mem of tick1.streamMemories) {
    assert.equal(mem.scalars.length, STREAM_MEMORY_SCALAR_DIM);
    let oneHotSum = 0;
    for (let i = 0; i < 8; i += 1) oneHotSum += mem.scalars[i]!;
    assert.equal(oneHotSum, 1, `StreamMemoryToken ${mem.sourceKind} must have exact one-hot sum 1`);
    assert.equal(mem.scalars[oneHotIndexByKind[mem.sourceKind]!], 1);
  }

  // 6. Tick 2 (+400 ms): Greg shifts bearing -15 deg -> -5 deg and approaches 2.2m -> 1.8m
  const t2 = t0 + 400;
  const tick2 = await assembleStateTokenSet({
    username,
    nowMs: t2,
    mode: 'full',
    bodyConnected: true,
    sessionId: 'sess-live-1',
    observation: makeObservation(t2, -5, 1.8) as any,
    triggerEmbeddingWarm: false,
  });
  const gregTick2 = tick2.sceneEntities.find(e => e.personName === 'Greg')!;
  assert.ok(gregTick2.scalars[9]! > 0.3, `Expected positive rel_bearing_vel rad/s, got ${gregTick2.scalars[9]}`);
  assert.ok(gregTick2.scalars[10]! > 0.8, `Expected positive approach_vel (+approaching), got ${gregTick2.scalars[10]}`);

  // 7. Tick 3 (+3000 ms after greeting Greg): `just_appeared` clears to 0 and `greeted_recently_flag` becomes 1
  recordSocialEncounterInForegroundMind(username, {
    personName: 'Greg',
    trackId: 'trk-greg',
    relationship: 'owner',
    bearingDeg: -5,
    rangeMeters: 1.8,
    greeted: true,
    timestamp: new Date(t2).toISOString(),
  });
  const t3 = t0 + 3_000;
  const tick3 = await assembleStateTokenSet({
    username,
    nowMs: t3,
    mode: 'full',
    bodyConnected: true,
    sessionId: 'sess-live-1',
    observation: makeObservation(t3, -5, 1.8) as any,
    triggerEmbeddingWarm: false,
  });
  const gregTick3 = tick3.sceneEntities.find(e => e.personName === 'Greg')!;
  assert.equal(gregTick3.justAppeared, false);
  assert.equal(gregTick3.scalars[13], 0, 'just_appeared must decay to 0 past 2.5s');
  assert.ok(gregTick3.scalars[11]! > 0, 'track_age_log must be > 0');
  assert.equal(gregTick3.greetedRecently, true);
  assert.equal(gregTick3.scalars[15], 1, 'greeted_recently_flag must be 1 within 180s cooldown');

  // 8. Fallback range estimation from box.height when metric groundRange/depth is absent + 5 Hz tick latency check
  const boxOnlyObs = makeObservation(t3 + 200, 0, 0) as any;
  delete boxOnlyObs.state.perception.objects[0].rangeMeters;
  delete boxOnlyObs.state.perception.objects[1].rangeMeters;

  const benchStart = performance.now();
  const tick4 = await assembleStateTokenSet({
    username,
    nowMs: t3 + 200,
    mode: 'full',
    bodyConnected: true,
    sessionId: 'sess-live-1',
    observation: boxOnlyObs,
    triggerEmbeddingWarm: false,
  });
  const tick4Ms = performance.now() - benchStart;
  const gregBoxRange = tick4.sceneEntities.find(e => e.personName === 'Greg')!;
  const dishesBoxRange = tick4.sceneEntities.find(e => e.label === 'dirty dishes')!;
  assert.ok(gregBoxRange.rangeMeters !== null && gregBoxRange.rangeMeters > 1.0 && gregBoxRange.rangeMeters < 3.5);
  assert.ok(dishesBoxRange.rangeMeters !== null && dishesBoxRange.rangeMeters > 0.5 && dishesBoxRange.rangeMeters < 3.5);
  assert.ok(tick4Ms < 15, `Expected fast 5 Hz token assembly, measured ${tick4Ms.toFixed(3)} ms`);
});

test('semantic-cache: enforces bounded concurrency <= 2 on simultaneous background warmups', async () => {
  resetSemanticEmbeddingCache();
  let inFlightNow = 0;
  let maxObservedConcurrency = 0;

  mockEmbedImpl = async ({ text }) => {
    inFlightNow += 1;
    if (inFlightNow > maxObservedConcurrency) {
      maxObservedConcurrency = inFlightNow;
    }
    await new Promise(resolve => setTimeout(resolve, 12));
    inFlightNow -= 1;
    return [text.length, 1, 0.5, 0.25];
  };

  const phrases = [
    'alpha corridor check',
    'beta kitchen mugs',
    'gamma living room couch',
    'delta bookshelf lamp',
    'epsilon charging dock',
    'zeta window plants',
  ];
  for (const phrase of phrases) {
    getSemanticEmbeddingSync(phrase, { username: ownerUser.username, triggerWarm: true });
  }
  await warmSemanticEmbeddings(phrases, ownerUser.username);

  assert.ok(
    maxObservedConcurrency >= 1 && maxObservedConcurrency <= 2,
    `Expected bounded concurrency <= 2, observed ${maxObservedConcurrency}`,
  );
  for (const phrase of phrases) {
    assert.equal(getSemanticEmbeddingSource(phrase), 'embedder');
  }
});

test('token-bus: 2s TTL cache achieves < 2.0 ms median warm-tick latency across 20 ticks and immediately reflects agency.changed desire updates', async () => {
  const username = ownerUser.username;
  resetTokenBusSessionState(username);
  mockEmbedImpl = async () => [0.5, 0.5, 0.5, 0.5, 0.0, 0.0, 0.0, 0.0];

  // Initial cold tick warms per-user persona/relationships/desire caches
  const coldTick = await assembleStateTokenSet({ username });
  await warmSemanticEmbeddings(
    coldTick.goalsDesiresObjectives.map(g => g.semanticText),
    username,
  );

  // Measure 20 consecutive warm 5 Hz ticks without passing preloaded `desires` or `persona`
  const warmDurationsMs: number[] = [];
  for (let i = 0; i < 20; i += 1) {
    const start = performance.now();
    const snap = await assembleStateTokenSet({ username });
    warmDurationsMs.push(performance.now() - start);
    assert.equal(snap.personaAffect.personaName, 'Ainekio');
    assert.ok(snap.goalsDesiresObjectives.some(g => g.desireId === 'desire-dormant-dishes'));
  }

  const sortedDurations = [...warmDurationsMs].sort((a, b) => a - b);
  const medianWarmMs = sortedDurations[Math.floor(sortedDurations.length / 2)]!;
  assert.ok(
    medianWarmMs < 2.0,
    `Expected median warm-tick latency < 2.0 ms without preloaded desires/persona, measured ${medianWarmMs.toFixed(4)} ms`,
  );
  assert.ok(
    subscribedAgencyListeners.length >= 1,
    'token-bus must lazily subscribe to eventBus for agency.changed invalidation',
  );

  // 1. Create a brand-new desire while the 2_000 ms TTL is still hot and verify immediate visibility on the very next tick
  const freshIso = new Date().toISOString();
  await saveDesire(
    {
      id: 'desire-instant-tea',
      title: 'Check whether Greg wants afternoon tea',
      description: 'Offer warm tea during late afternoon coding session',
      reason: 'Friendly afternoon check-in',
      metrics: initializeDesireMetrics(),
      source: 'curiosity',
      strength: 0.68,
      baseWeight: 0.4,
      threshold: 0.7,
      decayRate: 0.03,
      lastReviewedAt: freshIso,
      reinforcements: 1,
      runCount: 1,
      risk: 'none',
      requiredTrustLevel: 'suggest',
      status: 'pending',
      createdAt: freshIso,
      updatedAt: freshIso,
    },
    username,
  );
  for (const listener of subscribedAgencyListeners) {
    listener({
      timestamp: freshIso,
      source: 'core',
      event: 'agency.changed',
      data: { username, desireId: 'desire-instant-tea', revision: 'rev-create-1' },
    });
  }

  const nextTickAfterCreate = await assembleStateTokenSet({ username });
  const createdTok = nextTickAfterCreate.goalsDesiresObjectives.find(
    g => g.desireId === 'desire-instant-tea',
  );
  assert.ok(createdTok, 'Newly created desire must appear on the very next tick without waiting for 2s TTL expiry');
  assert.equal(createdTok!.status, 'pending');
  assert.equal(createdTok!.isDormant, true);

  // 2. Update that desire's status (`pending` -> `approved`, strength `0.68` -> `0.91`) and verify immediate update even without WS loopback
  await saveDesire(
    {
      id: 'desire-instant-tea',
      title: 'Check whether Greg wants afternoon tea',
      description: 'Offer warm tea during late afternoon coding session',
      reason: 'Friendly afternoon check-in',
      metrics: initializeDesireMetrics(),
      source: 'curiosity',
      strength: 0.91,
      baseWeight: 0.4,
      threshold: 0.7,
      decayRate: 0.03,
      lastReviewedAt: freshIso,
      reinforcements: 2,
      runCount: 2,
      risk: 'none',
      requiredTrustLevel: 'suggest',
      status: 'approved',
      createdAt: freshIso,
      updatedAt: new Date().toISOString(),
    },
    username,
  );

  const nextTickAfterUpdate = await assembleStateTokenSet({ username });
  const updatedTok = nextTickAfterUpdate.goalsDesiresObjectives.find(
    g => g.desireId === 'desire-instant-tea',
  );
  assert.ok(updatedTok, 'Updated desire must remain present');
  assert.equal(updatedTok!.status, 'approved', 'Updated desire status must reflect on the very next tick');
  assert.equal(updatedTok!.isDormant, false);
  assert.ok(Math.abs(updatedTok!.strength - 0.91) < 1e-4);
});

test('foreground-mind & token-bus: switching physical body to simulator clears stale cueRecalledDesires, records environment transition, and scopes short-term goals', async () => {
  const envUser = createUser('env-transition-user', 'fixture-password-123', 'standard');
  resetForegroundMindCache(envUser.username);
  const tPhysical = Date.parse('2026-12-07T09:00:00.000Z');

  // 1. Physical body `ainekio-p4-e6ebe5` in attic recalls a visual desire cue and completes a short-term room inspection
  const physicalObs: any = {
    id: 'obs-phys-1',
    sessionId: 'ainekio-01',
    timestamp: new Date(tPhysical).toISOString(),
    state: {
      body: { authenticated: true, robotId: 'ainekio-p4-e6ebe5' },
      perception: {
        objects: [{ trackId: 'trk-box-1', label: 'cardboard box', score: 0.92 }],
      },
    },
  };
  const firstObs = observeEnvironmentInForegroundMind(envUser.username, physicalObs, {
    sessionId: 'ainekio-01',
    nowMs: tPhysical,
    persistToDisk: true,
  });
  assert.equal(firstObs.transitioned, false);
  assert.equal(firstObs.state.environmentContext?.robotId, 'ainekio-p4-e6ebe5');
  assert.equal(firstObs.state.environmentContext?.isSimulated, false);

  recordCueRecalledDesires(envUser.username, [{
    desireId: 'desire-attic-1',
    title: 'Inspect attic storage corner',
    status: 'approved',
    resonanceScore: 0.88,
    cueSource: 'scene:cardboard box',
    recalledAt: new Date(tPhysical + 1_000).toISOString(),
  }]);
  recordShortTermGoalOutcomeInForegroundMind(envUser.username, {
    objectiveId: 'obj-attic-boxes',
    executionId: 'exec-attic-1',
    objective: 'Check cardboard boxes under sloped attic ceiling',
    status: 'completed',
    summary: 'Inspected two cardboard boxes near the attic wall.',
    sessionId: 'ainekio-01',
    robotId: 'ainekio-p4-e6ebe5',
    completedAt: new Date(tPhysical + 15_000).toISOString(),
  });

  const physicalCompanion = buildSubconsciousCompanionContext(envUser.username, {
    sessionId: 'ainekio-01',
    robotId: 'ainekio-p4-e6ebe5',
  });
  assert.equal(physicalCompanion.cueRecalledDesires.length, 1);
  assert.equal(physicalCompanion.recentShortTermOutcomes?.length, 1);

  // 2. Switch live body on shared `sessionId: "ainekio-01"` to virtual simulator `ainekio-v2-sim`
  const tSim = tPhysical + 45_000;
  const simObs: any = {
    id: 'obs-sim-1',
    sessionId: 'ainekio-01',
    timestamp: new Date(tSim).toISOString(),
    state: {
      body: { authenticated: true, robotId: 'ainekio-v2-sim' },
      perception: {
        objects: [{ trackId: 'trk-pillar-1', label: 'blue walkway pillar', score: 0.9 }],
      },
    },
  };
  const simTransition = observeEnvironmentInForegroundMind(envUser.username, simObs, {
    sessionId: 'ainekio-01',
    nowMs: tSim,
  });
  assert.equal(simTransition.transitioned, true);
  assert.equal(simTransition.state.environmentContext?.robotId, 'ainekio-v2-sim');
  assert.equal(simTransition.state.environmentContext?.isSimulated, true);
  assert.equal(simTransition.state.environmentContext?.previousRobotId, 'ainekio-p4-e6ebe5');
  assert.equal(
    simTransition.state.cueRecalledDesires.length,
    0,
    'Prior-environment cueRecalledDesires must clear when transitioning to a new body/environment',
  );

  // Short-term goals from `ainekio-p4-e6ebe5` do not leak into `ainekio-v2-sim` scope
  const simCompanion = buildSubconsciousCompanionContext(envUser.username, {
    sessionId: 'ainekio-01',
    robotId: 'ainekio-v2-sim',
  });
  assert.equal(simCompanion.cueRecalledDesires.length, 0);
  assert.equal(simCompanion.recentShortTermOutcomes ?? undefined, undefined);
  assert.equal(simCompanion.environmentContext?.previousRobotId, 'ainekio-p4-e6ebe5');

  // Multimodal token-bus surfaces the factual environment transition in `foreground-mind-state` without leaking attic goals
  const simTokens = await assembleStateTokenSet({
    username: envUser.username,
    sessionId: 'ainekio-01',
    bodyConnected: true,
    observation: simObs,
    nowMs: tSim + 2_000,
    triggerEmbeddingWarm: false,
  });
  const fgStreamTok = simTokens.streamMemories.find(m => m.sourceKind === 'foreground_mind');
  assert.ok(fgStreamTok, 'Expected foreground_mind stream token');
  assert.match(fgStreamTok!.text, /entered simulated environment \(ainekio-v2-sim\) from ainekio-p4-e6ebe5/i);
  assert.doesNotMatch(fgStreamTok!.text, /cardboard boxes/i);
});

test('working-memory hygiene: ignores orphaned parkedObjectiveSummary, excludes >2h stale transcripts, and keeps controller/Agency bookkeeping out of cognitive reflections', async () => {
  const hygieneUser = createUser('wm-hygiene-user', 'fixture-password-123', 'standard', {
    displayName: 'Greg',
  });
  const nowMs = Date.parse('2026-12-08T02:10:00.000Z');

  // 1. Seed a genuine cognitive reflection first, then run InnerDialogueSaverNode with controller & Agency bookkeeping
  recordInnerThoughtInForegroundMind(hygieneUser.username, {
    kind: 'reflection',
    summary: 'Quiet evening in the studio after finishing our prototype notes.',
    timestamp: new Date(nowMs - 300_000).toISOString(),
  });

  assert.equal(
    isOperationalStatusInnerEntry({
      dialogueSource: 'robot-autonomy-controller',
      tags: ['autonomy', 'autonomy-intention', 'inner'],
    }),
    true,
  );
  assert.equal(
    isOperationalStatusInnerEntry({
      dialogueSource: 'agency-system',
      type: 'desire_generation',
      agency: true,
    }),
    true,
  );
  assert.equal(
    isOperationalStatusInnerEntry({
      dialogueSource: 'reflector',
      type: 'reflection',
    }),
    false,
  );

  await InnerDialogueSaverNode.execute(
    {
      entries: [
        {
          role: 'reflection',
          content: 'Nurture and evaluate desire "Reinforce Safe Movement & Balance Awareness" against current context.',
          timestamp: nowMs - 60_000,
          meta: {
            source: 'autonomy',
            dialogueSource: 'robot-autonomy-controller',
            agentId: 'robot-autonomy-controller',
            tags: ['autonomy', 'autonomy-intention', 'inner'],
            plannerDecision: { instruction: 'Nurture desire' },
          },
        },
        {
          role: 'reflection',
          content: 'Desire Agent reviewed 28 new evidence items: 0 new, 0 reinforced, 0 ready for planning, 0 archived.',
          timestamp: nowMs - 30_000,
          meta: {
            source: 'agent',
            dialogueSource: 'agency-system',
            type: 'desire_generation',
            tags: ['agency', 'desire-generation', 'inner'],
            agency: true,
          },
        },
      ],
    },
    {
      username: hygieneUser.username,
      userId: hygieneUser.id,
      recordPersonaMemory: true,
    } as any,
    { roles: ['reflection'] },
  );

  // Genuine reflection in ForegroundMindState must NOT be overwritten by operational controller/Agency logs
  const fgAfterBookkeeping = readForegroundMindState(hygieneUser.username);
  assert.equal(
    fgAfterBookkeeping.recentReflection?.summary,
    'Quiet evening in the studio after finishing our prototype notes.',
  );

  // 2. Seed an orphaned 25h-old `parkedObjectiveSummary` with zero live ExecutionStore parkedGoals
  recordParkedObjectiveInForegroundMind(hygieneUser.username, {
    objectiveId: 'orphaned-obj-boxes',
    executionId: 'orphaned-exec-boxes',
    objective: 'Pursue cue-recalled desire "Investigate Scattered Boxes in Attic"',
    parkedAt: new Date(nowMs - 25 * 3_600_000).toISOString(),
    reason: 'park_objective',
  });

  // 3. Seed >2h stale buffer messages + fresh operational logs + 1 fresh genuine chat turn + 6h overnight dream
  appendTestBufferMessage(hygieneUser.username, 'conversation', {
    role: 'assistant',
    content: 'Found your scattered cardboard boxes right ahead in the attic storage area!',
    timestamp: nowMs - 9 * 3_600_000,
  });
  appendTestBufferMessage(hygieneUser.username, 'conversation', {
    role: 'user',
    content: 'How does the new simulator room look?',
    timestamp: nowMs - 45_000,
  });
  appendTestBufferMessage(hygieneUser.username, 'inner', {
    role: 'reflection',
    content: 'Intention: Pursue cue-recalled desire "Reinforce Safe Movement & Balance Awareness"',
    timestamp: nowMs - 20_000,
    meta: {
      dialogueSource: 'robot-autonomy-controller',
      tags: ['autonomy', 'autonomy-intention', 'inner'],
    },
  });
  appendTestBufferMessage(hygieneUser.username, 'inner', {
    role: 'dream',
    content: 'Gliding over blue glass bridges beneath starry observatory domes.',
    timestamp: nowMs - 6 * 3_600_000,
    meta: { type: 'dream', dialogueSource: 'dreamer' },
  });

  const tokens = await assembleStateTokenSet({
    username: hygieneUser.username,
    sessionId: 'ainekio-01',
    bodyConnected: true,
    desires: [
      {
        id: 'desire-balance-1',
        title: 'Reinforce Safe Movement & Balance Awareness',
        description: 'Improve balance awareness during locomotion',
        reason: 'Reflection theme',
        status: 'nascent',
        strength: 0.35,
        baseWeight: 0.35,
        threshold: 0.7,
        decayRate: 0.03,
        createdAt: new Date(nowMs - 86_400_000).toISOString(),
        updatedAt: new Date(nowMs - 3_600_000).toISOString(),
        source: 'reflection',
        risk: 'low',
        requiredTrustLevel: 'suggest',
        reinforcements: 0,
        runCount: 1,
      } as any,
    ],
    nowMs,
    triggerEmbeddingWarm: false,
  });

  // Orphaned parkedObjectiveSummary must NOT synthesize a parked_objective token or set hasParkedObj
  assert.equal(tokens.personaAffect.scalars[12], 0, 'hasParkedObjective must be 0 without a live ExecutionStore parked goal');
  assert.equal(tokens.goalsDesiresObjectives.some(g => g.kind === 'parked_objective'), false);

  // 9h stale attic turn and fresh operational controller log must be absent, while fresh user turn, genuine reflection, and 6h dream remain
  const streamTexts = tokens.streamMemories.map(m => `${m.sourceKind}:${m.text}`);
  assert.equal(streamTexts.some(t => t.includes('cardboard boxes')), false, '9h stale chat turn must not enter working memory');
  assert.equal(streamTexts.some(t => t.includes('Reinforce Safe Movement')), false, 'Operational controller intention must not enter cognitive streamMemories');
  assert.equal(streamTexts.some(t => t.includes('How does the new simulator room look?')), true);
  assert.equal(streamTexts.some(t => t.includes('Quiet evening in the studio')), true);
  assert.equal(streamTexts.some(t => t.includes('blue glass bridges')), true);

  // Operational controller log must NOT inflate desire cue_resonance_prior
  const balanceTok = tokens.goalsDesiresObjectives.find(g => g.desireId === 'desire-balance-1');
  assert.ok(balanceTok);
  assert.ok((balanceTok!.scalars[13] ?? 0) < 0.25, `Expected low cue_resonance_prior without real cue, got ${balanceTok!.scalars[13]}`);
});

test('foreground-mind: normalizeLoadedState scrubs persisted operational Agency/controller summaries while preserving genuine reflections, thoughts, and dreams', () => {
  const scrubUser = createUser('fg-scrub-user', 'fixture-password-123', 'standard');
  resetForegroundMindCache(scrubUser.username);

  const statePath = getForegroundMindPath(scrubUser.username);
  assert.ok(statePath, 'Expected resolved foreground-mind.json path');
  fs.mkdirSync(path.dirname(statePath), { recursive: true });

  const desireAuditReport = 'Desire Agent reviewed 28 new evidence items: 0 new, 0 reinforced, 0 ready for planning, 0 archived. Pending work is tracked by Agency; only an approved plan may execute.';
  const controllerLog = 'Intention: Explore hallway sector 3. Reason: SubconsciousCore escalation (drive=curiosity, EVC=0.74).';
  const genuineDream = 'Drifting over a warm sunlit greenhouse where copper chimes hummed softly.';
  const genuineDaydream = 'Maybe Greg would enjoy checking out the sunny corner by the bookshelf later.';
  const genuineReflection = 'Our conversation about locomotion stability gave me a clearer sense of my stride.';

  assert.equal(isOperationalStatusSummaryText(desireAuditReport), true);
  assert.equal(isOperationalStatusSummaryText(controllerLog), true);
  assert.equal(isOperationalStatusSummaryText(genuineReflection), false);
  assert.equal(isOperationalStatusSummaryText(genuineDream), false);

  // 1. Persisted foreground-mind.json containing Desire Agent batch audit report in both activeInnerThread and recentReflection
  fs.writeFileSync(
    statePath,
    JSON.stringify(
      {
        version: 1,
        updatedAt: '2026-12-08T17:52:50.413Z',
        activeInnerThread: desireAuditReport,
        recentOvernightDream: {
          summary: genuineDream,
          themes: ['greenhouse', 'chimes'],
          recordedAt: '2026-12-08T06:00:00.000Z',
        },
        recentDaydream: {
          summary: genuineDaydream,
          recordedAt: '2026-12-08T11:30:00.000Z',
        },
        recentReflection: {
          summary: desireAuditReport,
          recordedAt: '2026-12-08T02:08:24.581Z',
        },
        cueRecalledDesires: [],
        recentEncounters: {},
        parkedObjectiveSummary: null,
        affect: DEFAULT_HOMEOSTATIC_AFFECT,
        activeFacet: 'default',
      },
      null,
      2,
    ),
    'utf8',
  );

  resetForegroundMindCache(scrubUser.username);
  const loadedAfterAgencyAudit = readForegroundMindState(scrubUser.username);
  assert.equal(loadedAfterAgencyAudit.activeInnerThread, '', 'Operational Desire Agent report must be scrubbed from activeInnerThread on load');
  assert.equal(loadedAfterAgencyAudit.recentReflection, null, 'Operational Desire Agent report must be scrubbed from recentReflection on load');
  assert.equal(loadedAfterAgencyAudit.recentOvernightDream?.summary, genuineDream, 'Genuine overnight dream must be preserved');
  assert.equal(loadedAfterAgencyAudit.recentDaydream?.summary, genuineDaydream, 'Genuine daydream must be preserved');

  const companionCtx = buildSubconsciousCompanionContext(scrubUser.username);
  assert.equal(companionCtx.activeInnerThread, '', 'Operational report must not surface in messages[1].companion');
  assert.equal(companionCtx.recentOvernightDream?.summary, genuineDream);

  // 2. Persisted raw SubconsciousCore Intention/Reason operational log is also scrubbed while genuine reflection survives
  fs.writeFileSync(
    statePath,
    JSON.stringify(
      {
        version: 1,
        updatedAt: '2026-12-08T18:00:00.000Z',
        activeInnerThread: controllerLog,
        recentOvernightDream: null,
        recentDaydream: null,
        recentReflection: {
          summary: genuineReflection,
          recordedAt: '2026-12-08T17:55:00.000Z',
        },
        cueRecalledDesires: [],
        recentEncounters: {},
        parkedObjectiveSummary: null,
        affect: DEFAULT_HOMEOSTATIC_AFFECT,
        activeFacet: 'default',
      },
      null,
      2,
    ),
    'utf8',
  );

  resetForegroundMindCache(scrubUser.username);
  const loadedWithGenuineReflection = readForegroundMindState(scrubUser.username);
  assert.equal(loadedWithGenuineReflection.activeInnerThread, '', 'Raw SubconsciousCore Intention/Reason log must be scrubbed from activeInnerThread on load');
  assert.equal(loadedWithGenuineReflection.recentReflection?.summary, genuineReflection, 'Genuine reflection must be preserved on load');

  // 3. Attempting to record an operational batch report directly does not overwrite genuine reflection/thought
  recordInnerThoughtInForegroundMind(scrubUser.username, {
    kind: 'reflection',
    summary: desireAuditReport,
    timestamp: '2026-12-08T18:01:00.000Z',
  });
  const afterBlockedWrite = readForegroundMindState(scrubUser.username);
  assert.equal(afterBlockedWrite.activeInnerThread, '');
  assert.equal(afterBlockedWrite.recentReflection?.summary, genuineReflection);

  // 4. Genuine thought still records and reloads cleanly
  const genuineThought = 'I wonder if the floor strip lighting changes color near the doorway.';
  recordInnerThoughtInForegroundMind(scrubUser.username, {
    kind: 'thought',
    summary: genuineThought,
    timestamp: '2026-12-08T18:02:00.000Z',
  });
  resetForegroundMindCache(scrubUser.username);
  const reloadedGenuine = readForegroundMindState(scrubUser.username);
  assert.equal(reloadedGenuine.activeInnerThread, genuineThought);
  assert.equal(reloadedGenuine.recentReflection?.summary, genuineReflection);

  // 5. Sleep curator/organizer operational batch summaries (with or without [Inner thought - ...]: prefix) are filtered
  assert.equal(
    isOperationalStatusSummaryText('[Inner thought - reflection]: 📚 Curated 299 memories (139 accepted, 21 rejected).'),
    true,
  );
  assert.equal(isOperationalStatusSummaryText('📚 Curated 42 memories (30 accepted, 12 rejected).'), true);
  assert.equal(isOperationalStatusSummaryText('Curated 10 memories.'), true);
  assert.equal(
    isOperationalStatusSummaryText('[Inner thought - reflection]: 🗂️ Organized 84 memories across 5 clusters.'),
    true,
  );
  assert.equal(isOperationalStatusSummaryText('Organized 12 memories.'), true);
  assert.equal(isOperationalStatusSummaryText('I enjoyed organizing my thoughts with Greg tonight.'), false);
  assert.equal(
    isOperationalStatusSummaryText('Full Auto social check-in: recent human turn was "come back to base!". Decide whether any follow-up, observation, or quiet availability is appropriate.'),
    true,
  );
  assert.equal(
    isOperationalStatusSummaryText('Intention: Full Auto social check-in: Greg is in view.'),
    true,
  );
  assert.equal(
    isOperationalStatusSummaryText('Full Auto wakeup: all nearby sectors have been inspected recently; pick a meaningful mental or agent activity.'),
    true,
  );

  assert.equal(isOperationalStatusInnerEntry({ source: 'curator' }), true);
  assert.equal(isOperationalStatusInnerEntry({ dialogueSource: 'curator' }), true);
  assert.equal(isOperationalStatusInnerEntry({ agentId: 'organizer' }), true);
  assert.equal(isOperationalStatusInnerEntry({ dialogueSource: 'organizer' }), true);
  assert.equal(isOperationalStatusInnerEntry({ source: 'environment-training-curator' }), true);
  assert.equal(isOperationalStatusInnerEntry({ dialogueSource: 'environment-training-curator' }), true);
  assert.equal(
    isOperationalStatusInnerEntry(
      { source: 'reflection', dialogueSource: 'reflector' },
      '[Inner thought - reflection]: 📚 Curated 299 memories (139 accepted, 21 rejected).',
    ),
    true,
  );
});

test('Slice 3D: assembleStateTokenSet attributes role:thought streamMemories to user when meta.source is user and to personaName when agent', async () => {
  const thoughtUser = createUser('thought-speaker-user', 'fixture-password-123', 'standard');
  const personaPath = path.join(tempRoot, 'profiles', thoughtUser.username, 'persona', 'core.json');
  fs.mkdirSync(path.dirname(personaPath), { recursive: true });
  fs.writeFileSync(
    personaPath,
    JSON.stringify({ identity: { name: 'Ainekio' }, personality: {}, values: { core: [] }, goals: {} }, null, 2),
    'utf8',
  );
  const nowMs = Date.parse('2026-12-29T23:59:00.000Z');
  const innerBufferPath = getBufferPathForUser(thoughtUser.username, 'inner');
  fs.mkdirSync(path.dirname(innerBufferPath), { recursive: true });
  fs.writeFileSync(
    innerBufferPath,
    JSON.stringify(
      {
        messages: [
          {
            role: 'thought',
            content: 'Greg typed an unvoiced composeTarget=inner message.',
            timestamp: nowMs - 10_000,
            meta: {
              idempotencyKey: 'user-thought-stream-1',
              source: 'user',
              type: 'user_thought',
              dialogueSource: 'user-thought',
            },
          },
          {
            role: 'thought',
            content: 'Ainekio deliberating quietly in first person.',
            timestamp: nowMs - 5_000,
            meta: {
              idempotencyKey: 'agent-thought-stream-1',
              source: 'agent',
              type: 'inner_thought',
              dialogueSource: 'environment-mode',
            },
          },
        ],
        lastUpdated: new Date(nowMs).toISOString(),
      },
      null,
      2,
    ),
    'utf8',
  );

  const tokens = await assembleStateTokenSet({
    username: thoughtUser.username,
    nowMs,
    mode: 'full',
    bodyConnected: false,
  });
  const userMem = tokens.streamMemories.find(m => m.id === 'user-thought-stream-1');
  const agentMem = tokens.streamMemories.find(m => m.id === 'agent-thought-stream-1');
  assert.ok(userMem, 'Expected user role:thought in streamMemories');
  assert.ok(agentMem, 'Expected companion role:thought in streamMemories');
  assert.equal(userMem.sourceKind, 'thought');
  assert.equal(userMem.speaker, 'user');
  assert.equal(agentMem.sourceKind, 'thought');
  assert.equal(agentMem.speaker, 'Ainekio');
});

test('Upstream perception ingestion filters implausible COCO hallucinations (toilet, aeroplane) from sceneEntities, maxAffordanceNovelty, and ForegroundMind sceneSummary', async () => {
  const filterUser = createUser('token-bus-coco-filter', 'fixture-password-123', 'standard');
  const nowMs = Date.parse('2026-12-30T03:09:00.000Z');
  const { observeEnvironmentInForegroundMind } = await import('./foreground-mind.js');

  const pollutedObs: any = {
    id: 'obs-coco-hallucination',
    sessionId: 'ainekio-01',
    environmentId: 'ainekio',
    timestamp: new Date(nowMs).toISOString(),
    capabilities: { actions: ['move', 'captureImage'] },
    state: {
      adapterConnected: true,
      body: { authenticated: true, robotId: 'ainekio-p4-e6ebe5', cameraReady: true, simulated: false },
      perception: {
        expiresAt: new Date(nowMs + 30_000).toISOString(),
        objects: [
          { label: 'aeroplane', score: 0.91, box: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 }, trackId: 'trk-plane' },
          { label: 'toilet', score: 0.88, box: { x: 0.4, y: 0.3, width: 0.3, height: 0.3 }, trackId: 'trk-toilet' },
          { label: 'suitcase', score: 0.84, box: { x: 0.6, y: 0.4, width: 0.2, height: 0.25 }, trackId: 'trk-case' },
        ],
      },
      spatialCuriosity: {
        currentSector: 6,
        secondsStationary: 20,
        sectors: Array.from({ length: 8 }, (_, sector) => ({ sector, observed: true, lastSeenSecAgo: 10, freeFloorMeters: 1.4 })),
        trackedObjects: [
          { trackId: 'trk-toilet', label: 'toilet', sector: 6, inspected: false },
          { trackId: 'trk-case', label: 'suitcase', sector: 6, inspected: false },
        ],
        affordances: [
          { id: 'inspect:trk-toilet', kind: 'inspect_object', target: 'toilet', sector: 6, noveltyScore: 1.0, inspected: false },
          { id: 'inspect:trk-plane', kind: 'inspect_object', target: 'aeroplane', sector: 6, noveltyScore: 0.99, inspected: false },
          { id: 'inspect:trk-case', kind: 'inspect_object', target: 'suitcase', sector: 6, noveltyScore: 0.42, inspected: false },
        ],
      },
    },
  };

  // Seed stale implausible sceneSummary first and verify it is scrubbed on observation
  const emptyObs: any = {
    ...pollutedObs,
    state: { ...pollutedObs.state, perception: { objects: [{ label: 'aeroplane', score: 0.9 }] } },
  };
  const firstMind = observeEnvironmentInForegroundMind(filterUser.username, emptyObs, { nowMs: nowMs - 1000 });
  assert.equal(firstMind.state.environmentContext?.sceneSummary, undefined);

  const nextMind = observeEnvironmentInForegroundMind(filterUser.username, pollutedObs, { nowMs });
  assert.equal(nextMind.state.environmentContext?.sceneSummary, 'suitcase');

  const tokens = await assembleStateTokenSet({
    username: filterUser.username,
    nowMs,
    mode: 'full',
    bodyConnected: true,
    sessionId: 'ainekio-01',
    observation: pollutedObs,
    triggerEmbeddingWarm: false,
  });
  assert.deepEqual(tokens.sceneEntities.map(e => e.label), ['suitcase']);
  // scalars[17] is maxAffordanceNovelty: must reflect suitcase (0.42), never toilet (1.0) or aeroplane (0.99)
  assert.ok(Math.abs((tokens.bodyAndCompute.scalars[17] ?? 0) - 0.42) < 0.01, `got ${tokens.bodyAndCompute.scalars[17]}`);
});

test('Subtraction-First factual attribution: raw elapsed sighting/speech seconds, IMU-compensated bearing, StreamMemoryToken.scalars[14] unanswered utterances, zero stillness boredom ramp, and factual Autonomous state snapshot', async () => {
  const {
    deriveHumanPresenceState,
    evolveHomeostaticAffect,
    isOperationalStatusSummaryText,
    observeEnvironmentInForegroundMind,
    readForegroundMindState,
    recordHumanPresenceInForegroundMind,
  } = await import('./index.js');
  const { buildGroundedSalienceBrief } = await import('../nodes/robot-operator/salience-brief.js');

  const user = createUser('plane1-familiar-user', 'fixture-pass', 'standard');
  const t0 = Date.parse('2026-12-30T18:30:00.000Z');

  // 1. Sighting Greg at bearing ~ -9.9° while heading 240°, then turning left to heading 295°
  const initialSightingObs: any = {
    sessionId: 'ainekio-01',
    environmentId: 'ainekio',
    timestamp: new Date(t0).toISOString(),
    capabilities: { actions: ['move', 'stop'], visual: true, movement: true },
    state: {
      adapterConnected: true,
      body: { authenticated: true, robotId: 'ainekio-p4', cameraReady: true, motionAvailable: true, stance: 'stand' },
      perception: {
        objects: [{
          label: 'person',
          score: 0.94,
          box: { x: 0.56, y: 0.2, width: 0.2, height: 0.5 },
          trackId: 'trk-greg',
          identity: { state: 'face_match', name: 'Greg', relationship: 'owner', similarity: 0.91 },
        }],
      },
      spatialCuriosity: { headingDeg: 240, currentSector: 5, secondsStationary: 10 },
    },
  };

  const sightTokens = await assembleStateTokenSet({
    username: user.username,
    nowMs: t0,
    mode: 'full',
    bodyConnected: true,
    sessionId: 'ainekio-01',
    observation: initialSightingObs,
    triggerEmbeddingWarm: false,
  });
  assert.equal(sightTokens.personaAffect.scalars[14], 1);
  const visiblePresence = deriveHumanPresenceState({
    username: user.username,
    personaHumanName: 'Greg',
    foregroundMind: readForegroundMindState(user.username),
    sceneEntities: sightTokens.sceneEntities,
    observation: initialSightingObs,
    nowMs: t0,
  });
  assert.ok(visiblePresence);
  assert.equal(visiblePresence!.currentlyVisible, true);
  assert.equal(visiblePresence!.secondsSinceLastSeen, 0);
  assert.equal('presenceConfidence' in (visiblePresence as any), false);
  recordHumanPresenceInForegroundMind(user.username, visiblePresence, { persistToDisk: true });

  // 120s later: Greg steps out of 62° FOV, robot rotated left to heading 295°, and 1 autonomous utterance went unanswered
  const tOut = t0 + 120_000;
  const rotatedEmptyObs: any = {
    ...initialSightingObs,
    timestamp: new Date(tOut).toISOString(),
    state: {
      ...initialSightingObs.state,
      perception: { objects: [] },
      spatialCuriosity: { headingDeg: 295, currentSector: 7, secondsStationary: 90 },
    },
  };
  const convWithUnansweredBid = [
    { role: 'user', content: "She wasn't a particularly warm person.", timestamp: t0 - 30_000 },
    { role: 'assistant', content: 'Pretty cozy spot to just sit and think.', timestamp: tOut - 25_000, meta: { origin: 'autonomy', source: 'autonomy' } },
  ];
  const outTokens = await assembleStateTokenSet({
    username: user.username,
    nowMs: tOut,
    mode: 'full',
    bodyConnected: true,
    sessionId: 'ainekio-01',
    observation: rotatedEmptyObs,
    conversationMessages: convWithUnansweredBid,
    triggerEmbeddingWarm: false,
  });
  assert.equal(outTokens.personaAffect.scalars[14], 0, 'owner_present is raw visual presence without synthetic decay');
  const autoTurnTok = outTokens.streamMemories.find(m => m.sourceKind === 'assistant_turn');
  assert.ok(autoTurnTok);
  assert.equal(autoTurnTok!.scalars[14], 1);

  const outPresence = deriveHumanPresenceState({
    username: user.username,
    personaHumanName: 'Greg',
    foregroundMind: readForegroundMindState(user.username),
    sceneEntities: [],
    observation: rotatedEmptyObs,
    conversationMessages: convWithUnansweredBid,
    nowMs: tOut,
  });
  assert.ok(outPresence);
  assert.equal(outPresence!.currentlyVisible, false);
  assert.equal(outPresence!.secondsSinceLastSeen, 120);
  assert.equal(outPresence!.secondsSinceLastHeard, 150);
  assert.equal(outPresence!.unansweredAutonomousCount, 1);
  assert.ok((outPresence!.egocentricBearingDeg ?? 0) < -40, `expected negative right-side bearing after +55° left turn, got ${outPresence!.egocentricBearingDeg}`);
  recordHumanPresenceInForegroundMind(user.username, outPresence, { persistToDisk: false });

  // 2. Prolonged stillness (`secondsStationary: 150`) does NOT ramp restlessness via a hardcoded boredom timer
  let settledAffect = readForegroundMindState(user.username);
  for (let i = 0; i < 60; i += 1) {
    settledAffect = evolveHomeostaticAffect(user.username, {}, 1.0, 'default', {
      persistToDisk: false,
      bodyConnected: true,
      secondsStationary: 150,
      activeWork: false,
    });
  }
  assert.ok(settledAffect.affect.restlessness <= 0.22, `stillness must not ramp hardcoded restlessness (got ${settledAffect.affect.restlessness})`);

  // 3. Factual Autonomous state snapshot exposes raw seconds, bearing, unanswered count, stance/receipt, and observed/unobserved sector counts with zero cue-hiding or directives
  const stateSnapshotBrief = buildGroundedSalienceBrief({
    operationId: 'robot-autonomy-executor',
    salienceReason: 'SubconsciousCore escalate_embodied_loop',
    evidence: {
      matchedPersonNames: [],
      visibleObjectLabels: ['suitcase'],
      topAffordance: { id: 'explore:s0', kind: 'explore_sector', target: 'sector_0_0deg', sector: 0, bearingDeg: 0, rangeMeters: null, noveltyScore: 0.90 },
      unexploredSectors: [0, 1, 2, 3],
      topDesire: null,
      activeFacet: null,
      openUserRequest: false,
      lastUserMessage: "She wasn't a particularly warm person.",
      secondsStationary: 150,
      secondsSinceHumanTurn: 150,
      recentFailureCount: 1,
    },
    activeDesires: [],
    conversationHistory: convWithUnansweredBid,
    innerHistory: [],
    steerableExecutionIds: [],
    foregroundMind: readForegroundMindState(user.username),
    nowMs: tOut,
  });
  assert.match(stateSnapshotBrief.instruction, /^Autonomous state snapshot \(human: Greg not in view \(last seen 120s ago, last-seen bearing -\d+(?:\.\d+)?°, last heard 150s ago, unanswered autonomous utterances: 1\); body: stance stand, stationary 150s, last move receipt: recent failures: 1; affect: .+; spatial: visible entities: suitcase, sectors 4\/8 observed, 4\/8 unobserved; context: last human turn "She wasn't a particularly warm person\." \(150s ago\)\)\.$/);
  assert.doesNotMatch(stateSnapshotBrief.instruction, /\b(?:Choose|Decide|Explore|stance:)\b/i);
  assert.equal(isOperationalStatusSummaryText(stateSnapshotBrief.instruction), true);

  // 4. Environment transition records cleanly across physical -> simulated body switch
  observeEnvironmentInForegroundMind(user.username, rotatedEmptyObs, { nowMs: tOut });
  const simSwitchObs: any = {
    ...rotatedEmptyObs,
    environmentId: 'ainekio-sim',
    state: {
      ...rotatedEmptyObs.state,
      body: { authenticated: true, robotId: 'ainekio-v2-sim', simulated: true },
    },
  };
  const afterSimSwitch = observeEnvironmentInForegroundMind(user.username, simSwitchObs, { nowMs: tOut + 10_000 });
  assert.equal(afterSimSwitch.transitioned, true);
});
