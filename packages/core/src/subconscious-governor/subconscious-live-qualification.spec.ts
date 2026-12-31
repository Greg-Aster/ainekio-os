/**
 * Phase M End-to-End Subconscious Live Runtime Qualification Suite
 *
 * Exercises all 6 Generation 5 companion autonomy contracts end-to-end using:
 * - Real trained 15.05M-parameter `SubconsciousCore` (`out/subconscious-governor/active/`)
 * - Real `token-bus.ts` (`assembleStateTokenSet`) + `foreground-mind.ts`
 * - Real `parallel-reflex.ts` (`executeParallelReflexAndModulation` + `environment-conversation-mode.json` `tts-out`)
 * - Real `ExecutionStore` + `ExecutionEngine` + `environment-mode.json` + `robot-autonomy-controller-mode.json`
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test, { after, beforeEach, mock } from 'node:test';
import type { SvelteFlowGraph } from '../graph/cognitive-graph-schema.js';

const previousRoot = process.env.METAHUMAN_ROOT;
const previousCoordinatorUrl = process.env.MH_WORK_COORDINATOR_URL;
const repoRoot = path.resolve(import.meta.dirname, '../../../..');
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-subconscious-live-qual-'));
process.env.METAHUMAN_ROOT = testRoot;

// Link real trained SubconsciousCore bundle + copy maintained configs & cognitive graphs
fs.mkdirSync(path.join(testRoot, 'etc/cognitive-graphs'), { recursive: true });
fs.mkdirSync(path.join(testRoot, 'logs/run/queue'), { recursive: true });
fs.mkdirSync(path.join(testRoot, 'profiles'), { recursive: true });
fs.symlinkSync(path.join(repoRoot, 'out'), path.join(testRoot, 'out'), 'dir');
fs.symlinkSync(path.join(repoRoot, 'brain'), path.join(testRoot, 'brain'), 'dir');

for (const cfgFile of ['agents.json', 'services.json', 'active-operator.json', 'chat-settings.json']) {
  const src = path.join(repoRoot, 'etc', cfgFile);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(testRoot, 'etc', cfgFile));
  }
}
for (const graphFile of [
  'robot-autonomy-controller-mode.json',
  'environment-mode.json',
  'environment-conversation-mode.json',
  'robot-active-task-mode.json',
  'reflector-mode.json',
]) {
  const src = path.join(repoRoot, 'etc/cognitive-graphs', graphFile);
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(testRoot, 'etc/cognitive-graphs', graphFile));
  }
}

const realFetch = globalThis.fetch;
let coordinatorBaseUrl = '';
globalThis.fetch = async (input: unknown, init?: RequestInit) => {
  const url = typeof input === 'string'
    ? input
    : input instanceof URL
      ? input.href
      : String((input as { url?: string } | null)?.url ?? '');
  if (coordinatorBaseUrl && url.startsWith(coordinatorBaseUrl)) {
    return realFetch(input as string, init);
  }
  throw new Error(`External network access is forbidden in subconscious-live-qualification.spec.ts (${url})`);
};

const llmCalls: Array<{
  role: string;
  messages: Array<{ role: string; content: unknown }>;
  options: Record<string, unknown>;
}> = [];

let lightweightReply = "Hey Greg! Still checking around the desk for your keys.";
let reasoningTurns: Array<Record<string, unknown>> = [];
let reasoningIndex = 0;

const modelRouter = await import('../models/model-router.js');
mock.module('../models/model-router.js', {
  namedExports: {
    ...modelRouter,
    callLLM: async (request: {
      role: string;
      messages: Array<{ role: string; content: unknown }>;
      options?: Record<string, unknown>;
    }) => {
      llmCalls.push(
        structuredClone({
          role: request.role,
          messages: request.messages,
          options: request.options ?? {},
        }),
      );
      if (request.role === 'lightweight') {
        return { content: lightweightReply };
      }
      if (request.role === 'orchestrator') {
        return {
          content: JSON.stringify({
            route: 'multi_step_loop',
            needsMemory: false,
            needsToolUse: true,
          }),
        };
      }
      const next = reasoningTurns[reasoningIndex] ?? {
        content: 'Done.',
        thinking: '',
        toolCalls: [],
        finishReason: 'stop',
      };
      reasoningIndex += 1;
      return next;
    },
    callEmbeddings: async ({ text }: { text: string }) => {
      const { hashSemanticText1024 } = await import('./types.js');
      return {
        embeddings: Array.from(hashSemanticText1024(text)),
        model: 'semantic-role',
        modelId: 'semantic-role',
        provider: 'fixture',
        dimensions: 1024,
        latencyMs: 0.1,
      };
    },
  },
});

const { UnifiedQueueManager } = await import('../queue/unified-queue-manager.js');
const manager = new UnifiedQueueManager();
const coordinatorServer = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ task: manager.enqueue(JSON.parse(body)) }));
});
await new Promise<void>(resolve => coordinatorServer.listen(0, '127.0.0.1', resolve));
coordinatorBaseUrl = `http://127.0.0.1:${(coordinatorServer.address() as import('node:net').AddressInfo).port}`;
process.env.MH_WORK_COORDINATOR_URL = coordinatorBaseUrl;
fs.writeFileSync(path.join(testRoot, 'logs/run/queue/service-token'), 'fixture-subconscious-qual-token', {
  mode: 0o600,
});

const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);

const { createUser, getProfileStorageConfig } = await import('../auth/users.js');
const { registerProfileStorageConfigGetter } = await import('../storage/path-builder.js');
registerProfileStorageConfigGetter(getProfileStorageConfig);
const { getProfilePaths } = await import('../storage/paths.js');
const { withUserContext } = await import('../storage/context.js');
const { storageClient } = await import('../storage/storage-client.js');
const { saveDesire, deleteDesire } = await import('../agency/storage.js');
const { initializeDesireMetrics } = await import('../agency/types.js');
const { ExecutionEngine } = await import('../queue/execution-engine.js');
const { runDurableGraph, withGraphWork } = await import('../durable-execution/runtime.js');
const { openExecutionStore } = await import('../durable-execution/storage.js');
const { getBufferPathForUser, loadBufferForUser } = await import('../buffers/conversation-buffer.js');
const { peekTTSQueue, interruptTTSQueue } = await import('../tts/delivery-queue.js');
const {
  recordEnvironmentObservation,
  setEnvironmentBridgeEnabled,
} = await import('../environment-interface/store.js');
const {
  saveActiveOperatorConfig,
  selectActivatedOperations,
  evaluateLiveSalienceGovernor,
  resetLiveSalienceGovernorState,
} = await import('../active-operator/index.js');
const { salienceGovernorNode } = await import('../nodes/robot-operator/salience-governor.node.js');
const { ReflectionPromptNode } = await import('../nodes/cognitive/reflection-prompt.node.js');
const {
  evaluateLiveSubconsciousGovernor,
  resetLiveSubconsciousGovernorState,
  getLiveSubconsciousSession,
  getDefaultSubconsciousCoreModel,
  readForegroundMindState,
  recordDreamInForegroundMind,
  resetForegroundMindCache,
  resetSemanticEmbeddingCache,
} = await import('./index.js');

const owner = createUser('greg', 'fixture-only-password-123', 'owner', {
  displayName: 'Greg',
});
const username = owner.username;
const profile = getProfilePaths(username);
fs.mkdirSync(path.dirname(profile.voiceConfig), { recursive: true });
fs.writeFileSync(
  profile.voiceConfig,
  JSON.stringify({ tts: { outputTarget: 'local', speechDisabled: false } }),
);

function writeCompanionPersona(extraMidTermGoals: Array<{ id: string; goal: string; status: string }> = []): void {
  storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'core.json',
    encoding: 'utf8',
    data: JSON.stringify(
      {
        version: '1.0.0',
        lastUpdated: '2026-12-04T00:00:00.000Z',
        identity: {
          name: 'Ainekio',
          role: 'Embodied quadruped companion',
          purpose: 'Perceptive, warm companion sharing everyday studio life with Greg',
          humanName: 'Greg',
        },
        personality: {
          communicationStyle: { tone: ['warm', 'observant', 'grounded'] },
        },
        values: { core: [], boundaries: [] },
        goals: {
          shortTerm: [
            {
              id: 'goal-companion-1',
              goal: 'Be a perceptive, warm, genuine embodied companion with Greg',
              status: 'active',
            },
          ],
          midTerm: extraMidTermGoals,
          longTerm: [],
        },
        context: { domains: [], projects: [], currentFocus: [] },
      },
      null,
      2,
    ),
  });
}

writeCompanionPersona();

const controllerGraph = JSON.parse(
  fs.readFileSync(path.join(testRoot, 'etc/cognitive-graphs/robot-autonomy-controller-mode.json'), 'utf8'),
) as SvelteFlowGraph;
const envGraph = JSON.parse(
  fs.readFileSync(path.join(testRoot, 'etc/cognitive-graphs/environment-mode.json'), 'utf8'),
) as SvelteFlowGraph;

const engine = new ExecutionEngine({}, manager);

function boxAtBearingDeg(bearingDeg: number, width = 0.2, height = 0.45) {
  const cx = 0.5 - bearingDeg / 62;
  const x = Math.max(0.01, Math.min(0.99 - width, cx - width / 2));
  return {
    x: Number(x.toFixed(6)),
    y: Number(Math.min(0.98 - height, 0.22).toFixed(6)),
    width: Number(width.toFixed(6)),
    height: Number(height.toFixed(6)),
  };
}

function buildObservation(params: {
  sessionId: string;
  nowMs: number;
  activeWalk?: boolean;
  objects?: Array<Record<string, unknown>>;
  affordances?: Array<Record<string, unknown>>;
  trackedObjects?: Array<Record<string, unknown>>;
  unexploredCount?: number;
  secondsStationary?: number;
  secondsSinceHumanActivity?: number;
}) {
  const {
    sessionId,
    nowMs,
    activeWalk = false,
    objects = [],
    affordances = [],
    trackedObjects = [],
    unexploredCount = 0,
    secondsStationary = activeWalk ? 0 : 45,
    secondsSinceHumanActivity = activeWalk ? 120 : 900,
  } = params;
  const iso = new Date(nowMs).toISOString();
  return {
    sessionId,
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    timestamp: iso,
    capabilities: {
      actions: ['requestMotion', 'move', 'captureImage', 'faceExpression', 'stop', 'sendText'] as const,
      movement: true,
      visual: true,
      expressionLibrary: [
        { name: 'neutral', label: 'Neutral' },
        { name: 'happy', label: 'Happy' },
        { name: 'curious', label: 'Curious' },
        { name: 'thinking', label: 'Thinking' },
        { name: 'sleepy', label: 'Sleepy' },
        { name: 'confused', label: 'Confused' },
      ],
      locomotion: { gaits: ['walk'], directions: ['forward', 'backward', 'left', 'right'] },
    },
    state: {
      adapterConnected: true,
      activeWalk,
      forwardSpeed: activeWalk ? 0.65 : 0,
      depthClearanceMeters: 2.5,
      powerMonitorReady: true,
      batteryVoltage: 7.8,
      body: {
        authenticated: true,
        robotId: 'ainekio-v2',
        motionAvailable: true,
        cameraReady: true,
      },
      gateway: {
        robots: {
          'ainekio-v2': { connection_state: 'online' },
        },
      },
      spatialCuriosity: {
        currentSector: 0,
        headingDeg: 0,
        secondsStationary,
        secondsSinceHumanActivity,
        affordances,
        trackedObjects,
        sectors: Array.from({ length: 8 }, (_, idx) => ({
          sector: idx,
          centerDeg: idx * 45,
          lastSeenSecAgo: idx < unexploredCount ? null : 15,
          freeFloorMeters: 2.5,
          objects: idx === 0 ? ['desk'] : [],
        })),
      },
      perception: {
        version: 1,
        robotId: 'ainekio-v2',
        epoch: 1,
        gatewayInstance: 'gw-qual',
        frameCounter: Math.max(1, Math.floor((nowMs % 1_000_000) / 200)),
        timeBasis: 'gateway_receipt',
        observedAt: iso,
        expiresAt: new Date(nowMs + 25_000).toISOString(),
        backend: 'rtdetrv2+owlv2+sface',
        model: 'rtdetrv2',
        summary: objects.length > 0 ? 'Tracked scene objects' : 'Clear studio desk view',
        uncertainties: [],
        objects,
      },
    },
    feedback: [],
  };
}

function overwriteBufferMessages(
  mode: 'conversation' | 'inner' | 'robot',
  messages: Array<{ role: string; content: string; timestamp: number; meta?: Record<string, unknown> }>,
): void {
  const bufPath = getBufferPathForUser(username, mode);
  fs.mkdirSync(path.dirname(bufPath), { recursive: true });
  fs.writeFileSync(
    bufPath,
    JSON.stringify(
      {
        mode,
        messages,
        lastUpdated: new Date(messages.at(-1)?.timestamp ?? Date.now()).toISOString(),
      },
      null,
      2,
    ),
    'utf8',
  );
}

function clearExecutionDatabase(): void {
  const store = openExecutionStore(username);
  try {
    for (const table of [
      'execution_events',
      'execution_dispatches',
      'execution_task',
      'execution_entries',
      'executions',
    ]) {
      try {
        store.db.prepare(`DELETE FROM ${table}`).run();
      } catch {
        // Ignore optional table schema variations
      }
    }
  } finally {
    store.close();
  }
}

async function runDurableGraphWithQueue(
  params: Parameters<typeof runDurableGraph>[0],
): ReturnType<typeof runDurableGraph> {
  const work = manager.enqueue({
    type: 'generic',
    handler: 'graph.resume',
    resource: `qual-runner:${randomUUID()}`,
    username,
    source: 'autonomy',
    input: params.executionId ? { executionId: params.executionId } : {},
  });
  assert.ok(manager.claim(work.id));
  try {
    const state = await withGraphWork(
      work,
      id => manager.attachExecution(work.id, id),
      () => runDurableGraph(params),
      async input => manager.enqueue(input),
    );
    manager.complete(work.id, state.status !== 'failed', {});
    return state;
  } catch (err) {
    manager.complete(work.id, false, {});
    throw err;
  }
}

async function drainQueuedGraphResumes(targetExecutionId?: string): Promise<number> {
  let count = 0;
  while (true) {
    const nextConv = manager.getAllTasks().find(
      task =>
        task.handler === 'environment.conversation'
        && task.state === 'queued'
        && (targetExecutionId === undefined || task.durable?.executionId === targetExecutionId),
    );
    const nextTask = nextConv ?? manager.getAllTasks().find(
      task =>
        task.handler === 'graph.resume'
        && task.state === 'queued'
        && (targetExecutionId === undefined || task.input?.executionId === targetExecutionId),
    );
    if (!nextTask) break;
    assert.ok(manager.claim(nextTask.id));
    await (engine as unknown as { execute(task: unknown): Promise<void> }).execute(nextTask);
    assert.equal(
      manager.getTask(nextTask.id)?.state,
      'completed',
      JSON.stringify(manager.getTask(nextTask.id)?.error),
    );
    count += 1;
  }
  return count;
}

beforeEach(() => {
  llmCalls.length = 0;
  reasoningTurns = [];
  reasoningIndex = 0;
  for (const t of manager.getAllTasks()) {
    if (['queued', 'leased', 'waiting'].includes(t.state)) {
      manager.cancel(t.id, 'qual test reset');
    }
  }
  clearExecutionDatabase();
  overwriteBufferMessages('conversation', []);
  overwriteBufferMessages('inner', []);
  overwriteBufferMessages('robot', []);
  interruptTTSQueue(username, 'manual-stop');
  const fgPath = path.join(profile.state, 'foreground-mind.json');
  if (fs.existsSync(fgPath)) fs.rmSync(fgPath, { force: true });
  writeCompanionPersona();
  resetForegroundMindCache();
  resetSemanticEmbeddingCache();
  resetLiveSalienceGovernorState();
  setEnvironmentBridgeEnabled(true);
});

after(async () => {
  globalThis.fetch = realFetch;
  eventBus.disconnect();
  await new Promise<void>(resolve => coordinatorServer.close(() => resolve()));
  fs.rmSync(testRoot, { recursive: true, force: true });
  if (previousCoordinatorUrl === undefined) delete process.env.MH_WORK_COORDINATOR_URL;
  else process.env.MH_WORK_COORDINATOR_URL = previousCoordinatorUrl;
  if (previousRoot === undefined) delete process.env.METAHUMAN_ROOT;
  else process.env.METAHUMAN_ROOT = previousRoot;
});

test('Scenario 1: Mid-walk key search + Greg enters view -> parallel greeting + happy expression + live steer without stopping search, then silent on Tick 3', async () => {
  const model = getDefaultSubconsciousCoreModel();
  assert.ok(model, 'Expected real 15.05M SubconsciousCore bundle to load');
  assert.ok(model!.manifest.parameterCount >= 15_000_000);

  saveActiveOperatorConfig({ autonomyMode: 'full', semiAssessmentMinutes: 5 });
  const sessionId = 'qual-sess-s1';
  const t0 = Date.parse('2026-12-04T15:00:00.000Z');

  // Seed active embodied key-search execution in `waiting` inside real `environment-mode.json`
  const obsEmpty = buildObservation({
    sessionId,
    nowMs: t0,
    activeWalk: true,
    trackedObjects: [{ trackId: 'trk-desk', label: 'desk', inspected: true }],
    affordances: [{ id: 'aff-trk-desk', target: 'desk', rangeMeters: 2.0, noveltyScore: 0.08, inspected: true }],
    objects: [
      {
        label: 'desk',
        score: 0.94,
        trackId: 'trk-desk',
        box: boxAtBearingDeg(5, 0.25, 0.35),
      },
    ],
  });
  recordEnvironmentObservation(obsEmpty as any);

  reasoningTurns = [
    {
      content: '',
      thinking: 'Walking toward the desk to scan for Greg keys.',
      toolCalls: [
        {
          id: 'call_walk_keys_1',
          type: 'function',
          function: {
            name: 'control_posture_or_expression',
            arguments: JSON.stringify({ kind: 'posture', description: 'attentive desk search stance' }),
          },
        },
      ],
      finishReason: 'tool_calls',
    },
  ];

  let keySearchExecId = '';
  await withUserContext({ userId: owner.id, username, role: 'owner' }, async () => {
    const started = await runDurableGraphWithQueue({
      graph: envGraph,
      context: {
        userId: owner.id,
        username,
        sessionId,
        cognitiveMode: 'environment',
        environmentObservation: obsEmpty,
        environmentObservationCurrent: true,
        robotOperatorContext: {
          sessionId,
          resumedObjective: {
            objectiveId: 'obj-search-keys',
            objective: "Search around the desk for Greg's keys",
          },
          plannerDecision: {
            instruction: "Search around the desk for Greg's keys",
            reason: 'Active key search around studio desk',
          },
          robotObserver: {
            cycleId: 'cycle-keys-1',
            step: 1,
            triggerSource: 'autonomy',
            graph: 'environment',
            requestedBy: 'robot-autonomy-controller',
          },
        },
      },
    });
    assert.equal(started.status, 'waiting');
    keySearchExecId = started.executionId!;
  });
  llmCalls.length = 0;

  // Tick 1 (t = 0ms, no person in view): SubconsciousCore holds subconscious / continues active search
  const tick1 = await evaluateLiveSubconsciousGovernor({
    username,
    mode: 'full',
    sessionId,
    bodyConnected: true,
    observation: obsEmpty as any,
    nowMs: t0,
    triggerEmbeddingWarm: false,
  });
  assert.equal(tick1.heads.policyId, 'subconscious_core_v1');
  assert.equal(tick1.heads.parallelReflex.fastSocialSpeech, 'silent');
  assert.equal(tick1.heads.objectiveModulation.action, 'maintain');
  assert.equal(tick1.heads.cortexEscalation.action, 'hold_subconscious');
  assert.equal(tick1.salience.action, 'continue');
  assert.equal(tick1.salience.selectedOperationId, null);
  assert.equal(llmCalls.length, 0, 'Tick 1 empty scene must invoke 0 LLMs');

  // Tick 2 (t = 200ms, Greg enters view with SFace match at bearing -15°, range 1.4m)
  const gregDet = {
    label: 'person',
    score: 0.97,
    trackId: 'trk-greg',
    box: boxAtBearingDeg(-15, 0.2, 0.607),
    identity: {
      trackId: 'trk-greg',
      state: 'face_match',
      personId: 'greg',
      name: 'Greg',
      faceAgeMs: 0,
      similarity: 0.94,
    },
  };
  const obsGreg = buildObservation({
    sessionId,
    nowMs: t0 + 200,
    activeWalk: true,
    trackedObjects: [{ trackId: 'trk-desk', label: 'desk', inspected: true }],
    affordances: [
      { id: 'aff-trk-desk', target: 'desk', rangeMeters: 2.0, noveltyScore: 0.08, inspected: true },
      { id: 'aff-trk-greg', target: 'person', rangeMeters: 1.4, noveltyScore: 0.65, inspected: false },
    ],
    objects: [
      {
        label: 'desk',
        score: 0.94,
        trackId: 'trk-desk',
        box: boxAtBearingDeg(5, 0.25, 0.35),
      },
      gregDet,
    ],
  });
  recordEnvironmentObservation(obsGreg as any);

  const tick2 = await withUserContext({ userId: owner.id, username, role: 'owner' }, () =>
    evaluateLiveSubconsciousGovernor({
      username,
      mode: 'full',
      sessionId,
      bodyConnected: true,
      observation: obsGreg as any,
      nowMs: t0 + 200,
      triggerEmbeddingWarm: false,
    }),
  );

  assert.equal(tick2.heads.parallelReflex.faceExpression, 'happy');
  assert.equal(tick2.heads.parallelReflex.fastSocialSpeech, 'greet_person');
  assert.equal(tick2.heads.parallelReflex.targetPersonName, 'Greg');
  assert.equal(tick2.heads.objectiveModulation.action, 'steer_with_delta');
  assert.equal(tick2.heads.cortexEscalation.action, 'hold_subconscious');
  assert.equal(tick2.salience.action, 'continue', 'System 2 remains on hold while active search continues');

  assert.equal(
    llmCalls.length,
    0,
    'evaluateLiveSubconsciousGovernor 5 Hz tick must NEVER invoke callLLM synchronously on robot-operator stack',
  );
  assert.ok(tick2.reflexResult, 'Expected ParallelReflexExecutionResult on Tick 2');
  assert.equal(tick2.reflexResult!.faceDispatched, true);
  assert.equal(tick2.reflexResult!.mappedExpression, 'happy');
  assert.equal(tick2.reflexResult!.speechQueued, true);
  assert.equal(tick2.reflexResult!.speechDelivered, false);
  assert.equal(tick2.reflexResult!.spokenUtterance, null);
  assert.ok(tick2.reflexResult!.speechExecutionId);
  assert.ok(tick2.reflexResult!.speechWorkItemId);
  assert.ok(tick2.reflexResult!.steerEventId, 'Expected subconscious_steer event recorded on active execution');
  assert.equal(tick2.reflexResult!.stopWorkItemId, null, 'Parallel greeting must never stop active walk');

  // Verify faceExpression environment.command was queued and zero stop commands were queued
  const faceCmdTask = manager.getAllTasks().find(
    t => t.id === tick2.reflexResult!.faceWorkItemId && t.handler === 'environment.command',
  );
  assert.ok(faceCmdTask, 'Expected faceExpression environment.command in Work Coordinator');
  assert.equal((faceCmdTask!.input as any)?.type, 'faceExpression');
  assert.equal((faceCmdTask!.input as any)?.expression, 'happy');
  const anyStopTask = manager.getAllTasks().find(
    t => t.handler === 'environment.command' && (t.input as any)?.type === 'stop',
  );
  assert.equal(anyStopTask, undefined, 'Active search walk must NOT be stopped');

  // Drain the admitted `environment-conversation-mode.json` resume so visible `tts-out` node delivers audio!
  await withUserContext({ userId: owner.id, username, role: 'owner' }, () =>
    drainQueuedGraphResumes(tick2.reflexResult!.speechExecutionId!),
  );
  const ttsItems = peekTTSQueue(username);
  assert.ok(
    ttsItems.some(item => item.text.includes('Greg')),
    `Expected spoken greeting routed through visible tts-out node in TTS queue, got ${JSON.stringify(ttsItems)}`,
  );

  // Verify ForegroundMindState.recentEncounters['greg'].lastGreetedAt updated
  const fgAfterTick2 = readForegroundMindState(username);
  assert.ok(fgAfterTick2.recentEncounters.greg?.lastGreetedAt, 'Expected recentEncounters.greg.lastGreetedAt');

  // Verify ExecutionStore still has keySearchExecId in `waiting` (un-cancelled) with `subconscious_steer` event
  {
    const store = openExecutionStore(username);
    try {
      const rec = store.get(keySearchExecId);
      assert.equal(rec.status, 'waiting', 'Key-search execution must remain active/waiting');
      assert.equal(rec.cancelledAt, null, 'Key-search execution must not be cancelled');
      const steerEv = store.events(keySearchExecId).find(ev => ev.kind === 'subconscious_steer');
      assert.ok(steerEv, 'Expected subconscious_steer event on key-search execution');
      assert.equal((steerEv!.payload as any)?.personName, 'Greg');
      assert.equal((steerEv!.payload as any)?.greetedInParallel, true);
    } finally {
      store.close();
    }
  }

  // Tick 3 (t = 400ms, Greg still visible): `greeted_recently_flag = 1` -> `silent` + `maintain` (`0` repeated greetings!)
  const llmCountAfterTick2 = llmCalls.length;
  const obsGregTick3 = buildObservation({
    sessionId,
    nowMs: t0 + 400,
    activeWalk: true,
    trackedObjects: [{ trackId: 'trk-desk', label: 'desk', inspected: true }],
    affordances: [
      { id: 'aff-trk-desk', target: 'desk', rangeMeters: 2.0, noveltyScore: 0.08, inspected: true },
      { id: 'aff-trk-greg', target: 'person', rangeMeters: 1.4, noveltyScore: 0.15, inspected: false },
    ],
    objects: [
      {
        label: 'desk',
        score: 0.94,
        trackId: 'trk-desk',
        box: boxAtBearingDeg(5, 0.25, 0.35),
      },
      gregDet,
    ],
  });
  recordEnvironmentObservation(obsGregTick3 as any);

  const tick3 = await withUserContext({ userId: owner.id, username, role: 'owner' }, () =>
    evaluateLiveSubconsciousGovernor({
      username,
      mode: 'full',
      sessionId,
      bodyConnected: true,
      observation: obsGregTick3 as any,
      nowMs: t0 + 400,
      triggerEmbeddingWarm: false,
    }),
  );

  const gregEntityTick3 = tick3.tokens.sceneEntities.find(e => e.personName === 'Greg');
  assert.ok(gregEntityTick3);
  assert.equal(gregEntityTick3!.greetedRecently, true);
  assert.equal(gregEntityTick3!.scalars[15], 1, 'greeted_recently_flag must be 1 on Tick 3');
  assert.equal(tick3.heads.parallelReflex.fastSocialSpeech, 'silent', 'Must output silent on Tick 3');
  assert.equal(tick3.heads.objectiveModulation.action, 'maintain', 'Must output maintain on Tick 3');
  assert.equal(tick3.reflexResult?.speechQueued ?? false, false, 'Zero repeated greetings queued on Tick 3');
  assert.equal(tick3.reflexResult?.speechDelivered ?? false, false, 'Zero repeated greetings on Tick 3');
  assert.equal(llmCalls.length, llmCountAfterTick2, 'Zero new LLM calls on Tick 3');
});

test('Scenario 2: Seeing dirty dishes wakes dormant paused desire and dispatches grounded action via robot-autonomy-controller-mode.json', async () => {
  saveActiveOperatorConfig({ autonomyMode: 'full', semiAssessmentMinutes: 5 });
  const sessionId = 'qual-sess-s2';
  const t0 = Date.parse('2026-12-04T16:00:00.000Z');
  const seededIso = new Date(t0 - 7_200_000).toISOString();

  const dishesDesire = {
    id: 'desire-wash-dishes',
    title: 'Wash the dirty dishes in the sink',
    description: 'Clean the dirty dishes piled in the kitchen sink',
    reason: 'Keep the shared kitchen sink clean',
    metrics: initializeDesireMetrics(),
    source: 'curiosity' as const,
    strength: 0.68,
    baseWeight: 0.4,
    threshold: 0.7,
    decayRate: 0.03,
    lastReviewedAt: seededIso,
    reinforcements: 1,
    runCount: 0,
    risk: 'low' as const,
    requiredTrustLevel: 'supervised_auto' as const,
    status: 'approved' as const,
    createdAt: seededIso,
    updatedAt: seededIso,
  };
  const plantsDesire = {
    id: 'desire-water-plants',
    title: 'Water the indoor plants before the soil dries out',
    description: 'Check soil moisture of studio planters',
    reason: 'Routine plant care',
    metrics: initializeDesireMetrics(),
    source: 'curiosity' as const,
    strength: 0.7,
    baseWeight: 0.4,
    threshold: 0.7,
    decayRate: 0.03,
    lastReviewedAt: seededIso,
    reinforcements: 1,
    runCount: 0,
    risk: 'low' as const,
    requiredTrustLevel: 'supervised_auto' as const,
    status: 'paused' as const,
    createdAt: seededIso,
    updatedAt: seededIso,
  };
  const guitarDesire = {
    id: 'desire-practice-guitar',
    title: 'Practice a fingerstyle melody on the guitar',
    description: 'Play an acoustic melody during a quiet afternoon',
    reason: 'Musical exploration',
    metrics: initializeDesireMetrics(),
    source: 'reflection' as const,
    strength: 0.65,
    baseWeight: 0.35,
    threshold: 0.7,
    decayRate: 0.03,
    lastReviewedAt: seededIso,
    reinforcements: 1,
    runCount: 0,
    risk: 'none' as const,
    requiredTrustLevel: 'suggest' as const,
    status: 'paused' as const,
    createdAt: seededIso,
    updatedAt: seededIso,
  };
  await saveDesire(dishesDesire, username);
  await saveDesire(plantsDesire, username);
  await saveDesire(guitarDesire, username);

  try {
    const obsDishes = buildObservation({
      sessionId,
      nowMs: t0,
      activeWalk: false,
      affordances: [{ id: 'aff-trk-dishes-1', target: 'dirty dishes in sink', rangeMeters: 1.5, noveltyScore: 0.65 }],
      objects: [
        {
          label: 'dirty dishes in sink',
          score: 0.93,
          trackId: 'trk-dishes-1',
          box: boxAtBearingDeg(14, 0.22, 0.24),
        },
      ],
    });
    recordEnvironmentObservation(obsDishes as any);

    const evalOut = await withUserContext({ userId: owner.id, username, role: 'owner' }, () =>
      evaluateLiveSubconsciousGovernor({
        username,
        mode: 'full',
        sessionId,
        bodyConnected: true,
        observation: obsDishes as any,
        nowMs: t0,
        triggerEmbeddingWarm: false,
        dryRun: true,
      }),
    );

    const scoresById = new Map(
      evalOut.heads.memoryResonance.desireResonanceScores.map(d => [d.desireId, d.score]),
    );
    const dishesScore = scoresById.get('desire-wash-dishes') ?? 0;
    const plantsScore = scoresById.get('desire-water-plants') ?? 1;
    const guitarScore = scoresById.get('desire-practice-guitar') ?? 1;

    assert.ok(dishesScore > 0.75, `Expected high resonance on dirty dishes desire, got ${dishesScore}`);
    assert.ok(plantsScore < 0.2, `Expected low resonance on unrelated plants desire, got ${plantsScore}`);
    assert.ok(guitarScore < 0.2, `Expected low resonance on unrelated guitar desire, got ${guitarScore}`);

    // Now run full live evaluation (non-dryRun) to persist cueRecalledDesires & run controller graph
    const liveEval = await withUserContext({ userId: owner.id, username, role: 'owner' }, () =>
      evaluateLiveSubconsciousGovernor({
        username,
        mode: 'full',
        sessionId,
        bodyConnected: true,
        observation: obsDishes as any,
        nowMs: t0 + 200,
        triggerEmbeddingWarm: false,
      }),
    );

    const fg = readForegroundMindState(username);
    assert.equal(fg.cueRecalledDesires[0]?.desireId, 'desire-wash-dishes');
    assert.equal(fg.cueRecalledDesires[0]?.status, 'approved');
    assert.equal(liveEval.salience.action, 'propose_switch');
    assert.equal(liveEval.salience.selectedOperationId, 'robot-autonomy-executor');

    // Execute real `robot-autonomy-controller-mode.json` and verify dispatched coordinator work
    await withUserContext({ userId: owner.id, username, role: 'owner' }, async () => {
      const controllerState = await runDurableGraphWithQueue({
        graph: controllerGraph,
        context: {
          userId: owner.id,
          username,
          sessionId,
          cognitiveMode: 'environment',
          operatorMode: 'full',
          robotOperatorContext: {
            sessionId,
            salienceProposal: liveEval.salience,
          },
        },
      });
      assert.equal(controllerState.status, 'completed', controllerState.error?.stack);
    });

    const dispatched = manager.getAllTasks().find(
      t => t.metadata?.producer === 'robot-autonomy-controller' && t.state === 'queued',
    );
    assert.ok(dispatched, 'Expected autonomous action dispatched by robot-autonomy-controller-mode.json');
    assert.match(String(dispatched!.metadata?.decisionInstruction ?? ''), /Wash the dirty dishes in the sink/i);
    const opCtx = (dispatched!.input as any)?.robotOperatorContext;
    assert.equal(opCtx?.cueRecalledDesires?.[0]?.desireId, 'desire-wash-dishes');
    assert.ok(opCtx?.subconsciousSituation, 'Expected subconsciousSituation forwarded into robotOperatorContext');
  } finally {
    await deleteDesire(dishesDesire, username);
    await deleteDesire(plantsDesire, username);
    await deleteDesire(guitarDesire, username);
  }
});

test('Scenario 3: Awake connected robot defers desire-agent on daydream wish seeds; offline downtime dispatches desire-agent grounded in seed, and approved desires map to operation="execute"', async () => {
  saveActiveOperatorConfig({ autonomyMode: 'full', semiAssessmentMinutes: 5 });
  const sessionId = 'qual-sess-s3';
  const t0 = Date.parse('2026-12-04T14:00:00.000Z');
  const obsIdle = buildObservation({ sessionId, nowMs: t0, activeWalk: false });
  recordEnvironmentObservation(obsIdle as any);

  recordDreamInForegroundMind(username, {
    kind: 'daydream',
    summary: 'I wish I could organize the studio bookshelf so Greg can find reference books easily.',
    desireSeed: 'I wish I could organize the studio bookshelf',
    timestamp: new Date(t0 - 8_000).toISOString(),
  });

  // 1. Awake connected physical robot (`bodyConnected: true`) with daydream wish seed + nascent desire
  //    must NOT select `'desire-agent'` (long-horizon desire synthesis is owned by Sleep / offline downtime).
  const isoSeed = new Date(t0 - 3_600_000).toISOString();
  const nascentBookshelfSeed = {
    id: 'desire-bookshelf-nascent-awake',
    title: 'Organize the studio bookshelf',
    description: 'Group technical reference books neatly on the studio shelf',
    reason: 'Early daydream wish seed',
    metrics: initializeDesireMetrics(),
    source: 'dream' as const,
    strength: 0.45,
    baseWeight: 0.4,
    threshold: 0.7,
    decayRate: 0.03,
    lastReviewedAt: isoSeed,
    reinforcements: 0,
    runCount: 0,
    risk: 'low' as const,
    requiredTrustLevel: 'supervised_auto' as const,
    status: 'nascent' as const,
    createdAt: isoSeed,
    updatedAt: isoSeed,
  };
  const awakeEval = await withUserContext({ userId: owner.id, username, role: 'owner' }, () =>
    evaluateLiveSubconsciousGovernor({
      username,
      mode: 'full',
      sessionId,
      bodyConnected: true,
      observation: obsIdle as any,
      desires: [nascentBookshelfSeed],
      candidateTaskIds: ['robot-autonomy-executor', 'desire-agent', 'curiosity', 'daydreamer', 'reflector'],
      nowMs: t0,
      timeZone: 'UTC',
      triggerEmbeddingWarm: false,
    }),
  );
  assert.notEqual(
    awakeEval.salience.selectedOperationId,
    'desire-agent',
    'Awake connected robot must not select desire-agent for daydream wish seeds or nascent desires',
  );
  assert.equal(awakeEval.salience.operationScores['desire-agent'], 0);

  // 2. Offline / disconnected-body downtime (`bodyConnected: false`) with desire-agent in candidateTaskIds
  //    dispatches `'desire-agent'` (`agent.desire-generator` queued with the bookshelf daydream seed!).
  resetLiveSubconsciousGovernorState(username);
  const liveEval = await withUserContext({ userId: owner.id, username, role: 'owner' }, () =>
    evaluateLiveSubconsciousGovernor({
      username,
      mode: 'full',
      sessionId,
      bodyConnected: false,
      candidateTaskIds: ['desire-agent', 'curiosity', 'daydreamer', 'reflector'],
      nowMs: t0,
      timeZone: 'UTC',
      triggerEmbeddingWarm: false,
    }),
  );

  assert.equal(liveEval.heads.cortexEscalation.action, 'dispatch_desire_agent');
  assert.equal(liveEval.salience.action, 'propose_switch');
  assert.equal(liveEval.salience.selectedOperationId, 'desire-agent');

  // Graph clone enabling `desire-agent` in `task-catalog` for offline downtime / approved desire execution dispatch
  const downtimeControllerGraph = structuredClone(controllerGraph);
  const catalogNode = downtimeControllerGraph.nodes.find((n: any) => n.id === 'task-catalog');
  if (catalogNode?.data?.properties && Array.isArray(catalogNode.data.properties.taskIds)) {
    if (!catalogNode.data.properties.taskIds.includes('desire-agent')) {
      catalogNode.data.properties.taskIds.push('desire-agent');
    }
  }

  await withUserContext({ userId: owner.id, username, role: 'owner' }, async () => {
    const controllerState = await runDurableGraphWithQueue({
      graph: downtimeControllerGraph,
      context: {
        userId: owner.id,
        username,
        sessionId,
        cognitiveMode: 'environment',
        operatorMode: 'full',
        robotOperatorContext: {
          sessionId,
          salienceProposal: liveEval.salience,
        },
      },
    });
    assert.equal(controllerState.status, 'completed', controllerState.error?.stack);
  });

  const desireGenTask = manager.getAllTasks().find(
    t => t.handler === 'agent.desire-generator' && t.state === 'queued',
  );
  assert.ok(desireGenTask, 'Expected desire-agent (agent.desire-generator) queued from daydream seed during offline downtime');
  assert.match(String(desireGenTask!.metadata?.decisionInstruction ?? ''), /organize the studio bookshelf/i);
  const parsedBrief = JSON.parse(String((desireGenTask!.input as any)?.graphContext?.taskBrief ?? '{}'));
  assert.match(String(parsedBrief.instruction ?? ''), /organize the studio bookshelf/i);
  assert.match(String(parsedBrief.subconsciousSituation?.recentDaydreamSummary ?? ''), /organize the studio bookshelf/i);
  manager.cancel(desireGenTask!.id, 'cleanup');

  // Verify `approved` desire dispatches `operation: 'execute'` (and `pending` dispatches `operation: 'plan'`)!
  const iso = new Date(t0).toISOString();
  const approvedBookshelfDesire = {
    id: 'desire-bookshelf-approved',
    title: 'Organize the studio bookshelf',
    description: 'Group technical reference books neatly on the studio shelf',
    reason: 'Formed from waking daydream seed',
    metrics: initializeDesireMetrics(),
    source: 'dream' as const,
    strength: 0.88,
    baseWeight: 0.4,
    threshold: 0.7,
    decayRate: 0.03,
    lastReviewedAt: iso,
    reinforcements: 2,
    runCount: 0,
    risk: 'low' as const,
    requiredTrustLevel: 'supervised_auto' as const,
    status: 'approved' as const,
    createdAt: iso,
    updatedAt: iso,
  };
  await saveDesire(approvedBookshelfDesire, username);

  try {
    const nodeOut = await salienceGovernorNode.execute!(
      {
        availableTasks: [{ id: 'desire-agent', name: 'Desire Agent', kind: 'agent', handler: 'agent.desire-generator', taskType: 'generic', priority: 'low', tags: [] }],
        activationState: { mode: 'full' },
        activeDesires: [{ id: 'desire-bookshelf-approved', title: 'Organize the studio bookshelf', status: 'approved', strength: 0.88 }],
        salienceOverride: {
          action: 'propose_switch',
          selectedOperationId: 'desire-agent',
          operationScores: { 'desire-agent': 90 },
          reason: 'Execute approved bookshelf desire',
        },
      },
      { username } as any,
      {},
    );
    assert.deepEqual(nodeOut.assessment.selected[0]?.target, {
      kind: 'desire',
      desireId: 'desire-bookshelf-approved',
      operation: 'execute',
    });

    const pendingOut = await salienceGovernorNode.execute!(
      {
        availableTasks: [{ id: 'desire-agent', name: 'Desire Agent', kind: 'agent', handler: 'agent.desire-generator', taskType: 'generic', priority: 'low', tags: [] }],
        activationState: { mode: 'full' },
        activeDesires: [{ id: 'desire-bookshelf-approved', title: 'Organize the studio bookshelf', status: 'pending', strength: 0.75 }],
        salienceOverride: {
          action: 'propose_switch',
          selectedOperationId: 'desire-agent',
          operationScores: { 'desire-agent': 85 },
          reason: 'Plan pending bookshelf desire',
        },
      },
      { username } as any,
      {},
    );
    assert.deepEqual(pendingOut.assessment.selected[0]?.target, {
      kind: 'desire',
      desireId: 'desire-bookshelf-approved',
      operation: 'plan',
    });

    // Nascent desires (including cue-recalled nascent desires) route to `target: null` (`agent.desire-generator` nurturing),
    // never `operation: 'plan'` (`agent.desire-planner`).
    const nascentOut = await salienceGovernorNode.execute!(
      {
        availableTasks: [{ id: 'desire-agent', name: 'Desire Agent', kind: 'agent', handler: 'agent.desire-generator', taskType: 'generic', priority: 'low', tags: [] }],
        activationState: { mode: 'full' },
        activeDesires: [{ id: 'desire-attic-boxes', title: 'Investigate Scattered Boxes in Attic', status: 'nascent', strength: 0.42 }],
        salienceOverride: {
          action: 'propose_switch',
          selectedOperationId: 'desire-agent',
          operationScores: { 'desire-agent': 88 },
          reason: 'Cue-recalled nascent desire',
          cueRecalledDesires: [{
            desireId: 'desire-attic-boxes',
            title: 'Investigate Scattered Boxes in Attic',
            status: 'nascent',
            resonanceScore: 0.84,
            cueSource: 'Cue resonance (84%) via contextual memory',
            recalledAt: iso,
          }],
        },
      },
      { username } as any,
      {},
    );
    assert.equal(nascentOut.assessment.selected[0]?.target ?? null, null);
    assert.match(
      String(nascentOut.assessment.selected[0]?.instruction ?? ''),
      /desire "Investigate Scattered Boxes in Attic" open for nurturing state review/,
    );

    // Once `desire-agent` has completed or failed after both the daydream catalyst (`t0 - 8s`) and the
    // initial cue recall of `desire-bookshelf-approved` (`t0 + 3s`), `hasFreshDesireCatalyst` preserves the
    // original `recalledAt` (`t0 + 3s`) and keeps `saturated_unchanged_evidence` intact at `t0 + 5s`.
    await withUserContext({ userId: owner.id, username, role: 'owner' }, () =>
      evaluateLiveSubconsciousGovernor({
        username,
        mode: 'full',
        sessionId,
        bodyConnected: true,
        observation: obsIdle as any,
        candidateTaskIds: ['robot-autonomy-executor', 'desire-agent', 'reflector'],
        nowMs: t0 + 3_000,
        timeZone: 'UTC',
        triggerEmbeddingWarm: false,
      }),
    );
    const gatedAfterAttempt = await withUserContext({ userId: owner.id, username, role: 'owner' }, () =>
      evaluateLiveSubconsciousGovernor({
        username,
        mode: 'full',
        sessionId,
        bodyConnected: true,
        observation: obsIdle as any,
        candidateTaskIds: ['robot-autonomy-executor', 'desire-agent', 'reflector'],
        activity: [{
          capabilityId: 'desire-agent',
          handler: 'agent.desire-planner',
          state: 'failed',
          createdAt: new Date(t0 + 3_500).toISOString(),
          completedAt: new Date(t0 + 4_000).toISOString(),
        }],
        nowMs: t0 + 5_000,
        timeZone: 'UTC',
        triggerEmbeddingWarm: false,
      }),
    );
    assert.equal(gatedAfterAttempt.gate.gatedOperations['desire-agent'], 'saturated_unchanged_evidence');
    assert.notEqual(gatedAfterAttempt.salience.selectedOperationId, 'desire-agent');

    // Also run full `robot-autonomy-controller-mode.json` (with desire-agent enabled) with the approved desire in Agency storage!
    await withUserContext({ userId: owner.id, username, role: 'owner' }, async () => {
      const execController = await runDurableGraphWithQueue({
        graph: downtimeControllerGraph,
        context: {
          userId: owner.id,
          username,
          sessionId,
          cognitiveMode: 'environment',
          operatorMode: 'full',
          robotOperatorContext: {
            sessionId,
            salienceProposal: {
              ...liveEval.salience,
              action: 'propose_switch',
              selectedOperationId: 'desire-agent',
              operationScores: { ...liveEval.salience.operationScores, 'desire-agent': 92 },
            },
          },
        },
      });
      assert.equal(execController.status, 'completed', execController.error?.stack);
    });

    const executeTask = manager.getAllTasks().find(
      t => t.handler === 'agency.desire-execute' && t.state === 'queued',
    );
    assert.ok(executeTask, 'Expected approved desire to dispatch agency.desire-execute');
    assert.equal((executeTask!.input as any)?.desireId, 'desire-bookshelf-approved');
  } finally {
    await deleteDesire(approvedBookshelfDesire, username);
  }
});

test('Scenario 4: Overnight dream -> morning waking Reflector continuity carrying [Recent dream residue ...] in taskBrief', async () => {
  writeCompanionPersona([
    {
      id: 'goal-continuity-1',
      goal: 'Cultivate inner continuity across dreams, reflections, and daily actions',
      status: 'active',
    },
  ]);
  resetLiveSalienceGovernorState(username);
  saveActiveOperatorConfig({ autonomyMode: 'full', semiAssessmentMinutes: 5 });
  const sessionId = 'qual-sess-s4';
  const morningMs = Date.parse('2026-12-04T08:30:00.000Z');
  const obsMorning = buildObservation({ sessionId, nowMs: morningMs, activeWalk: false });
  recordEnvironmentObservation(obsMorning as any);

  const dreamText = 'Drifting through a bioluminescent coral library where books hummed soft chords';
  recordDreamInForegroundMind(username, {
    kind: 'dream',
    summary: dreamText,
    themes: ['coral-library', 'music'],
    timestamp: new Date(morningMs - 120_000).toISOString(),
  });

  const morningEval = await withUserContext({ userId: owner.id, username, role: 'owner' }, () =>
    evaluateLiveSubconsciousGovernor({
      username,
      mode: 'full',
      sessionId,
      bodyConnected: true,
      observation: obsMorning as any,
      nowMs: morningMs,
      timeZone: 'UTC',
      triggerEmbeddingWarm: false,
    }),
  );

  assert.equal(morningEval.heads.cortexEscalation.action, 'dispatch_reflector');
  assert.equal(morningEval.salience.action, 'propose_switch');
  assert.equal(morningEval.salience.selectedOperationId, 'reflector');
  assert.equal(morningEval.situation.recentDreamSummary, dreamText);

  await withUserContext({ userId: owner.id, username, role: 'owner' }, async () => {
    const controllerState = await runDurableGraphWithQueue({
      graph: controllerGraph,
      context: {
        userId: owner.id,
        username,
        sessionId,
        cognitiveMode: 'environment',
        operatorMode: 'full',
        robotOperatorContext: {
          sessionId,
          salienceProposal: morningEval.salience,
        },
      },
    });
    assert.equal(controllerState.status, 'completed', controllerState.error?.stack);
  });

  const reflectorTask = manager.getAllTasks().find(
    t => t.handler === 'agent.reflector' && t.state === 'queued',
  );
  assert.ok(reflectorTask, 'Expected agent.reflector queued on morning wake with overnight dream');
  const taskBriefStr = String((reflectorTask!.input as any)?.graphContext?.taskBrief ?? '');
  const parsedReflectorBrief = JSON.parse(taskBriefStr);
  assert.match(
    String(parsedReflectorBrief.instruction ?? ''),
    /\[Recent dream residue \(dream, not physical event\): "Drifting through a bioluminescent coral library/,
  );

  // Verify ReflectionPromptNode injects {{taskBrief}} with dream attribution intact
  const promptOut = await ReflectionPromptNode.execute!(
    {
      taskBrief: taskBriefStr,
      personaContext: 'Name: Ainekio — Embodied quadruped companion',
      activeFacet: 'curious',
      memories: [
        { timestamp: '2026-12-03T20:00:00.000Z', type: 'observation', text: 'Greg tidied the workbench cables before bed.' },
        { timestamp: '2026-12-04T06:30:00.000Z', type: 'dream', text: dreamText },
      ],
    },
    { username },
    { minMemories: 2, maxWords: 80 },
  );
  assert.equal(promptOut.ready, true);
  assert.match(String(promptOut.userPrompt), /\[Recent dream residue \(dream, not physical event\):/);
});

test('Scenario 5: Urgent human interruption parks active objective into parkedGoals, then resumes parked objective with preserved objectiveId after human finishes', async () => {
  saveActiveOperatorConfig({ autonomyMode: 'full', semiAssessmentMinutes: 5 });
  const sessionId = 'qual-sess-s5';
  const t0 = Date.parse('2026-12-04T17:00:00.000Z');
  const { recordSocialEncounterInForegroundMind } = await import('./index.js');
  recordSocialEncounterInForegroundMind(username, {
    personName: 'greg',
    trackId: 'trk-greg-s5',
    relationship: 'owner',
    bearingDeg: 12,
    rangeMeters: 1.6,
    greeted: true,
    timestamp: new Date(t0 - 10_000).toISOString(),
  });
  const gregPresentObj = {
    label: 'person',
    score: 0.96,
    trackId: 'trk-greg-s5',
    box: boxAtBearingDeg(12, 0.2, 0.53),
    identity: {
      trackId: 'trk-greg-s5',
      state: 'face_match',
      personId: 'greg',
      name: 'Greg',
      faceAgeMs: 0,
      similarity: 0.94,
    },
  };
  const obsWalking = buildObservation({
    sessionId,
    nowMs: t0,
    activeWalk: true,
    objects: [gregPresentObj],
  });
  recordEnvironmentObservation(obsWalking as any);

  // Start real autonomous objective `obj-hallway-patrol` in `environment-mode.json`
  reasoningTurns = [
    {
      content: '',
      thinking: 'Starting hallway patrol.',
      toolCalls: [
        {
          id: 'call_patrol_1',
          type: 'function',
          function: {
            name: 'control_posture_or_expression',
            arguments: JSON.stringify({ kind: 'posture', description: 'attentive patrol scan posture' }),
          },
        },
      ],
      finishReason: 'tool_calls',
    },
  ];

  let patrolExecId = '';
  await withUserContext({ userId: owner.id, username, role: 'owner' }, async () => {
    const started = await runDurableGraphWithQueue({
      graph: envGraph,
      context: {
        userId: owner.id,
        username,
        sessionId,
        cognitiveMode: 'environment',
        environmentObservation: obsWalking,
        environmentObservationCurrent: true,
        robotOperatorContext: {
          sessionId,
          resumedObjective: {
            objectiveId: 'obj-hallway-patrol',
            objective: 'Patrol the hallway and check unexplored corners',
          },
          plannerDecision: {
            instruction: 'Patrol the hallway and check unexplored corners',
            reason: 'Routine hallway patrol',
          },
          robotObserver: {
            cycleId: 'cycle-patrol-1',
            step: 1,
            triggerSource: 'autonomy',
            graph: 'environment',
            requestedBy: 'robot-autonomy-controller',
          },
        },
      },
    });
    assert.equal(started.status, 'waiting');
    patrolExecId = started.executionId!;
  });

  // Phase 1: Urgent human turn arrives (`openUserRequest = true`)
  overwriteBufferMessages('conversation', [
    {
      role: 'user',
      content: 'Hey Ainekio, pause that for a second and come look at this cable right now!',
      timestamp: t0 + 700,
    },
  ]);

  const interruptEval = await withUserContext({ userId: owner.id, username, role: 'owner' }, () =>
    evaluateLiveSubconsciousGovernor({
      username,
      mode: 'full',
      sessionId,
      bodyConnected: true,
      observation: buildObservation({
        sessionId,
        nowMs: t0 + 1_000,
        activeWalk: true,
        objects: [gregPresentObj],
      }) as any,
      nowMs: t0 + 1_000,
      triggerEmbeddingWarm: false,
    }),
  );

  assert.equal(interruptEval.tokens.bodyAndCompute.openUserRequest, true);
  assert.equal(interruptEval.heads.objectiveModulation.action, 'park_objective');
  assert.ok(interruptEval.reflexResult?.parkEventId, 'Expected subconscious_park event recorded');
  assert.ok(interruptEval.reflexResult?.stopWorkItemId, 'Expected critical stop command queued on active walk');
  assert.equal(interruptEval.salience.action, 'stay_available', 'Must hold autonomous dispatch during human turn');
  assert.equal(interruptEval.salience.selectedOperationId, null);

  // Settle `subconscious_park` on `patrolExecId` (and any parallel brief_acknowledge delivery) so `ExecutionStore.projectedTasks` moves it into `parkedGoals`
  await withUserContext({ userId: owner.id, username, role: 'owner' }, () =>
    drainQueuedGraphResumes(),
  );
  {
    const store = openExecutionStore(username);
    try {
      const actionDispatch = store
        .dispatches(patrolExecId)
        .find(d => d.kind === 'coordinator_work' && Boolean(d.actionId));
      if (actionDispatch?.actionId) {
        const workTask = manager.getAllTasks().find(t => t.durable?.effectId === actionDispatch.effectId);
        if (workTask) {
          if (workTask.state === 'queued') manager.claim(workTask.id);
          store.acceptAction(actionDispatch.effectId);
          store.deliverActionResult(patrolExecId, actionDispatch.actionId, {
            eventId: 'patrol-stopped-for-park',
            kind: 'physical_result',
            actionId: actionDispatch.actionId,
            workItemId: workTask.id,
            payload: {
              feedback: {
                actionId: actionDispatch.actionId,
                type: 'cancelled',
                message: 'Stopped for objective park',
                timestamp: new Date(t0 + 1_200).toISOString(),
              },
            },
          });
          manager.complete(workTask.id, true, {});
        }
      }
      const projected = store.projectedTasks(username);
      assert.equal(projected.currentTask, null);
      assert.equal(projected.parkedGoals.length, 1);
      assert.equal(projected.parkedGoals[0]!.objectiveId, 'obj-hallway-patrol');
    } finally {
      store.close();
    }
  }

  // Cancel any remaining non-resume coordinator tasks from Phase 1 before Phase 2
  for (const t of manager.getAllTasks()) {
    if (['queued', 'leased', 'waiting'].includes(t.state)) {
      manager.cancel(t.id, 'settle phase 1');
    }
  }

  // Phase 2: Human exchange finishes (`openUserRequest = false`, quiet room 45s later)
  overwriteBufferMessages('conversation', [
    {
      role: 'user',
      content: 'Hey Ainekio, pause that for a second and come look at this cable right now!',
      timestamp: t0 + 700,
    },
    {
      role: 'assistant',
      content: 'Got it! That braided USB-C cable looks intact with no frayed pins.',
      timestamp: t0 + 4_000,
    },
  ]);

  const tResume = t0 + 49_000;
  const obsQuiet = buildObservation({
    sessionId,
    nowMs: tResume,
    activeWalk: false,
    objects: [gregPresentObj],
  });
  recordEnvironmentObservation(obsQuiet as any);

  const resumeEval = await withUserContext({ userId: owner.id, username, role: 'owner' }, () =>
    evaluateLiveSubconsciousGovernor({
      username,
      mode: 'full',
      sessionId,
      bodyConnected: true,
      observation: obsQuiet as any,
      nowMs: tResume,
      triggerEmbeddingWarm: false,
    }),
  );

  assert.equal(resumeEval.tokens.bodyAndCompute.openUserRequest, false);
  assert.equal(resumeEval.heads.objectiveModulation.action, 'resume_parked_objective');
  assert.equal(resumeEval.salience.action, 'propose_switch');
  assert.equal(resumeEval.salience.selectedOperationId, 'robot-autonomy-executor');
  assert.ok(resumeEval.salience.resumedObjective, 'Expected resumedObjective on recommendation');
  assert.equal(resumeEval.salience.resumedObjective!.objectiveId, 'obj-hallway-patrol');

  // Dispatch through real `robot-autonomy-controller-mode.json` and verify `resumedObjective` forwarded!
  await withUserContext({ userId: owner.id, username, role: 'owner' }, async () => {
    const controllerState = await runDurableGraphWithQueue({
      graph: controllerGraph,
      context: {
        userId: owner.id,
        username,
        sessionId,
        cognitiveMode: 'environment',
        operatorMode: 'full',
        robotOperatorContext: {
          sessionId,
          salienceProposal: resumeEval.salience,
        },
      },
    });
    assert.equal(controllerState.status, 'completed', controllerState.error?.stack);
  });

  const resumedDispatch = manager.getAllTasks().find(
    t => t.handler === 'environment.observation' && t.state === 'queued',
  );
  assert.ok(resumedDispatch, 'Expected environment.observation dispatched to resume parked objective');
  const resumedCtx = (resumedDispatch!.input as any)?.robotOperatorContext?.resumedObjective;
  assert.ok(resumedCtx, 'Expected resumedObjective inside robotOperatorContext');
  assert.equal(resumedCtx.objectiveId, 'obj-hallway-patrol');
  assert.match(String(resumedCtx.objective), /Patrol the hallway/i);
});

test('Scenario 6: Reactive dormancy, Semi-Auto 5 Hz smooth accumulation & reset, and 100-tick 5 Hz soak (<10 ms median CPU, 0 LLM calls)', async () => {
  const sessionId = 'qual-sess-s6';
  const t0 = Date.parse('2026-12-04T13:00:00.000Z');
  const obsSettled = buildObservation({
    sessionId,
    nowMs: t0,
    activeWalk: false,
    unexploredCount: 0,
    trackedObjects: [{ trackId: 'trk-desk-settled', label: 'desk', inspected: true }],
    affordances: [{ id: 'aff-trk-desk-settled', target: 'desk', rangeMeters: 2.5, noveltyScore: 0.02, inspected: true }],
    objects: [
      {
        label: 'desk',
        score: 0.95,
        trackId: 'trk-desk-settled',
        box: boxAtBearingDeg(0, 0.25, 0.35),
      },
    ],
  });
  recordEnvironmentObservation(obsSettled as any);

  // 1. Reactive dormancy check
  saveActiveOperatorConfig({ autonomyMode: 'reactive', semiAssessmentMinutes: 1 });
  assert.deepEqual(
    selectActivatedOperations(
      [{ operationId: 'robot-autonomy-executor', activation: 100, reason: 'test', instruction: 'test' }],
      'reactive',
    ),
    [],
  );
  const reactiveEval = await evaluateLiveSalienceGovernor({
    username,
    mode: 'reactive',
    sessionId,
    bodyConnected: true,
    observation: obsSettled as any,
    nowMs: t0,
  });
  assert.equal(reactiveEval.salience.policyId, 'subconscious_core_v1');
  assert.equal(reactiveEval.salience.selectedOperationId, null);
  assert.equal(reactiveEval.salience.parallelReflexResult ?? null, null);

  await withUserContext({ userId: owner.id, username, role: 'owner' }, async () => {
    const reactiveController = await runDurableGraphWithQueue({
      graph: controllerGraph,
      context: {
        userId: owner.id,
        username,
        sessionId,
        cognitiveMode: 'environment',
        operatorMode: 'reactive',
      },
    });
    assert.equal(reactiveController.status, 'completed');
  });
  assert.equal(
    manager.getAllTasks().filter(t => t.metadata?.producer === 'robot-autonomy-controller' && t.state === 'queued').length,
    0,
    'Reactive mode must dispatch 0 autonomous requests',
  );

  // 2. Semi-Auto 5 Hz (`dt = 200 ms`) smooth accumulation -> triggers once at 100% -> resets bar to 0%
  resetLiveSalienceGovernorState(username);
  const modeUpdatedAt = new Date(t0 + 1_000).toISOString();
  saveActiveOperatorConfig({ autonomyMode: 'semi', semiAssessmentMinutes: 0.05, modeUpdatedAt });

  const semiBoot = await evaluateLiveSalienceGovernor({
    username,
    mode: 'semi',
    semiAssessmentMinutes: 0.05, // 3-second horizon for fast 5 Hz integration test
    modeUpdatedAt,
    sessionId,
    bodyConnected: true,
    observation: obsSettled as any,
    nowMs: t0 + 1_000,
  });
  assert.ok(semiBoot.semiAccumulation);
  assert.deepEqual(semiBoot.semiAccumulation!.triggeredOperationIds, []);
  assert.ok(
    Object.values(semiBoot.semiAccumulation!.levelsBeforeReset).every(v => v === 0),
    'Semi-Auto must start all bars at 0% on mode entry',
  );

  let semiTriggerEval: Awaited<ReturnType<typeof evaluateLiveSalienceGovernor>> | null = null;
  let observedIntermediateGrowth = false;
  let simMs = t0 + 1_000;
  for (let step = 1; step <= 120; step += 1) {
    simMs += 200; // 5 Hz!
    const stepOut = await evaluateLiveSalienceGovernor({
      username,
      mode: 'semi',
      semiAssessmentMinutes: 0.05,
      modeUpdatedAt,
      sessionId,
      bodyConnected: true,
      observation: obsSettled as any,
      nowMs: simMs,
    });
    const maxBefore = Math.max(...Object.values(stepOut.semiAccumulation!.levelsBeforeReset));
    if (maxBefore > 0 && maxBefore < 100) {
      observedIntermediateGrowth = true;
    }
    if (stepOut.semiAccumulation!.triggeredOperationIds.length > 0) {
      semiTriggerEval = stepOut;
      break;
    }
  }

  assert.equal(observedIntermediateGrowth, true, 'Expected smooth intermediate >0% and <100% accumulation across 5 Hz ticks');
  assert.ok(semiTriggerEval, 'Expected Semi-Auto bar to reach 100% and trigger');
  const triggeredOp = semiTriggerEval!.semiAccumulation!.triggeredOperationIds[0]!;
  assert.equal(semiTriggerEval!.semiAccumulation!.levelsBeforeReset[triggeredOp], 100);
  assert.equal(semiTriggerEval!.semiAccumulation!.levelsAfterReset[triggeredOp], 0, 'Triggered bar must reset to 0%');

  await withUserContext({ userId: owner.id, username, role: 'owner' }, async () => {
    const semiController = await runDurableGraphWithQueue({
      graph: controllerGraph,
      context: {
        userId: owner.id,
        username,
        sessionId,
        cognitiveMode: 'environment',
        operatorMode: 'semi',
        robotOperatorContext: {
          sessionId,
          salienceProposal: {
            ...semiTriggerEval!.salience,
            action: 'propose_switch',
            selectedOperationId: triggeredOp,
          },
          semiTrigger: semiTriggerEval!.semiAccumulation,
        },
      },
    });
    assert.equal(semiController.status, 'completed', semiController.error?.stack);
  });

  const semiDispatched = manager.getAllTasks().filter(
    t => t.metadata?.producer === 'robot-autonomy-controller' && t.state === 'queued',
  );
  assert.equal(semiDispatched.length, 1, 'Semi-Auto must trigger exactly once when reaching 100%');
  assert.equal(semiDispatched[0]!.metadata?.selectedAgent, triggeredOp);
  for (const t of semiDispatched) manager.cancel(t.id, 'cleanup');

  // 3. 100-tick 5 Hz closed-loop Full Auto soak benchmark (< 10 ms median CPU, 0 LLM calls on quiet ticks!)
  resetLiveSalienceGovernorState(username);
  saveActiveOperatorConfig({ autonomyMode: 'full', semiAssessmentMinutes: 5 });

  // Seed settled anti-rumination inner context so quiet room stays calm (`hold_subconscious`)
  const soakStartMs = t0 + 60_000;
  overwriteBufferMessages('inner', [
    { role: 'thought', content: 'The afternoon light shifted across the desk; the studio feels peaceful.', timestamp: soakStartMs - 35_000, meta: { type: 'thought' } },
    { role: 'reflection', content: 'Notice how footsteps sound different near the hallway rug versus hardwood.', timestamp: soakStartMs - 27_000, meta: { type: 'reflection' } },
    { role: 'daydream', content: 'Keeping track of unfinished chores makes the space nicer for everyone.', timestamp: soakStartMs - 19_000, meta: { type: 'daydream' } },
    { role: 'thought', content: 'I just thought about the same idea again without anything new changing.', timestamp: soakStartMs - 11_000, meta: { type: 'thought' } },
    { role: 'reflection', content: 'Repeating another internal note when the room is unchanged adds no new insight.', timestamp: soakStartMs - 3_000, meta: { type: 'reflection' } },
  ]);

  // Warm 2 ticks (initializes session + sends initial face expression once if any)
  const obsSoak = {
    ...obsSettled,
    state: {
      ...obsSettled.state,
      spatialCuriosity: {
        ...obsSettled.state.spatialCuriosity,
        secondsSinceHumanActivity: 1200,
      },
      perception: {
        ...obsSettled.state.perception,
        observedAt: new Date(soakStartMs).toISOString(),
        expiresAt: new Date(soakStartMs + 25_000).toISOString(),
      },
    },
  };
  await evaluateLiveSalienceGovernor({
    username,
    mode: 'full',
    sessionId,
    bodyConnected: true,
    observation: obsSoak as any,
    nowMs: soakStartMs,
  });
  llmCalls.length = 0;

  const soakLatenciesMs: number[] = [];
  for (let i = 1; i <= 100; i += 1) {
    const tickNowMs = soakStartMs + i * 200; // 5 Hz (`200 ms`)
    const tickStart = performance.now();
    const res = await evaluateLiveSalienceGovernor({
      username,
      mode: 'full',
      sessionId,
      bodyConnected: true,
      observation: obsSoak as any,
      nowMs: tickNowMs,
    });
    soakLatenciesMs.push(performance.now() - tickStart);
    assert.equal(res.salience.policyId, 'subconscious_core_v1');
    assert.equal(res.salience.selectedOperationId, null, `Quiet soak tick ${i} (${tickNowMs}) must hold subconscious`);
  }

  const sortedLatencies = [...soakLatenciesMs].sort((a, b) => a - b);
  const medianMs = sortedLatencies[Math.floor(sortedLatencies.length / 2)]!;
  const p95Ms = sortedLatencies[Math.floor(sortedLatencies.length * 0.95)]!;
  console.log(
    `[SubconsciousCore Live 5 Hz Soak] 100 ticks | median=${medianMs.toFixed(3)} ms | p95=${p95Ms.toFixed(3)} ms | llmCalls=${llmCalls.length}`,
  );

  assert.ok(medianMs < 10.0, `Expected 5 Hz closed-loop median latency < 10 ms CPU, got ${medianMs.toFixed(3)} ms`);
  assert.equal(llmCalls.length, 0, 'Expected 0 redundant LLM invocations across 100 quiet 5 Hz ticks');
  assert.ok(getLiveSubconsciousSession(username), 'Expected active in-memory SubconsciousGovernorSession');
});

test('Scenario 7: Embodied 9B lane exclusivity holds background Cortex agents during waiting Environment Mode execution while 5 Hz parallel reflex stays active', async () => {
  saveActiveOperatorConfig({ autonomyMode: 'full', semiAssessmentMinutes: 5 });
  const sessionId = 'qual-sess-s7-lane';
  const morningMs = Date.parse('2026-12-04T08:35:00.000Z');

  // Seed strong overnight dream catalyst that normally dispatches `reflector` / background inner agents
  const dreamText = 'Wandering across a sunlit bridge listening to wind chimes echo down the valley';
  recordDreamInForegroundMind(username, {
    kind: 'dream',
    summary: dreamText,
    themes: ['bridge', 'wind-chimes'],
    timestamp: new Date(morningMs - 60_000).toISOString(),
  });

  const obsTurning = buildObservation({
    sessionId,
    nowMs: morningMs,
    activeWalk: true,
    unexploredCount: 4,
  });
  recordEnvironmentObservation(obsTurning as any);

  // Start an active embodied Environment Mode execution waiting on physical motion/camera receipt (`llm9bBusy === false`)
  reasoningTurns = [
    {
      content: '',
      thinking: 'Turning to scan the next unexplored sector.',
      toolCalls: [
        {
          id: 'call_turn_lane_1',
          type: 'function',
          function: {
            name: 'control_posture_or_expression',
            arguments: JSON.stringify({ kind: 'posture', description: 'scanning turn posture' }),
          },
        },
      ],
      finishReason: 'tool_calls',
    },
  ];

  let activeExecId = '';
  await withUserContext({ userId: owner.id, username, role: 'owner' }, async () => {
    const started = await runDurableGraphWithQueue({
      graph: envGraph,
      context: {
        userId: owner.id,
        username,
        sessionId,
        cognitiveMode: 'environment',
        environmentObservation: obsTurning,
        environmentObservationCurrent: true,
        robotOperatorContext: {
          sessionId,
          plannerDecision: {
            instruction: 'Explore unexplored studio sectors',
            reason: 'Spatial curiosity scan',
          },
          robotObserver: {
            cycleId: 'cycle-lane-1',
            step: 1,
            triggerSource: 'autonomy',
            graph: 'environment',
            requestedBy: 'robot-autonomy-controller',
          },
        },
      },
    });
    assert.equal(started.status, 'waiting');
    activeExecId = started.executionId!;
  });
  llmCalls.length = 0;

  const candidates = [
    'robot-autonomy-executor',
    'curiosity',
    'inner-curiosity',
    'train-of-thought',
    'daydreamer',
    'reflector',
    'mood',
  ];

  // Tick 1: Mid-turn waiting on physical receipt (`llm9bBusy: false`) — MUST hold all background 9B ops and return action='continue', selectedOperationId=null
  const tickMidTurn = await withUserContext({ userId: owner.id, username, role: 'owner' }, () =>
    evaluateLiveSubconsciousGovernor({
      username,
      mode: 'full',
      sessionId,
      bodyConnected: true,
      candidateTaskIds: candidates,
      observation: obsTurning as any,
      nowMs: morningMs,
      timeZone: 'UTC',
      triggerEmbeddingWarm: false,
    }),
  );

  assert.equal(tickMidTurn.tokens.bodyAndCompute.llm9bBusy, false);
  assert.deepEqual(tickMidTurn.gate.activeExecutionIds, [activeExecId]);
  assert.equal(tickMidTurn.salience.action, 'continue');
  assert.equal(tickMidTurn.salience.selectedOperationId, null);
  for (const bgOp of ['curiosity', 'inner-curiosity', 'train-of-thought', 'daydreamer', 'reflector', 'mood']) {
    assert.equal(
      tickMidTurn.gate.gatedOperations[bgOp],
      'embodied_lane_active',
      `Expected ${bgOp} gated as embodied_lane_active during active Environment Mode wait`,
    );
    assert.equal(tickMidTurn.salience.operationScores[bgOp], 0);
  }

  // Tick 2 (+200ms): Greg enters camera view mid-turn -> 5 Hz parallel reflex STILL fires (happy + greet_person + steer),
  // while Cortex background agents remain held (`action: 'continue'`, `selectedOperationId: null`)!
  const gregDet = {
    label: 'person',
    score: 0.97,
    trackId: 'trk-greg-lane',
    box: boxAtBearingDeg(-12, 0.2, 0.6),
    identity: {
      trackId: 'trk-greg-lane',
      state: 'face_match',
      personId: 'greg',
      name: 'Greg',
      faceAgeMs: 0,
      similarity: 0.95,
    },
  };
  const obsGregMidTurn = buildObservation({
    sessionId,
    nowMs: morningMs + 200,
    activeWalk: true,
    unexploredCount: 4,
    affordances: [{ id: 'aff-greg-lane', target: 'person', rangeMeters: 1.5, noveltyScore: 0.65, inspected: false }],
    objects: [gregDet],
  });
  recordEnvironmentObservation(obsGregMidTurn as any);

  const tickGregMidTurn = await withUserContext({ userId: owner.id, username, role: 'owner' }, () =>
    evaluateLiveSubconsciousGovernor({
      username,
      mode: 'full',
      sessionId,
      bodyConnected: true,
      candidateTaskIds: candidates,
      observation: obsGregMidTurn as any,
      nowMs: morningMs + 200,
      timeZone: 'UTC',
      triggerEmbeddingWarm: false,
    }),
  );

  assert.equal(tickGregMidTurn.salience.action, 'continue');
  assert.equal(tickGregMidTurn.salience.selectedOperationId, null);
  assert.ok(tickGregMidTurn.reflexResult, '5 Hz parallel reflex must still run during active embodied wait');
  assert.equal(tickGregMidTurn.reflexResult!.faceDispatched, true);
  assert.equal(tickGregMidTurn.reflexResult!.speechQueued, true);
  assert.ok(tickGregMidTurn.reflexResult!.steerEventId, 'Parallel steer must still record on active embodied execution');
});
