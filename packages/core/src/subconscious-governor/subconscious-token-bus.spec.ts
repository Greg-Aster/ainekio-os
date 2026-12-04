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

const actualRouter = await import('../model-router.js');
mock.module('../model-router.js', {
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
const { setAuditEnabled } = await import('../audit.js');
setAuditEnabled(false);

const { createUser } = await import('../users.js');
const { withUserContext } = await import('../context.js');
const { captureEventWithDetails } = await import('../memory.js');
const { loadPersonaCore } = await import('../identity.js');
const { storageClient } = await import('../storage-client.js');
const { getBufferPathForUser, loadBufferForUser } = await import('../conversation-buffer.js');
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
  evolveHomeostaticAffect,
  isPersonGreetedRecently,
  buildSubconsciousCompanionContext,
  resetForegroundMindCache,
} = await import('./foreground-mind.js');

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


